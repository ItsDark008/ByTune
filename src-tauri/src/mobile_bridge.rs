//! Cross-platform mobile core bridge for iOS / iPadOS (and Android).
//!
//! Compiled unconditionally on ALL targets (including Windows) so every piece
//! of core logic — HTTP fetch, atomic JSON store, AES-256-GCM, gzip, `lofty`
//! audio tagging/art extraction, `symphonia` PCM decoding, download manager,
//! `MobileQueueCache`, InnerTube player refresh, and `IosStreamBackend` — is
//! tested via `cargo test` on Windows without needing macOS/Xcode.
//!
//! Only strictly iOS-specific bindings (Keychain/AVAudioEngine/plugins) live
//! behind `#[cfg(target_os = "ios")]` (Milestone 4).

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::future::Future;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use futures_util::StreamExt;
use lofty::config::WriteOptions;
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey, Tag, TagExt, TagType};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use tauri::{AppHandle, Manager, State};
use tokio::io::AsyncWriteExt;
use tokio::sync::watch;

use crate::stream_proxy::{ResolvedStream, StreamBackend};
use crate::AppState;

const MAX_NET_FETCH_BYTES: usize = 24 * 1024 * 1024;
const NET_FETCH_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_QUEUE_WINDOW: usize = 6; // current + next 5 tracks
const STREAM_CACHE_MAX: usize = 128;
const DEFAULT_INNERTUBE_PLAYER_URL: &str = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
const CHROME_UA: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const BACKED_UP_STORES: &[&str] = &[
    "google-auth",
    "rooms-auth",
    "auth",
    "spotify",
    "apple-music",
    "profile",
];

const KNOWN_AUDIO_EXTS: &[&str] = &[
    "mp3", "m4a", "aac", "flac", "ogg", "oga", "opus", "wav", "webm",
];

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/* ------------------------------------------------------------------ */
/* 1. No-CORS HTTP Fetch via Rust `reqwest`                           */
/* ------------------------------------------------------------------ */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetFetchRequest {
    pub url: String,
    #[serde(default = "default_get_method")]
    pub method: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    pub body_base64: Option<String>,
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub redirect: Option<String>,
    /// Stop after the first bytes of the body: enough to tell that a stream plays.
    #[serde(default)]
    pub first_chunk: bool,
}

fn default_get_method() -> String {
    "GET".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetFetchResponse {
    pub status: u16,
    pub status_text: String,
    pub url: String,
    pub headers: HashMap<String, String>,
    pub body_base64: String,
}

pub async fn execute_net_fetch(
    client: &reqwest::Client,
    req: NetFetchRequest,
) -> Result<NetFetchResponse, String> {
    let parsed = url::Url::parse(&req.url).map_err(|e| format!("Invalid URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        s => return Err(format!("Unsupported URL scheme: {s}")),
    }
    let method = reqwest::Method::from_bytes(req.method.trim().to_ascii_uppercase().as_bytes())
        .map_err(|_| "Invalid HTTP method".to_string())?;
    let timeout = req
        .timeout_ms
        .map(|ms| Duration::from_millis(ms.clamp(1_000, 120_000)))
        .unwrap_or(NET_FETCH_TIMEOUT);

    let redirect_mode = req.redirect.as_deref().map(|s| s.to_ascii_lowercase());
    let no_redirect_client;
    let active_client = match redirect_mode.as_deref() {
        Some("manual") | Some("error") => {
            no_redirect_client = reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(15))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|e| format!("HTTP client build failed: {e}"))?;
            &no_redirect_client
        }
        _ => client,
    };

    let mut builder = active_client.request(method, parsed).timeout(timeout);
    for (k, v) in &req.headers {
        let lower = k.to_ascii_lowercase();
        if lower == "host" || lower == "content-length" || lower == "accept-encoding" {
            continue;
        }
        builder = builder.header(k.as_str(), v.as_str());
    }
    if let Some(b64) = req.body_base64.as_deref() {
        if !b64.is_empty() {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64.as_bytes())
                .map_err(|_| "Invalid request body base64".to_string())?;
            builder = builder.body(bytes);
        }
    }

    let resp = builder
        .send()
        .await
        .map_err(|e| format!("Network request failed: {e}"))?;
    let status = resp.status();
    if redirect_mode.as_deref() == Some("error") && status.is_redirection() {
        return Err("Redirect disallowed".to_string());
    }
    let final_url = resp.url().to_string();
    let mut headers = HashMap::new();
    for (k, v) in resp.headers() {
        let lower = k.as_str().to_ascii_lowercase();
        // reqwest transparently decodes gzip/deflate/brotli when enabled, so forwarding
        // encoding/framing headers would cause JS Response decoding failures.
        if lower == "content-encoding" || lower == "content-length" || lower == "transfer-encoding" {
            continue;
        }
        if let Ok(val) = v.to_str() {
            headers.insert(lower, val.to_string());
        }
    }

    let mut body = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        let chunk = chunk_res.map_err(|e| format!("Network read failed: {e}"))?;
        if body.len() + chunk.len() > MAX_NET_FETCH_BYTES {
            return Err("Response exceeded maximum allowed size".to_string());
        }
        body.extend_from_slice(&chunk);
        if req.first_chunk && !body.is_empty() {
            break;
        }
    }

    Ok(NetFetchResponse {
        status: status.as_u16(),
        status_text: status.canonical_reason().unwrap_or("").to_string(),
        url: final_url,
        headers,
        body_base64: base64::engine::general_purpose::STANDARD.encode(&body),
    })
}

/* ------------------------------------------------------------------ */
/* 2. Atomic JSON Store with `.bak` self-heal                         */
/* ------------------------------------------------------------------ */

pub fn sanitize_store_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    if clean.is_empty() {
        "store".to_string()
    } else {
        clean
    }
}

fn is_backed_up_store(clean_name: &str) -> bool {
    BACKED_UP_STORES.contains(&clean_name)
}

fn ensure_data_dir(data_dir: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("mkdir failed: {e}"))?;
    Ok(data_dir.to_path_buf())
}

fn try_read_json_file(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    if raw.trim().is_empty() {
        return None;
    }
    serde_json::from_str::<Value>(&raw).ok()?;
    Some(raw)
}

pub fn store_read_raw(data_dir: &Path, name: &str) -> Option<String> {
    let clean = sanitize_store_name(name);
    let primary = data_dir.join(format!("{clean}.json"));
    if let Some(raw) = try_read_json_file(&primary) {
        return Some(raw);
    }
    if is_backed_up_store(&clean) {
        let bak = data_dir.join(format!("{clean}.json.bak"));
        if let Some(raw) = try_read_json_file(&bak) {
            let _ = fs::copy(&bak, &primary);
            return Some(raw);
        }
    }
    None
}

pub fn store_write_atomic_raw(data_dir: &Path, name: &str, json: &str) -> Result<(), String> {
    // Reject non-JSON payloads to prevent corrupting persistent stores.
    serde_json::from_str::<Value>(json).map_err(|e| format!("Invalid store JSON: {e}"))?;
    let dir = ensure_data_dir(data_dir)?;
    let clean = sanitize_store_name(name);
    let target = dir.join(format!("{clean}.json"));
    let bak = dir.join(format!("{clean}.json.bak"));
    let tmp = dir.join(format!("{clean}.json.{}.tmp", now_ms()));

    {
        let mut f = File::create(&tmp).map_err(|e| format!("tmp create failed: {e}"))?;
        f.write_all(json.as_bytes())
            .map_err(|e| format!("tmp write failed: {e}"))?;
        let _ = f.sync_all();
    }

    if is_backed_up_store(&clean) {
        if json.trim() == "null" {
            let _ = fs::remove_file(&bak);
        } else if try_read_json_file(&target).is_some() {
            let _ = fs::copy(&target, &bak);
        }
    }

    if fs::rename(&tmp, &target).is_err() {
        fs::copy(&tmp, &target).map_err(|e| format!("store commit failed: {e}"))?;
        let _ = fs::remove_file(&tmp);
    }
    Ok(())
}

pub fn store_delete(data_dir: &Path, name: &str) -> Result<(), String> {
    let clean = sanitize_store_name(name);
    for ext in [".json", ".json.bak"] {
        let p = data_dir.join(format!("{clean}{ext}"));
        if p.exists() {
            fs::remove_file(&p).map_err(|e| format!("store delete failed: {e}"))?;
        }
    }
    Ok(())
}

pub fn store_reset(data_dir: &Path) -> Result<(), String> {
    if !data_dir.exists() {
        return Ok(());
    }
    let entries = fs::read_dir(data_dir).map_err(|e| format!("read_dir failed: {e}"))?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() {
            let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if name.ends_with(".json") || name.ends_with(".json.bak") || name.ends_with(".tmp") {
                let _ = fs::remove_file(&p);
            }
        }
    }
    Ok(())
}

pub fn store_snapshot(data_dir: &Path) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let Ok(entries) = fs::read_dir(data_dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(fname) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !fname.ends_with(".json") {
            continue;
        }
        let store_name = fname.trim_end_matches(".json");
        if let Some(raw) = store_read_raw(data_dir, store_name) {
            out.insert(fname.to_string(), raw);
        }
    }
    out
}

/* ------------------------------------------------------------------ */
/* 3. AES-256-GCM matching Node & JS wire format                      */
/*    `[version=1 (1B)][iv (12B)][tag (16B)][ciphertext]`             */
/* ------------------------------------------------------------------ */

pub fn crypto_seal(key: &[u8], plaintext: &str) -> Result<Vec<u8>, String> {
    if key.len() != 32 {
        return Err("AES-256-GCM key must be 32 bytes".to_string());
    }
    let mut iv = [0u8; 12];
    getrandom::getrandom(&mut iv).map_err(|e| format!("RNG error: {e}"))?;
    crypto_seal_with_iv(key, plaintext, &iv)
}

pub fn crypto_seal_with_iv(key: &[u8], plaintext: &str, iv: &[u8; 12]) -> Result<Vec<u8>, String> {
    if key.len() != 32 {
        return Err("AES-256-GCM key must be 32 bytes".to_string());
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "Invalid key".to_string())?;
    let nonce = Nonce::from_slice(iv);
    let sealed = cipher
        .encrypt(nonce, plaintext.as_bytes())
        .map_err(|_| "Encryption failed".to_string())?;
    if sealed.len() < 16 {
        return Err("Unexpected AES-GCM output".to_string());
    }
    let split = sealed.len() - 16;
    let ciphertext = &sealed[..split];
    let tag = &sealed[split..];

    let mut out = Vec::with_capacity(1 + 12 + 16 + ciphertext.len());
    out.push(1u8);
    out.extend_from_slice(iv);
    out.extend_from_slice(tag);
    out.extend_from_slice(ciphertext);
    Ok(out)
}

pub fn crypto_open(key: &[u8], payload: &[u8]) -> Result<String, String> {
    if key.len() != 32 {
        return Err("AES-256-GCM key must be 32 bytes".to_string());
    }
    if payload.len() < 1 + 12 + 16 || payload[0] != 1 {
        return Err("Unsupported secret format".to_string());
    }
    let iv = &payload[1..13];
    let tag = &payload[13..29];
    let ciphertext = &payload[29..];

    let mut combined = Vec::with_capacity(ciphertext.len() + tag.len());
    combined.extend_from_slice(ciphertext);
    combined.extend_from_slice(tag);

    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "Invalid key".to_string())?;
    let nonce = Nonce::from_slice(iv);
    let plain = cipher
        .decrypt(nonce, combined.as_slice())
        .map_err(|_| "Decryption failed".to_string())?;
    String::from_utf8(plain).map_err(|_| "Invalid UTF-8 plaintext".to_string())
}

/* ------------------------------------------------------------------ */
/* 4. Gzip compression with decompression bomb guard                  */
/* ------------------------------------------------------------------ */

pub fn gzip_compress(data: &[u8]) -> Result<Vec<u8>, String> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::default());
    enc.write_all(data)
        .map_err(|e| format!("gzip write failed: {e}"))?;
    enc.finish().map_err(|e| format!("gzip finish failed: {e}"))
}

pub fn gzip_decompress(data: &[u8], max_output_len: usize) -> Result<Vec<u8>, String> {
    let decoder = GzDecoder::new(data);
    let mut out = Vec::new();
    decoder
        .take((max_output_len + 1) as u64)
        .read_to_end(&mut out)
        .map_err(|e| format!("gunzip failed: {e}"))?;
    if out.len() > max_output_len {
        return Err("Decompressed payload exceeded limit".to_string());
    }
    Ok(out)
}

/* ------------------------------------------------------------------ */
/* 5. Audio tagging & cover art extraction via `lofty`                */
/* ------------------------------------------------------------------ */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedLocalTrack {
    pub id: String,
    pub path: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub genre: Option<String>,
    pub duration: u64,
    pub size: u64,
    pub mtime: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub art: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gain_db: Option<f64>,
}

#[derive(Debug, Clone, Default)]
pub struct AudioTagWrite {
    pub title: String,
    pub artist: String,
    pub album: Option<String>,
    pub cover: Option<(Vec<u8>, String)>,
}

fn stable_local_id(path: &Path) -> String {
    let mut hasher = Sha256::new();
    hasher.update(path.to_string_lossy().as_bytes());
    let digest = hasher.finalize();
    format!("local:{}", &hex::encode(digest)[..16])
}

fn parse_replaygain_db(raw: &str) -> Option<f64> {
    let cleaned = raw
        .trim()
        .trim_end_matches(|c: char| c.eq_ignore_ascii_case(&'d') || c.eq_ignore_ascii_case(&'b') || c.is_whitespace());
    cleaned.parse::<f64>().ok().filter(|v| v.is_finite())
}

fn save_cover_art(art_dir: &Path, data: &[u8], mime: Option<&MimeType>) -> Option<String> {
    if data.is_empty() || data.len() > 8 * 1024 * 1024 {
        return None;
    }
    let ext = match mime {
        Some(MimeType::Png) => "png",
        Some(MimeType::Jpeg) => "jpg",
        _ => {
            if data.starts_with(&[0x89, 0x50, 0x4E, 0x47]) {
                "png"
            } else {
                "jpg"
            }
        }
    };
    let mut hasher = Sha256::new();
    hasher.update(data);
    let stem = &hex::encode(hasher.finalize())[..16];
    let fname = format!("{stem}.{ext}");
    if fs::create_dir_all(art_dir).is_ok() {
        let dest = art_dir.join(&fname);
        if !dest.exists() {
            let _ = fs::write(&dest, data);
        }
        return Some(format!("localart://{fname}"));
    }
    None
}

fn title_from_filename(path: &Path) -> (String, String) {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Unknown")
        .trim();
    if let Some((artist, title)) = stem.split_once(" - ") {
        let a = artist.trim();
        let t = title.trim();
        if !a.is_empty() && !t.is_empty() {
            return (t.to_string(), a.to_string());
        }
    }
    (stem.to_string(), "Unknown artist".to_string())
}

pub fn scan_audio_file(path: &Path, art_dir: &Path) -> Result<ScannedLocalTrack, String> {
    let meta = fs::metadata(path).map_err(|e| format!("stat failed: {e}"))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let (fallback_title, fallback_artist) = title_from_filename(path);
    let mut track = ScannedLocalTrack {
        id: stable_local_id(path),
        path: path.to_string_lossy().into_owned(),
        title: fallback_title,
        artist: fallback_artist,
        album: String::new(),
        genre: None,
        duration: 0,
        size: meta.len(),
        mtime,
        art: None,
        codec: path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase()),
        gain_db: None,
    };

    if let Ok(probe) = Probe::open(path) {
        if let Ok(tagged) = probe.read() {
            track.duration = tagged.properties().duration().as_secs();
            if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
                if let Some(t) = tag.title().filter(|s| !s.trim().is_empty()) {
                    track.title = t.trim().to_string();
                }
                if let Some(a) = tag.artist().filter(|s| !s.trim().is_empty()) {
                    track.artist = a.trim().to_string();
                }
                if let Some(al) = tag.album().filter(|s| !s.trim().is_empty()) {
                    track.album = al.trim().to_string();
                }
                if let Some(g) = tag.genre().filter(|s| !s.trim().is_empty()) {
                    track.genre = Some(g.trim().to_string());
                }
                if let Some(rg) = tag.get_string(&ItemKey::ReplayGainTrackGain) {
                    track.gain_db = parse_replaygain_db(rg);
                }
                if let Some(pic) = tag.pictures().first() {
                    track.art = save_cover_art(art_dir, pic.data(), pic.mime_type());
                }
            }
        }
    }

    Ok(track)
}

pub fn write_audio_tags_lofty(path: &Path, tags: &AudioTagWrite) -> Result<(), String> {
    let mut tagged = Probe::open(path)
        .map_err(|e| format!("probe open failed: {e}"))?
        .read()
        .map_err(|e| format!("probe read failed: {e}"))?;

    let tag_type = tagged.primary_tag_type();
    if tagged.tag(tag_type).is_none() {
        let chosen = if tag_type == TagType::Id3v2
            || tag_type == TagType::Mp4Ilst
            || tag_type == TagType::VorbisComments
        {
            tag_type
        } else {
            TagType::Id3v2
        };
        tagged.insert_tag(Tag::new(chosen));
    }

    let tag = if tagged.primary_tag().is_some() {
        tagged.primary_tag_mut()
    } else {
        tagged.first_tag_mut()
    }
    .ok_or_else(|| "No writable tag container".to_string())?;
    tag.set_title(tags.title.clone());
    tag.set_artist(tags.artist.clone());
    if let Some(album) = tags.album.as_deref().filter(|s| !s.trim().is_empty()) {
        tag.set_album(album.trim().to_string());
    }
    if let Some((data, mime)) = &tags.cover {
        let mime_type = if mime.contains("png") {
            MimeType::Png
        } else {
            MimeType::Jpeg
        };
        let pic = Picture::new_unchecked(PictureType::CoverFront, Some(mime_type), None, data.clone());
        tag.push_picture(pic);
    }

    tag.save_to_path(path, WriteOptions::default())
        .map_err(|e| format!("tag save failed: {e}"))?;
    Ok(())
}

pub fn scan_paths_recursive(
    roots: &[PathBuf],
    art_dir: &Path,
    filter_non_music: bool,
) -> Vec<ScannedLocalTrack> {
    let mut files = Vec::new();
    let mut stack: Vec<PathBuf> = roots.to_vec();
    while let Some(cur) = stack.pop() {
        if cur.is_file() {
            let ext = cur
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();
            if KNOWN_AUDIO_EXTS.contains(&ext.as_str()) {
                files.push(cur);
            }
            continue;
        }
        if let Ok(entries) = fs::read_dir(&cur) {
            for entry in entries.flatten() {
                stack.push(entry.path());
            }
        }
    }

    let mut out = Vec::new();
    for file in files {
        if let Ok(track) = scan_audio_file(&file, art_dir) {
            if filter_non_music && track.duration > 0 && track.duration < 30 {
                continue;
            }
            out.push(track);
        }
    }
    out
}

/* ------------------------------------------------------------------ */
/* 6. Progressive PCM Decoder Foundation via `symphonia`              */
/* ------------------------------------------------------------------ */

#[derive(Debug, Clone)]
pub struct DecodedPcmPreview {
    pub sample_rate: u32,
    pub channels: usize,
    pub samples: Vec<f32>,
}

pub fn probe_and_decode_pcm_frames(
    path: &Path,
    max_samples: usize,
) -> Result<DecodedPcmPreview, String> {
    let file = File::open(path).map_err(|e| format!("open failed: {e}"))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| format!("symphonia probe failed: {e}"))?;
    let mut format = probed.format;

    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| "No supported audio track".to_string())?;
    let track_id = track.id;
    let codec_params = track.codec_params.clone();

    let mut decoder = symphonia::default::get_codecs()
        .make(&codec_params, &DecoderOptions::default())
        .map_err(|e| format!("symphonia decoder init failed: {e}"))?;

    let mut sample_rate = codec_params.sample_rate.unwrap_or(0);
    let mut channels = codec_params.channels.map(|c| c.count()).unwrap_or(0);
    let mut samples = Vec::new();
    let mut sample_buf: Option<SampleBuffer<f32>> = None;

    while samples.len() < max_samples {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(_) => break,
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(_) => continue,
        };
        let spec = *decoded.spec();
        sample_rate = spec.rate;
        channels = spec.channels.count();
        let needed = decoded.capacity() as u64;
        if sample_buf.is_none() {
            sample_buf = Some(SampleBuffer::<f32>::new(needed, spec));
        }
        let buf = sample_buf.as_mut().unwrap();
        buf.copy_interleaved_ref(decoded);
        let remain = max_samples - samples.len();
        let slice = buf.samples();
        let take = slice.len().min(remain);
        samples.extend_from_slice(&slice[..take]);
    }

    if samples.is_empty() {
        return Err("No PCM samples decoded".to_string());
    }
    Ok(DecodedPcmPreview {
        sample_rate,
        channels,
        samples,
    })
}

#[derive(Debug, Clone)]
pub struct PcmStreamMeta {
    pub sample_rate: u32,
    pub channels: u16,
    pub total_frames: Option<u64>,
    pub duration_sec: Option<f64>,
}

/// Builds a standard 44-byte RIFF/WAVE 16-bit signed LE PCM header.
/// Pass `data_bytes = 0` for progressive streaming with unknown final length (`0xFFFF_FFFF`).
pub fn build_wav_header(sample_rate: u32, channels: u16, data_bytes: u32) -> [u8; 44] {
    let ch = channels.max(1);
    let sr = sample_rate.max(8000);
    let byte_rate = sr.saturating_mul(ch as u32).saturating_mul(2);
    let block_align = ch.saturating_mul(2);
    let effective_data = if data_bytes == 0 { u32::MAX - 36 } else { data_bytes };
    let riff_size = effective_data.saturating_add(36);

    let mut hdr = [0u8; 44];
    hdr[0..4].copy_from_slice(b"RIFF");
    hdr[4..8].copy_from_slice(&riff_size.to_le_bytes());
    hdr[8..12].copy_from_slice(b"WAVE");
    hdr[12..16].copy_from_slice(b"fmt ");
    hdr[16..20].copy_from_slice(&16u32.to_le_bytes()); // PCM fmt chunk size
    hdr[20..22].copy_from_slice(&1u16.to_le_bytes()); // PCM format = 1
    hdr[22..24].copy_from_slice(&ch.to_le_bytes());
    hdr[24..28].copy_from_slice(&sr.to_le_bytes());
    hdr[28..32].copy_from_slice(&byte_rate.to_le_bytes());
    hdr[32..34].copy_from_slice(&block_align.to_le_bytes());
    hdr[34..36].copy_from_slice(&16u16.to_le_bytes()); // bits per sample
    hdr[36..40].copy_from_slice(b"data");
    hdr[40..44].copy_from_slice(&effective_data.to_le_bytes());
    hdr
}

/// Spawns a blocking `symphonia` decoder that progressively emits a RIFF/WAVE
/// 16-bit LE PCM stream over a bounded Tokio channel.
///
/// Decodes the first non-empty packet before writing the WAV header so the
/// sample rate and channel count always match the real decoded `AudioBuffer`
/// spec (avoiding stretched/slowed playback on containers with stale headers).
///
/// Used by `stream_proxy.rs` (`/?lid=<id>&pcm=1&seek=<sec>`) so iOS `AVAudioEngine`
/// can play and seek `.ogg` / `.opus` / `.webm` tracks seamlessly.
pub fn spawn_symphonia_pcm_stream(
    path: PathBuf,
    seek_sec: Option<f64>,
) -> Result<(PcmStreamMeta, tokio::sync::mpsc::Receiver<Result<bytes::Bytes, std::io::Error>>), String> {
    use symphonia::core::formats::{SeekMode, SeekTo};
    use symphonia::core::units::Time;

    let file = File::open(&path).map_err(|e| format!("open failed: {e}"))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| format!("symphonia probe failed: {e}"))?;
    let mut format = probed.format;

    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| "No supported audio track".to_string())?;
    let track_id = track.id;
    let codec_params = track.codec_params.clone();

    let mut decoder = symphonia::default::get_codecs()
        .make(&codec_params, &DecoderOptions::default())
        .map_err(|e| format!("symphonia decoder init failed: {e}"))?;

    let mut sample_rate = codec_params.sample_rate.unwrap_or(44_100);
    let mut channels = codec_params.channels.map(|c| c.count() as u16).unwrap_or(2).max(1);
    let total_frames = codec_params.n_frames;

    if let Some(s) = seek_sec {
        if s.is_finite() && s > 0.0 {
            let secs = s.floor() as u64;
            let frac = (s - secs as f64).clamp(0.0, 0.999_999);
            let _ = format.seek(
                SeekMode::Coarse,
                SeekTo::Time {
                    time: Time::new(secs, frac),
                    track_id: Some(track_id),
                },
            );
        }
    }

    // Prime the decoder with the first valid packet so WAV header sample rate and
    // channel count come from the actual decoded spec, keeping every sample intact.
    let mut sample_buf: Option<SampleBuffer<i16>> = None;
    let mut initial_pcm = Vec::new();
    while let Ok(packet) = format.next_packet() {
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(_) => continue,
        };
        let spec = *decoded.spec();
        if spec.rate >= 8_000 {
            sample_rate = spec.rate;
        }
        let spec_ch = spec.channels.count() as u16;
        if spec_ch > 0 {
            channels = spec_ch;
        }
        let cap = decoded.capacity() as u64;
        let mut buf = SampleBuffer::<i16>::new(cap, spec);
        buf.copy_interleaved_ref(decoded);
        for &sample in buf.samples() {
            initial_pcm.extend_from_slice(&sample.to_le_bytes());
        }
        sample_buf = Some(buf);
        if !initial_pcm.is_empty() {
            break;
        }
    }

    let duration_sec = total_frames
        .map(|f| f as f64 / sample_rate.max(1) as f64)
        .filter(|d| d.is_finite() && *d > 0.0);

    let meta = PcmStreamMeta {
        sample_rate,
        channels,
        total_frames,
        duration_sec,
    };
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<bytes::Bytes, std::io::Error>>(8);
    let meta_clone = meta.clone();

    tokio::task::spawn_blocking(move || {
        const CHUNK_BYTES: usize = 16 * 1024;
        let hdr = build_wav_header(meta_clone.sample_rate, meta_clone.channels, 0);
        if tx.blocking_send(Ok(bytes::Bytes::copy_from_slice(&hdr))).is_err() {
            return;
        }

        let mut out_bytes = Vec::with_capacity(CHUNK_BYTES.max(initial_pcm.len()));
        if !initial_pcm.is_empty() {
            out_bytes.extend_from_slice(&initial_pcm);
            while out_bytes.len() >= CHUNK_BYTES {
                let chunk = bytes::Bytes::copy_from_slice(&out_bytes[..CHUNK_BYTES]);
                out_bytes.drain(..CHUNK_BYTES);
                if tx.blocking_send(Ok(chunk)).is_err() {
                    return;
                }
            }
        }

        loop {
            let packet = match format.next_packet() {
                Ok(p) => p,
                Err(_) => break,
            };
            if packet.track_id() != track_id {
                continue;
            }
            let decoded = match decoder.decode(&packet) {
                Ok(d) => d,
                Err(_) => continue,
            };
            let spec = *decoded.spec();
            let cap = decoded.capacity() as u64;
            if sample_buf
                .as_ref()
                .map(|b| b.capacity() < cap as usize)
                .unwrap_or(true)
            {
                sample_buf = Some(SampleBuffer::<i16>::new(cap, spec));
            }
            let buf = sample_buf.as_mut().unwrap();
            buf.copy_interleaved_ref(decoded);
            for &sample in buf.samples() {
                out_bytes.extend_from_slice(&sample.to_le_bytes());
                if out_bytes.len() >= CHUNK_BYTES {
                    let chunk = bytes::Bytes::copy_from_slice(&out_bytes);
                    out_bytes.clear();
                    if tx.blocking_send(Ok(chunk)).is_err() {
                        return;
                    }
                }
            }
        }

        if !out_bytes.is_empty() {
            let _ = tx.blocking_send(Ok(bytes::Bytes::from(out_bytes)));
        }
    });

    Ok((meta, rx))
}

/* ------------------------------------------------------------------ */
/* 7. Downloads (Tokio streaming + cancel + atomic rename + tagging)  */
/* ------------------------------------------------------------------ */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileDownloadRequest {
    pub id: String,
    pub url: String,
    pub dest_path: String,
    pub title: String,
    pub artist: String,
    pub album: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileDownloadResult {
    pub path: String,
    pub bytes: u64,
}

#[derive(Default)]
pub struct DownloadRegistry {
    cancels: Mutex<HashMap<String, watch::Sender<bool>>>,
}

impl DownloadRegistry {
    pub fn cancel(&self, id: &str) -> bool {
        if let Ok(mut map) = self.cancels.lock() {
            if let Some(tx) = map.remove(id) {
                let _ = tx.send(true);
                return true;
            }
        }
        false
    }

    fn register(&self, id: &str) -> watch::Receiver<bool> {
        let (tx, rx) = watch::channel(false);
        if let Ok(mut map) = self.cancels.lock() {
            map.insert(id.to_string(), tx);
        }
        rx
    }

    fn finish(&self, id: &str) {
        if let Ok(mut map) = self.cancels.lock() {
            map.remove(id);
        }
    }
}

const DOWNLOAD_PIECE_BYTES: u64 = 1024 * 1024;

/// The whole file's size, from `Content-Range: bytes 0-99/1234`.
fn content_range_size(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers.get(reqwest::header::CONTENT_RANGE)?.to_str().ok()?.rsplit('/').next()?.parse().ok()
}

pub async fn start_download_to_file(
    client: &reqwest::Client,
    registry: &DownloadRegistry,
    req: MobileDownloadRequest,
    part_dir: Option<&Path>,
) -> Result<MobileDownloadResult, String> {
    let dest = PathBuf::from(&req.dest_path);
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("create download dir failed: {e}"))?;
    }
    let part = match (part_dir, dest.file_name()) {
        (Some(dir), Some(name)) => dir.join(format!("{}.part", name.to_string_lossy())),
        _ => PathBuf::from(format!("{}.part", req.dest_path)),
    };
    let mut cancel_rx = registry.register(&req.id);

    let result = async {
        // YouTube slows a request for a whole song down to little more than playback speed: ask in pieces.
        let fetch_from = |start: u64| {
            client
                .get(&req.url)
                .header(reqwest::header::USER_AGENT, CHROME_UA)
                .header(
                    reqwest::header::RANGE,
                    format!("bytes={start}-{}", start + DOWNLOAD_PIECE_BYTES - 1),
                )
                .timeout(Duration::from_secs(60))
                .send()
        };
        let mut resp = fetch_from(0)
            .await
            .map_err(|e| format!("download request failed: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("download HTTP {}", resp.status()));
        }

        let mut file = tokio::fs::File::create(&part)
            .await
            .map_err(|e| format!("create .part failed: {e}"))?;
        let mut total = 0u64;
        let fetched: Result<(), String> = async {
            loop {
                // None: the server ignored the range and is sending all of it.
                let size = (resp.status() == reqwest::StatusCode::PARTIAL_CONTENT)
                    .then(|| content_range_size(resp.headers()))
                    .flatten();
                let before = total;
                let mut stream = resp.bytes_stream();
                loop {
                    tokio::select! {
                        _ = cancel_rx.changed() => {
                            if *cancel_rx.borrow() {
                                return Err("Download cancelled".to_string());
                            }
                        }
                        next = stream.next() => match next {
                            Some(chunk) => {
                                let chunk = chunk.map_err(|e| format!("stream read failed: {e}"))?;
                                file.write_all(&chunk).await.map_err(|e| format!("write failed: {e}"))?;
                                total += chunk.len() as u64;
                            }
                            None => break,
                        }
                    }
                }
                match size {
                    Some(size) if total < size => {
                        if total == before {
                            return Err("download stopped short".to_string());
                        }
                        resp = fetch_from(total)
                            .await
                            .map_err(|e| format!("download request failed: {e}"))?;
                        if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
                            return Err(format!("download HTTP {}", resp.status()));
                        }
                    }
                    _ => return Ok(()),
                }
            }
        }
        .await;
        if let Err(e) = fetched {
            drop(file);
            let _ = tokio::fs::remove_file(&part).await;
            return Err(e);
        }
        file.flush()
            .await
            .map_err(|e| format!("flush failed: {e}"))?;
        drop(file);

        // Best-effort metadata tagging via `lofty`.
        let tags = AudioTagWrite {
            title: req.title.clone(),
            artist: req.artist.clone(),
            album: req.album.clone(),
            cover: None,
        };
        let _ = write_audio_tags_lofty(&part, &tags);

        if tokio::fs::rename(&part, &dest).await.is_err() {
            tokio::fs::copy(&part, &dest)
                .await
                .map_err(|e| format!("rename failed: {e}"))?;
            let _ = tokio::fs::remove_file(&part).await;
        }
        Ok(MobileDownloadResult {
            path: req.dest_path.clone(),
            bytes: total,
        })
    }
    .await;

    registry.finish(&req.id);
    result
}

/* ------------------------------------------------------------------ */
/* 8. `MobileQueueCache` + Native InnerTube Refresh                   */
/* ------------------------------------------------------------------ */

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct InnerTubeAuthContext {
    pub visitor_data: Option<String>,
    pub po_token: Option<String>,
    pub gl: Option<String>,
    pub hl: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedTrackEntry {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub duration: f64,
}

#[derive(Debug, Clone)]
struct CachedStreamEntry {
    stream: ResolvedStream,
    expires_at_ms: u64,
}

pub fn stream_ttl_ms(url: &str, now: u64) -> u64 {
    let expire = url
        .split(|c| c == '?' || c == '&' || c == '/')
        .find_map(|part| part.strip_prefix("expire="))
        .and_then(|v| v.parse::<u64>().ok());
    let Some(exp_secs) = expire else {
        return 10 * 60_000;
    };
    let exp_ms = exp_secs.saturating_mul(1000);
    exp_ms
        .saturating_sub(now)
        .saturating_sub(5 * 60_000)
        .min(6 * 3_600_000)
}

fn audio_itag_rank(itag: u32) -> u64 {
    match itag {
        141 => 6,
        251 => 5,
        140 => 4,
        250 => 3,
        249 => 2,
        139 => 1,
        _ => 0,
    }
}

pub fn parse_innertube_player_response(
    json: &Value,
    max_kbps: Option<u32>,
    prefer_mp4: bool,
) -> Option<ResolvedStream> {
    let sd = json.get("streamingData")?;
    let mut candidates: Vec<&Value> = sd
        .get("adaptiveFormats")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|f| {
                    f.get("mimeType")
                        .and_then(|m| m.as_str())
                        .map(|m| m.starts_with("audio/"))
                        .unwrap_or(false)
                        && f.get("url").and_then(|u| u.as_str()).map(|u| !u.is_empty()).unwrap_or(false)
                })
                .collect()
        })
        .unwrap_or_default();

    if candidates.is_empty() {
        return None;
    }

    if prefer_mp4 {
        let mp4s: Vec<&Value> = candidates
            .iter()
            .copied()
            .filter(|f| {
                f.get("mimeType")
                    .and_then(|m| m.as_str())
                    .map(|m| m.contains("mp4"))
                    .unwrap_or(false)
            })
            .collect();
        if !mp4s.is_empty() {
            candidates = mp4s;
        }
    }

    if let Some(cap) = max_kbps.filter(|&k| k > 0) {
        let capped: Vec<&Value> = candidates
            .iter()
            .copied()
            .filter(|f| {
                let bps = f
                    .get("averageBitrate")
                    .or_else(|| f.get("bitrate"))
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0);
                (bps / 1000.0) <= (cap as f64) * 1.1
            })
            .collect();
        if !capped.is_empty() {
            candidates = capped;
        }
    }

    candidates.sort_by_key(|f| {
        let itag = f.get("itag").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let bitrate = f.get("bitrate").and_then(|v| v.as_u64()).unwrap_or(0);
        std::cmp::Reverse(audio_itag_rank(itag) * 1_000_000_000 + bitrate)
    });

    let picked = candidates.first()?;
    let url = picked.get("url")?.as_str()?.to_string();
    let mime = picked
        .get("mimeType")
        .and_then(|v| v.as_str())
        .unwrap_or("audio/mp4")
        .to_string();
    let lufs = picked
        .get("loudnessDb")
        .and_then(|v| v.as_f64())
        .map(|db| db - 14.0);
    let itag = picked.get("itag").and_then(|v| v.as_u64()).map(|v| v as u32);
    let clen = picked
        .get("contentLength")
        .and_then(|v| v.as_str().and_then(|s| s.parse::<u64>().ok()).or_else(|| v.as_u64()));

    Some(ResolvedStream {
        url,
        mime,
        lufs,
        itag,
        clen,
        user_agent: None,
    })
}

pub async fn refresh_stream_via_innertube(
    client: &reqwest::Client,
    player_url: &str,
    ctx: &InnerTubeAuthContext,
    video_id: &str,
    max_kbps: Option<u32>,
    prefer_mp4: bool,
) -> Result<ResolvedStream, String> {
    let hl = ctx.hl.clone().unwrap_or_else(|| "en".to_string());
    let gl = ctx.gl.clone().unwrap_or_else(|| "US".to_string());

    let clients: [(&str, &str, &str, serde_json::Value); 3] = [
        (
            "101",
            "0.1",
            CHROME_UA,
            serde_json::json!({
                "clientName": "VISIONOS",
                "clientVersion": "0.1",
                "deviceMake": "Apple",
                "deviceModel": "RealityDevice14,1",
                "osName": "visionOS",
                "osVersion": "1.3.21O771",
                "hl": hl,
                "gl": gl,
            }),
        ),
        (
            "28",
            "1.61.48",
            "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
            serde_json::json!({
                "clientName": "ANDROID_VR",
                "clientVersion": "1.61.48",
                "deviceMake": "Oculus",
                "deviceModel": "Quest 3",
                "osName": "Android",
                "osVersion": "12L",
                "androidSdkVersion": 32,
                "hl": hl,
                "gl": gl,
            }),
        ),
        (
            "5",
            "20.10.4",
            "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
            serde_json::json!({
                "clientName": "IOS",
                "clientVersion": "20.10.4",
                "deviceMake": "Apple",
                "deviceModel": "iPhone16,2",
                "osName": "iOS",
                "osVersion": "18.3.2.22D82",
                "hl": hl,
                "gl": gl,
            }),
        ),
    ];

    let mut last_err = "No playable audio format in InnerTube response".to_string();
    for (client_name_id, client_version, ua, mut client_obj) in clients {
        if let Some(vd) = ctx.visitor_data.as_deref().filter(|s| !s.is_empty()) {
            client_obj["visitorData"] = Value::String(vd.to_string());
        }
        let mut payload = serde_json::json!({
            "videoId": video_id,
            "context": { "client": client_obj },
            "contentCheckOk": true,
            "racyCheckOk": true,
        });
        if let Some(pot) = ctx.po_token.as_deref().filter(|s| !s.is_empty()) {
            payload["serviceIntegrityDimensions"] = serde_json::json!({ "poToken": pot });
        }

        let resp = match client
            .post(player_url)
            .header(reqwest::header::USER_AGENT, ua)
            .header(reqwest::header::ORIGIN, "https://www.youtube.com")
            .header("X-YouTube-Client-Name", client_name_id)
            .header("X-YouTube-Client-Version", client_version)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .timeout(Duration::from_secs(15))
            .json(&payload)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                last_err = format!("InnerTube refresh failed ({client_name_id}): {e}");
                continue;
            }
        };
        if !resp.status().is_success() {
            last_err = format!("InnerTube HTTP {} ({client_name_id})", resp.status());
            continue;
        }
        let json: Value = match resp.json().await {
            Ok(j) => j,
            Err(e) => {
                last_err = format!("InnerTube JSON parse failed ({client_name_id}): {e}");
                continue;
            }
        };
        if let Some(mut stream) = parse_innertube_player_response(&json, max_kbps, prefer_mp4) {
            stream.user_agent = Some(ua.to_string());
            return Ok(stream);
        }
        last_err = format!("No playable audio format for client {client_name_id}");
    }
    Err(last_err)
}

#[derive(Default)]
struct QueueCacheInner {
    window: Vec<QueuedTrackEntry>,
    streams: HashMap<String, CachedStreamEntry>,
    stream_order: VecDeque<String>,
    local_files: HashMap<String, String>,
    downloaded_files: HashMap<String, String>,
    approved_dirs: HashSet<PathBuf>,
    auth_ctx: InnerTubeAuthContext,
}

pub struct MobileQueueCache {
    inner: Mutex<QueueCacheInner>,
    player_endpoint: String,
    client: reqwest::Client,
}

impl Default for MobileQueueCache {
    fn default() -> Self {
        Self::new(DEFAULT_INNERTUBE_PLAYER_URL.to_string())
    }
}

impl MobileQueueCache {
    pub fn new(player_endpoint: String) -> Self {
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            inner: Mutex::new(QueueCacheInner::default()),
            player_endpoint,
            client,
        }
    }

    fn cache_key(video_id: &str, max_kbps: Option<u32>) -> String {
        format!("{video_id}|{}", max_kbps.unwrap_or(0))
    }

    pub fn set_auth_context(&self, ctx: InnerTubeAuthContext) {
        if let Ok(mut g) = self.inner.lock() {
            g.auth_ctx = ctx;
        }
    }

    pub fn auth_context(&self) -> InnerTubeAuthContext {
        self.inner
            .lock()
            .map(|g| g.auth_ctx.clone())
            .unwrap_or_default()
    }

    pub fn sync_queue(&self, tracks: Vec<QueuedTrackEntry>, current_index: usize) {
        let start = current_index.min(tracks.len());
        let rolling: Vec<QueuedTrackEntry> = tracks
            .into_iter()
            .skip(start)
            .take(MAX_QUEUE_WINDOW)
            .collect();
        if let Ok(mut g) = self.inner.lock() {
            g.window = rolling;
        }
    }

    pub fn queue_window(&self) -> Vec<QueuedTrackEntry> {
        self.inner
            .lock()
            .map(|g| g.window.clone())
            .unwrap_or_default()
    }

    pub fn put_stream(&self, video_id: &str, max_kbps: Option<u32>, stream: ResolvedStream) {
        let key = Self::cache_key(video_id, max_kbps);
        let now = now_ms();
        let expires_at_ms = now.saturating_add(stream_ttl_ms(&stream.url, now));
        if let Ok(mut g) = self.inner.lock() {
            if !g.streams.contains_key(&key) {
                g.stream_order.push_back(key.clone());
            }
            g.streams.insert(
                key,
                CachedStreamEntry {
                    stream,
                    expires_at_ms,
                },
            );
            while g.streams.len() > STREAM_CACHE_MAX {
                if let Some(oldest) = g.stream_order.pop_front() {
                    g.streams.remove(&oldest);
                } else {
                    break;
                }
            }
        }
    }

    pub fn get_stream(&self, video_id: &str, max_kbps: Option<u32>) -> Option<ResolvedStream> {
        let key = Self::cache_key(video_id, max_kbps);
        let now = now_ms();
        let mut g = self.inner.lock().ok()?;
        if let Some(entry) = g.streams.get(&key) {
            if now < entry.expires_at_ms {
                return Some(entry.stream.clone());
            }
            g.streams.remove(&key);
        }
        None
    }

    pub fn invalidate_stream(&self, video_id: &str) {
        let prefix = format!("{video_id}|");
        if let Ok(mut g) = self.inner.lock() {
            g.streams.retain(|k, _| !k.starts_with(&prefix));
        }
    }

    pub fn register_local_tracks(&self, entries: Vec<(String, String)>) {
        if let Ok(mut g) = self.inner.lock() {
            for (id, path) in entries {
                if !id.is_empty() && !path.is_empty() {
                    g.local_files.insert(id, path);
                }
            }
        }
    }

    pub fn lookup_local(&self, local_id: &str) -> Option<String> {
        self.inner
            .lock()
            .ok()
            .and_then(|g| g.local_files.get(local_id).cloned())
    }

    pub fn register_downloaded_files(&self, entries: Vec<(String, String)>) {
        if let Ok(mut g) = self.inner.lock() {
            for (id, path) in entries {
                if !id.is_empty() && !path.is_empty() {
                    g.downloaded_files.insert(id, path);
                }
            }
        }
    }

    pub fn lookup_downloaded(&self, track_id: &str) -> Option<String> {
        let candidate = self
            .inner
            .lock()
            .ok()
            .and_then(|g| g.downloaded_files.get(track_id).cloned())?;
        if Path::new(&candidate).is_file() {
            Some(candidate)
        } else {
            None
        }
    }

    pub fn approve_dir(&self, dir: PathBuf) {
        if let Ok(mut g) = self.inner.lock() {
            g.approved_dirs.insert(dir);
        }
    }

    pub fn is_approved_path(&self, candidate: &Path) -> bool {
        let Ok(g) = self.inner.lock() else {
            return false;
        };
        g.approved_dirs
            .iter()
            .any(|root| candidate == root || candidate.starts_with(root))
    }

    pub fn player_endpoint(&self) -> &str {
        &self.player_endpoint
    }

    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }
}

/// `StreamBackend` implementation for iOS / iPadOS (and Windows unit tests).
pub struct IosStreamBackend {
    pub cache: Arc<MobileQueueCache>,
    pub prefer_mp4: bool,
}

impl StreamBackend for IosStreamBackend {
    fn resolve_stream(
        &self,
        video_id: String,
        refresh: bool,
        max_kbps: Option<u32>,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedStream, String>> + Send>> {
        let cache = Arc::clone(&self.cache);
        let prefer_mp4 = self.prefer_mp4;
        Box::pin(async move {
            if !refresh {
                if let Some(hit) = cache.get_stream(&video_id, max_kbps) {
                    return Ok(hit);
                }
            }
            let ctx = cache.auth_context();
            let fresh = refresh_stream_via_innertube(
                cache.client(),
                cache.player_endpoint(),
                &ctx,
                &video_id,
                max_kbps,
                prefer_mp4,
            )
            .await?;
            cache.put_stream(&video_id, max_kbps, fresh.clone());
            Ok(fresh)
        })
    }

    fn lookup_local(&self, local_id: String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> {
        let hit = self.cache.lookup_local(&local_id);
        Box::pin(async move { hit })
    }

    fn lookup_downloaded(&self, track_id: String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> {
        let hit = self.cache.lookup_downloaded(&track_id);
        Box::pin(async move { hit })
    }
}

/* ------------------------------------------------------------------ */
/* Shared App State for mobile_bridge                                 */
/* ------------------------------------------------------------------ */

pub struct MobileBridgeState {
    pub queue_cache: Arc<MobileQueueCache>,
    pub downloads: Arc<DownloadRegistry>,
    pub http_client: reqwest::Client,
    master_key: Mutex<Vec<u8>>,
}

impl Default for MobileBridgeState {
    fn default() -> Self {
        let http_client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            queue_cache: Arc::new(MobileQueueCache::default()),
            downloads: Arc::new(DownloadRegistry::default()),
            http_client,
            master_key: Mutex::new(Vec::new()),
        }
    }
}

impl MobileBridgeState {
    pub fn ensure_master_key_hex(&self, data_dir: &Path) -> String {
        let mut guard = self.master_key.lock().unwrap();
        if guard.len() == 32 {
            return hex::encode(&*guard);
        }
        // Cross-platform fallback file (iOS Keychain integration lands in Milestone 4 plugin `bytune-files`).
        let key_path = data_dir.join(".mobile-master.key");
        if let Ok(bytes) = fs::read(&key_path) {
            if bytes.len() == 32 {
                *guard = bytes.clone();
                return hex::encode(bytes);
            }
        }
        let mut key = vec![0u8; 32];
        let _ = getrandom::getrandom(&mut key);
        let _ = fs::create_dir_all(data_dir);
        let _ = fs::write(&key_path, &key);
        *guard = key.clone();
        hex::encode(key)
    }

    pub fn master_key(&self, data_dir: &Path) -> Vec<u8> {
        let _ = self.ensure_master_key_hex(data_dir);
        self.master_key.lock().unwrap().clone()
    }
}

pub(crate) fn app_user_data_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .data_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("ByTune")
}

fn app_store_dir(app: &AppHandle) -> PathBuf {
    app_user_data_dir(app).join("data")
}

/* ------------------------------------------------------------------ */
/* Tauri Commands (registered unconditionally on desktop & mobile)    */
/* ------------------------------------------------------------------ */

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileRuntimeInitResponse {
    pub paths: serde_json::Value,
    pub locale: String,
    pub country_code: String,
    pub version: String,
    pub is_packaged: bool,
    pub master_key_hex: String,
}

#[tauri::command]
pub fn mobile_runtime_init(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<MobileRuntimeInitResponse, String> {
    let user_data = app_user_data_dir(&app);
    let data_dir = user_data.join("data");
    let downloads = app
        .path()
        .download_dir()
        .unwrap_or_else(|_| user_data.join("downloads"));
    let music = app
        .path()
        .audio_dir()
        .unwrap_or_else(|_| user_data.join("music"));
    let _ = fs::create_dir_all(&data_dir);
    let _ = fs::create_dir_all(&downloads);
    let master_key_hex = state.mobile.ensure_master_key_hex(&data_dir);
    Ok(MobileRuntimeInitResponse {
        paths: serde_json::json!({
            "userData": user_data.to_string_lossy(),
            "appData": app.path().data_dir().unwrap_or_else(|_| user_data.clone()).to_string_lossy(),
            "downloads": downloads.to_string_lossy(),
            "music": music.to_string_lossy(),
            "appPath": "",
        }),
        locale: "en-US".to_string(),
        country_code: String::new(),
        version: app.package_info().version.to_string(),
        is_packaged: !cfg!(debug_assertions),
        master_key_hex,
    })
}

#[tauri::command]
pub async fn mobile_net_fetch(
    state: State<'_, AppState>,
    req: NetFetchRequest,
) -> Result<NetFetchResponse, String> {
    execute_net_fetch(&state.mobile.http_client, req).await
}

#[tauri::command]
pub fn mobile_store_snapshot(
    app: AppHandle,
) -> Result<HashMap<String, String>, String> {
    Ok(store_snapshot(&app_store_dir(&app)))
}

#[tauri::command]
pub fn mobile_store_read(app: AppHandle, name: String) -> Result<Option<String>, String> {
    Ok(store_read_raw(&app_store_dir(&app), &name))
}

#[tauri::command]
pub fn mobile_store_write_atomic(
    app: AppHandle,
    name: String,
    json: String,
) -> Result<(), String> {
    store_write_atomic_raw(&app_store_dir(&app), &name, &json)
}

#[tauri::command]
pub fn mobile_store_delete(app: AppHandle, name: String) -> Result<(), String> {
    store_delete(&app_store_dir(&app), &name)
}

#[tauri::command]
pub fn mobile_store_reset(app: AppHandle) -> Result<(), String> {
    store_reset(&app_store_dir(&app))
}

#[tauri::command]
pub fn mobile_crypto_seal(
    app: AppHandle,
    state: State<'_, AppState>,
    plaintext: String,
) -> Result<String, String> {
    let key = state.mobile.master_key(&app_store_dir(&app));
    let sealed = crypto_seal(&key, &plaintext)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(sealed))
}

#[tauri::command]
pub fn mobile_crypto_open(
    app: AppHandle,
    state: State<'_, AppState>,
    payload_base64: String,
) -> Result<String, String> {
    let key = state.mobile.master_key(&app_store_dir(&app));
    let raw = base64::engine::general_purpose::STANDARD
        .decode(payload_base64.as_bytes())
        .map_err(|_| "Invalid base64 ciphertext".to_string())?;
    crypto_open(&key, &raw)
}

#[tauri::command]
pub fn mobile_gzip_compress(data_base64: String) -> Result<String, String> {
    let raw = base64::engine::general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|_| "Invalid base64 input".to_string())?;
    let gz = gzip_compress(&raw)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(gz))
}

#[tauri::command]
pub fn mobile_gzip_decompress(
    data_base64: String,
    max_output_len: Option<usize>,
) -> Result<String, String> {
    let raw = base64::engine::general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|_| "Invalid base64 gzip".to_string())?;
    let limit = max_output_len.unwrap_or(16 * 1024 * 1024);
    let plain = gzip_decompress(&raw, limit)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(plain))
}

#[tauri::command]
pub async fn mobile_local_scan_tags(
    app: AppHandle,
    paths: Vec<String>,
    filter_non_music: Option<bool>,
) -> Result<Vec<ScannedLocalTrack>, String> {
    let art_dir = app_user_data_dir(&app).join("local-art");
    let roots: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    let filter = filter_non_music.unwrap_or(true);
    tokio::task::spawn_blocking(move || scan_paths_recursive(&roots, &art_dir, filter))
        .await
        .map_err(|e| format!("scan task failed: {e}"))
}

#[tauri::command]
pub fn mobile_local_art_bytes(app: AppHandle, thumb: String) -> Result<Option<String>, String> {
    let Some((fname, _mime)) = crate::files::parse_localart_filename(&thumb) else {
        return Ok(None);
    };
    let full = app_user_data_dir(&app).join("local-art").join(fname);
    match fs::read(full) {
        Ok(bytes) => Ok(Some(base64::engine::general_purpose::STANDARD.encode(bytes))),
        Err(_) => Ok(None),
    }
}

#[derive(Debug, Deserialize)]
pub struct TrackPathEntry {
    pub id: String,
    pub path: String,
}

#[tauri::command]
pub fn mobile_local_register(state: State<'_, AppState>, tracks: Vec<TrackPathEntry>) {
    let pairs = tracks.into_iter().map(|t| (t.id, t.path)).collect();
    state.mobile.queue_cache.register_local_tracks(pairs);
}

#[tauri::command]
pub fn mobile_downloads_register(state: State<'_, AppState>, files: Vec<TrackPathEntry>) {
    let pairs = files.into_iter().map(|t| (t.id, t.path)).collect();
    state.mobile.queue_cache.register_downloaded_files(pairs);
}

#[tauri::command]
pub async fn mobile_download_start(
    #[cfg_attr(not(target_os = "android"), allow(unused_variables))] app: AppHandle,
    state: State<'_, AppState>,
    req: MobileDownloadRequest,
) -> Result<MobileDownloadResult, String> {
    // Android's shared Music folder takes finished audio files, not a `.part`.
    #[cfg(target_os = "android")]
    let part_dir = app.path().app_cache_dir().ok();
    #[cfg(not(target_os = "android"))]
    let part_dir: Option<PathBuf> = None;
    let res = start_download_to_file(
        &state.mobile.http_client,
        &state.mobile.downloads,
        req.clone(),
        part_dir.as_deref(),
    )
    .await?;
    state
        .mobile
        .queue_cache
        .register_downloaded_files(vec![(req.id, res.path.clone())]);
    Ok(res)
}

#[tauri::command]
pub fn mobile_download_cancel(state: State<'_, AppState>, id: String) -> bool {
    state.mobile.downloads.cancel(&id)
}

#[tauri::command]
pub fn mobile_queue_sync(
    state: State<'_, AppState>,
    tracks: Vec<QueuedTrackEntry>,
    current_index: usize,
) {
    state.mobile.queue_cache.sync_queue(tracks, current_index);
}

#[tauri::command]
pub fn mobile_queue_get_window(state: State<'_, AppState>) -> Vec<QueuedTrackEntry> {
    state.mobile.queue_cache.queue_window()
}

#[tauri::command]
pub fn mobile_stream_cache_put(
    state: State<'_, AppState>,
    video_id: String,
    max_kbps: Option<u32>,
    stream: ResolvedStream,
) {
    state.mobile.queue_cache.put_stream(&video_id, max_kbps, stream);
}

#[tauri::command]
pub fn mobile_innertube_set_context(state: State<'_, AppState>, ctx: InnerTubeAuthContext) {
    state.mobile.queue_cache.set_auth_context(ctx);
}

/* ------------------------------------------------------------------ */
/* Unit & integration tests (ALL runnable on Windows via cargo test!) */
/* ------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;
    use std::convert::Infallible;
    use http_body_util::Full;
    use hyper::body::Bytes;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper::{Request, Response, StatusCode};
    use hyper_util::rt::TokioIo;
    use tokio::net::TcpListener;

    use crate::stream_proxy::StreamProxy;

    fn unique_tmp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "bytune-mobile-test-{tag}-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_tiny_wav(path: &Path, sample_rate: u32, samples: &[i16]) {
        let data_bytes = (samples.len() * 2) as u32;
        let riff_size = 36 + data_bytes;
        let mut buf = Vec::with_capacity((44 + data_bytes) as usize);
        buf.extend_from_slice(b"RIFF");
        buf.extend_from_slice(&riff_size.to_le_bytes());
        buf.extend_from_slice(b"WAVE");
        buf.extend_from_slice(b"fmt ");
        buf.extend_from_slice(&16u32.to_le_bytes());
        buf.extend_from_slice(&1u16.to_le_bytes()); // PCM
        buf.extend_from_slice(&1u16.to_le_bytes()); // mono
        buf.extend_from_slice(&sample_rate.to_le_bytes());
        buf.extend_from_slice(&(sample_rate * 2).to_le_bytes());
        buf.extend_from_slice(&2u16.to_le_bytes());
        buf.extend_from_slice(&16u16.to_le_bytes());
        buf.extend_from_slice(b"data");
        buf.extend_from_slice(&data_bytes.to_le_bytes());
        for s in samples {
            buf.extend_from_slice(&s.to_le_bytes());
        }
        fs::write(path, buf).unwrap();
    }

    async fn spawn_http_mock(
        handler: impl Fn(Request<hyper::body::Incoming>) -> Response<Full<Bytes>>
            + Send
            + Sync
            + 'static,
    ) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handler = Arc::new(handler);
        tokio::spawn(async move {
            loop {
                let (stream, _) = match listener.accept().await {
                    Ok(c) => c,
                    Err(_) => break,
                };
                let io = TokioIo::new(stream);
                let h = Arc::clone(&handler);
                tokio::spawn(async move {
                    let svc = service_fn(move |req| {
                        let h = Arc::clone(&h);
                        async move { Ok::<_, Infallible>(h(req)) }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });
        port
    }

    #[test]
    fn crypto_seal_and_open_matches_wire_format_and_rejects_tamper() {
        let key = [0x42u8; 32];
        let iv = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c];
        let sealed = crypto_seal_with_iv(&key, "hello-bytune-ios", &iv).unwrap();
        assert_eq!(sealed[0], 1);
        assert_eq!(&sealed[1..13], &iv);
        assert_eq!(sealed.len(), 1 + 12 + 16 + "hello-bytune-ios".len());
        assert_eq!(crypto_open(&key, &sealed).unwrap(), "hello-bytune-ios");

        let mut tampered = sealed.clone();
        tampered[29] ^= 0xFF;
        assert!(crypto_open(&key, &tampered).is_err());

        let mut wrong_tag = sealed.clone();
        wrong_tag[13] ^= 0x01;
        assert!(crypto_open(&key, &wrong_tag).is_err());
    }

    #[test]
    fn gzip_roundtrip_and_bomb_limit() {
        let input = "ByTune cloud sync payload ".repeat(200);
        let compressed = gzip_compress(input.as_bytes()).unwrap();
        assert!(compressed.len() < input.len());
        let restored = gzip_decompress(&compressed, input.len() + 64).unwrap();
        assert_eq!(restored, input.as_bytes());
        assert!(gzip_decompress(&compressed, 100).is_err());
    }

    #[test]
    fn mobile_store_atomic_write_backup_self_heal_and_reset() {
        let dir = unique_tmp_dir("store");
        store_write_atomic_raw(&dir, "google-auth", r#"{"sealed":"v1"}"#).unwrap();
        store_write_atomic_raw(&dir, "google-auth", r#"{"sealed":"v2"}"#).unwrap();
        assert_eq!(store_read_raw(&dir, "google-auth").as_deref(), Some(r#"{"sealed":"v2"}"#));

        // Corrupt primary; read should self-heal from `.bak`.
        fs::write(dir.join("google-auth.json"), "{corrupted").unwrap();
        assert_eq!(store_read_raw(&dir, "google-auth").as_deref(), Some(r#"{"sealed":"v1"}"#));

        // Writing null removes backup so sign-out sticks.
        store_write_atomic_raw(&dir, "google-auth", "null").unwrap();
        assert!(!dir.join("google-auth.json.bak").exists());

        store_write_atomic_raw(&dir, "library", r#"{"state":{}}"#).unwrap();
        let snap = store_snapshot(&dir);
        assert!(snap.contains_key("library.json"));

        store_reset(&dir).unwrap();
        assert!(store_snapshot(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn net_fetch_executes_http_and_blocks_bad_schemes() {
        let port = spawn_http_mock(|req| {
            assert_eq!(req.uri().path(), "/ping");
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "application/json")
                .body(Full::new(Bytes::from_static(br#"{"ok":true}"#)))
                .unwrap()
        })
        .await;

        let client = reqwest::Client::new();
        let res = execute_net_fetch(
            &client,
            NetFetchRequest {
                url: format!("http://127.0.0.1:{port}/ping"),
                method: "GET".to_string(),
                headers: HashMap::new(),
                body_base64: None,
                timeout_ms: Some(5000),
                redirect: None,
                first_chunk: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(res.status, 200);
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(res.body_base64.as_bytes())
            .unwrap();
        assert_eq!(decoded, br#"{"ok":true}"#);

        let err = execute_net_fetch(
            &client,
            NetFetchRequest {
                url: "file:///etc/passwd".to_string(),
                method: "GET".to_string(),
                headers: HashMap::new(),
                body_base64: None,
                timeout_ms: None,
                redirect: None,
                first_chunk: false,
            },
        )
        .await;
        assert!(err.is_err());
    }

    #[tokio::test]
    async fn download_joins_the_pieces_of_a_song() {
        let song: Vec<u8> = (0..DOWNLOAD_PIECE_BYTES * 5 / 2).map(|i| (i % 251) as u8).collect();
        let served = song.clone();
        let port = spawn_http_mock(move |req| {
            let range = req.headers()["range"].to_str().unwrap().trim_start_matches("bytes=").to_string();
            let (from, to) = range.split_once('-').unwrap();
            let from: usize = from.parse().unwrap();
            let to = (to.parse::<usize>().unwrap() + 1).min(served.len());
            Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header("content-range", format!("bytes {from}-{}/{}", to - 1, served.len()))
                .body(Full::new(Bytes::copy_from_slice(&served[from..to])))
                .unwrap()
        })
        .await;
        let dir = std::env::temp_dir().join(format!("bytune-pieces-{port}"));
        let dest = dir.join("song.bin");
        let res = start_download_to_file(
            &reqwest::Client::new(),
            &DownloadRegistry::default(),
            serde_json::from_value(serde_json::json!({
                "id": "x", "url": format!("http://127.0.0.1:{port}/"), "destPath": dest, "title": "t", "artist": "a"
            }))
            .unwrap(),
            None,
        )
        .await
        .unwrap();
        assert_eq!(res.bytes, song.len() as u64);
        assert!(fs::read(&dest).unwrap() == song);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn net_fetch_first_chunk_leaves_the_rest_of_the_song() {
        const SONG: usize = 8 * 1024 * 1024;
        let port = spawn_http_mock(|_| Response::new(Full::new(Bytes::from(vec![7u8; SONG])))).await;
        let res = execute_net_fetch(
            &reqwest::Client::new(),
            NetFetchRequest {
                url: format!("http://127.0.0.1:{port}/song"),
                method: "GET".to_string(),
                headers: HashMap::new(),
                body_base64: None,
                timeout_ms: Some(5000),
                redirect: None,
                first_chunk: true,
            },
        )
        .await
        .unwrap();
        assert!(!res.body_base64.is_empty() && res.body_base64.len() < SONG / 2);
    }

    #[test]
    fn innertube_player_parser_prefers_mp4_respects_kbps_and_extracts_lufs() {
        let payload = serde_json::json!({
            "streamingData": {
                "adaptiveFormats": [
                    {
                        "itag": 251,
                        "mimeType": "audio/webm; codecs=\"opus\"",
                        "bitrate": 160000,
                        "averageBitrate": 150000,
                        "contentLength": "2000000",
                        "loudnessDb": 1.2,
                        "url": "https://example.invalid/opus251"
                    },
                    {
                        "itag": 140,
                        "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"",
                        "bitrate": 130000,
                        "averageBitrate": 128000,
                        "contentLength": "1800000",
                        "loudnessDb": -0.5,
                        "url": "https://example.invalid/aac140"
                    },
                    {
                        "itag": 139,
                        "mimeType": "audio/mp4; codecs=\"mp4a.40.5\"",
                        "bitrate": 49000,
                        "averageBitrate": 48000,
                        "contentLength": "700000",
                        "loudnessDb": -0.5,
                        "url": "https://example.invalid/aac139"
                    }
                ]
            }
        });

        let mp4 = parse_innertube_player_response(&payload, None, true).unwrap();
        assert_eq!(mp4.itag, Some(140));
        assert_eq!(mp4.clen, Some(1_800_000));
        assert!((mp4.lufs.unwrap() - (-14.5)).abs() < 1e-6);

        let low = parse_innertube_player_response(&payload, Some(64), true).unwrap();
        assert_eq!(low.itag, Some(139));

        let opus = parse_innertube_player_response(&payload, None, false).unwrap();
        assert_eq!(opus.itag, Some(251));
    }

    #[tokio::test]
    async fn mobile_queue_cache_and_ios_stream_backend_serve_proxy() {
        let dir = unique_tmp_dir("queue");
        let local_wav = dir.join("local.wav");
        write_tiny_wav(&local_wav, 44100, &[0, 1000, -1000, 500]);

        let audio_port = spawn_http_mock(|req| match req.uri().path() {
            "/stale" => Response::builder()
                .status(StatusCode::FORBIDDEN)
                .body(Full::new(Bytes::new()))
                .unwrap(),
            "/fresh" => Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header("content-type", "audio/mp4")
                .header("accept-ranges", "bytes")
                .body(Full::new(Bytes::from_static(b"MP4AUDIO")))
                .unwrap(),
            _ => Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(Full::new(Bytes::new()))
                .unwrap(),
        })
        .await;

        let yt_port = spawn_http_mock(move |_req| {
            let body = serde_json::json!({
                "streamingData": {
                    "adaptiveFormats": [{
                        "itag": 140,
                        "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"",
                        "bitrate": 128000,
                        "contentLength": "8",
                        "loudnessDb": 0.5,
                        "url": format!("http://127.0.0.1:{audio_port}/fresh")
                    }]
                }
            })
            .to_string();
            Response::builder()
                .status(StatusCode::OK)
                .header("content-type", "application/json")
                .body(Full::new(Bytes::from(body)))
                .unwrap()
        })
        .await;

        let cache = Arc::new(MobileQueueCache::new(format!("http://127.0.0.1:{yt_port}/player")));
        let tracks: Vec<QueuedTrackEntry> = (0..10)
            .map(|i| QueuedTrackEntry {
                id: format!("trk{i:08}"),
                title: format!("Track {i}"),
                artist: "Artist".to_string(),
                duration: 180.0,
            })
            .collect();
        cache.sync_queue(tracks, 2);
        assert_eq!(cache.queue_window().len(), 6);
        assert_eq!(cache.queue_window()[0].id, "trk00000002");

        cache.put_stream(
            "abc12345678",
            None,
            ResolvedStream {
                url: format!("http://127.0.0.1:{audio_port}/stale"),
                mime: "audio/mp4".to_string(),
                lufs: Some(-13.5),
                itag: Some(140),
                clen: Some(8),
                user_agent: None,
            },
        );
        cache.register_local_tracks(vec![(
            "local:wav1".to_string(),
            local_wav.to_string_lossy().into_owned(),
        )]);

        let backend = Arc::new(IosStreamBackend {
            cache: Arc::clone(&cache),
            prefer_mp4: true,
        });
        let proxy = StreamProxy::start(backend).await.unwrap();
        let client = reqwest::Client::new();

        // Stale cached URL returns 403 -> backend self-heals via mock InnerTube player endpoint.
        let r = client
            .get(proxy.proxy_url_for("abc12345678", false, None))
            .header("Range", "bytes=0-7")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 206);
        assert_eq!(r.bytes().await.unwrap().as_ref(), b"MP4AUDIO");

        // Meta endpoint reads refreshed LUFS.
        let meta: Value = client
            .get(format!("http://127.0.0.1:{}/?id=abc12345678&meta=1", proxy.port()))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(meta["lufs"], serde_json::json!(-13.5));

        // Local WAV streams via 206.
        let lr = client
            .get(proxy.proxy_url_for_local("local:wav1"))
            .header("Range", "bytes=0-11")
            .send()
            .await
            .unwrap();
        assert_eq!(lr.status(), 206);
        let expected_hdr = [b'R', b'I', b'F', b'F', 44u8, 0, 0, 0, b'W', b'A', b'V', b'E'];
        assert_eq!(lr.bytes().await.unwrap().as_ref(), &expected_hdr);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn symphonia_decodes_pcm_wav_samples() {
        let dir = unique_tmp_dir("symphonia");
        let wav = dir.join("tone.wav");
        let samples: Vec<i16> = (0..256)
            .map(|i| ((i as f32 * 0.25).sin() * 16000.0) as i16)
            .collect();
        write_tiny_wav(&wav, 44100, &samples);

        let decoded = probe_and_decode_pcm_frames(&wav, 128).unwrap();
        assert_eq!(decoded.sample_rate, 44100);
        assert_eq!(decoded.channels, 1);
        assert_eq!(decoded.samples.len(), 128);
        assert!(decoded.samples.iter().any(|&v| v.abs() > 0.1));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lofty_reads_and_writes_tags_on_wav_and_extracts_cover() {
        let dir = unique_tmp_dir("lofty");
        let art_dir = dir.join("art");
        let wav = dir.join("Artist Name - Song Title.wav");
        let samples = vec![0i16; 1024];
        write_tiny_wav(&wav, 44100, &samples);

        let png_bytes = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x00];
        write_audio_tags_lofty(
            &wav,
            &AudioTagWrite {
                title: "Tagged Title".to_string(),
                artist: "Tagged Artist".to_string(),
                album: Some("Tagged Album".to_string()),
                cover: Some((png_bytes, "image/png".to_string())),
            },
        )
        .unwrap();

        let scanned = scan_audio_file(&wav, &art_dir).unwrap();
        assert_eq!(scanned.title, "Tagged Title");
        assert_eq!(scanned.artist, "Tagged Artist");
        assert_eq!(scanned.album, "Tagged Album");
        assert!(scanned.art.as_deref().unwrap_or("").starts_with("localart://"));
        assert!(scanned.art.as_deref().unwrap_or("").ends_with(".png"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn download_streams_to_part_and_renames_atomically() {
        let dir = unique_tmp_dir("download");
        let port = spawn_http_mock(|_req| {
            Response::builder()
                .status(StatusCode::OK)
                .body(Full::new(Bytes::from_static(b"RIFF\x24\0\0\0WAVE")))
                .unwrap()
        })
        .await;

        let client = reqwest::Client::new();
        let registry = DownloadRegistry::default();
        let dest = dir.join("song.m4a");
        let res = start_download_to_file(
            &client,
            &registry,
            MobileDownloadRequest {
                id: "dl1".to_string(),
                url: format!("http://127.0.0.1:{port}/audio"),
                dest_path: dest.to_string_lossy().into_owned(),
                title: "Song".to_string(),
                artist: "Artist".to_string(),
                album: None,
            },
            None,
        )
        .await
        .unwrap();
        assert_eq!(res.bytes, 12);
        assert!(dest.exists());
        assert!(!dir.join("song.m4a.part").exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn net_fetch_decompresses_gzip_strips_encoding_headers_and_handles_manual_redirect() {
        let port = spawn_http_mock(|req| {
            if req.uri().path() == "/gzip" {
                let plain = br#"{"ok":true,"compressed":true}"#;
                let gz = gzip_compress(plain).unwrap();
                return Response::builder()
                    .status(StatusCode::OK)
                    .header("Content-Type", "application/json")
                    .header("Content-Encoding", "gzip")
                    .header("Content-Length", gz.len().to_string())
                    .body(Full::new(Bytes::from(gz)))
                    .unwrap();
            }
            if req.uri().path() == "/redir" {
                return Response::builder()
                    .status(StatusCode::FOUND)
                    .header("Location", "/gzip")
                    .body(Full::new(Bytes::new()))
                    .unwrap();
            }
            Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(Full::new(Bytes::new()))
                .unwrap()
        })
        .await;

        let client = reqwest::Client::new();
        let mut req_headers = HashMap::new();
        req_headers.insert("Accept-Encoding".to_string(), "identity".to_string());
        let resp = execute_net_fetch(
            &client,
            NetFetchRequest {
                url: format!("http://127.0.0.1:{port}/gzip"),
                method: "GET".to_string(),
                headers: req_headers,
                body_base64: None,
                timeout_ms: None,
                redirect: None,
                first_chunk: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(resp.status, 200);
        assert!(!resp.headers.contains_key("content-encoding"));
        assert!(!resp.headers.contains_key("content-length"));
        assert!(!resp.headers.contains_key("transfer-encoding"));
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(resp.body_base64.as_bytes())
            .unwrap();
        assert_eq!(decoded, br#"{"ok":true,"compressed":true}"#);

        let redir = execute_net_fetch(
            &client,
            NetFetchRequest {
                url: format!("http://127.0.0.1:{port}/redir"),
                method: "GET".to_string(),
                headers: HashMap::new(),
                body_base64: None,
                timeout_ms: None,
                redirect: Some("manual".to_string()),
                first_chunk: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(redir.status, 302);
        assert_eq!(redir.headers.get("location").map(String::as_str), Some("/gzip"));
    }
}
