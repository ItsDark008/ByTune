pub mod sidecar;
pub mod stream_proxy;

use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;
use tauri::{Manager, State, WebviewUrl, WebviewWindowBuilder, Window};
use tokio::sync::OnceCell;

use crate::sidecar::{SidecarManager, SidecarStreamBackend};
use crate::stream_proxy::StreamProxy;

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
    pub sidecar: Arc<SidecarManager>,
    pub proxy: OnceCell<StreamProxy>,
}

impl AppState {
    pub async fn ensure_proxy(&self) -> Result<StreamProxy, String> {
        let proxy = self
            .proxy
            .get_or_try_init(|| async {
                let backend = Arc::new(SidecarStreamBackend(Arc::clone(&self.sidecar)));
                StreamProxy::start(backend).await
            })
            .await?;
        Ok(proxy.clone())
    }
}

/// Maps Rust's `std::env::consts::OS` to the Node/Electron `process.platform`
/// string expected by `src/lib/platform.ts` and the renderer.
pub fn node_platform_name(os: &str) -> &'static str {
    match os {
        "windows" => "win32",
        "macos" => "darwin",
        "linux" => "linux",
        _ => "linux",
    }
}

fn build_runtime_info(app: &tauri::AppHandle) -> RuntimeInfo {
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

#[tauri::command]
fn get_runtime_info(app: tauri::AppHandle) -> RuntimeInfo {
    build_runtime_info(&app)
}

/// Main-window-only guard matching `electron/main.ts` (`isTrustedSender(event, mainWindow)`).
fn require_main_window(window: &Window) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Untrusted IPC sender".to_string());
    }
    Ok(())
}

/// Generic sidecar RPC dispatcher for main-window commands.
#[tauri::command]
async fn sidecar_call(
    window: Window,
    state: State<'_, AppState>,
    method: String,
    params: Vec<Value>,
) -> Result<Value, String> {
    require_main_window(&window)?;
    // Internal Rust-only methods cannot be called directly from the renderer.
    if method.starts_with("stream:")
        || method.starts_with("persist:")
        || method == "init"
        || method == "app:shutdown"
        || method == "app:approveDir"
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
        let _ = state
            .sidecar
            .call("stream:retry", vec![Value::String(id.clone())])
            .await;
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
    let found = state
        .sidecar
        .call("stream:lookupLocal", vec![Value::String(id.clone())])
        .await?;
    if found.as_str().is_none() {
        return Ok(None);
    }
    let proxy = state.ensure_proxy().await?;
    Ok(Some(proxy.proxy_url_for_local(&id)))
}

fn runtime_init_script(info: &RuntimeInfo) -> String {
    let serialized = serde_json::to_string(info).unwrap_or_else(|_| "{}".to_string());
    format!("window.__BYTUNE_RUNTIME__ = {serialized};")
}

fn create_main_window(app: &tauri::App) -> tauri::Result<()> {
    let info = build_runtime_info(app.handle());
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("ByTune")
        .inner_size(1280.0, 820.0)
        .min_inner_size(1000.0, 640.0)
        .visible(false)
        .background_color(tauri::window::Color(10, 10, 10, 255))
        .initialization_script(&runtime_init_script(&info));

    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
    }

    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.decorations(false);
    }

    #[cfg(target_os = "windows")]
    {
        // Keep Chromium's built-in SMTC disabled so ByTuneMedia.exe owns the
        // Windows media flyout with full-resolution cover art.
        builder = builder.additional_browser_args("--disable-features=HardwareMediaKeyHandling");
    }

    let window = builder.build()?;
    let _ = window.show();
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .invoke_handler(tauri::generate_handler![
            get_runtime_info,
            sidecar_call,
            music_stream,
            library_track_url,
        ])
        .setup(|app| {
            let sidecar = SidecarManager::new(app.handle().clone());
            let state = AppState {
                sidecar: Arc::clone(&sidecar),
                proxy: OnceCell::new(),
            };
            app.manage(state);

            // Eagerly start the sidecar and local stream proxy in the background.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let st = handle.state::<AppState>();
                if let Err(err) = st.sidecar.ensure_started().await {
                    eprintln!("[bytune] sidecar startup deferred/failed: {err}");
                }
                if let Err(err) = st.ensure_proxy().await {
                    eprintln!("[bytune] stream proxy startup failed: {err}");
                }
            });

            create_main_window(app)?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building ByTune");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            let st = app_handle.state::<AppState>();
            let sidecar = Arc::clone(&st.sidecar);
            tauri::async_runtime::block_on(async move {
                sidecar.shutdown().await;
            });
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
        assert_eq!(node_platform_name("linux"), "linux");
    }
}
