//! Filesystem helpers, `localart://` protocol, dialogs, playlist/Replay export,
//! clipboard PNG copy, and OS audio-file opening ("Open with" / drag-and-drop).

#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::borrow::Cow;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::time::Duration;

use base64::Engine as _;
use serde::Serialize;
use serde_json::Value;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri::Emitter;
use tauri::{AppHandle, Manager, State, Window};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::AppState;

const PLAYLIST_FILE_MAX: usize = 5 * 1024 * 1024;
const REPLAY_IMAGE_MAX: usize = 20 * 1024 * 1024;

const KNOWN_AUDIO_EXTS: &[&str] = &[
    "mp3", "m4a", "aac", "flac", "ogg", "oga", "opus", "wav", "webm", "wma", "aiff", "aif", "aifc",
];

pub struct FilesState {
    pending_paths: Mutex<Vec<String>>,
    timer_armed: Mutex<bool>,
    opened_batches: Mutex<Vec<Value>>,
}

impl Default for FilesState {
    fn default() -> Self {
        Self {
            pending_paths: Mutex::new(Vec::new()),
            timer_armed: Mutex::new(false),
            opened_batches: Mutex::new(Vec::new()),
        }
    }
}

/// Pure separator-safe prefix check (matches `isApprovedPath` in `electron/main.ts`):
/// `...\ByTune` approves `...\ByTune` and `...\ByTune\sub`, never `...\ByTuneX`.
pub fn is_approved_path_under(candidate: &Path, approved_roots: &[PathBuf]) -> bool {
    for root in approved_roots {
        if candidate == root || candidate.starts_with(root) {
            return true;
        }
    }
    false
}

/// Validates a `localart://` filename: strict `^[a-f0-9]{16}\.(jpg|png)$`.
pub fn parse_localart_filename(uri: &str) -> Option<(String, &'static str)> {
    let parsed = url::Url::parse(uri).ok()?;
    let host = parsed.host_str().unwrap_or("");
    let path = parsed.path().trim_matches('/');
    // On macOS/Linux: `localart://<hash>.jpg` -> host is `<hash>.jpg`, path is ``.
    // On Windows WebView2: `http://localart.localhost/<hash>.jpg` -> host is `localart.localhost`, path is `<hash>.jpg`.
    let raw = if host.eq_ignore_ascii_case("localart.localhost") {
        path.to_string()
    } else if path.is_empty() {
        host.to_string()
    } else {
        format!("{host}/{path}")
    };
    let name = raw.trim_matches('/');
    let (stem, ext) = name.split_once('.')?;
    if stem.len() != 16 || !stem.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    let mime = match ext {
        "jpg" => "image/jpeg",
        "png" => "image/png",
        _ => return None,
    };
    Some((name.to_string(), mime))
}

/// Validates raw PNG bytes (8-byte PNG signature + 20 MB cap).
pub fn validate_png_bytes(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() < 8 || bytes.len() > REPLAY_IMAGE_MAX {
        return Err("Invalid image".to_string());
    }
    const PNG_SIG: [u8; 8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
    if bytes[..8] != PNG_SIG {
        return Err("Not a PNG image".to_string());
    }
    Ok(())
}

/// Extracts known audio file paths from OS launch arguments (ignoring switches and `bytune://`).
pub fn audio_files_in(args: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in args {
        if raw.is_empty() || raw.starts_with('-') || raw.to_ascii_lowercase().starts_with("bytune://") {
            continue;
        }
        let path_str = if raw.to_ascii_lowercase().starts_with("file://") {
            match url::Url::parse(raw).ok().and_then(|u| u.to_file_path().ok()) {
                Some(p) => p.to_string_lossy().into_owned(),
                None => continue,
            }
        } else {
            raw.clone()
        };
        let ext = Path::new(&path_str)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if KNOWN_AUDIO_EXTS.contains(&ext.as_str()) {
            out.push(path_str);
        }
    }
    out
}

/// Serves `localart://<hash>.<ext>` (and `http://localart.localhost/<hash>.<ext>` on Windows WebView2)
/// directly from `<userData>/local-art/<hash>.<ext>`.
pub fn handle_localart_request(
    app: &AppHandle,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    let uri = request.uri().to_string();
    let Some((filename, mime)) = parse_localart_filename(&uri) else {
        return tauri::http::Response::builder()
            .status(404)
            .body(b"not found".to_vec())
            .unwrap();
    };
    let art_dir = app
        .path()
        .data_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("ByTune")
        .join("local-art");
    let full = art_dir.join(&filename);
    match std::fs::read(&full) {
        Ok(bytes) => tauri::http::Response::builder()
            .status(200)
            .header("Content-Type", mime)
            .header("Cache-Control", "public, max-age=31536000, immutable")
            .body(bytes)
            .unwrap(),
        Err(_) => tauri::http::Response::builder()
            .status(404)
            .body(b"not found".to_vec())
            .unwrap(),
    }
}

/// Queues audio file paths for 300ms debounced opening via sidecar `files:open`.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn queue_open_files(app: &AppHandle, paths: Vec<String>) {
    if paths.is_empty() {
        return;
    }
    let state = app.state::<AppState>();
    {
        let mut pending = state.files.pending_paths.lock().unwrap();
        pending.extend(paths.into_iter().take(100));
    }
    let should_spawn = {
        let mut armed = state.files.timer_armed.lock().unwrap();
        if *armed {
            false
        } else {
            *armed = true;
            true
        }
    };
    if !should_spawn {
        return;
    }

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        let batch = {
            let st = handle.state::<AppState>();
            let mut armed = st.files.timer_armed.lock().unwrap();
            *armed = false;
            let mut pending = st.files.pending_paths.lock().unwrap();
            std::mem::take(&mut *pending)
        };
        if batch.is_empty() {
            return;
        }
        let st = handle.state::<AppState>();
        let param = Value::Array(batch.into_iter().map(Value::String).collect());
        match st.sidecar.call("files:open", vec![param]).await {
            Ok(opened) => {
                let has_tracks = opened
                    .get("tracks")
                    .and_then(|v| v.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false);
                let has_unplayable = opened
                    .get("unplayable")
                    .and_then(|v| v.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false);
                if has_tracks || has_unplayable {
                    if let Ok(mut batches) = st.files.opened_batches.lock() {
                        batches.push(opened);
                    }
                    let _ = handle.emit_to("main", "files:opened", ());
                }
            }
            Err(err) => {
                eprintln!("[bytune] opening files failed: {err}");
            }
        }
    });
}

fn sanitize_filename(name: &str, fallback: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || (c as u32) < 0x20 {
                ' '
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.chars().take(100).collect()
    }
}

#[derive(Debug, Serialize)]
pub struct ExportResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct ImportedPlaylistFile {
    pub name: String,
    pub ext: String,
    pub text: String,
}

#[tauri::command]
pub fn files_take(window: Window, state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    crate::require_main_window(&window)?;
    let mut guard = state.files.opened_batches.lock().map_err(|e| e.to_string())?;
    Ok(std::mem::take(&mut *guard))
}

#[tauri::command]
pub async fn app_pick_folder(
    #[cfg_attr(any(target_os = "android", target_os = "ios"), allow(unused_variables))] app: AppHandle,
    window: Window,
    #[cfg_attr(any(target_os = "android", target_os = "ios"), allow(unused_variables))] state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    crate::require_main_window(&window)?;
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let picked = tokio::task::spawn_blocking(move || {
            app.dialog()
                .file()
                .set_title("Choose download folder")
                .blocking_pick_folder()
        })
        .await
        .map_err(|e| e.to_string())?;

        let Some(file_path) = picked else {
            return Ok(None);
        };
        let dir = file_path.into_path().map_err(|e| e.to_string())?;
        let dir_str = dir.to_string_lossy().into_owned();
        let _ = state
            .sidecar
            .call("app:approveDir", vec![Value::String(dir_str.clone())])
            .await;
        return Ok(Some(dir_str));
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        // On iOS/iPadOS `tauri-bridge.ts` calls `plugin:bytune-files|pick_folder`
        // (`UIDocumentPickerViewController` + security-scoped bookmarks) directly.
        Ok(None)
    }
}

#[tauri::command]
pub async fn app_reveal_path(
    app: AppHandle,
    window: Window,
    state: State<'_, AppState>,
    path: String,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    if path.is_empty() {
        return Ok(());
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let approved = state
        .sidecar
        .call("app:isApprovedPath", vec![Value::String(path.clone())])
        .await
        .ok()
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let approved = state.mobile.queue_cache.is_approved_path(Path::new(&path));
    if approved {
        let _ = app.opener().reveal_item_in_dir(&path);
    }
    Ok(())
}

#[tauri::command]
pub async fn app_open_path(
    app: AppHandle,
    window: Window,
    state: State<'_, AppState>,
    path: String,
) -> Result<String, String> {
    crate::require_main_window(&window)?;
    if path.is_empty() {
        return Ok("Not allowed".to_string());
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let approved = state
        .sidecar
        .call("app:isApprovedPath", vec![Value::String(path.clone())])
        .await
        .ok()
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let approved = state.mobile.queue_cache.is_approved_path(Path::new(&path));
    if !approved {
        return Ok("Not allowed".to_string());
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let opened = crate::external::open_path(&app, &path);
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let opened = app.opener().open_path(&path, None::<&str>).map_err(|e| e.to_string());
    match opened {
        Ok(()) => Ok(String::new()),
        Err(e) => Ok(e),
    }
}

#[tauri::command]
pub async fn playlist_export(
    app: AppHandle,
    window: Window,
    name: String,
    m3u8: String,
    json: String,
) -> Result<ExportResult, String> {
    crate::require_main_window(&window)?;
    if m3u8.len() > PLAYLIST_FILE_MAX || json.len() > PLAYLIST_FILE_MAX {
        return Err("Playlist too large to export".to_string());
    }
    let safe = sanitize_filename(&name, "playlist");
    let chosen = tokio::task::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("Export playlist")
            .set_file_name(format!("{safe}.m3u8"))
            .add_filter("Playlist (M3U8)", &["m3u8"])
            .add_filter("ByTune playlist (JSON)", &["json"])
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(file_path) = chosen else {
        return Ok(ExportResult {
            path: None,
            cancelled: Some(true),
        });
    };
    let dest = file_path.into_path().map_err(|e| e.to_string())?;
    let dest_str = dest.to_string_lossy().into_owned();
    let content = if dest_str.to_ascii_lowercase().ends_with(".json") {
        json
    } else {
        m3u8
    };
    tokio::fs::write(&dest, content.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    Ok(ExportResult {
        path: Some(dest_str),
        cancelled: None,
    })
}

#[tauri::command]
pub async fn playlist_import(
    app: AppHandle,
    window: Window,
) -> Result<Option<ImportedPlaylistFile>, String> {
    crate::require_main_window(&window)?;
    let chosen = tokio::task::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("Import playlist")
            .add_filter("Playlists and song lists", &["m3u8", "m3u", "json", "csv", "txt"])
            .blocking_pick_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(file_path) = chosen else {
        return Ok(None);
    };
    let path = file_path.into_path().map_err(|e| e.to_string())?;
    let meta = tokio::fs::metadata(&path).await.map_err(|e| e.to_string())?;
    if meta.len() as usize > PLAYLIST_FILE_MAX {
        return Err("That file is too large for a playlist".to_string());
    }
    let text = tokio::fs::read_to_string(&path).await.map_err(|e| e.to_string())?;
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    let name = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("playlist")
        .to_string();
    Ok(Some(ImportedPlaylistFile { name, ext, text }))
}

#[tauri::command]
pub async fn replay_save_image(
    app: AppHandle,
    window: Window,
    png_base64: String,
    name: String,
) -> Result<ExportResult, String> {
    crate::require_main_window(&window)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(png_base64.as_bytes())
        .map_err(|_| "Invalid image".to_string())?;
    validate_png_bytes(&bytes)?;

    let safe = sanitize_filename(&name, "ByTune Replay");
    let chosen = tokio::task::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("Save your Replay")
            .set_file_name(format!("{safe}.png"))
            .add_filter("PNG image", &["png"])
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;

    let Some(file_path) = chosen else {
        return Ok(ExportResult {
            path: None,
            cancelled: Some(true),
        });
    };
    let mut dest = file_path.into_path().map_err(|e| e.to_string())?;
    if dest
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| !e.eq_ignore_ascii_case("png"))
        .unwrap_or(true)
    {
        dest.set_extension("png");
    }
    tokio::fs::write(&dest, &bytes)
        .await
        .map_err(|e| e.to_string())?;
    Ok(ExportResult {
        path: Some(dest.to_string_lossy().into_owned()),
        cancelled: None,
    })
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
pub async fn replay_copy_image(window: Window, png_base64: String) -> Result<bool, String> {
    crate::require_main_window(&window)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(png_base64.as_bytes())
        .map_err(|_| "Invalid image".to_string())?;
    validate_png_bytes(&bytes)?;

    tokio::task::spawn_blocking(move || {
        let mut decoder = png::Decoder::new(std::io::Cursor::new(&bytes));
        decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::ALPHA);
        let mut reader = decoder.read_info().map_err(|_| "Not a PNG image".to_string())?;
        let mut buf = vec![0u8; reader.output_buffer_size()];
        let info = reader.next_frame(&mut buf).map_err(|_| "Not a PNG image".to_string())?;
        let raw = &buf[..info.buffer_size()];
        let rgba: Vec<u8> = match info.color_type {
            png::ColorType::Rgba => raw.to_vec(),
            png::ColorType::Rgb => {
                let mut out = Vec::with_capacity((raw.len() / 3) * 4);
                for px in raw.chunks_exact(3) {
                    out.extend_from_slice(&[px[0], px[1], px[2], 255]);
                }
                out
            }
            png::ColorType::GrayscaleAlpha => {
                let mut out = Vec::with_capacity((raw.len() / 2) * 4);
                for px in raw.chunks_exact(2) {
                    out.extend_from_slice(&[px[0], px[0], px[0], px[1]]);
                }
                out
            }
            png::ColorType::Grayscale => {
                let mut out = Vec::with_capacity(raw.len() * 4);
                for &g in raw {
                    out.extend_from_slice(&[g, g, g, 255]);
                }
                out
            }
            _ => return Err("Unsupported PNG color type".to_string()),
        };

        let mut clipboard = arboard::Clipboard::new().map_err(|e| e.to_string())?;
        clipboard
            .set_image(arboard::ImageData {
                width: info.width as usize,
                height: info.height as usize,
                bytes: Cow::Owned(rgba),
            })
            .map_err(|e| e.to_string())?;
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::{audio_files_in, is_approved_path_under, parse_localart_filename, validate_png_bytes};

    #[test]
    fn approved_dirs_enforce_path_boundary() {
        let roots = vec![PathBuf::from("/home/user/ByTune"), PathBuf::from("/music/lib")];
        assert!(is_approved_path_under(Path::new("/home/user/ByTune"), &roots));
        assert!(is_approved_path_under(Path::new("/home/user/ByTune/downloads/song.m4a"), &roots));
        assert!(is_approved_path_under(Path::new("/music/lib/album/track.flac"), &roots));
        // Sibling prefix must NOT be approved!
        assert!(!is_approved_path_under(Path::new("/home/user/ByTuneX/secret.txt"), &roots));
        assert!(!is_approved_path_under(Path::new("/music/library/track.mp3"), &roots));
    }

    #[test]
    fn localart_filename_validator_blocks_traversal() {
        assert_eq!(
            parse_localart_filename("localart://0123456789abcdef.jpg"),
            Some(("0123456789abcdef.jpg".to_string(), "image/jpeg"))
        );
        assert_eq!(
            parse_localart_filename("http://localart.localhost/0123456789abcdef.png"),
            Some(("0123456789abcdef.png".to_string(), "image/png"))
        );
        assert_eq!(parse_localart_filename("localart://../etc/passwd"), None);
        assert_eq!(parse_localart_filename("localart://0123456789abcdef.svg"), None);
        assert_eq!(parse_localart_filename("localart://short.jpg"), None);
    }

    #[test]
    fn png_header_validation_works() {
        let valid = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00];
        assert!(validate_png_bytes(&valid).is_ok());
        assert!(validate_png_bytes(b"GIF89a1234").is_err());
        assert!(validate_png_bytes(b"short").is_err());
    }

    #[test]
    fn extracts_only_audio_files_from_launch_args() {
        let args = vec![
            "--flag".to_string(),
            "bytune://room/ABC123".to_string(),
            "/tmp/song.mp3".to_string(),
            "/tmp/cover.jpg".to_string(),
            "/tmp/album.flac".to_string(),
        ];
        assert_eq!(
            audio_files_in(&args),
            vec!["/tmp/song.mp3".to_string(), "/tmp/album.flac".to_string()]
        );
    }
}
