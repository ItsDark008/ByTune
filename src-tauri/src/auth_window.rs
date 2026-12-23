//! Isolated native WebView sign-in windows for Spotify and Apple Music.
//!
//! Security guarantees (matching `electron/spotify.ts` & `electron/apple-music.ts`):
//! - Uses an ephemeral incognito WebView (`incognito(true)`).
//! - Enforces strict HTTPS host allowlist via `.on_navigation(...)`.
//! - Reads `HttpOnly` cookies (`sp_dc` / `media-user-token`) via Tauri v2's native
//!   Rust WebView cookie API (`webview.cookies_for_url(...)` / `webview.cookies()`),
//!   NEVER `document.cookie`.
//! - Clears all browsing data and closes the auth window immediately after capture.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder, Window, WindowEvent};
use tokio::sync::{oneshot, Mutex};
use url::Url;

use crate::AppState;

const SPOTIFY_LOGIN_URL: &str = "https://accounts.spotify.com/login?continue=https%3A%2F%2Fopen.spotify.com%2F";
const APPLE_LOGIN_URL: &str = "https://music.apple.com/us/browse";
static AUTH_SESSION_SEQ: AtomicU64 = AtomicU64::new(1);

fn desktop_chrome_ua() -> &'static str {
    if cfg!(target_os = "macos") {
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
    } else if cfg!(target_os = "linux") {
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
    } else {
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
    }
}

/// Pure domain suffix check: matches exact domain or any subdomain (e.g. `open.spotify.com` matches `spotify.com`).
pub fn domain_matches(host: &str, root: &str) -> bool {
    let h = host.trim_start_matches('.').to_ascii_lowercase();
    let r = root.to_ascii_lowercase();
    h == r || h.ends_with(&format!(".{r}"))
}

/// Spotify sign-in host allowlist (allows `about:blank`, Spotify, OAuth providers, and bot-challenge hosts).
pub fn is_spotify_sign_in_url(raw: &str) -> bool {
    if raw == "about:blank" {
        return true;
    }
    let Ok(u) = Url::parse(raw) else {
        return false;
    };
    if u.scheme() != "https" {
        return false;
    }
    let Some(host) = u.host_str() else {
        return false;
    };
    let h = host.to_ascii_lowercase();
    domain_matches(&h, "spotify.com")
        || domain_matches(&h, "google.com")
        || domain_matches(&h, "gstatic.com")
        || domain_matches(&h, "googleapis.com")
        || domain_matches(&h, "apple.com")
        || domain_matches(&h, "facebook.com")
        || domain_matches(&h, "cloudflare.com")
        || domain_matches(&h, "hcaptcha.com")
        || domain_matches(&h, "recaptcha.net")
        || domain_matches(&h, "arkoselabs.com")
}

/// Apple Music sign-in host allowlist (allows `about:blank` and Apple sign-in hosts).
pub fn is_apple_sign_in_url(raw: &str) -> bool {
    if raw == "about:blank" {
        return true;
    }
    let Ok(u) = Url::parse(raw) else {
        return false;
    };
    if u.scheme() != "https" {
        return false;
    }
    let Some(host) = u.host_str() else {
        return false;
    };
    domain_matches(host, "apple.com")
        || domain_matches(host, "icloud.com")
        || domain_matches(host, "mzstatic.com")
}

/// Validates RFC 6265 cookie-value characters and length (20..=8192).
pub fn is_valid_cookie_value(val: &str) -> bool {
    if !(20..=8192).contains(&val.len()) {
        return false;
    }
    val.bytes()
        .all(|b| b == 0x21 || (0x23..=0x2B).contains(&b) || (0x2D..=0x3A).contains(&b) || (0x3C..=0x5B).contains(&b) || (0x5D..=0x7E).contains(&b))
}

#[derive(Clone, Copy)]
enum Provider {
    Spotify,
    Apple,
}

impl Provider {
    fn label(self) -> &'static str {
        match self {
            Provider::Spotify => "auth-spotify",
            Provider::Apple => "auth-apple",
        }
    }

    fn title(self) -> &'static str {
        match self {
            Provider::Spotify => "Connect Spotify",
            Provider::Apple => "Connect Apple Music",
        }
    }

    fn start_url(self) -> &'static str {
        match self {
            Provider::Spotify => SPOTIFY_LOGIN_URL,
            Provider::Apple => APPLE_LOGIN_URL,
        }
    }

    fn size(self) -> (f64, f64) {
        match self {
            Provider::Spotify => (480.0, 760.0),
            Provider::Apple => (1040.0, 780.0),
        }
    }

    fn cookie_name(self) -> &'static str {
        match self {
            Provider::Spotify => "sp_dc",
            Provider::Apple => "media-user-token",
        }
    }

    fn cookie_domain(self) -> &'static str {
        match self {
            Provider::Spotify => "spotify.com",
            Provider::Apple => "apple.com",
        }
    }

    fn cookie_probe_urls(self) -> &'static [&'static str] {
        match self {
            Provider::Spotify => &["https://open.spotify.com/", "https://accounts.spotify.com/"],
            Provider::Apple => &["https://music.apple.com/", "https://amp-api.music.apple.com/"],
        }
    }

    fn allow_url(self, url: &str) -> bool {
        match self {
            Provider::Spotify => is_spotify_sign_in_url(url),
            Provider::Apple => is_apple_sign_in_url(url),
        }
    }

    fn adopt_rpc(self) -> &'static str {
        match self {
            Provider::Spotify => "spotify:adoptCookie",
            Provider::Apple => "apple:adoptToken",
        }
    }

    fn status_rpc(self) -> &'static str {
        match self {
            Provider::Spotify => "spotify:status",
            Provider::Apple => "apple:status",
        }
    }
}

async fn run_auth_flow(app: &AppHandle, state: &AppState, provider: Provider) -> Result<Value, String> {
    let label = provider.label();
    if let Some(existing) = app.get_webview_window(label) {
        let _ = existing.set_focus();
        return state.sidecar.call(provider.status_rpc(), vec![]).await;
    }

    let start_url = Url::parse(provider.start_url()).map_err(|e| e.to_string())?;
    let (w, h) = provider.size();
    let seq = AUTH_SESSION_SEQ.fetch_add(1, Ordering::SeqCst);
    #[cfg(target_os = "windows")]
    let temp_profile_dir = {
        let dir = std::env::temp_dir().join(format!(
            "bytune-{}-{}-{}",
            label,
            std::process::id(),
            seq
        ));
        let _ = std::fs::create_dir_all(&dir);
        dir
    };
    #[cfg(not(target_os = "windows"))]
    let _ = seq;

    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::External(start_url))
        .title(provider.title())
        .inner_size(w, h)
        .resizable(true)
        .user_agent(desktop_chrome_ua())
        .on_navigation(move |url| provider.allow_url(url.as_str()));

    // On macOS (WKWebView) and Linux (WebKitGTK), use native ephemeral incognito
    // storage so auth cookies stay in memory and are never written to /tmp.
    // On Windows, WebView2 uses a dedicated ephemeral profile directory so it never
    // shares cookies with the main app or hits WebView2's incognito-environment conflict.
    #[cfg(not(target_os = "windows"))]
    {
        builder = builder.incognito(true);
    }
    #[cfg(target_os = "windows")]
    {
        builder = builder.data_directory(temp_profile_dir.clone());
    }

    let win = builder.build().map_err(|e| format!("failed to open auth window: {e}"))?;

    let closing = Arc::new(AtomicBool::new(false));
    let (close_tx, mut close_rx) = oneshot::channel::<()>();
    let close_tx = Arc::new(Mutex::new(Some(close_tx)));
    let close_tx_evt = Arc::clone(&close_tx);
    let closing_evt = Arc::clone(&closing);
    win.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed | WindowEvent::CloseRequested { .. }) {
            closing_evt.store(true, Ordering::SeqCst);
            if let Ok(mut guard) = close_tx_evt.try_lock() {
                if let Some(tx) = guard.take() {
                    let _ = tx.send(());
                }
            }
        }
    });

    // Poll native Rust WebView cookies (HttpOnly-safe) until the target cookie appears or the window closes.
    // On Linux WebKitGTK, wry's cookie getters spin a nested `gtk::main_iteration()` loop,
    // so check `closing` immediately before every call and poll at a gentler cadence.
    let poll_interval = if cfg!(target_os = "linux") {
        Duration::from_millis(700)
    } else {
        Duration::from_millis(350)
    };
    let mut tick: u32 = 0;
    let captured: Option<String> = loop {
        if closing.load(Ordering::SeqCst) || close_rx.try_recv().is_ok() {
            break None;
        }
        let Some(live_win) = app.get_webview_window(label) else {
            break None;
        };

        let mut found: Option<String> = None;
        for probe in provider.cookie_probe_urls() {
            if closing.load(Ordering::SeqCst) {
                break;
            }
            if let Ok(probe_url) = Url::parse(probe) {
                if let Ok(cookies) = live_win.cookies_for_url(probe_url) {
                    for c in cookies {
                        let domain = c.domain().unwrap_or(provider.cookie_domain());
                        if c.name() == provider.cookie_name()
                            && domain_matches(domain, provider.cookie_domain())
                            && is_valid_cookie_value(c.value())
                        {
                            found = Some(c.value().to_string());
                            break;
                        }
                    }
                }
            }
            if found.is_some() {
                break;
            }
        }
        // Fallback: enumerate all cookies in the isolated incognito store if `cookies_for_url` missed subdomain scope.
        // On Linux run this heavier full-jar scan only every 3rd poll to minimize nested GTK main-loop ticks.
        let run_full_scan = !cfg!(target_os = "linux") || (tick % 3 == 2);
        tick = tick.wrapping_add(1);
        if found.is_none() && run_full_scan && !closing.load(Ordering::SeqCst) {
            if let Ok(all_cookies) = live_win.cookies() {
                for c in all_cookies {
                    let domain = c.domain().unwrap_or("");
                    if c.name() == provider.cookie_name()
                        && domain_matches(domain, provider.cookie_domain())
                        && is_valid_cookie_value(c.value())
                    {
                        found = Some(c.value().to_string());
                        break;
                    }
                }
            }
        }

        if let Some(val) = found {
            break Some(val);
        }

        tokio::select! {
            _ = &mut close_rx => break None,
            _ = tokio::time::sleep(poll_interval) => {}
        }
    };

    // Always wipe browsing data and close the isolated auth window (plus remove Windows temp profile dir).
    if let Some(live_win) = app.get_webview_window(label) {
        let _ = live_win.clear_all_browsing_data();
        let _ = live_win.destroy();
    }
    #[cfg(target_os = "windows")]
    {
        let dir_to_clean = temp_profile_dir.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(800)).await;
            let _ = std::fs::remove_dir_all(&dir_to_clean);
        });
    }

    if let Some(secret_val) = captured {
        state
            .sidecar
            .call(provider.adopt_rpc(), vec![Value::String(secret_val)])
            .await
    } else {
        state.sidecar.call(provider.status_rpc(), vec![]).await
    }
}

#[tauri::command]
pub async fn spotify_connect(
    app: AppHandle,
    window: Window,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    crate::require_main_window(&window)?;
    run_auth_flow(&app, &state, Provider::Spotify).await
}

#[tauri::command]
pub async fn apple_connect(
    app: AppHandle,
    window: Window,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    crate::require_main_window(&window)?;
    run_auth_flow(&app, &state, Provider::Apple).await
}

#[cfg(test)]
mod tests {
    use super::{domain_matches, is_apple_sign_in_url, is_spotify_sign_in_url, is_valid_cookie_value};

    #[test]
    fn enforces_spotify_sign_in_allowlist() {
        assert!(is_spotify_sign_in_url("https://accounts.spotify.com/login"));
        assert!(is_spotify_sign_in_url("https://open.spotify.com/"));
        assert!(is_spotify_sign_in_url("https://accounts.google.com/o/oauth2/v2/auth"));
        assert!(is_spotify_sign_in_url("https://appleid.apple.com/auth/authorize"));
        assert!(is_spotify_sign_in_url("https://www.facebook.com/login.php"));
        // Reject HTTP, spoofed subdomains, and unrelated domains
        assert!(!is_spotify_sign_in_url("http://accounts.spotify.com/login"));
        assert!(!is_spotify_sign_in_url("https://spotify.com.evil.example/login"));
        assert!(!is_spotify_sign_in_url("https://evil.com/"));
    }

    #[test]
    fn enforces_apple_sign_in_allowlist() {
        assert!(is_apple_sign_in_url("https://music.apple.com/us/browse"));
        assert!(is_apple_sign_in_url("https://idmsa.apple.com/appleauth/auth/signin"));
        assert!(is_apple_sign_in_url("https://www.icloud.com/"));
        assert!(!is_apple_sign_in_url("http://music.apple.com/us/browse"));
        assert!(!is_apple_sign_in_url("https://apple.com.attacker.test/"));
    }

    #[test]
    fn validates_cookie_values_and_domains() {
        assert!(domain_matches(".spotify.com", "spotify.com"));
        assert!(domain_matches("open.spotify.com", "spotify.com"));
        assert!(!domain_matches("notspotify.com", "spotify.com"));
        assert!(is_valid_cookie_value("AQA1234567890_abcdef-1234567890"));
        assert!(!is_valid_cookie_value("too_short"));
        assert!(!is_valid_cookie_value("contains space 12345678901234567890"));
        assert!(!is_valid_cookie_value("contains;semicolon12345678901234567890"));
    }
}
