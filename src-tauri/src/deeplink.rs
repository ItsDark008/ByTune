//! Deep link handling for `bytune://` (cold launch + warm launch).
//!
//! Supported links:
//! - `bytune://room/CODE` -> stores pending room invite + emits `room:invite` to `main`.
//! - `bytune://oauth/callback?code=...` -> validates strictly and forwards to sidecar `auth:oauthCallback`.

use std::sync::Mutex;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State, Window};
use url::Url;

use crate::AppState;

pub struct DeepLinkState {
    pending_room_invite: Mutex<Option<String>>,
}

impl Default for DeepLinkState {
    fn default() -> Self {
        Self {
            pending_room_invite: Mutex::new(None),
        }
    }
}

impl DeepLinkState {
    pub fn set_invite(&self, code: String) {
        if let Ok(mut guard) = self.pending_room_invite.lock() {
            *guard = Some(code);
        }
    }

    pub fn take_invite(&self) -> Option<String> {
        self.pending_room_invite.lock().ok().and_then(|mut g| g.take())
    }
}

/// Extracts a valid room code from a `bytune://room/CODE` URL (matching `src/lib/roomSync.ts`).
/// Room codes are 6 uppercase alphanumeric chars (excluding confusable I/O/0/1 in generation,
/// accepting 4..=16 ASCII alphanumerics or hyphens for forward compatibility).
pub fn parse_room_invite(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !trimmed.to_ascii_lowercase().starts_with("bytune://room/") {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "bytune" {
        return None;
    }
    if parsed.host_str().map(|h| h.to_ascii_lowercase()).as_deref() != Some("room") {
        return None;
    }
    let seg = parsed.path().trim_matches('/');
    if seg.is_empty() || seg.contains('/') {
        return None;
    }
    let code: String = seg
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_uppercase();
    if (4..=16).contains(&code.len()) {
        Some(code)
    } else {
        None
    }
}

/// Validates a `bytune://oauth/callback?code=...` URL before forwarding to Supabase auth.
/// Enforces exact scheme (`bytune`), host (`oauth`), path (`/callback`), no URL fragment,
/// and a non-empty `code` (or `error`) query parameter.
pub fn validate_oauth_callback_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.len() > 4096 {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "bytune" {
        return None;
    }
    if parsed.host_str().map(|h| h.to_ascii_lowercase()).as_deref() != Some("oauth") {
        return None;
    }
    if parsed.path().trim_end_matches('/') != "/callback" {
        return None;
    }
    if parsed.fragment().is_some() {
        return None;
    }
    let has_code = parsed
        .query_pairs()
        .any(|(k, v)| (k == "code" || k == "error") && !v.trim().is_empty());
    if !has_code {
        return None;
    }
    Some(trimmed.to_string())
}

/// Processes any incoming `bytune://` deep link URL (from cold launch, warm launch, or macOS open-url).
pub fn handle_deep_link_url(app: &AppHandle, url: &str) {
    if let Some(code) = parse_room_invite(url) {
        let state = app.state::<AppState>();
        state.deeplink.set_invite(code);
        let _ = app.emit_to("main", "room:invite", ());
        return;
    }

    if let Some(valid_oauth) = validate_oauth_callback_url(url) {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let state = handle.state::<AppState>();
                if let Err(err) = state
                    .sidecar
                    .call("auth:oauthCallback", vec![Value::String(valid_oauth)])
                    .await
                {
                    eprintln!("[bytune] oauth callback failed: {err}");
                }
            });
        }
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = app.emit_to("main", "auth:oauthCallback", Value::String(valid_oauth));
        }
    }
}

#[tauri::command]
pub fn room_take_invite(window: Window, state: State<'_, AppState>) -> Result<Option<String>, String> {
    crate::require_main_window(&window)?;
    Ok(state.deeplink.take_invite())
}

#[cfg(test)]
mod tests {
    use super::{parse_room_invite, validate_oauth_callback_url};

    #[test]
    fn parses_valid_room_invite_urls() {
        assert_eq!(parse_room_invite("bytune://room/ab3d9k"), Some("AB3D9K".to_string()));
        assert_eq!(parse_room_invite("BYTUNE://room/XYZ-123/"), Some("XYZ123".to_string()));
        assert_eq!(parse_room_invite("bytune://room/"), None);
        assert_eq!(parse_room_invite("bytune://room/a/b"), None);
        assert_eq!(parse_room_invite("https://bytune.space/room/AB3D9K"), None);
    }

    #[test]
    fn validates_oauth_callback_strictly() {
        assert!(validate_oauth_callback_url("bytune://oauth/callback?code=abc123").is_some());
        assert!(validate_oauth_callback_url("bytune://oauth/callback?error=access_denied").is_some());
        // Reject fragments, wrong host/path, missing code, or foreign schemes
        assert!(validate_oauth_callback_url("bytune://oauth/callback?code=abc#token=evil").is_none());
        assert!(validate_oauth_callback_url("bytune://oauth/other?code=abc").is_none());
        assert!(validate_oauth_callback_url("bytune://evil/callback?code=abc").is_none());
        assert!(validate_oauth_callback_url("bytune://oauth/callback").is_none());
        assert!(validate_oauth_callback_url("https://oauth/callback?code=abc").is_none());
    }
}
