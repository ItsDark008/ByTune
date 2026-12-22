use serde::Serialize;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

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

#[tauri::command]
fn get_runtime_info(app: tauri::AppHandle) -> RuntimeInfo {
    let version = app.package_info().version.to_string();
    RuntimeInfo {
        platform: node_platform_name(std::env::consts::OS).to_string(),
        versions: RuntimeVersions {
            app: version,
            electron: String::new(),
            chrome: String::new(),
            node: String::new(),
            tauri: tauri::VERSION.to_string(),
        },
    }
}

fn create_main_window(app: &tauri::App) -> tauri::Result<()> {
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("ByTune")
        .inner_size(1280.0, 820.0)
        .min_inner_size(1000.0, 640.0)
        .visible(false)
        .background_color(tauri::window::Color(10, 10, 10, 255));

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
    tauri::Builder::default()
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
        .invoke_handler(tauri::generate_handler![get_runtime_info])
        .setup(|app| {
            create_main_window(app)?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running ByTune");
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
