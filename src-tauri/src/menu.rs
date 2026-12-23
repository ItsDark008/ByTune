//! Windows tray menu & playback-state fanout (`menu_push_state`).
//!
//! On every `menu_push_state`: updates Windows tray menu, Windows taskbar thumbbar,
//! and `ByTuneMedia.exe` playing state.

use std::sync::Mutex;

use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State, Window};

use crate::AppState;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct MenuPlaybackState {
    pub playing: bool,
    pub shuffle: bool,
    pub repeat: String,
}

impl Default for MenuPlaybackState {
    fn default() -> Self {
        Self {
            playing: false,
            shuffle: false,
            repeat: "off".to_string(),
        }
    }
}

pub struct MenuStateStore {
    current: Mutex<MenuPlaybackState>,
}

impl Default for MenuStateStore {
    fn default() -> Self {
        Self {
            current: Mutex::new(MenuPlaybackState::default()),
        }
    }
}

impl MenuStateStore {
    pub fn get(&self) -> MenuPlaybackState {
        self.current.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn set(&self, next: MenuPlaybackState) {
        if let Ok(mut g) = self.current.lock() {
            *g = next;
        }
    }
}

/// Dispatches a menu command string to the main window (`menu:command`).
pub fn send_menu_command(app: &AppHandle, command: &str) {
    let _ = app.emit_to("main", "menu:command", command);
}

/// Handles menu item click events from the Windows tray menu.
pub fn handle_menu_event(app: &AppHandle, id: &str) {
    match id {
        "show-main" | "tray-open" => crate::window::show_main_window(app),
        "tray-quit" => {
            crate::window::request_real_quit(app);
        }
        "check-updates" => {
            crate::window::show_main_window(app);
            send_menu_command(app, "updates");
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let st = handle.state::<AppState>();
                st.updater.check_for_updates(&handle, false).await;
            });
        }
        "backup-export" => {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let st = handle.state::<AppState>();
                let _ = st.sidecar.call("backup:export", vec![]).await;
            });
        }
        "backup-import" => {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let st = handle.state::<AppState>();
                let _ = st.sidecar.call("backup:import", vec![]).await;
            });
        }
        "play-pause" | "next" | "previous" | "shuffle" | "repeat-off" | "repeat-all"
        | "repeat-one" | "sleep-15" | "sleep-30" | "sleep-60" | "sleep-end" | "sleep-off"
        | "queue" | "lyrics" | "now-playing" | "miniplayer" | "settings" | "focus-search" => {
            send_menu_command(app, id);
        }
        _ => {}
    }
}

#[tauri::command]
pub async fn menu_push_state(
    app: AppHandle,
    window: Window,
    app_state: State<'_, AppState>,
    state: MenuPlaybackState,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    let normalized = MenuPlaybackState {
        playing: state.playing,
        shuffle: state.shuffle,
        repeat: match state.repeat.as_str() {
            "all" => "all".to_string(),
            "one" => "one".to_string(),
            _ => "off".to_string(),
        },
    };
    app_state.menu.set(normalized.clone());
    crate::window::update_windows_tray_menu(&app, &normalized);
    crate::window::apply_windows_thumbar(&app, normalized.playing);
    app_state.media.set_playing(normalized.playing).await;
    Ok(())
}
