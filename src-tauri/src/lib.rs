#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod auth_window;
pub mod deeplink;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod discord_rpc;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod external;
pub mod files;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod linux_log;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod media;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod menu;
pub mod mobile_bridge;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod pip;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod sidecar;
pub mod stream_proxy;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod updater;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod window;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::sync::atomic::Ordering;
use std::sync::Arc;

use serde::Serialize;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use serde_json::Value;
use tauri::{Manager, State, Window};
use tauri_plugin_deep_link::DeepLinkExt;
use tokio::sync::OnceCell;

use crate::deeplink::DeepLinkState;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use crate::discord_rpc::DiscordRpcManager;
use crate::files::FilesState;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use crate::media::MediaControlsManager;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use crate::menu::MenuStateStore;
use crate::mobile_bridge::MobileBridgeState;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use crate::pip::PipManager;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use crate::sidecar::{SidecarManager, SidecarStreamBackend};
use crate::stream_proxy::StreamProxy;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use crate::updater::UpdaterManager;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use crate::window::WindowManager;

#[derive(Debug, Clone, Serialize)]
pub struct RuntimeVersions {
    pub app: String,
    pub electron: String,
    pub chrome: String,
    pub node: String,
    pub tauri: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RuntimeInfo {
    pub platform: String,
    pub versions: RuntimeVersions,
}

pub struct AppState {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub sidecar: Arc<SidecarManager>,
    pub mobile: Arc<MobileBridgeState>,
    pub proxy: OnceCell<StreamProxy>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub window: WindowManager,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub pip: PipManager,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub menu: MenuStateStore,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub media: Arc<MediaControlsManager>,
    pub files: FilesState,
    pub deeplink: DeepLinkState,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub updater: Arc<UpdaterManager>,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub discord: Arc<DiscordRpcManager>,
}

impl AppState {
    pub async fn ensure_proxy(&self) -> Result<StreamProxy, String> {
        let proxy = self
            .proxy
            .get_or_try_init(|| async {
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                let backend: Arc<dyn crate::stream_proxy::StreamBackend> =
                    Arc::new(SidecarStreamBackend(Arc::clone(&self.sidecar)));
                #[cfg(any(target_os = "android", target_os = "ios"))]
                let backend: Arc<dyn crate::stream_proxy::StreamBackend> =
                    Arc::new(crate::mobile_bridge::IosStreamBackend {
                        cache: Arc::clone(&self.mobile.queue_cache),
                        prefer_mp4: true,
                    });
                StreamProxy::start(backend).await
            })
            .await?;
        Ok(proxy.clone())
    }
}

/// Maps Rust's `std::env::consts::OS` to the platform string expected by `src/lib/platform.ts`.
pub fn node_platform_name(os: &str) -> &'static str {
    match os {
        "windows" => "win32",
        "macos" => "darwin",
        "ios" => "ios",
        "android" => "android",
        "linux" => "linux",
        _ => "win32",
    }
}

pub fn build_runtime_info(app: &tauri::AppHandle) -> RuntimeInfo {
    RuntimeInfo {
        platform: node_platform_name(std::env::consts::OS).to_string(),
        versions: RuntimeVersions {
            app: app.package_info().version.to_string(),
            electron: String::new(),
            chrome: String::new(),
            node: String::new(),
            tauri: tauri::VERSION.to_string(),
        },
    }
}

pub fn runtime_init_script(info: &RuntimeInfo) -> String {
    let serialized = serde_json::to_string(info).unwrap_or_else(|_| "{}".to_string());
    format!("window.__BYTUNE_RUNTIME__ = {serialized};")
}

#[tauri::command]
fn get_runtime_info(app: tauri::AppHandle) -> RuntimeInfo {
    build_runtime_info(&app)
}

/// Main-window-only guard matching `electron/main.ts` (`isTrustedSender(event, mainWindow)`).
pub fn require_main_window(window: &Window) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Untrusted IPC sender".to_string());
    }
    Ok(())
}

/// Generic sidecar RPC dispatcher for main-window commands (Desktop only).
#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
async fn sidecar_call(
    window: Window,
    state: State<'_, AppState>,
    method: String,
    params: Vec<Value>,
) -> Result<Value, String> {
    require_main_window(&window)?;
    if method.starts_with("stream:")
        || method.starts_with("persist:")
        || method == "init"
        || method == "app:shutdown"
        || method == "app:approveDir"
        || method == "spotify:adoptCookie"
        || method == "apple:adoptToken"
    {
        return Err("Method not allowed".to_string());
    }
    state.sidecar.call(&method, params).await
}

/// Resolves a YouTube track id into a local `127.0.0.1` Rust stream proxy URL.
#[tauri::command]
async fn music_stream(
    window: Window,
    state: State<'_, AppState>,
    id: String,
    force_rotate: Option<bool>,
    quality: Option<String>,
) -> Result<String, String> {
    require_main_window(&window)?;
    let valid_id = id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !valid_id {
        return Err("Invalid track id".to_string());
    }
    let proxy = state.ensure_proxy().await?;
    let retry = force_rotate.unwrap_or(false);
    if retry {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let _ = state
            .sidecar
            .call("stream:retry", vec![Value::String(id.clone())])
            .await;
        #[cfg(any(target_os = "android", target_os = "ios"))]
        state.mobile.queue_cache.invalidate_stream(&id);
    }
    let max_kbps = match quality.as_deref() {
        Some("low") => Some(64),
        _ => None,
    };
    Ok(proxy.proxy_url_for(&id, retry, max_kbps))
}

/// Resolves a local library track id into a `127.0.0.1` Rust stream proxy URL.
#[tauri::command]
async fn library_track_url(
    window: Window,
    state: State<'_, AppState>,
    id: String,
) -> Result<Option<String>, String> {
    require_main_window(&window)?;
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let found = state
            .sidecar
            .call("stream:lookupLocal", vec![Value::String(id.clone())])
            .await?;
        if found.as_str().is_none() {
            return Ok(None);
        }
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        if state.mobile.queue_cache.lookup_local(&id).is_none() {
            return Ok(None);
        }
    }
    let proxy = state.ensure_proxy().await?;
    Ok(Some(proxy.proxy_url_for_local(&id)))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_bytune_audio::init())
        .plugin(tauri_plugin_bytune_auth::init())
        .plugin(tauri_plugin_bytune_files::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            window::show_main_window(app);
            for arg in &argv {
                if arg.to_ascii_lowercase().starts_with("bytune://") {
                    deeplink::handle_deep_link_url(app, arg);
                }
            }
            let audio = files::audio_files_in(if argv.len() > 1 { &argv[1..] } else { &[] });
            files::queue_open_files(app, audio);
        }))
        .register_uri_scheme_protocol("localart", |ctx, request| {
            files::handle_localart_request(ctx.app_handle(), request)
        })
        .on_menu_event(|app, event| {
            menu::handle_menu_event(app, event.id().as_ref());
        })
        .invoke_handler(tauri::generate_handler![
            get_runtime_info,
            sidecar_call,
            music_stream,
            library_track_url,
            // Cross-platform mobile_bridge commands
            mobile_bridge::mobile_runtime_init,
            mobile_bridge::mobile_net_fetch,
            mobile_bridge::mobile_store_snapshot,
            mobile_bridge::mobile_store_read,
            mobile_bridge::mobile_store_write_atomic,
            mobile_bridge::mobile_store_delete,
            mobile_bridge::mobile_store_reset,
            mobile_bridge::mobile_crypto_seal,
            mobile_bridge::mobile_crypto_open,
            mobile_bridge::mobile_gzip_compress,
            mobile_bridge::mobile_gzip_decompress,
            mobile_bridge::mobile_local_scan_tags,
            mobile_bridge::mobile_local_art_bytes,
            mobile_bridge::mobile_local_register,
            mobile_bridge::mobile_downloads_register,
            mobile_bridge::mobile_download_start,
            mobile_bridge::mobile_download_cancel,
            mobile_bridge::mobile_queue_sync,
            mobile_bridge::mobile_queue_get_window,
            mobile_bridge::mobile_stream_cache_put,
            mobile_bridge::mobile_innertube_set_context,
            // Window & input
            window::window_activity_get,
            window::window_intro_done,
            window::window_set_overlay_chrome,
            window::input_natural_scrolling,
            // PiP miniplayer
            pip::pip_toggle,
            pip::pip_is_open,
            pip::pip_close,
            pip::pip_minimize,
            pip::pip_set_compact,
            pip::pip_show_main,
            pip::pip_send_state,
            pip::pip_send_command,
            // Menu & media controls
            menu::menu_push_state,
            media::media_set_metadata,
            media::media_set_position,
            // Files, dialogs & Replay export
            files::files_take,
            files::app_pick_folder,
            files::app_reveal_path,
            files::app_open_path,
            files::playlist_export,
            files::playlist_import,
            files::replay_save_image,
            files::replay_copy_image,
            // Deep link & Rooms
            deeplink::room_take_invite,
            // Native auth windows (HttpOnly cookies)
            auth_window::spotify_connect,
            auth_window::apple_connect,
            // Updater
            updater::updates_state,
            updater::updates_check,
            updater::updates_install,
            updater::updates_restart,
            // Discord Rich Presence
            discord_rpc::discord_rpc_update_config,
            discord_rpc::discord_rpc_set_activity,
            discord_rpc::discord_rpc_clear_activity,
            discord_rpc::discord_rpc_get_status,
            discord_rpc::discord_rpc_reconnect,
            discord_rpc::discord_rpc_reply_join_request,
            discord_rpc::discord_rpc_take_pending_join,
            // Linux diagnostic log (no-op elsewhere)
            linux_log::linux_log_error,
        ])
        .setup(|app| {
            linux_log::init(&app.package_info().version.to_string());
            let handle = app.handle().clone();
            let updater_plugin_ready = match app.config().plugins.0.get("updater") {
                Some(v) if !v.is_null() => match handle.plugin(tauri_plugin_updater::Builder::new().build()) {
                    Ok(()) => true,
                    Err(err) => {
                        eprintln!("[bytune] updater plugin disabled: {err}");
                        false
                    }
                },
                _ => false,
            };
            let sidecar = SidecarManager::new(handle.clone());
            let media_mgr = MediaControlsManager::new(handle.clone());
            let updater_mgr = UpdaterManager::new(app.package_info().version.to_string(), updater_plugin_ready);
            let discord_mgr = DiscordRpcManager::new(handle.clone());

            let state = AppState {
                sidecar: Arc::clone(&sidecar),
                mobile: Arc::new(MobileBridgeState::default()),
                proxy: OnceCell::new(),
                window: WindowManager::default(),
                pip: PipManager::default(),
                menu: MenuStateStore::default(),
                media: Arc::clone(&media_mgr),
                files: FilesState::default(),
                deeplink: DeepLinkState::default(),
                updater: Arc::clone(&updater_mgr),
                discord: Arc::clone(&discord_mgr),
            };
            app.manage(state);

            window::create_windows_tray(&handle);
            window::install_power_monitor(&handle);
            media_mgr.start();
            updater_mgr.start_background_checks(handle.clone());

            let dl_handle = handle.clone();
            app.deep_link().on_open_url(move |event| {
                window::show_main_window(&dl_handle);
                for url in event.urls() {
                    deeplink::handle_deep_link_url(&dl_handle, url.as_str());
                }
            });

            // The deb, rpm and pacman packages install a desktop entry for bytune:// links; a bare
            // AppImage has none, so it registers itself.
            #[cfg(target_os = "linux")]
            if std::env::var_os("APPIMAGE").is_some_and(|v| !v.is_empty()) {
                let reg_handle = handle.clone();
                std::thread::spawn(move || {
                    if let Err(err) = reg_handle.deep_link().register_all() {
                        linux_log::log_line("deeplink", &format!("bytune:// registration failed: {err}"));
                    }
                    external::use_own_link_handler(&reg_handle);
                });
            }

            let boot_args: Vec<String> = std::env::args().skip(1).collect();
            for arg in &boot_args {
                if arg.to_ascii_lowercase().starts_with("bytune://") {
                    deeplink::handle_deep_link_url(&handle, arg);
                }
            }
            let boot_audio = files::audio_files_in(&boot_args);
            files::queue_open_files(&handle, boot_audio);

            let bg_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                let st = bg_handle.state::<AppState>();
                if let Err(err) = st.sidecar.ensure_started().await {
                    eprintln!("[bytune] sidecar startup deferred/failed: {err}");
                    linux_log::log_line("sidecar", &format!("startup failed: {err}"));
                }
                if let Err(err) = st.ensure_proxy().await {
                    eprintln!("[bytune] stream proxy startup failed: {err}");
                    linux_log::log_line("proxy", &format!("startup failed: {err}"));
                }
            });

            if let Err(err) = window::create_main_window(&handle) {
                linux_log::log_line("window", &format!("create_main_window failed: {err}"));
                return Err(err.into());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building ByTune");

    app.run(|app_handle, event| match event {
        tauri::RunEvent::ExitRequested { .. } => {
            let st = app_handle.state::<AppState>();
            st.window.quitting.store(true, Ordering::SeqCst);
        }
        tauri::RunEvent::Exit => {
            let st = app_handle.state::<AppState>();
            st.window.quitting.store(true, Ordering::SeqCst);
            st.discord.shutdown();
            let sidecar = Arc::clone(&st.sidecar);
            let media = Arc::clone(&st.media);
            tauri::async_runtime::block_on(async move {
                media.stop().await;
                sidecar.shutdown().await;
            });
            #[cfg(target_os = "linux")]
            window::end_web_processes();
        }
        _ => {}
    });
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_bytune_audio::init())
        .plugin(tauri_plugin_bytune_auth::init())
        .plugin(tauri_plugin_bytune_files::init())
        .register_uri_scheme_protocol("localart", |ctx, request| {
            files::handle_localart_request(ctx.app_handle(), request)
        })
        .invoke_handler(tauri::generate_handler![
            get_runtime_info,
            music_stream,
            library_track_url,
            mobile_bridge::mobile_runtime_init,
            mobile_bridge::mobile_net_fetch,
            mobile_bridge::mobile_store_snapshot,
            mobile_bridge::mobile_store_read,
            mobile_bridge::mobile_store_write_atomic,
            mobile_bridge::mobile_store_delete,
            mobile_bridge::mobile_store_reset,
            mobile_bridge::mobile_crypto_seal,
            mobile_bridge::mobile_crypto_open,
            mobile_bridge::mobile_gzip_compress,
            mobile_bridge::mobile_gzip_decompress,
            mobile_bridge::mobile_local_scan_tags,
            mobile_bridge::mobile_local_art_bytes,
            mobile_bridge::mobile_local_register,
            mobile_bridge::mobile_downloads_register,
            mobile_bridge::mobile_download_start,
            mobile_bridge::mobile_download_cancel,
            mobile_bridge::mobile_queue_sync,
            mobile_bridge::mobile_queue_get_window,
            mobile_bridge::mobile_stream_cache_put,
            mobile_bridge::mobile_innertube_set_context,
            files::files_take,
            files::app_pick_folder,
            files::app_reveal_path,
            files::app_open_path,
            files::playlist_export,
            files::playlist_import,
            files::replay_save_image,
            files::mobile_opened_take,
            files::mobile_opened_forget,
            deeplink::room_take_invite,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let state = AppState {
                mobile: Arc::new(MobileBridgeState::default()),
                proxy: OnceCell::new(),
                files: FilesState::default(),
                deeplink: DeepLinkState::default(),
            };
            app.manage(state);

            let dl_handle = handle.clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    deeplink::handle_deep_link_url(&dl_handle, url.as_str());
                }
            });

            let bg_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                let st = bg_handle.state::<AppState>();
                if let Err(err) = st.ensure_proxy().await {
                    eprintln!("[bytune] mobile stream proxy startup failed: {err}");
                }
            });

            if app.get_webview_window("main").is_none() {
                let init_script = runtime_init_script(&build_runtime_info(&handle));
                tauri::WebviewWindowBuilder::new(
                    app,
                    "main",
                    tauri::WebviewUrl::App("index.html".into()),
                )
                .initialization_script(&init_script)
                .build()?;
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building ByTune Mobile");

    app.run(|_app_handle, _event| {
        // "Open with ByTune". A bytune:// link comes here too, and the deep-link plugin already has it.
        #[cfg(target_os = "android")]
        if let tauri::RunEvent::Opened { urls } = _event {
            files::queue_opened_urls(_app_handle, urls);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::node_platform_name;

    #[test]
    fn maps_os_names_to_node_platform_contract() {
        assert_eq!(node_platform_name("windows"), "win32");
        assert_eq!(node_platform_name("macos"), "darwin");
        assert_eq!(node_platform_name("ios"), "ios");
        assert_eq!(node_platform_name("android"), "android");
        assert_eq!(node_platform_name("linux"), "linux");
    }
}
