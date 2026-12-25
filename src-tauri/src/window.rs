//! Main window lifecycle, multi-monitor state restoration, close-to-tray,
//! WindowActivity tracking, Windows Acrylic intro, Windows system tray &
//! taskbar thumbbar, Linux (X11/Wayland) mapping rules, and trackpad scroll direction.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, Window, WindowEvent,
};

use crate::menu::MenuPlaybackState;
use crate::AppState;

const MIN_VISIBLE: i32 = 56;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowState {
    pub rect: Rect,
    pub maximized: bool,
}

/// Parses persisted `window-state` JSON (matches `electron/window-state.ts`).
pub fn read_window_state(raw: Option<&Value>) -> Option<WindowState> {
    let obj = raw?.as_object()?;
    let x = obj.get("x")?.as_f64()?;
    let y = obj.get("y")?.as_f64()?;
    let width = obj.get("width")?.as_f64()?;
    let height = obj.get("height")?.as_f64()?;
    if ![x, y, width, height].iter().all(|v| v.is_finite()) {
        return None;
    }
    let rw = width.round() as i32;
    let rh = height.round() as i32;
    if rw <= 0 || rh <= 0 {
        return None;
    }
    Some(WindowState {
        rect: Rect {
            x: x.round() as i32,
            y: y.round() as i32,
            width: rw,
            height: rh,
        },
        maximized: obj.get("maximized").and_then(|v| v.as_bool()).unwrap_or(false),
    })
}

/// Clamps a saved window rect onto the monitor work area it overlaps most, or `None`
/// if no display shows at least `MIN_VISIBLE` (56 px) on each axis.
pub fn place_on_screen(r: Rect, areas: &[Rect]) -> Option<Rect> {
    let mut best: Option<Rect> = None;
    let mut best_overlap: i64 = 0;
    for &a in areas {
        let w = (r.x + r.width).min(a.x + a.width) - r.x.max(a.x);
        let h = (r.y + r.height).min(a.y + a.height) - r.y.max(a.y);
        if w >= MIN_VISIBLE && h >= MIN_VISIBLE {
            let overlap = (w as i64) * (h as i64);
            if overlap > best_overlap {
                best = Some(a);
                best_overlap = overlap;
            }
        }
    }
    let best = best?;
    let width = r.width.min(best.width);
    let height = r.height.min(best.height);
    let x = r.x.max(best.x).min(best.x + best.width - width);
    let y = r.y.max(best.y).min(best.y + best.height - height);
    Some(Rect { x, y, width, height })
}

/// How long a closing window waits for the page to hand over what it hasn't saved.
#[cfg(target_os = "linux")]
const CLOSING_WRITES: Duration = Duration::from_millis(400);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    Close,
    Tray,
}

pub struct CloseContext {
    pub quitting: bool,
    pub close_to_tray: bool,
    pub tray_shown: bool,
}

/// Pure close decision logic for Windows close-to-tray.
pub fn close_action(ctx: CloseContext) -> CloseAction {
    if ctx.quitting {
        return CloseAction::Close;
    }
    if ctx.close_to_tray && ctx.tray_shown {
        CloseAction::Tray
    } else {
        CloseAction::Close
    }
}

/// Parses `reg query ...\PrecisionTouchPad /v ScrollDirection` output (`0x0` = natural).
pub fn windows_natural(out: &str) -> Option<bool> {
    let idx = out.find("ScrollDirection")?;
    let tail = &out[idx..];
    let hex_idx = tail.find("0x").or_else(|| tail.find("0X"))?;
    let hex_str: String = tail[hex_idx + 2..]
        .chars()
        .take_while(|c| c.is_ascii_hexdigit())
        .collect();
    if hex_str.is_empty() {
        return None;
    }
    let val = u32::from_str_radix(&hex_str, 16).ok()?;
    Some(val == 0)
}

/* ------------------------------------------------------------------ */
/* WindowActivity tracking (mirrors electron/window-activity.ts)      */
/* ------------------------------------------------------------------ */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowActivity {
    pub window_id: u32,
    pub revision: u64,
    pub visible: bool,
    pub focused: bool,
    pub minimized: bool,
    pub state: &'static str,
}

fn activity_state(visible: bool, focused: bool, minimized: bool) -> &'static str {
    if minimized {
        "minimized"
    } else if !visible {
        "hidden"
    } else if focused {
        "focused"
    } else {
        "unfocused"
    }
}

const FOCUS_SYNC_COOLDOWN_MS: u64 = 5_000;
#[cfg(target_os = "linux")]
const FOCUS_LOG_COOLDOWN_MS: u64 = 2_000;

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Lock-free monotonic cooldown check. Returns `true` and records `now_ms` if at least
/// `min_interval_ms` have elapsed since the previous accepted event (or if never run).
pub fn try_pass_cooldown(last_ms: &AtomicU64, now_ms: u64, min_interval_ms: u64) -> bool {
    let mut prev = last_ms.load(Ordering::Relaxed);
    loop {
        if prev != 0 && now_ms.saturating_sub(prev) < min_interval_ms {
            return false;
        }
        match last_ms.compare_exchange_weak(prev, now_ms, Ordering::AcqRel, Ordering::Relaxed) {
            Ok(_) => return true,
            Err(actual) => prev = actual,
        }
    }
}

/// Combines polled OS window flags with authoritative event overrides (e.g. `WindowEvent::Focused`
/// or an immediate post-`show()` override on GTK3/Wayland where `is_visible()`/`is_focused()` lag
/// behind asynchronous window requests).
pub fn resolve_activity_flags(
    raw_visible: bool,
    raw_focused: bool,
    raw_minimized: bool,
    visible_override: Option<bool>,
    focused_override: Option<bool>,
) -> (bool, bool, bool) {
    let focused = focused_override.unwrap_or(raw_focused);
    let visible = visible_override.unwrap_or(raw_visible) || focused;
    let minimized = if focused { false } else { raw_minimized };
    (visible, focused, minimized)
}

pub struct WindowManager {
    pub quitting: AtomicBool,
    pub tray_created: AtomicBool,
    activities: Mutex<HashMap<String, WindowActivity>>,
    last_maximized: AtomicBool,
    last_fullscreen: AtomicBool,
    save_seq: AtomicU64,
    last_focus_sync_ms: AtomicU64,
    #[cfg(target_os = "linux")]
    last_focus_log_ms: AtomicU64,
}

impl Default for WindowManager {
    fn default() -> Self {
        Self {
            quitting: AtomicBool::new(false),
            tray_created: AtomicBool::new(false),
            activities: Mutex::new(HashMap::new()),
            last_maximized: AtomicBool::new(false),
            last_fullscreen: AtomicBool::new(false),
            save_seq: AtomicU64::new(0),
            last_focus_sync_ms: AtomicU64::new(0),
            #[cfg(target_os = "linux")]
            last_focus_log_ms: AtomicU64::new(0),
        }
    }
}

impl WindowManager {
    fn snapshot_with_overrides(
        &self,
        label: &str,
        win: &WebviewWindow,
        window_id: u32,
        visible_override: Option<bool>,
        focused_override: Option<bool>,
    ) -> WindowActivity {
        let raw_visible = win.is_visible().unwrap_or(true);
        let raw_focused = win.is_focused().unwrap_or(false);
        let raw_minimized = win.is_minimized().unwrap_or(false);
        let (visible, focused, minimized) = resolve_activity_flags(
            raw_visible,
            raw_focused,
            raw_minimized,
            visible_override,
            focused_override,
        );
        let mut map = self.activities.lock().unwrap();
        let entry = map.entry(label.to_string()).or_insert_with(|| WindowActivity {
            window_id,
            revision: 0,
            visible,
            focused,
            minimized,
            state: activity_state(visible, focused, minimized),
        });
        if entry.visible != visible || entry.focused != focused || entry.minimized != minimized {
            entry.visible = visible;
            entry.focused = focused;
            entry.minimized = minimized;
            entry.revision += 1;
            entry.state = activity_state(visible, focused, minimized);
        }
        entry.clone()
    }

    fn snapshot_for(&self, label: &str, win: &WebviewWindow, window_id: u32) -> WindowActivity {
        self.snapshot_with_overrides(label, win, window_id, None, None)
    }

    fn emit_activity_with_overrides(
        &self,
        app: &AppHandle,
        label: &str,
        win: &WebviewWindow,
        window_id: u32,
        visible_override: Option<bool>,
        focused_override: Option<bool>,
    ) {
        let prev_rev = self
            .activities
            .lock()
            .unwrap()
            .get(label)
            .map(|a| a.revision)
            .unwrap_or(u64::MAX);
        let snap = self.snapshot_with_overrides(label, win, window_id, visible_override, focused_override);
        if snap.revision != prev_rev {
            let _ = app.emit_to(label, "window:activity", snap);
        }
    }

    fn emit_activity(&self, app: &AppHandle, label: &str, win: &WebviewWindow, window_id: u32) {
        self.emit_activity_with_overrides(app, label, win, window_id, None, None);
    }

    fn mark_hidden(&self, app: &AppHandle, label: &str, window_id: u32) {
        let mut map = self.activities.lock().unwrap();
        let entry = map.entry(label.to_string()).or_insert_with(|| WindowActivity {
            window_id,
            revision: 0,
            visible: false,
            focused: false,
            minimized: false,
            state: "hidden",
        });
        if entry.visible || entry.focused {
            entry.visible = false;
            entry.focused = false;
            entry.revision += 1;
            entry.state = activity_state(false, false, entry.minimized);
            let snap = entry.clone();
            drop(map);
            let _ = app.emit_to(label, "window:activity", snap);
        }
    }
}

pub fn register_window_activity(app: &AppHandle, win: &WebviewWindow, window_id: u32) {
    let st = app.state::<AppState>();
    let label = win.label().to_string();
    let _ = st.window.snapshot_for(&label, win, window_id);
}

pub fn emit_window_activity_focus(
    app: &AppHandle,
    win: &WebviewWindow,
    window_id: u32,
    focused: bool,
) {
    let st = app.state::<AppState>();
    let label = win.label();
    st.window
        .emit_activity_with_overrides(app, label, win, window_id, None, Some(focused));
}

pub fn unregister_window_activity(app: &AppHandle, label: &str) {
    let st = app.state::<AppState>();
    if let Ok(mut map) = st.window.activities.lock() {
        map.remove(label);
    };
}

/* ------------------------------------------------------------------ */
/* Main window creation & OS chrome                                   */
/* ------------------------------------------------------------------ */

#[cfg(target_os = "windows")]
pub const WINDOWS_WEBVIEW_ARGS: &str = "--disable-features=HardwareMediaKeyHandling";

pub fn create_main_window(app: &AppHandle) -> tauri::Result<()> {
    let info = crate::build_runtime_info(app);
    let init_script = crate::runtime_init_script(&info);
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("ByTune")
        .inner_size(1280.0, 820.0)
        .min_inner_size(1000.0, 640.0)
        .visible(false)
        .decorations(false)
        .background_color(tauri::window::Color(10, 10, 10, 255))
        .initialization_script(&init_script);

    #[cfg(target_os = "windows")]
    {
        // Keep Chromium's built-in SMTC disabled so ByTuneMedia.exe owns the
        // Windows media flyout with full-resolution cover art.
        builder = builder.additional_browser_args(WINDOWS_WEBVIEW_ARGS);
    }
    #[cfg(target_os = "linux")]
    {
        // WebKitGTK drops `window.open()` unless the host answers it: send links to the browser.
        let handle_open = app.clone();
        builder = builder.on_new_window(move |url, _| {
            if matches!(url.scheme(), "https" | "http") {
                let _ = crate::external::open_url(&handle_open, url.as_str());
            }
            tauri::webview::NewWindowResponse::Deny
        });
    }

    let window = builder.build()?;
    register_window_activity(app, &window, 1);

    #[cfg(target_os = "windows")]
    {
        let _ = window_vibrancy::apply_acrylic(&window, Some((10, 10, 10, 200)));
    }

    // Restore saved window bounds asynchronously once sidecar is up, then show.
    let handle_restore = app.clone();
    tauri::async_runtime::spawn(async move {
        restore_saved_window_bounds(&handle_restore).await;
    });

    // Attach window lifecycle events (close-to-hide/tray, maximize/fullscreen sync, drag&drop, state save).
    let handle_evt = app.clone();
    window.on_window_event(move |event| {
        let Some(win) = handle_evt.get_webview_window("main") else {
            return;
        };
        let st = handle_evt.state::<AppState>();
        match event {
            WindowEvent::Focused(focused) => {
                // Trust GTK/Win32's focus event flag directly rather than re-polling
                // `is_focused()`, which lags behind GTK3 Wayland focus-in/focus-out events.
                st.window
                    .emit_activity_with_overrides(&handle_evt, "main", &win, 1, None, Some(*focused));
                #[cfg(target_os = "linux")]
                if try_pass_cooldown(&st.window.last_focus_log_ms, now_epoch_ms(), FOCUS_LOG_COOLDOWN_MS) {
                    crate::linux_log::log_line(
                        "window",
                        &format!(
                            "focus changed: focused={} visible={}",
                            focused,
                            win.is_visible().unwrap_or(true)
                        ),
                    );
                }
                if *focused
                    && try_pass_cooldown(
                        &st.window.last_focus_sync_ms,
                        now_epoch_ms(),
                        FOCUS_SYNC_COOLDOWN_MS,
                    )
                {
                    let h = handle_evt.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = h.state::<AppState>().sidecar.call("sync:checkSoon", vec![]).await;
                    });
                }
            }
            WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                st.window.emit_activity(&handle_evt, "main", &win, 1);
                let is_max = win.is_maximized().unwrap_or(false);
                if st.window.last_maximized.swap(is_max, Ordering::SeqCst) != is_max {
                    let _ = handle_evt.emit_to("main", "window:maximized", is_max);
                }
                let is_fs = win.is_fullscreen().unwrap_or(false);
                if st.window.last_fullscreen.swap(is_fs, Ordering::SeqCst) != is_fs {
                    let _ = handle_evt.emit_to("main", "window:fullscreen", is_fs);
                }

                // Debounced save on move/resize so rapid drag/resize events never flood
                // the sidecar with synchronous disk writes.
                save_window_state_debounced(&handle_evt);
            }
            WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) => {
                let strs: Vec<String> = paths
                    .iter()
                    .take(100)
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                crate::files::queue_open_files(&handle_evt, strs);
            }
            WindowEvent::CloseRequested { api, .. } => {
                save_window_state_now(&handle_evt);
                let quitting = st.window.quitting.load(Ordering::SeqCst);
                let tray_shown = st.window.tray_created.load(Ordering::SeqCst);
                let close_to_tray = read_close_to_tray_setting(&handle_evt);
                let action = close_action(CloseContext {
                    quitting,
                    close_to_tray,
                    tray_shown,
                });
                match action {
                    CloseAction::Close => {
                        // WebKitGTK drops the page without a "pagehide", and with it the changes the
                        // stores hadn't written yet: ask for them, and close a moment later.
                        #[cfg(target_os = "linux")]
                        if !quitting {
                            api.prevent_close();
                            st.window.quitting.store(true, Ordering::SeqCst);
                            let _ = handle_evt.emit_to("main", "app:closing", ());
                            let _ = win.hide();
                            let win = win.clone();
                            tauri::async_runtime::spawn(async move {
                                tokio::time::sleep(CLOSING_WRITES).await;
                                let _ = win.close();
                            });
                            return;
                        }
                        // Allow real close; also close PiP.
                        let h = handle_evt.clone();
                        tauri::async_runtime::spawn(async move {
                            h.state::<AppState>().pip.close(&h).await;
                        });
                    }
                    CloseAction::Tray => {
                        api.prevent_close();
                        crate::menu::send_menu_command(&handle_evt, "pause");
                        st.window.mark_hidden(&handle_evt, "main", 1);
                        let _ = win.hide();
                    }
                }
            }
            _ => {}
        }
    });

    Ok(())
}

async fn restore_saved_window_bounds(app: &AppHandle) {
    let st = app.state::<AppState>();
    #[cfg(target_os = "linux")]
    let saved_val = match tokio::time::timeout(
        Duration::from_millis(1500),
        st.sidecar.call(
            "persist:readInternal",
            vec![Value::String("window-state".to_string())],
        ),
    )
    .await
    {
        Ok(Ok(val)) => Some(val),
        Ok(Err(err)) => {
            crate::linux_log::log_line("window", &format!("window-state read failed: {err}"));
            None
        }
        Err(_) => {
            crate::linux_log::log_line("window", "window-state read timed out; showing window with defaults");
            None
        }
    };
    #[cfg(not(target_os = "linux"))]
    let saved_val = st
        .sidecar
        .call("persist:readInternal", vec![Value::String("window-state".to_string())])
        .await
        .ok();
    let saved = read_window_state(saved_val.as_ref());

    let Some(win) = app.get_webview_window("main") else {
        return;
    };

    #[cfg(target_os = "linux")]
    let on_wayland = crate::pip::is_wayland_session();

    // First launch opens maximized, except on Wayland: tiling compositors (Hyprland, Sway, niri)
    // own the geometry, and a maximize on first map triggers a storm of configure events.
    #[cfg(target_os = "linux")]
    let mut want_maximize = !on_wayland;
    #[cfg(not(target_os = "linux"))]
    let mut want_maximize = true;
    if let Some(ws) = saved {
        let areas = app
            .available_monitors()
            .unwrap_or_default()
            .into_iter()
            .map(|m| {
                let s = m.scale_factor();
                let wa = m.work_area();
                Rect {
                    x: (wa.position.x as f64 / s).round() as i32,
                    y: (wa.position.y as f64 / s).round() as i32,
                    width: (wa.size.width as f64 / s).round() as i32,
                    height: (wa.size.height as f64 / s).round() as i32,
                }
            })
            .collect::<Vec<_>>();
        if let Some(rect) = place_on_screen(ws.rect, &areas) {
            #[cfg(target_os = "linux")]
            if !on_wayland {
                let _ = win.set_position(tauri::Position::Logical(LogicalPosition::new(
                    rect.x as f64,
                    rect.y as f64,
                )));
            }
            #[cfg(not(target_os = "linux"))]
            {
                let _ = win.set_position(tauri::Position::Logical(LogicalPosition::new(
                    rect.x as f64,
                    rect.y as f64,
                )));
            }
            let _ = win.set_size(tauri::Size::Logical(LogicalSize::new(
                rect.width as f64,
                rect.height as f64,
            )));
        }
        want_maximize = ws.maximized;
    }

    #[cfg(target_os = "linux")]
    {
        // On GTK3/Wayland, `win.show()` dispatches `WindowRequest::Visible(true)`
        // asynchronously over tao's event channel, so `win.is_visible()` is still `false`
        // right here and an immediate `win.set_focus()` is silently dropped by tao.
        // Emit an explicit visible override now, then reconcile focus/activity once mapped.
        let _ = win.show();
        if want_maximize {
            let _ = win.maximize();
        }
        st.window
            .emit_activity_with_overrides(app, "main", &win, 1, Some(true), None);
        crate::linux_log::log_line("window", "main window shown");
        let app_post = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            if let Some(w) = app_post.get_webview_window("main") {
                let _ = w.set_focus();
                app_post.state::<AppState>().window.emit_activity_with_overrides(
                    &app_post,
                    "main",
                    &w,
                    1,
                    Some(true),
                    None,
                );
            }
        });
    }
    #[cfg(not(target_os = "linux"))]
    {
        if want_maximize {
            let _ = win.maximize();
        }
        let _ = win.show();
        let _ = win.set_focus();
        st.window.emit_activity(app, "main", &win, 1);
    }
    apply_windows_thumbar(app, st.menu.get().playing);
}

fn capture_window_state(app: &AppHandle) -> Option<Value> {
    let win = app.get_webview_window("main")?;
    if win.is_minimized().unwrap_or(false) || win.is_fullscreen().unwrap_or(false) {
        return None;
    }
    let scale = win.scale_factor().unwrap_or(1.0);
    let pos = win.outer_position().ok()?;
    let size = win.inner_size().ok()?;
    let lp = pos.to_logical::<f64>(scale);
    let ls = size.to_logical::<f64>(scale);
    let maximized = win.is_maximized().unwrap_or(false);
    Some(json!({
        "x": lp.x.round() as i32,
        "y": lp.y.round() as i32,
        "width": ls.width.round() as i32,
        "height": ls.height.round() as i32,
        "maximized": maximized,
    }))
}

fn save_window_state_debounced(app: &AppHandle) {
    let st = app.state::<AppState>();
    let seq = st.window.save_seq.fetch_add(1, Ordering::SeqCst) + 1;
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        if handle.state::<AppState>().window.save_seq.load(Ordering::SeqCst) != seq {
            return;
        }
        if let Some(payload) = capture_window_state(&handle) {
            let _ = handle
                .state::<AppState>()
                .sidecar
                .call(
                    "persist:writeInternalSync",
                    vec![Value::String("window-state".to_string()), payload],
                )
                .await;
        }
    });
}

fn save_window_state_now(app: &AppHandle) {
    let st = app.state::<AppState>();
    st.window.save_seq.fetch_add(1, Ordering::SeqCst);
    let Some(payload) = capture_window_state(app) else {
        return;
    };
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = handle
            .state::<AppState>()
            .sidecar
            .call(
                "persist:writeInternalSync",
                vec![Value::String("window-state".to_string()), payload],
            )
            .await;
    });
}

fn read_close_to_tray_setting(app: &AppHandle) -> bool {
    let path = app
        .path()
        .data_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("ByTune")
        .join("settings.json");
    let Ok(raw) = std::fs::read_to_string(path) else {
        return true;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return true;
    };
    val.get("state")
        .and_then(|s| s.get("closeToTray"))
        .and_then(|v| v.as_bool())
        .unwrap_or(true)
}

/// Brings the main window back from hidden/minimized/tray (or recreates it if gone).
pub fn show_main_window(app: &AppHandle) {
    let st = app.state::<AppState>();
    if st.window.quitting.load(Ordering::SeqCst) {
        return;
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        #[cfg(target_os = "linux")]
        {
            st.window
                .emit_activity_with_overrides(app, "main", &win, 1, Some(true), None);
            let app_post = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(120)).await;
                if let Some(w) = app_post.get_webview_window("main") {
                    let _ = w.set_focus();
                    app_post.state::<AppState>().window.emit_activity_with_overrides(
                        &app_post,
                        "main",
                        &w,
                        1,
                        Some(true),
                        None,
                    );
                }
            });
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = win.set_focus();
            st.window.emit_activity(app, "main", &win, 1);
        }
        apply_windows_thumbar(app, st.menu.get().playing);
    } else {
        let _ = create_main_window(app);
    }
}

/// Triggers a real application quit (stands down close-to-hide/tray guards).
pub fn request_real_quit(app: &AppHandle) {
    let st = app.state::<AppState>();
    st.window.quitting.store(true, Ordering::SeqCst);
    app.exit(0);
}

/// Whether a `/proc/<pid>/stat` line is a WebKit page process started by `parent`.
#[cfg(any(target_os = "linux", test))]
fn is_web_process_of(stat: &str, parent: u32) -> bool {
    // The name is cut to 15 characters, and may itself hold parentheses.
    let Some((head, tail)) = stat.rsplit_once(')') else {
        return false;
    };
    head.split_once('(').is_some_and(|(_, name)| name == "WebKitWebProces")
        && tail.split_whitespace().nth(1).and_then(|p| p.parse().ok()) == Some(parent)
}

/// Ends the page processes still there at exit. WebKit leaves them to quit by themselves, and now
/// and then one hangs and outlives the app. Nothing is lost: the page has handed over its changes
/// (`CLOSING_WRITES`), and WebKit's network process, which writes its storage, is left alone.
#[cfg(target_os = "linux")]
pub fn end_web_processes() {
    let own = std::process::id();
    for entry in std::fs::read_dir("/proc").into_iter().flatten().flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<i32>().ok()) else {
            continue;
        };
        if std::fs::read_to_string(entry.path().join("stat")).is_ok_and(|s| is_web_process_of(&s, own)) {
            // SAFETY: a plain signal to our own child, which keeps its pid until we reap it.
            unsafe { libc::kill(pid, libc::SIGKILL) };
        }
    }
}

/* ------------------------------------------------------------------ */
/* Windows System Tray                                                */
/* ------------------------------------------------------------------ */

#[cfg(target_os = "windows")]
pub fn create_windows_tray(app: &AppHandle) {
    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let state = app.state::<AppState>().menu.get();
    let play_label = if state.playing { "Pause" } else { "Play" };
    let Ok(menu) = MenuBuilder::new(app)
        .item(&MenuItemBuilder::with_id("tray-open", "Open ByTune").build(app).unwrap())
        .separator()
        .item(&MenuItemBuilder::with_id("play-pause", play_label).build(app).unwrap())
        .item(&MenuItemBuilder::with_id("next", "Next").build(app).unwrap())
        .item(&MenuItemBuilder::with_id("previous", "Previous").build(app).unwrap())
        .separator()
        .item(&MenuItemBuilder::with_id("tray-quit", "Quit ByTune").build(app).unwrap())
        .build()
    else {
        return;
    };

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .tooltip("ByTune")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            crate::menu::handle_menu_event(app, event.id().as_ref());
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    if builder.build(app).is_ok() {
        app.state::<AppState>().window.tray_created.store(true, Ordering::SeqCst);
    }
}

#[cfg(not(target_os = "windows"))]
pub fn create_windows_tray(_app: &AppHandle) {}

#[cfg(target_os = "windows")]
pub fn update_windows_tray_menu(app: &AppHandle, state: &MenuPlaybackState) {
    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    let Some(tray) = app.tray_by_id("main-tray") else {
        return;
    };
    let play_label = if state.playing { "Pause" } else { "Play" };
    if let Ok(menu) = MenuBuilder::new(app)
        .item(&MenuItemBuilder::with_id("tray-open", "Open ByTune").build(app).unwrap())
        .separator()
        .item(&MenuItemBuilder::with_id("play-pause", play_label).build(app).unwrap())
        .item(&MenuItemBuilder::with_id("next", "Next").build(app).unwrap())
        .item(&MenuItemBuilder::with_id("previous", "Previous").build(app).unwrap())
        .separator()
        .item(&MenuItemBuilder::with_id("tray-quit", "Quit ByTune").build(app).unwrap())
        .build()
    {
        let _ = tray.set_menu(Some(menu));
    }
}

#[cfg(not(target_os = "windows"))]
pub fn update_windows_tray_menu(_app: &AppHandle, _state: &MenuPlaybackState) {}

/* ------------------------------------------------------------------ */
/* Windows Taskbar Thumbbar (ITaskbarList3)                           */
/* ------------------------------------------------------------------ */

#[cfg(target_os = "windows")]
const THUMBAR_PREV_PNG: &[u8] = include_bytes!("../assets/thumbar/previous-32.png");
#[cfg(target_os = "windows")]
const THUMBAR_PLAY_PNG: &[u8] = include_bytes!("../assets/thumbar/play-32.png");
#[cfg(target_os = "windows")]
const THUMBAR_PAUSE_PNG: &[u8] = include_bytes!("../assets/thumbar/pause-32.png");
#[cfg(target_os = "windows")]
const THUMBAR_NEXT_PNG: &[u8] = include_bytes!("../assets/thumbar/next-32.png");

#[cfg(target_os = "windows")]
static THUMBAR_ADDED: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "windows")]
static THUMBAR_HOOKED: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "windows")]
static ORIG_MAIN_WNDPROC: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);
#[cfg(target_os = "windows")]
static THUMBAR_APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

#[cfg(target_os = "windows")]
unsafe extern "system" fn thumbar_wnd_proc(
    hwnd: windows::Win32::Foundation::HWND,
    msg: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::Foundation::LRESULT;
    use windows::Win32::UI::Shell::THBN_CLICKED;
    use windows::Win32::UI::WindowsAndMessaging::{CallWindowProcW, DefWindowProcW, WM_COMMAND, WNDPROC};

    if msg == WM_COMMAND {
        let notify = ((wparam.0 >> 16) & 0xFFFF) as u32;
        if notify == THBN_CLICKED {
            let cmd = match (wparam.0 & 0xFFFF) as u32 {
                1001 => Some("previous"),
                1002 => Some("play-pause"),
                1003 => Some("next"),
                _ => None,
            };
            if let (Some(cmd), Some(app)) = (cmd, THUMBAR_APP.get()) {
                let _ = app.emit_to("main", "menu:command", cmd);
                return LRESULT(0);
            }
        }
    }

    let orig = ORIG_MAIN_WNDPROC.load(Ordering::SeqCst);
    if orig != 0 {
        let prev: WNDPROC = std::mem::transmute(orig);
        CallWindowProcW(prev, hwnd, msg, wparam, lparam)
    } else {
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }
}

#[cfg(target_os = "windows")]
fn install_windows_thumbar_hook(app: &AppHandle, hwnd: windows::Win32::Foundation::HWND) {
    use windows::Win32::UI::WindowsAndMessaging::{SetWindowLongPtrW, GWLP_WNDPROC};
    if THUMBAR_HOOKED.swap(true, Ordering::SeqCst) {
        return;
    }
    let _ = THUMBAR_APP.set(app.clone());
    unsafe {
        let prev = SetWindowLongPtrW(hwnd, GWLP_WNDPROC, thumbar_wnd_proc as *const () as isize);
        if prev != 0 {
            ORIG_MAIN_WNDPROC.store(prev, Ordering::SeqCst);
        }
    }
}

#[cfg(target_os = "windows")]
pub fn apply_windows_thumbar(app: &AppHandle, playing: bool) {
    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        apply_windows_thumbar_on_main(&app_handle, playing);
    });
}

#[cfg(target_os = "windows")]
fn apply_windows_thumbar_on_main(app: &AppHandle, playing: bool) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{ITaskbarList3, TaskbarList, THBF_ENABLED, THUMBBUTTON, THB_FLAGS, THB_ICON, THB_TOOLTIP};
    use windows::Win32::UI::WindowsAndMessaging::{CreateIconFromResourceEx, DestroyIcon, HICON, LR_DEFAULTCOLOR};

    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let Ok(hwnd_raw) = win.hwnd() else {
        return;
    };
    let hwnd = HWND(hwnd_raw.0);
    install_windows_thumbar_hook(app, hwnd);

    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let Ok(taskbar): Result<ITaskbarList3, _> = CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER) else {
            return;
        };
        if taskbar.HrInit().is_err() {
            return;
        }

        let make_icon = |png: &[u8]| -> HICON {
            CreateIconFromResourceEx(png, true, 0x0003_0000, 32, 32, LR_DEFAULTCOLOR).unwrap_or_default()
        };
        let fill_tip = |dest: &mut [u16; 260], text: &str| {
            for (i, ch) in text.encode_utf16().take(259).enumerate() {
                dest[i] = ch;
            }
        };

        let icon_prev = make_icon(THUMBAR_PREV_PNG);
        let icon_mid = make_icon(if playing { THUMBAR_PAUSE_PNG } else { THUMBAR_PLAY_PNG });
        let icon_next = make_icon(THUMBAR_NEXT_PNG);

        let mut b0 = THUMBBUTTON {
            dwMask: THB_ICON | THB_TOOLTIP | THB_FLAGS,
            iId: 1001,
            hIcon: icon_prev,
            dwFlags: THBF_ENABLED,
            ..Default::default()
        };
        fill_tip(&mut b0.szTip, "Previous");

        let mut b1 = THUMBBUTTON {
            dwMask: THB_ICON | THB_TOOLTIP | THB_FLAGS,
            iId: 1002,
            hIcon: icon_mid,
            dwFlags: THBF_ENABLED,
            ..Default::default()
        };
        fill_tip(&mut b1.szTip, if playing { "Pause" } else { "Play" });

        let mut b2 = THUMBBUTTON {
            dwMask: THB_ICON | THB_TOOLTIP | THB_FLAGS,
            iId: 1003,
            hIcon: icon_next,
            dwFlags: THBF_ENABLED,
            ..Default::default()
        };
        fill_tip(&mut b2.szTip, "Next");

        let buttons = [b0, b1, b2];
        if !THUMBAR_ADDED.load(Ordering::SeqCst) {
            if taskbar.ThumbBarAddButtons(hwnd, &buttons).is_ok() {
                THUMBAR_ADDED.store(true, Ordering::SeqCst);
            }
        } else {
            let _ = taskbar.ThumbBarUpdateButtons(hwnd, &buttons);
        }

        if !icon_prev.is_invalid() {
            let _ = DestroyIcon(icon_prev);
        }
        if !icon_mid.is_invalid() {
            let _ = DestroyIcon(icon_mid);
        }
        if !icon_next.is_invalid() {
            let _ = DestroyIcon(icon_next);
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn apply_windows_thumbar(_app: &AppHandle, _playing: bool) {}

/* ------------------------------------------------------------------ */
/* Tauri Commands                                                     */
/* ------------------------------------------------------------------ */

#[tauri::command]
pub fn window_activity_get(
    app: AppHandle,
    window: Window,
    state: State<'_, AppState>,
) -> Result<WindowActivity, String> {
    let label = window.label();
    let window_id = match label {
        "main" => 1,
        "pip" => 2,
        _ => return Err("Untrusted window activity sender".to_string()),
    };
    let win = app
        .get_webview_window(label)
        .ok_or_else(|| "Window not found".to_string())?;
    Ok(state.window.snapshot_for(label, &win, window_id))
}

#[tauri::command]
pub fn window_intro_done(app: AppHandle, window: Window) -> Result<(), String> {
    crate::require_main_window(&window)?;
    #[cfg(target_os = "windows")]
    {
        if let Some(win) = app.get_webview_window("main") {
            let _ = window_vibrancy::clear_acrylic(&win);
            let _ = win.set_background_color(Some(tauri::window::Color(10, 10, 10, 255)));
        }
    }
    #[cfg(target_os = "linux")]
    crate::linux_log::started_well();
    #[cfg(not(target_os = "windows"))]
    let _ = app;
    Ok(())
}

#[tauri::command]
pub fn window_set_overlay_chrome(window: Window, visible: bool) -> Result<&'static str, String> {
    crate::require_main_window(&window)?;
    let _ = visible;
    // Tauri renders frameless windows directly (no Win32 titleBarOverlay strip to hide),
    // so returning "unsupported" lets NowPlaying fall back cleanly to OS fullscreen if desired.
    Ok("unsupported")
}

#[tauri::command]
pub async fn input_natural_scrolling(window: Window) -> Result<Option<bool>, String> {
    crate::require_main_window(&window)?;
    #[cfg(target_os = "windows")]
    {
        let out = tokio::process::Command::new("reg")
            .args([
                "query",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\PrecisionTouchPad",
                "/v",
                "ScrollDirection",
            ])
            .output()
            .await
            .ok();
        Ok(out
            .filter(|o| o.status.success())
            .and_then(|o| windows_natural(&String::from_utf8_lossy(&o.stdout))))
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

/* ------------------------------------------------------------------ */
/* Power monitor: pause-away on suspend, resync/checkSoon on resume   */
/* ------------------------------------------------------------------ */

#[cfg(target_os = "windows")]
pub fn install_power_monitor(app: &AppHandle) {
    use std::sync::OnceLock;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, RegisterClassW,
        TranslateMessage, HWND_MESSAGE, MSG, PBT_APMRESUMEAUTOMATIC, PBT_APMRESUMESUSPEND,
        PBT_APMSUSPEND, WM_POWERBROADCAST, WNDCLASSW,
    };

    static POWER_APP: OnceLock<AppHandle> = OnceLock::new();
    static LAST_WAKE_MS: AtomicU64 = AtomicU64::new(0);
    const WAKE_RESYNC_COOLDOWN_MS: u64 = 1_500;
    let _ = POWER_APP.set(app.clone());

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if msg == WM_POWERBROADCAST {
            let code = wparam.0 as u32;
            if let Some(app) = POWER_APP.get() {
                if code == PBT_APMSUSPEND {
                    let _ = app.emit_to("main", "menu:command", "pause-away");
                } else if code == PBT_APMRESUMEAUTOMATIC || code == PBT_APMRESUMESUSPEND {
                    // Windows frequently emits both resume events milliseconds apart; debounce so
                    // room:resync never runs twice concurrently.
                    let now_ms = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    if try_pass_cooldown(&LAST_WAKE_MS, now_ms, WAKE_RESYNC_COOLDOWN_MS) {
                        let app_clone = app.clone();
                        tauri::async_runtime::spawn(async move {
                            let st = app_clone.state::<AppState>();
                            let _ = st.sidecar.call("room:resync", vec![]).await;
                            let _ = st.sidecar.call("sync:checkSoon", vec![]).await;
                        });
                    }
                }
            }
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    let _ = std::thread::Builder::new()
        .name("bytune-power-monitor".into())
        .spawn(move || unsafe {
            let class_name: Vec<u16> = "ByTunePowerMonitor\0".encode_utf16().collect();
            let wc = WNDCLASSW {
                lpfnWndProc: Some(wnd_proc),
                lpszClassName: PCWSTR(class_name.as_ptr()),
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);
            if let Ok(hwnd) = CreateWindowExW(
                Default::default(),
                PCWSTR(class_name.as_ptr()),
                PCWSTR::null(),
                Default::default(),
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                None,
                None,
                None,
            ) {
                if !hwnd.0.is_null() {
                    let mut msg = MSG::default();
                    while GetMessageW(&mut msg, HWND::default(), 0, 0).as_bool() {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }
            }
        });
}

#[cfg(not(target_os = "windows"))]
pub fn install_power_monitor(_app: &AppHandle) {
    // macOS NSWorkspaceWillSleepNotification / NSWorkspaceSessionDidResignActiveNotification
    // and Linux logind PrepareForSleep can be hooked here when building on those targets.
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicU64;

    use serde_json::json;

    use super::{
        close_action, is_web_process_of, place_on_screen, read_window_state,
        resolve_activity_flags, try_pass_cooldown, windows_natural, CloseAction, CloseContext, Rect, WindowState,
    };

    #[test]
    fn only_this_apps_own_web_processes_are_ended() {
        assert!(is_web_process_of("47167 (WebKitWebProces) S 46980 46980 1 0", 46980));
        assert!(!is_web_process_of("47167 (WebKitWebProces) S 1 46980 1 0", 46980), "another app's");
        assert!(!is_web_process_of("47160 (WebKitNetworkPr) S 46980 46980 1 0", 46980), "writes the storage");
        assert!(!is_web_process_of("50 (a) (WebKitWebProces) S 46980 1", 46980), "a name with parentheses");
        assert!(!is_web_process_of("", 46980));
    }

    #[test]
    fn resolves_authoritative_focus_and_visibility_overrides() {
        // Focused override wins over lagging `is_focused() == false` and forces visible & unminimized.
        assert_eq!(
            resolve_activity_flags(false, false, true, None, Some(true)),
            (true, true, false)
        );
        // Unfocused override drops focus while preserving visible flag.
        assert_eq!(
            resolve_activity_flags(true, true, false, None, Some(false)),
            (true, false, false)
        );
        // Post-show visible override marks window visible even while GTK still reports false.
        assert_eq!(
            resolve_activity_flags(false, false, false, Some(true), None),
            (true, false, false)
        );
    }

    #[test]
    fn cooldown_throttles_rapid_focus_syncs() {
        let last = AtomicU64::new(0);
        assert!(try_pass_cooldown(&last, 10_000, 5_000));
        assert!(!try_pass_cooldown(&last, 12_000, 5_000));
        assert!(!try_pass_cooldown(&last, 14_999, 5_000));
        assert!(try_pass_cooldown(&last, 15_000, 5_000));
    }

    #[test]
    fn reads_and_validates_window_state() {
        let good = json!({ "x": 100.4, "y": 50.6, "width": 1280, "height": 820, "maximized": true });
        assert_eq!(
            read_window_state(Some(&good)),
            Some(WindowState {
                rect: Rect { x: 100, y: 51, width: 1280, height: 820 },
                maximized: true,
            })
        );
        let zero = json!({ "x": 0, "y": 0, "width": 0, "height": 800 });
        assert_eq!(read_window_state(Some(&zero)), None);
        assert_eq!(read_window_state(None), None);
    }

    #[test]
    fn clamps_window_onto_best_display_work_area() {
        let primary = Rect { x: 0, y: 0, width: 1920, height: 1040 };
        let second = Rect { x: 1920, y: 0, width: 1440, height: 900 };

        // Partially off bottom-right of primary -> clamped inside primary
        let placed = place_on_screen(
            Rect { x: 1200, y: 500, width: 1280, height: 820 },
            &[primary, second],
        );
        assert_eq!(placed, Some(Rect { x: 640, y: 220, width: 1280, height: 820 }));

        // Completely on an unplugged 3rd monitor -> None (reopen at default)
        let unplugged = place_on_screen(
            Rect { x: -3000, y: 0, width: 1280, height: 820 },
            &[primary, second],
        );
        assert_eq!(unplugged, None);
    }

    #[test]
    fn close_action_matches_windows_rules() {
        assert_eq!(
            close_action(CloseContext {
                quitting: true,
                close_to_tray: true,
                tray_shown: true,
            }),
            CloseAction::Close
        );
        assert_eq!(
            close_action(CloseContext {
                quitting: false,
                close_to_tray: true,
                tray_shown: true,
            }),
            CloseAction::Tray
        );
        assert_eq!(
            close_action(CloseContext {
                quitting: false,
                close_to_tray: true,
                tray_shown: false,
            }),
            CloseAction::Close
        );
        assert_eq!(
            close_action(CloseContext {
                quitting: false,
                close_to_tray: false,
                tray_shown: true,
            }),
            CloseAction::Close
        );
    }

    #[test]
    fn parses_scroll_direction_outputs() {
        assert_eq!(
            windows_natural("    ScrollDirection    REG_DWORD    0x0\r\n"),
            Some(true)
        );
        assert_eq!(
            windows_natural("    ScrollDirection    REG_DWORD    0x1\r\n"),
            Some(false)
        );
        assert_eq!(windows_natural("unrelated"), None);
    }

    #[test]
    fn wake_resync_debounce_drops_back_to_back_resume_broadcasts() {
        let last = AtomicU64::new(0);
        // First resume event passes; second event 10ms later (PBT_APMRESUMESUSPEND) is debounced.
        assert!(try_pass_cooldown(&last, 10_000, 1_500));
        assert!(!try_pass_cooldown(&last, 10_010, 1_500));
        assert!(!try_pass_cooldown(&last, 11_499, 1_500));
        assert!(try_pass_cooldown(&last, 11_500, 1_500));
    }
}
