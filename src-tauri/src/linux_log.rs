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
    let has_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
    let has_x11 = std::env::var_os("DISPLAY").is_some();
    let has_appimage = std::env::var_os("APPIMAGE").is_some();
    let dmabuf_disabled = std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER").ok();
    let compositing_disabled = std::env::var("WEBKIT_DISABLE_COMPOSITING_MODE").ok();
    let gdk_backend = std::env::var("GDK_BACKEND").ok();

    log_line(
        "boot",
        &format!(
            "ByTune v{app_version} starting on Linux (session={}, wayland={}, x11={}, appimage={}, dmabuf_disabled={}, compositing_disabled={}, gdk_backend={})",
            sanitize_log_message(&session_type),
            has_wayland,
            has_x11,
            has_appimage,
            dmabuf_disabled.as_deref().unwrap_or("unset"),
            compositing_disabled.as_deref().unwrap_or("unset"),
            gdk_backend.as_deref().unwrap_or("unset"),
        ),
    );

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

    use super::{log_file_path_from, sanitize_log_message};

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
