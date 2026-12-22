//! Windows media flyout, lock screen & media keys via pinned `ByTuneMedia.exe`.
//!
//! Mirrors `electron/media-controls.ts`:
//! - Spawns `ByTuneMedia.exe com.bytune.music` with JSON lines on stdin/stdout.
//! - Auto-restarts up to 3 times on unexpected exit.
//! - Fetches full-res cover art (`https://` upgraded or `localart://` via sidecar)
//!   so Windows SMTC never shows Chromium's 150x150 downscaled thumbnail.
//! - Emits `media:action` (`play`/`pause`/`nexttrack`/`previoustrack`/`seekto`) to `"main"`.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, Window};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::Mutex;

use crate::AppState;

const MAX_COVER_BYTES: usize = 10 * 1024 * 1024;
const MAX_RESTARTS: u32 = 3;

#[derive(Debug, Clone, Deserialize)]
pub struct MediaTrack {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub thumb: String,
}

struct HelperProc {
    stdin: ChildStdin,
    _child: Child,
}

#[derive(Clone)]
struct DisplayState {
    title: String,
    artist: String,
    album: String,
    cover: String,
}

pub struct MediaControlsManager {
    app: AppHandle,
    enabled: bool,
    stopped: AtomicBool,
    cover_seq: AtomicU64,
    launch_lock: Mutex<()>,
    proc: Mutex<Option<HelperProc>>,
    restarts: Mutex<u32>,
    display: Mutex<Option<DisplayState>>,
    playing: Mutex<bool>,
    timeline: Mutex<Option<(f64, f64)>>,
    cached_thumb: Mutex<(String, String)>,
    http: Option<reqwest::Client>,
}

impl MediaControlsManager {
    pub fn new(app: AppHandle) -> Arc<Self> {
        let enabled = cfg!(target_os = "windows") && resolve_helper_path(&app).is_some();
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .pool_max_idle_per_host(1)
            .pool_idle_timeout(Duration::from_secs(30))
            .build()
            .ok();
        Arc::new(Self {
            app,
            enabled,
            stopped: AtomicBool::new(false),
            cover_seq: AtomicU64::new(0),
            launch_lock: Mutex::new(()),
            proc: Mutex::new(None),
            restarts: Mutex::new(0),
            display: Mutex::new(None),
            playing: Mutex::new(false),
            timeline: Mutex::new(None),
            cached_thumb: Mutex::new((String::new(), String::new())),
            http,
        })
    }

    pub fn start(self: &Arc<Self>) {
        if !self.enabled {
            return;
        }
        let mgr = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            mgr.launch().await;
        });
    }

    async fn launch(self: &Arc<Self>) {
        if !self.enabled || self.stopped.load(Ordering::SeqCst) {
            return;
        }
        let _launch_guard = self.launch_lock.lock().await;
        if self.proc.lock().await.is_some() {
            return;
        }
        let Some(helper_path) = resolve_helper_path(&self.app) else {
            return;
        };

        let mut cmd = Command::new(&helper_path);
        cmd.arg("com.bytune.music")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        #[cfg(target_os = "windows")]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                eprintln!("[bytune] media helper spawn failed: {err}");
                return;
            }
        };

        let Some(stdin) = child.stdin.take() else {
            return;
        };
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        {
            let mut guard = self.proc.lock().await;
            *guard = Some(HelperProc { stdin, _child: child });
        }

        // Re-sync cached display/playing/timeline to freshly spawned helper.
        if let Some(d) = self.display.lock().await.clone() {
            self.send_json(&json!({
                "type": "display",
                "title": d.title,
                "artist": d.artist,
                "album": d.album,
                "cover": d.cover,
            }))
            .await;
        }
        let playing = *self.playing.lock().await;
        self.send_json(&json!({ "type": "status", "playing": playing })).await;
        if let Some((pos, dur)) = *self.timeline.lock().await {
            self.send_json(&json!({ "type": "timeline", "position": pos, "duration": dur }))
                .await;
        }

        if let Some(err_stream) = stderr {
            tokio::spawn(async move {
                let mut lines = BufReader::new(err_stream).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    eprintln!("[bytune] media helper: {line}");
                }
            });
        }

        if let Some(out_stream) = stdout {
            let mgr = Arc::clone(self);
            tokio::spawn(async move {
                let mut lines = BufReader::new(out_stream).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    mgr.handle_helper_line(&line);
                }
                // Helper exited.
                {
                    let mut guard = mgr.proc.lock().await;
                    *guard = None;
                }
                if !mgr.stopped.load(Ordering::SeqCst) {
                    let should_restart = {
                        let mut count = mgr.restarts.lock().await;
                        if *count < MAX_RESTARTS {
                            *count += 1;
                            true
                        } else {
                            false
                        }
                    };
                    if should_restart {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        mgr.start();
                    }
                }
            });
        }
    }

    fn handle_helper_line(&self, line: &str) {
        let Ok(msg) = serde_json::from_str::<Value>(line) else {
            return;
        };
        let kind = msg.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "button" => {
                let mapped = match msg.get("button").and_then(|v| v.as_str()).unwrap_or("") {
                    "play" => Some("play"),
                    "pause" => Some("pause"),
                    "next" => Some("nexttrack"),
                    "previous" => Some("previoustrack"),
                    _ => None,
                };
                if let Some(action) = mapped {
                    let _ = self.app.emit_to("main", "media:action", json!({ "action": action }));
                }
            }
            "seek" => {
                if let Some(pos) = msg.get("position").and_then(|v| v.as_f64()) {
                    if pos.is_finite() && pos >= 0.0 {
                        let _ = self
                            .app
                            .emit_to("main", "media:action", json!({ "action": "seekto", "seekTime": pos }));
                    }
                }
            }
            _ => {}
        }
    }

    async fn send_json(&self, val: &Value) {
        let Ok(mut line) = serde_json::to_string(val) else {
            return;
        };
        line.push('\n');
        let mut guard = self.proc.lock().await;
        if let Some(proc) = guard.as_mut() {
            let _ = proc.stdin.write_all(line.as_bytes()).await;
            let _ = proc.stdin.flush().await;
        }
    }

    pub async fn set_playing(&self, playing: bool) {
        if !self.enabled {
            return;
        }
        *self.playing.lock().await = playing;
        self.send_json(&json!({ "type": "status", "playing": playing })).await;
    }

    pub async fn set_position(&self, position: f64, duration: f64) {
        if !self.enabled || !position.is_finite() || !duration.is_finite() || duration <= 0.0 {
            return;
        }
        let clamped = position.clamp(0.0, duration);
        *self.timeline.lock().await = Some((clamped, duration));
        self.send_json(&json!({ "type": "timeline", "position": clamped, "duration": duration }))
            .await;
    }

    pub async fn set_track(self: &Arc<Self>, track: Option<MediaTrack>) {
        if !self.enabled {
            return;
        }
        let seq = self.cover_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let Some(track) = track else {
            *self.display.lock().await = None;
            *self.timeline.lock().await = None;
            self.send_json(&json!({ "type": "clear" })).await;
            return;
        };

        let title: String = track.title.chars().take(500).collect();
        let artist: String = track.artist.chars().take(500).collect();
        let album: String = track.album.chars().take(500).collect();
        let thumb: String = track.thumb.chars().take(4096).collect();

        let (cached_url, cached_b64) = self.cached_thumb.lock().await.clone();
        let initial_cover = if !thumb.is_empty() && thumb == cached_url {
            cached_b64
        } else {
            String::new()
        };

        let disp = DisplayState {
            title,
            artist,
            album,
            cover: initial_cover.clone(),
        };
        *self.display.lock().await = Some(disp.clone());
        self.send_json(&json!({
            "type": "display",
            "title": disp.title,
            "artist": disp.artist,
            "album": disp.album,
            "cover": disp.cover,
        }))
        .await;

        if thumb.is_empty() || thumb == cached_url {
            return;
        }

        let mgr = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let cover = mgr.load_cover(&thumb).await;
            if cover.is_empty() || mgr.cover_seq.load(Ordering::SeqCst) != seq {
                return;
            }
            {
                let mut cache = mgr.cached_thumb.lock().await;
                *cache = (thumb, cover.clone());
            }
            let updated = {
                let mut guard = mgr.display.lock().await;
                if let Some(ref mut d) = *guard {
                    d.cover = cover;
                    Some(d.clone())
                } else {
                    None
                }
            };
            if let Some(d) = updated {
                mgr.send_json(&json!({
                    "type": "display",
                    "title": d.title,
                    "artist": d.artist,
                    "album": d.album,
                    "cover": d.cover,
                }))
                .await;
            }
        });
    }

    async fn load_cover(&self, thumb: &str) -> String {
        if thumb.to_ascii_lowercase().starts_with("localart://") {
            let st = self.app.state::<AppState>();
            return st
                .sidecar
                .call("library:artbytes", vec![Value::String(thumb.to_string())])
                .await
                .ok()
                .and_then(|v| v.as_str().map(|s| s.to_string()))
                .unwrap_or_default();
        }
        if thumb.to_ascii_lowercase().starts_with("https://") {
            let upgraded = upgrade_cover_url(thumb);
            let Some(ref client) = self.http else {
                return String::new();
            };
            let Ok(res) = client.get(&upgraded).send().await else {
                return String::new();
            };
            if !res.status().is_success() {
                return String::new();
            }
            let is_image = res
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .map(|ct| ct.to_ascii_lowercase().starts_with("image/"))
                .unwrap_or(false);
            if !is_image {
                return String::new();
            }
            if let Ok(bytes) = res.bytes().await {
                if bytes.len() <= MAX_COVER_BYTES {
                    return base64::engine::general_purpose::STANDARD.encode(&bytes);
                }
            }
        }
        String::new()
    }

    pub async fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        *self.proc.lock().await = None;
        *self.display.lock().await = None;
        *self.cached_thumb.lock().await = (String::new(), String::new());
    }
}

fn resolve_helper_path(app: &AppHandle) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join("ByTuneMedia.exe"));
        candidates.push(res_dir.join("build").join("ByTuneMedia.exe"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("ByTuneMedia.exe"));
        }
    }
    if cfg!(debug_assertions) {
        candidates.push(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join("build")
                .join("ByTuneMedia.exe"),
        );
    }
    candidates.into_iter().find(|p| p.exists())
}

#[tauri::command]
pub async fn media_set_metadata(
    window: Window,
    state: State<'_, AppState>,
    track: Option<MediaTrack>,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    state.media.set_track(track).await;
    Ok(())
}

#[tauri::command]
pub async fn media_set_position(
    window: Window,
    state: State<'_, AppState>,
    position: f64,
    duration: f64,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    state.media.set_position(position, duration).await;
    Ok(())
}

/// Upgrades small Google/YouTube cover placeholders (`=w120-h120`, `=s120`) to
/// 1200px so the Windows media flyout gets crisp full-size cover art.
pub fn upgrade_cover_url(url: &str) -> String {
    let lower = url.to_ascii_lowercase();
    if !(lower.contains("googleusercontent.com") || lower.contains("ggpht.com")) {
        return url.to_string();
    }
    if let Some(eq) = url.rfind('=') {
        let suffix = &url[eq + 1..];
        if suffix.starts_with('w') && suffix.contains("-h") {
            let mut parts = suffix.split('-');
            let first = parts.next().unwrap_or("");
            let second = parts.next().unwrap_or("");
            if first[1..].chars().all(|c| c.is_ascii_digit())
                && second.starts_with('h')
                && second[1..].chars().all(|c| c.is_ascii_digit())
            {
                let rest: Vec<&str> = parts.collect();
                return if rest.is_empty() {
                    format!("{}=w1200-h1200", &url[..eq])
                } else {
                    format!("{}=w1200-h1200-{}", &url[..eq], rest.join("-"))
                };
            }
        } else if let Some(rest) = suffix.strip_prefix('s') {
            let digits_end = rest
                .find(|c: char| !c.is_ascii_digit())
                .unwrap_or(rest.len());
            if digits_end > 0 {
                return format!("{}=s1200{}", &url[..eq], &rest[digits_end..]);
            }
        }
    }
    url.to_string()
}

#[cfg(test)]
mod tests {
    use super::upgrade_cover_url;

    #[test]
    fn upgrades_googleusercontent_cover_dimensions() {
        assert_eq!(
            upgrade_cover_url("https://lh3.googleusercontent.com/abc=w120-h120-l90-rj"),
            "https://lh3.googleusercontent.com/abc=w1200-h1200-l90-rj"
        );
        assert_eq!(
            upgrade_cover_url("https://lh3.googleusercontent.com/abc=s60-c"),
            "https://lh3.googleusercontent.com/abc=s1200-c"
        );
        assert_eq!(
            upgrade_cover_url("https://example.com/cover=w120-h120.jpg"),
            "https://example.com/cover=w120-h120.jpg"
        );
    }
}
