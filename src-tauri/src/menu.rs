//! Native macOS application menu & playback-state fanout (`menu_push_state`).
//!
//! Mirrors `electron/mac-menu.ts`:
//! - On macOS: builds the full native menu (`ByTune`, `File`, `Edit`, `View`, `Playback`, `Window`)
//!   with zero transport accelerators that could hijack typing.
//! - On every `menu_push_state`: updates macOS menu, Windows tray menu, Windows taskbar thumbbar,
//!   and `ByTuneMedia.exe` playing state.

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

#[cfg(target_os = "macos")]
pub fn apply_macos_menu(app: &AppHandle, state: &MenuPlaybackState) {
    use tauri::menu::{CheckMenuItemBuilder, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};

    let play_label = if state.playing { "Pause" } else { "Play" };

    let Ok(app_menu) = SubmenuBuilder::new(app, "ByTune")
        .item(&PredefinedMenuItem::about(app, Some("About ByTune"), None).unwrap())
        .item(&MenuItemBuilder::with_id("check-updates", "Check for Updates").build(app).unwrap())
        .separator()
        .item(
            &MenuItemBuilder::with_id("settings", "Settings…")
                .accelerator("Cmd+,")
                .build(app)
                .unwrap(),
        )
        .separator()
        .item(&PredefinedMenuItem::services(app, None).unwrap())
        .separator()
        .item(&PredefinedMenuItem::hide(app, Some("Hide ByTune")).unwrap())
        .item(&PredefinedMenuItem::hide_others(app, None).unwrap())
        .item(&PredefinedMenuItem::show_all(app, None).unwrap())
        .separator()
        .item(&PredefinedMenuItem::quit(app, Some("Quit ByTune")).unwrap())
        .build()
    else {
        return;
    };

    let Ok(file_menu) = SubmenuBuilder::new(app, "File")
        .item(
            &MenuItemBuilder::with_id("backup-import", "Import Backup…")
                .accelerator("Cmd+O")
                .build(app)
                .unwrap(),
        )
        .item(
            &MenuItemBuilder::with_id("backup-export", "Export Backup…")
                .accelerator("Cmd+S")
                .build(app)
                .unwrap(),
        )
        .separator()
        .item(&PredefinedMenuItem::close_window(app, None).unwrap())
        .build()
    else {
        return;
    };

    let Ok(edit_menu) = SubmenuBuilder::new(app, "Edit")
        .item(&PredefinedMenuItem::undo(app, None).unwrap())
        .item(&PredefinedMenuItem::redo(app, None).unwrap())
        .separator()
        .item(&PredefinedMenuItem::cut(app, None).unwrap())
        .item(&PredefinedMenuItem::copy(app, None).unwrap())
        .item(&PredefinedMenuItem::paste(app, None).unwrap())
        .item(&PredefinedMenuItem::select_all(app, None).unwrap())
        .separator()
        .item(
            &MenuItemBuilder::with_id("focus-search", "Find")
                .accelerator("Cmd+F")
                .build(app)
                .unwrap(),
        )
        .build()
    else {
        return;
    };

    let Ok(view_menu) = SubmenuBuilder::new(app, "View")
        .item(&PredefinedMenuItem::fullscreen(app, None).unwrap())
        .build()
    else {
        return;
    };

    let Ok(repeat_menu) = SubmenuBuilder::new(app, "Repeat")
        .item(
            &CheckMenuItemBuilder::with_id("repeat-off", "Repeat Off")
                .checked(state.repeat == "off")
                .build(app)
                .unwrap(),
        )
        .item(
            &CheckMenuItemBuilder::with_id("repeat-all", "Repeat All")
                .checked(state.repeat == "all")
                .build(app)
                .unwrap(),
        )
        .item(
            &CheckMenuItemBuilder::with_id("repeat-one", "Repeat One")
                .checked(state.repeat == "one")
                .build(app)
                .unwrap(),
        )
        .build()
    else {
        return;
    };

    let Ok(sleep_menu) = SubmenuBuilder::new(app, "Sleep Timer")
        .item(&MenuItemBuilder::with_id("sleep-15", "15 Minutes").build(app).unwrap())
        .item(&MenuItemBuilder::with_id("sleep-30", "30 Minutes").build(app).unwrap())
        .item(&MenuItemBuilder::with_id("sleep-60", "1 Hour").build(app).unwrap())
        .item(&MenuItemBuilder::with_id("sleep-end", "End of This Song").build(app).unwrap())
        .separator()
        .item(&MenuItemBuilder::with_id("sleep-off", "Turn Off").build(app).unwrap())
        .build()
    else {
        return;
    };

    let Ok(playback_menu) = SubmenuBuilder::new(app, "Playback")
        .item(&MenuItemBuilder::with_id("play-pause", play_label).build(app).unwrap())
        .item(&MenuItemBuilder::with_id("next", "Next").build(app).unwrap())
        .item(&MenuItemBuilder::with_id("previous", "Previous").build(app).unwrap())
        .separator()
        .item(
            &CheckMenuItemBuilder::with_id("shuffle", "Shuffle")
                .checked(state.shuffle)
                .build(app)
                .unwrap(),
        )
        .item(&repeat_menu)
        .item(&sleep_menu)
        .separator()
        .item(&MenuItemBuilder::with_id("queue", "Show Queue").build(app).unwrap())
        .item(&MenuItemBuilder::with_id("lyrics", "Show Lyrics").build(app).unwrap())
        .item(&MenuItemBuilder::with_id("now-playing", "Now Playing View").build(app).unwrap())
        .build()
    else {
        return;
    };

    let Ok(window_menu) = SubmenuBuilder::new(app, "Window")
        .item(&PredefinedMenuItem::minimize(app, None).unwrap())
        .item(&PredefinedMenuItem::maximize(app, None).unwrap())
        .separator()
        .item(&MenuItemBuilder::with_id("show-main", "Main Window").build(app).unwrap())
        .item(&MenuItemBuilder::with_id("miniplayer", "ByTune Miniplayer").build(app).unwrap())
        .build()
    else {
        return;
    };

    if let Ok(menu) = MenuBuilder::new(app)
        .item(&app_menu)
        .item(&file_menu)
        .item(&edit_menu)
        .item(&view_menu)
        .item(&playback_menu)
        .item(&window_menu)
        .build()
    {
        let _ = app.set_menu(menu);
    }
}

#[cfg(not(target_os = "macos"))]
pub fn apply_macos_menu(_app: &AppHandle, _state: &MenuPlaybackState) {}

/// Handles menu item click events from both macOS app menu and Windows tray menu.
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
    apply_macos_menu(&app, &normalized);
    crate::window::update_windows_tray_menu(&app, &normalized);
    crate::window::apply_windows_thumbar(&app, normalized.playing);
    app_state.media.set_playing(normalized.playing).await;
    Ok(())
}
