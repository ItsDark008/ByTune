//! Application update checker & installer (GitHub `/releases/latest` + `tauri-plugin-updater`).
//!
//! Mirrors `electron/updater.ts`:
//! - Checks GitHub `/releases/latest` via manual redirect (no API rate limit) 20s after launch,
//!   every 6 hours, and on manual "Check for updates".
//! - Emits `updates:changed` with the exact `UpdateState` JSON contract.
//! - Notifies once per version via `tauri-plugin-notification`.
//! - Installs via `tauri-plugin-updater` when configured, falling back to opening `page`
//!   (`https://bytune.space` or GitHub releases on Linux) on macOS, dev builds, or error.

use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, Window};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tokio::sync::Mutex;

use crate::AppState;

pub const RELEASES_URL: &str = "https://github.com/ItsDark008/ByTune/releases";
pub const DOWNLOAD_PAGE: &str = "https://github.com/ItsDark008/ByTune/releases/latest";
const FIRST_CHECK_SECS: u64 = 20;
const CHECK_EVERY_SECS: u64 = 6 * 60 * 60;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    pub status: String,
    pub current: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub installs: bool,
    pub page: String,
}

fn parse_semver_parts(v: &str) -> Option<[u64; 3]> {
    let s = v.trim().strip_prefix('v').unwrap_or(v.trim());
    let mut iter = s.split('.');
    let major = iter.next()?.parse::<u64>().ok()?;
    let minor = iter.next()?.parse::<u64>().ok()?;
    let patch = iter.next()?.parse::<u64>().ok()?;
    if iter.next().is_some() {
        return None;
    }
    Some([major, minor, patch])
}

/// Returns `tag` as `"X.Y.Z"` when it is strictly ahead of `current`, else `None`.
pub fn newer_version(tag: &str, current: &str) -> Option<String> {
    let a = parse_semver_parts(tag)?;
    let b = parse_semver_parts(current)?;
    for i in 0..3 {
        if a[i] != b[i] {
            return if a[i] > b[i] {
                Some(format!("{}.{}.{}", a[0], a[1], a[2]))
            } else {
                None
            };
        }
    }
    None
}

/// Extracts the release tag from GitHub's `/releases/latest` `Location` header
/// (e.g. `https://github.com/.../releases/tag/v1.4.0` -> `Some("v1.4.0")`).
pub fn tag_from_location(location: Option<&str>) -> Option<String> {
    let loc = location?;
    let marker = "/releases/tag/";
    let idx = loc.rfind(marker)?;
    let tail = &loc[idx + marker.len()..];
    let end = tail.find(['?', '#', '/']).unwrap_or(tail.len());
    let raw = &tail[..end];
    if raw.is_empty() {
        return None;
    }
    Some(url::form_urlencoded::parse(raw.as_bytes()).next().map(|(k, _)| k.into_owned()).unwrap_or_else(|| raw.to_string()))
}

/// Where to download manually: `https://bytune.space`, except on Linux where GitHub releases
/// hosts AppImage/deb/rpm directly.
pub fn download_page(platform: &str) -> String {
    if platform == "linux" {
        format!("{RELEASES_URL}/latest")
    } else {
        DOWNLOAD_PAGE.to_string()
    }
}

/// Whether in-app self-update installation is supported on this platform/package.
/// On Linux, `tauri-plugin-updater` only self-updates AppImages (`APPIMAGE` env set);
/// `.deb`, `.rpm`, and AUR/pacman installs fall back to opening the GitHub release page.
pub fn can_self_install(platform: &str, plugin_enabled: bool, is_debug: bool, has_appimage: bool) -> bool {
    if !plugin_enabled || is_debug {
        return false;
    }
    match platform {
        "win32" => true,
        "linux" => has_appimage,
        _ => false,
    }
}

pub struct UpdaterManager {
    plugin_enabled: bool,
    state: Mutex<UpdateState>,
    checking: Mutex<bool>,
}

impl UpdaterManager {
    pub fn new(app_version: String, plugin_enabled: bool) -> Arc<Self> {
        let test_ver = if cfg!(debug_assertions) {
            std::env::var("BYTUNE_UPDATE_TEST_VERSION").ok().filter(|s| !s.trim().is_empty())
        } else {
            None
        };
        let current = test_ver.unwrap_or(app_version);
        let platform = crate::node_platform_name(std::env::consts::OS);
        let has_appimage = std::env::var_os("APPIMAGE")
            .map(|v| !v.is_empty())
            .unwrap_or(false);
        let installs = can_self_install(platform, plugin_enabled, cfg!(debug_assertions), has_appimage);
        Arc::new(Self {
            plugin_enabled,
            state: Mutex::new(UpdateState {
                status: "idle".to_string(),
                current,
                version: None,
                percent: None,
                error: None,
                installs,
                page: download_page(platform),
            }),
            checking: Mutex::new(false),
        })
    }

    fn enabled(&self) -> bool {
        !cfg!(debug_assertions)
            || std::env::var("BYTUNE_UPDATE_TEST_VERSION")
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false)
    }

    pub async fn snapshot(&self) -> UpdateState {
        self.state.lock().await.clone()
    }

    async fn update_and_emit(&self, app: &AppHandle, f: impl FnOnce(&mut UpdateState)) {
        let snapshot = {
            let mut guard = self.state.lock().await;
            f(&mut guard);
            guard.clone()
        };
        let _ = app.emit_to("main", "updates:changed", snapshot);
    }

    pub fn start_background_checks(self: &Arc<Self>, app: AppHandle) {
        if !self.enabled() {
            return;
        }
        let mgr = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(FIRST_CHECK_SECS)).await;
            mgr.check_for_updates(&app, true).await;
            let mut interval = tokio::time::interval(Duration::from_secs(CHECK_EVERY_SECS));
            interval.tick().await; // skip immediate tick
            loop {
                interval.tick().await;
                mgr.check_for_updates(&app, true).await;
            }
        });
    }

    pub async fn check_for_updates(&self, app: &AppHandle, auto: bool) {
        if !self.enabled() {
            if !auto {
                self.update_and_emit(app, |s| {
                    s.status = "error".to_string();
                    s.error = Some("Updates are checked in the installed app.".to_string());
                })
                .await;
            }
            return;
        }

        let current_snapshot = self.snapshot().await;
        if current_snapshot.status == "downloading" || current_snapshot.status == "ready" {
            return;
        }

        {
            let mut busy = self.checking.lock().await;
            if *busy {
                return;
            }
            *busy = true;
        }

        let prev_status = current_snapshot.status.clone();
        if !auto {
            self.update_and_emit(app, |s| {
                s.status = "checking".to_string();
                s.error = None;
            })
            .await;
        }

        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build();

        let result: Result<Option<String>, String> = async {
            let client = client.map_err(|e| e.to_string())?;
            let res = client
                .get(format!("{RELEASES_URL}/latest"))
                .header("User-Agent", format!("ByTune/{}", current_snapshot.current))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            let loc = res.headers().get("location").and_then(|v| v.to_str().ok());
            let tag = tag_from_location(loc).ok_or_else(|| format!("GitHub answered {}", res.status().as_u16()))?;
            Ok(newer_version(&tag, &current_snapshot.current))
        }
        .await;

        match result {
            Ok(None) => {
                self.update_and_emit(app, |s| {
                    s.status = "current".to_string();
                    s.version = None;
                    s.percent = None;
                    s.error = None;
                })
                .await;
            }
            Ok(Some(ver)) => {
                self.update_and_emit(app, |s| {
                    s.status = "available".to_string();
                    s.version = Some(ver.clone());
                    s.percent = None;
                    s.error = None;
                })
                .await;
                if auto {
                    self.notify_once(app, &ver).await;
                }
            }
            Err(err) => {
                if auto {
                    self.update_and_emit(app, |s| {
                        s.status = if prev_status == "checking" {
                            "idle".to_string()
                        } else {
                            prev_status
                        };
                    })
                    .await;
                } else {
                    self.update_and_emit(app, |s| {
                        s.status = "error".to_string();
                        s.error = Some(format!("Couldn't reach GitHub ({err})."));
                    })
                    .await;
                }
            }
        }

        *self.checking.lock().await = false;
    }

    async fn notify_once(&self, app: &AppHandle, version: &str) {
        let app_state = app.state::<AppState>();
        let saved = app_state
            .sidecar
            .call("persist:readInternal", vec![Value::String("updates".to_string())])
            .await
            .ok();
        if saved
            .as_ref()
            .and_then(|v| v.get("notified"))
            .and_then(|v| v.as_str())
            == Some(version)
        {
            return;
        }
        let _ = app_state
            .sidecar
            .call(
                "persist:writeInternalSync",
                vec![Value::String("updates".to_string()), json!({ "notified": version })],
            )
            .await;

        let installs = self.snapshot().await.installs;
        let body = if installs {
            "Click to update."
        } else {
            "Click to download it."
        };
        let _ = app
            .notification()
            .builder()
            .title(format!("ByTune {version} is available"))
            .body(body)
            .show();
    }

    pub async fn install_update(&self, app: &AppHandle) {
        let snap = self.snapshot().await;
        if snap.status == "ready" {
            self.restart_to_update(app).await;
            return;
        }
        if snap.status == "downloading" || snap.version.is_none() {
            return;
        }
        if !self.plugin_enabled || !snap.installs || snap.status == "error" {
            let _ = app.opener().open_url(&snap.page, None::<&str>);
            return;
        }

        // Try tauri-plugin-updater if an updater endpoint/pubkey is configured;
        // otherwise open the download page cleanly (matching Electron's fallback).
        use tauri_plugin_updater::UpdaterExt;
        self.update_and_emit(app, |s| {
            s.status = "downloading".to_string();
            s.percent = Some(0);
            s.error = None;
        })
        .await;

        let outcome: Result<(), String> = async {
            let updater = app.updater().map_err(|e| e.to_string())?;
            let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
                return Err("the release has no update for this app yet".to_string());
            };
            let app_clone = app.clone();
            let app_before_exit = app.clone();
            let mut downloaded: usize = 0;
            update
                .download_and_install(
                    move |chunk_len, content_len| {
                        downloaded = downloaded.saturating_add(chunk_len);
                        if let Some(total) = content_len {
                            if total > 0 {
                                let pct = ((downloaded as f64 / total as f64) * 100.0).min(99.0) as u8;
                                let handle = app_clone.clone();
                                tauri::async_runtime::spawn(async move {
                                    let st = handle.state::<AppState>();
                                    st.updater
                                        .update_and_emit(&handle, |s| {
                                            if s.status == "downloading" {
                                                s.percent = Some(pct);
                                            }
                                        })
                                        .await;
                                });
                            }
                        }
                    },
                    move || {
                        // Clear Discord RPC & drain sidecar before NSIS/updater replaces binaries.
                        let st = app_before_exit.state::<AppState>();
                        st.discord.shutdown();
                        let sidecar = Arc::clone(&st.sidecar);
                        let _ = std::thread::spawn(move || {
                            tauri::async_runtime::block_on(async move {
                                sidecar.shutdown().await;
                            });
                        })
                        .join();
                    },
                )
                .await
                .map_err(|e| e.to_string())?;
            Ok(())
        }
        .await;

        match outcome {
            Ok(()) => {
                self.update_and_emit(app, |s| {
                    s.status = "ready".to_string();
                    s.percent = Some(100);
                })
                .await;
            }
            Err(err) => {
                eprintln!("[bytune] update download failed: {err}");
                let host = url::Url::parse(&snap.page)
                    .ok()
                    .and_then(|u| u.host_str().map(|h| h.to_string()))
                    .unwrap_or_else(|| "github.com".to_string());
                self.update_and_emit(app, |s| {
                    s.status = "error".to_string();
                    s.percent = None;
                    s.error = Some(format!(
                        "The update couldn't download. Download it from {host} instead."
                    ));
                })
                .await;
            }
        }
    }

    pub async fn restart_to_update(&self, app: &AppHandle) {
        if self.snapshot().await.status != "ready" {
            return;
        }
        // Clear Discord RPC and drain all pending sidecar writes before restarting.
        let st = app.state::<AppState>();
        st.discord.shutdown();
        st.sidecar.shutdown().await;
        app.restart();
    }
}

#[tauri::command]
pub async fn updates_state(window: Window, state: State<'_, AppState>) -> Result<UpdateState, String> {
    crate::require_main_window(&window)?;
    Ok(state.updater.snapshot().await)
}

#[tauri::command]
pub async fn updates_check(
    app: AppHandle,
    window: Window,
    state: State<'_, AppState>,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    state.updater.check_for_updates(&app, false).await;
    Ok(())
}

#[tauri::command]
pub async fn updates_install(
    app: AppHandle,
    window: Window,
    state: State<'_, AppState>,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    state.updater.install_update(&app).await;
    Ok(())
}

#[tauri::command]
pub async fn updates_restart(
    app: AppHandle,
    window: Window,
    state: State<'_, AppState>,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    state.updater.restart_to_update(&app).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{can_self_install, download_page, newer_version, tag_from_location, DOWNLOAD_PAGE, RELEASES_URL};

    #[test]
    fn self_install_requires_appimage_on_linux() {
        assert!(can_self_install("win32", true, false, false));
        assert!(can_self_install("linux", true, false, true));
        assert!(!can_self_install("linux", true, false, false));
        assert!(!can_self_install("linux", false, false, true));
        assert!(!can_self_install("linux", true, true, true));
        assert!(!can_self_install("darwin", true, false, false));
    }

    #[test]
    fn compares_semver_tags_accurately() {
        assert_eq!(newer_version("v1.3.2", "1.3.1"), Some("1.3.2".to_string()));
        assert_eq!(newer_version("1.4.0", "1.3.9"), Some("1.4.0".to_string()));
        assert_eq!(newer_version("v2.0.0", "1.9.9"), Some("2.0.0".to_string()));
        assert_eq!(newer_version("v1.3.1", "1.3.1"), None);
        assert_eq!(newer_version("v1.3.0", "1.3.1"), None);
        assert_eq!(newer_version("v1.3.2-beta.1", "1.3.1"), None);
    }

    #[test]
    fn extracts_tag_from_github_redirect_location() {
        assert_eq!(
            tag_from_location(Some("https://github.com/ItsDark008/ByTune/releases/tag/v1.4.0")),
            Some("v1.4.0".to_string())
        );
        assert_eq!(
            tag_from_location(Some("https://github.com/ItsDark008/ByTune/releases/tag/v1.4.0?ref=x")),
            Some("v1.4.0".to_string())
        );
        assert_eq!(tag_from_location(Some("https://github.com/ItsDark008/ByTune/releases")), None);
        assert_eq!(tag_from_location(None), None);
    }

    #[test]
    fn resolves_platform_download_page() {
        assert_eq!(download_page("win32"), DOWNLOAD_PAGE);
        assert_eq!(download_page("darwin"), DOWNLOAD_PAGE);
        assert_eq!(download_page("linux"), format!("{RELEASES_URL}/latest"));
    }
}
