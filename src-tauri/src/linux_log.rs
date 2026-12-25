//! Lightweight Linux-only crash/error diagnostic logger.
//!
//! Writes bounded, sanitized entries to `$XDG_STATE_HOME/bytune/bytune-linux.log`
//! (falling back to `$XDG_DATA_HOME/ByTune/logs/bytune-linux.log` or
//! `$HOME/.local/share/ByTune/logs/bytune-linux.log`).
//!
//! Security & privacy:
//! - Strictly no-op on Windows and macOS (`#[cfg(target_os = "linux")]`).
//! - Never logs tokens, cookies, query strings, credentials, or raw URLs.
//! - Caps log size at 256 KB (rotating once to `bytune-linux.log.old`).

use std::path::PathBuf;

#[cfg(target_os = "linux")]
use std::fs::{self, OpenOptions};
#[cfg(target_os = "linux")]
use std::io::Write;
#[cfg(target_os = "linux")]
use std::sync::{Mutex, OnceLock};
#[cfg(target_os = "linux")]
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::Window;

#[cfg(target_os = "linux")]
const MAX_LOG_BYTES: u64 = 256 * 1024;
const MAX_MESSAGE_CHARS: usize = 512;

#[cfg(target_os = "linux")]
static LOG_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
#[cfg(target_os = "linux")]
static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();
#[cfg(target_os = "linux")]
static APPLIED_GUARDS: OnceLock<String> = OnceLock::new();

/// Environment snapshot for deciding Linux WebKitGTK / Wayland startup guards.
#[derive(Debug, Clone, Copy, Default)]
pub struct LinuxEnvSnapshot<'a> {
    pub wayland_display: Option<&'a str>,
    pub session_type: Option<&'a str>,
    pub webkit_disable_dmabuf: Option<&'a str>,
    pub allow_dmabuf: Option<&'a str>,
    pub allow_mangohud: Option<&'a str>,
    pub disable_mangohud: Option<&'a str>,
    pub mangohud: Option<&'a str>,
    /// Whether NVIDIA's proprietary (or open) kernel driver is loaded.
    pub nvidia: bool,
    pub gdk_backend: Option<&'a str>,
    /// Set by Hyprland for the programs it starts.
    pub hyprland: Option<&'a str>,
    /// The WebKitGTK in use, as "2.54.3".
    pub webkit_version: Option<&'a str>,
    /// Start-ups in a row that never got to a drawn page (see [`failed_starts`]).
    pub failed_starts: u32,
    pub nv_disable_explicit_sync: Option<&'a str>,
}

fn is_truthy_env(v: Option<&str>) -> bool {
    matches!(
        v.map(str::trim).map(str::to_ascii_lowercase).as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

fn is_non_empty_env(v: Option<&str>) -> bool {
    v.map(str::trim).filter(|s| !s.is_empty()).is_some()
}

/// Whether a "2.54.3" is at least `min`. An unknown version isn't.
fn version_at_least(version: Option<&str>, min: [u32; 3]) -> bool {
    let parts: Option<Vec<u32>> = version.map(|v| v.split('.').map_while(|p| p.parse().ok()).collect());
    parts.is_some_and(|p| p.len() == 3 && p[..] >= min[..])
}

/// How many start-ups in a row failed, from what the `gpu-start` file holds: "<version> <count>".
/// Another version of ByTune starts over, so an update gets to try the fast path again.
fn failed_starts(file: &str, version: &str) -> u32 {
    match file.trim().split_once(' ') {
        Some((v, count)) if v == version => count.parse().unwrap_or(0),
        _ => 0,
    }
}

#[cfg(target_os = "linux")]
fn gpu_start_file() -> PathBuf {
    resolve_log_path().with_file_name("gpu-start")
}

/// The page is drawn: the GPU's path works here.
#[cfg(target_os = "linux")]
pub fn started_well() {
    // With the slow path on, the count stays: it is what keeps it on.
    if std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").is_err() {
        let _ = fs::remove_file(gpu_start_file());
    }
}

/// Pure decision helper computing safe, user-overridable Linux startup env guards
/// (unit-tested cross-platform).
///
/// - Prevents inherited `MANGOHUD=1` overlay injection into `WebKitWebProcess` unless
///   the user explicitly sets `BYTUNE_ALLOW_MANGOHUD=1`.
/// - Disables WebKitGTK's DMA-BUF renderer with the NVIDIA driver on X11 (a blank window) and on
///   Hyprland before WebKitGTK 2.54.3 (WebKit bug 324551), and on any system where ByTune failed to
///   start twice in a row, unless the user explicitly set `WEBKIT_DISABLE_DMABUF_RENDERER` or opted
///   in via `BYTUNE_LINUX_DMABUF=1`. Nowhere else: it is the fast path, and every frame lags without it.
/// - Turns off the NVIDIA driver's explicit sync on Wayland, which ends the app with
///   "Error 71 (Protocol error) dispatching to Wayland display".
pub fn compute_linux_env_guards(env: LinuxEnvSnapshot<'_>) -> Vec<(&'static str, &'static str)> {
    let mut guards = Vec::new();
    if !is_truthy_env(env.allow_mangohud) {
        if !is_non_empty_env(env.disable_mangohud) {
            guards.push(("DISABLE_MANGOHUD", "1"));
        }
        if !is_non_empty_env(env.mangohud) || is_truthy_env(env.mangohud) {
            guards.push(("MANGOHUD", "0"));
        }
    }
    let on_x11 = env.gdk_backend.is_some_and(|b| b.trim().starts_with("x11"));
    let wayland = !on_x11 && crate::pip::is_wayland_env(env.wayland_display, env.session_type);
    let breaks_on_nvidia =
        !wayland || (is_non_empty_env(env.hyprland) && !version_at_least(env.webkit_version, [2, 54, 3]));
    if (env.failed_starts >= 2 || (env.nvidia && breaks_on_nvidia))
        && !is_non_empty_env(env.webkit_disable_dmabuf)
        && !is_truthy_env(env.allow_dmabuf)
    {
        guards.push(("WEBKIT_DISABLE_DMABUF_RENDERER", "1"));
    }
    if wayland && env.nvidia && !is_non_empty_env(env.nv_disable_explicit_sync) {
        guards.push(("__NV_DISABLE_EXPLICIT_SYNC", "1"));
    }
    guards
}

/// Must be called from `main()` before `bytune_lib::run()` (before GTK/WebKitGTK
/// initializes and before worker threads spawn). Strictly no-op on Windows and macOS.
#[cfg(target_os = "linux")]
pub fn apply_startup_env_guards() {
    let wayland_display = std::env::var("WAYLAND_DISPLAY").ok();
    let session_type = std::env::var("XDG_SESSION_TYPE").ok();
    let webkit_disable_dmabuf = std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").ok();
    let allow_dmabuf = std::env::var("BYTUNE_LINUX_DMABUF").ok();
    let allow_mangohud = std::env::var("BYTUNE_ALLOW_MANGOHUD").ok();
    let disable_mangohud = std::env::var("DISABLE_MANGOHUD").ok();
    let mangohud = std::env::var("MANGOHUD").ok();
    let nv_disable_explicit_sync = std::env::var("__NV_DISABLE_EXPLICIT_SYNC").ok();
    let gdk_backend = std::env::var("GDK_BACKEND").ok();
    let hyprland = std::env::var("HYPRLAND_INSTANCE_SIGNATURE").ok();
    let webkit_version = tauri::webview_version().ok();

    let guards = compute_linux_env_guards(LinuxEnvSnapshot {
        wayland_display: wayland_display.as_deref(),
        session_type: session_type.as_deref(),
        webkit_disable_dmabuf: webkit_disable_dmabuf.as_deref(),
        allow_dmabuf: allow_dmabuf.as_deref(),
        allow_mangohud: allow_mangohud.as_deref(),
        disable_mangohud: disable_mangohud.as_deref(),
        mangohud: mangohud.as_deref(),
        nvidia: std::path::Path::new("/proc/driver/nvidia/version").exists(),
        gdk_backend: gdk_backend.as_deref(),
        hyprland: hyprland.as_deref(),
        webkit_version: webkit_version.as_deref(),
        failed_starts: failed_starts(
            &fs::read_to_string(gpu_start_file()).unwrap_or_default(),
            env!("CARGO_PKG_VERSION"),
        ),
        nv_disable_explicit_sync: nv_disable_explicit_sync.as_deref(),
    });

    let mut applied = Vec::with_capacity(guards.len());
    for (k, v) in guards {
        std::env::set_var(k, v);
        applied.push(format!("{k}={v}"));
    }
    let summary = if applied.is_empty() {
        "none".to_string()
    } else {
        applied.join(",")
    };
    let _ = APPLIED_GUARDS.set(summary);
}

#[cfg(not(target_os = "linux"))]
pub fn apply_startup_env_guards() {}

/// Pure path resolver for the Linux diagnostic log file (unit-tested cross-platform).
pub fn log_file_path_from(
    xdg_state_home: Option<&str>,
    xdg_data_home: Option<&str>,
    home: Option<&str>,
) -> PathBuf {
    if let Some(state) = xdg_state_home.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(state).join("bytune").join("bytune-linux.log");
    }
    if let Some(data) = xdg_data_home.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(data)
            .join("ByTune")
            .join("logs")
            .join("bytune-linux.log");
    }
    if let Some(h) = home.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(h)
            .join(".local")
            .join("share")
            .join("ByTune")
            .join("logs")
            .join("bytune-linux.log");
    }
    std::env::temp_dir().join("bytune-linux.log")
}

/// Strips control characters, URL query/fragment tails, bearer tokens, JWTs, and cookie-like
/// key=value secrets before anything is persisted to the diagnostic log.
pub fn sanitize_log_message(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len().min(MAX_MESSAGE_CHARS));
    let mut redact_next = false;
    for token in raw.split_whitespace() {
        if !cleaned.is_empty() {
            cleaned.push(' ');
        }
        let lower = token.to_ascii_lowercase();
        let redacted = if redact_next {
            redact_next = false;
            "[REDACTED]".to_string()
        } else if lower == "bearer" || lower == "authorization:" || lower == "cookie:" {
            redact_next = true;
            "[REDACTED]".to_string()
        } else if lower.starts_with("http://")
            || lower.starts_with("https://")
            || lower.starts_with("bytune://")
            || lower.starts_with("ws://")
            || lower.starts_with("wss://")
        {
            // Keep scheme + host/path for diagnostics, drop query string & fragment.
            let cut = token.find(['?', '#']).unwrap_or(token.len());
            if cut < token.len() {
                format!("{}?[REDACTED]", &token[..cut])
            } else {
                token.to_string()
            }
        } else if lower.starts_with("bearer")
            || token.starts_with("eyJ")
            || lower.contains("sp_dc=")
            || lower.contains("media-user-token=")
            || lower.contains("access_token=")
            || lower.contains("refresh_token=")
            || lower.contains("id_token=")
            || lower.contains("apikey=")
            || lower.contains("authorization:")
            || lower.contains("cookie:")
        {
            "[REDACTED]".to_string()
        } else {
            token
                .chars()
                .filter(|c| !c.is_control())
                .collect::<String>()
        };
        cleaned.push_str(&redacted);
        if cleaned.chars().count() >= MAX_MESSAGE_CHARS {
            break;
        }
    }
    let truncated: String = cleaned.chars().take(MAX_MESSAGE_CHARS).collect();
    if truncated.is_empty() {
        "(empty)".to_string()
    } else {
        truncated
    }
}

#[cfg(target_os = "linux")]
fn resolve_log_path() -> &'static PathBuf {
    LOG_PATH.get_or_init(|| {
        let state = std::env::var("XDG_STATE_HOME").ok();
        let data = std::env::var("XDG_DATA_HOME").ok();
        let home = std::env::var("HOME").ok();
        log_file_path_from(state.as_deref(), data.as_deref(), home.as_deref())
    })
}

/// Installs the Linux panic hook and logs safe startup display/runtime metadata.
/// No-op on Windows and macOS.
#[cfg(target_os = "linux")]
pub fn init(app_version: &str) {
    let session_type = std::env::var("XDG_SESSION_TYPE").unwrap_or_else(|_| "unknown".to_string());
    let desktop = std::env::var("XDG_CURRENT_DESKTOP")
        .or_else(|_| std::env::var("XDG_SESSION_DESKTOP"))
        .unwrap_or_else(|_| "unknown".to_string());
    let has_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
    let has_x11 = std::env::var_os("DISPLAY").is_some();
    let has_appimage = std::env::var_os("APPIMAGE").is_some();
    let dmabuf_disabled = std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").ok();
    let compositing_disabled = std::env::var("WEBKIT_DISABLE_COMPOSITING_MODE").ok();
    let gdk_backend = std::env::var("GDK_BACKEND").ok();
    let mangohud = std::env::var("MANGOHUD").ok();
    let guards = APPLIED_GUARDS.get().map(String::as_str).unwrap_or("none");

    log_line(
        "boot",
        &format!(
            "ByTune v{app_version} starting on Linux (session={}, desktop={}, wayland={}, x11={}, appimage={}, dmabuf_disabled={}, compositing_disabled={}, gdk_backend={}, mangohud={}, guards={})",
            sanitize_log_message(&session_type),
            sanitize_log_message(&desktop),
            has_wayland,
            has_x11,
            has_appimage,
            dmabuf_disabled.as_deref().unwrap_or("unset"),
            compositing_disabled.as_deref().unwrap_or("unset"),
            gdk_backend.as_deref().unwrap_or("unset"),
            mangohud.as_deref().unwrap_or("unset"),
            guards,
        ),
    );

    // Counts as failed until the page says it's drawn. Here, as a second launch never gets this far.
    if dmabuf_disabled.is_none() {
        let file = gpu_start_file();
        let version = env!("CARGO_PKG_VERSION");
        let failed = failed_starts(&fs::read_to_string(&file).unwrap_or_default(), version);
        let _ = fs::write(file, format!("{version} {}", failed + 1));
    }

    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "unknown".to_string());
        let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
            *s
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.as_str()
        } else {
            "non-string panic payload"
        };
        log_line("panic", &format!("at {location}: {payload}"));
        prev(info);
    }));
}

#[cfg(not(target_os = "linux"))]
pub fn init(_app_version: &str) {}

/// Appends one sanitized diagnostic line on Linux. No-op on Windows and macOS.
#[cfg(target_os = "linux")]
pub fn log_line(category: &str, message: &str) {
    let lock = LOG_LOCK.get_or_init(|| Mutex::new(()));
    let Ok(_guard) = lock.lock() else {
        return;
    };
    let path = resolve_log_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(meta) = fs::metadata(path) {
        if meta.len() >= MAX_LOG_BYTES {
            let old = path.with_extension("log.old");
            let _ = fs::rename(path, old);
        }
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let clean_cat = sanitize_log_message(category);
    let clean_msg = sanitize_log_message(message);
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "[{ts}] [{clean_cat}] {clean_msg}");
    }
}

#[cfg(not(target_os = "linux"))]
pub fn log_line(_category: &str, _message: &str) {}

/// Accepts lightweight renderer error/rejection reports from trusted windows (`main`/`pip`)
/// on Linux. No-op on Windows and macOS.
#[tauri::command]
pub fn linux_log_error(window: Window, source: String, message: String) -> Result<(), String> {
    if window.label() != "main" && window.label() != "pip" {
        return Err("Untrusted IPC sender".to_string());
    }
    log_line(&format!("renderer:{}:{}", window.label(), source), &message);
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::{compute_linux_env_guards, failed_starts, log_file_path_from, sanitize_log_message, LinuxEnvSnapshot};

    #[test]
    fn computes_wayland_and_mangohud_guards_respecting_overrides() {
        // Default Wayland session with inherited MANGOHUD=1: disables MangoHud, keeps the GPU's fast path.
        let guards = compute_linux_env_guards(LinuxEnvSnapshot {
            wayland_display: Some("wayland-0"),
            session_type: Some("wayland"),
            mangohud: Some("1"),
            ..Default::default()
        });
        assert_eq!(guards, vec![("DISABLE_MANGOHUD", "1"), ("MANGOHUD", "0")]);

        // User explicitly opted into DMA-BUF and MangoHud: respect both overrides.
        let opted_in = compute_linux_env_guards(LinuxEnvSnapshot {
            wayland_display: Some("wayland-0"),
            hyprland: Some("sig"),
            nvidia: true,
            nv_disable_explicit_sync: Some("1"),
            allow_dmabuf: Some("1"),
            allow_mangohud: Some("1"),
            ..Default::default()
        });
        assert!(opted_in.is_empty());

        // User explicitly set WEBKIT_DISABLE_DMABUF_RENDERER=0: do not override.
        let explicit_dmabuf = compute_linux_env_guards(LinuxEnvSnapshot {
            wayland_display: Some("wayland-0"),
            webkit_disable_dmabuf: Some("0"),
            ..Default::default()
        });
        assert_eq!(
            explicit_dmabuf,
            vec![("DISABLE_MANGOHUD", "1"), ("MANGOHUD", "0")]
        );

        // X11 session: does not touch DMA-BUF renderer, still guards MangoHud.
        let x11 = compute_linux_env_guards(LinuxEnvSnapshot {
            session_type: Some("x11"),
            ..Default::default()
        });
        assert_eq!(x11, vec![("DISABLE_MANGOHUD", "1"), ("MANGOHUD", "0")]);
    }

    #[test]
    fn nvidia_driver_disables_dmabuf_only_where_it_breaks_and_explicit_sync_on_wayland() {
        let x11 = compute_linux_env_guards(LinuxEnvSnapshot {
            session_type: Some("x11"),
            allow_mangohud: Some("1"),
            nvidia: true,
            ..Default::default()
        });
        assert_eq!(x11, vec![("WEBKIT_DISABLE_DMABUF_RENDERER", "1")]);

        let wayland = compute_linux_env_guards(LinuxEnvSnapshot {
            wayland_display: Some("wayland-0"),
            allow_mangohud: Some("1"),
            nvidia: true,
            ..Default::default()
        });
        assert_eq!(wayland, vec![("__NV_DISABLE_EXPLICIT_SYNC", "1")]);

        let hyprland = compute_linux_env_guards(LinuxEnvSnapshot {
            wayland_display: Some("wayland-1"),
            allow_mangohud: Some("1"),
            nvidia: true,
            hyprland: Some("sig"),
            ..Default::default()
        });
        assert_eq!(
            hyprland,
            vec![("WEBKIT_DISABLE_DMABUF_RENDERER", "1"), ("__NV_DISABLE_EXPLICIT_SYNC", "1")]
        );

        let hyprland_fixed = compute_linux_env_guards(LinuxEnvSnapshot {
            wayland_display: Some("wayland-1"),
            allow_mangohud: Some("1"),
            nvidia: true,
            hyprland: Some("sig"),
            webkit_version: Some("2.54.3"),
            ..Default::default()
        });
        assert_eq!(hyprland_fixed, vec![("__NV_DISABLE_EXPLICIT_SYNC", "1")]);

        // Told to use X11 inside a Wayland session.
        let xwayland = compute_linux_env_guards(LinuxEnvSnapshot {
            wayland_display: Some("wayland-0"),
            gdk_backend: Some("x11"),
            allow_mangohud: Some("1"),
            nvidia: true,
            ..Default::default()
        });
        assert_eq!(xwayland, vec![("WEBKIT_DISABLE_DMABUF_RENDERER", "1")]);

        let overridden = compute_linux_env_guards(LinuxEnvSnapshot {
            wayland_display: Some("wayland-0"),
            allow_mangohud: Some("1"),
            nvidia: true,
            webkit_disable_dmabuf: Some("0"),
            nv_disable_explicit_sync: Some("0"),
            ..Default::default()
        });
        assert!(overridden.is_empty());
    }

    #[test]
    fn two_failed_starts_turn_the_fast_path_off_until_an_update() {
        assert_eq!(failed_starts("", "1.8.0"), 0);
        assert_eq!(failed_starts("1.8.0 2", "1.8.0"), 2);
        assert_eq!(failed_starts("1.7.0 2", "1.8.0"), 0);
        let guards = |failed_starts| {
            compute_linux_env_guards(LinuxEnvSnapshot {
                wayland_display: Some("wayland-0"),
                allow_mangohud: Some("1"),
                failed_starts,
                ..Default::default()
            })
        };
        assert!(guards(1).is_empty());
        assert_eq!(guards(2), vec![("WEBKIT_DISABLE_DMABUF_RENDERER", "1")]);
        assert!(super::version_at_least(Some("2.56.0"), [2, 54, 3]));
        assert!(!super::version_at_least(Some("2.54.2"), [2, 54, 3]));
        assert!(!super::version_at_least(None, [2, 54, 3]));
    }

    #[test]
    fn resolves_xdg_state_then_data_then_home_log_path() {
        assert_eq!(
            log_file_path_from(Some("/home/u/.local/state"), Some("/home/u/.local/share"), Some("/home/u")),
            PathBuf::from("/home/u/.local/state/bytune/bytune-linux.log")
        );
        assert_eq!(
            log_file_path_from(None, Some("/home/u/.local/share"), Some("/home/u")),
            PathBuf::from("/home/u/.local/share/ByTune/logs/bytune-linux.log")
        );
        assert_eq!(
            log_file_path_from(Some("  "), None, Some("/home/u")),
            PathBuf::from("/home/u/.local/share/ByTune/logs/bytune-linux.log")
        );
    }

    #[test]
    fn sanitizes_tokens_query_strings_and_control_chars() {
        let msg = "failed fetch https://api.example.com/v1?access_token=secret123#frag\nBearer eyJhbGciOiJIUzI1NiJ9 sp_dc=ABC";
        let out = sanitize_log_message(msg);
        assert!(!out.contains("secret123"));
        assert!(!out.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(!out.contains("sp_dc=ABC"));
        assert!(!out.contains('\n'));
        assert!(out.contains("https://api.example.com/v1?[REDACTED]"));
    }

    #[test]
    fn truncates_overlong_messages() {
        let huge = "x".repeat(2000);
        let out = sanitize_log_message(&huge);
        assert_eq!(out.chars().count(), 512);
    }
}
