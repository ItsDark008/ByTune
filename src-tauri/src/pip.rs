//! Native desktop-level miniplayer (PiP) window (`?window=pip`).
//!
//! Mirrors `electron/pip.ts`:
//! - Separate frameless, always-on-top `WebviewWindow` loading `index.html?window=pip`.
//! - Square mode (default `352x353`, min `262x233`, max `578x574`) <-> compact bar (`320x110`)
//!   keeping bottom-right anchor and clamped inside the active monitor's work area.
//! - Persisted `pip-rect` via sidecar `persist:readInternal` / `persist:writeInternalSync`.
//! - 100ms native cursor watch emitting `pip:cursor-inside` to `"pip"`.
//! - Relays `pip:state` (main -> pip) and `pip:command` (pip -> main), plus `pip:open-changed`
//!   and `pip:need-state` (immediate + 500ms retry).

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Position, Size, State, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, Window, WindowEvent,
};
use tokio::sync::Mutex;

use crate::window::{show_main_window, Rect};
use crate::AppState;

pub const PIP_DEFAULT_W: i32 = 352;
pub const PIP_DEFAULT_H: i32 = 353;
pub const PIP_MIN_W: i32 = 262;
pub const PIP_MIN_H: i32 = 233;
pub const PIP_MAX_W: i32 = 578;
pub const PIP_MAX_H: i32 = 574;
pub const PIP_BAR_W: i32 = 320;
pub const PIP_BAR_H: i32 = 110;
const REST_MARGIN: i32 = 16;
const CURSOR_WATCH_MS: u64 = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PipRect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

/// Computes the compact bar rect anchored to the square's bottom-right corner.
pub fn bar_box(r: PipRect) -> PipRect {
    PipRect {
        x: r.x + r.w - PIP_BAR_W,
        y: r.y + r.h - PIP_BAR_H,
        w: PIP_BAR_W,
        h: PIP_BAR_H,
    }
}

/// Computes the square rect anchored to the compact bar's bottom-right corner.
pub fn square_at(bar: PipRect, square: PipRect) -> PipRect {
    PipRect {
        x: bar.x + bar.w - square.w,
        y: bar.y + bar.h - square.h,
        w: square.w,
        h: square.h,
    }
}

/// Clamps a PiP rect inside a monitor's work area (fallback to bottom-right if off-screen).
pub fn clamp_pip_rect(r: PipRect, areas: &[Rect], primary: Rect) -> PipRect {
    let reachable = areas.iter().find(|a| {
        r.x + r.w > a.x + 56
            && r.x < a.x + a.width - 56
            && r.y + r.h > a.y + 56
            && r.y < a.y + a.height - 56
    });
    let wa = match reachable {
        Some(a) => *a,
        None => {
            return PipRect {
                x: primary.x + primary.width - r.w - REST_MARGIN,
                y: primary.y + primary.height - r.h - REST_MARGIN,
                w: r.w,
                h: r.h,
            };
        }
    };
    let max_x = (wa.x + wa.width - r.w).max(wa.x);
    let max_y = (wa.y + wa.height - r.h).max(wa.y);
    PipRect {
        x: r.x.clamp(wa.x, max_x),
        y: r.y.clamp(wa.y, max_y),
        w: r.w,
        h: r.h,
    }
}

/// Pure helper detecting a Linux Wayland session from standard env vars.
pub fn is_wayland_env(wayland_display: Option<&str>, session_type: Option<&str>) -> bool {
    if wayland_display
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
    {
        return true;
    }
    session_type
        .map(|s| s.trim().eq_ignore_ascii_case("wayland"))
        .unwrap_or(false)
}

#[cfg(target_os = "linux")]
pub fn is_wayland_session() -> bool {
    let wd = std::env::var("WAYLAND_DISPLAY").ok();
    let st = std::env::var("XDG_SESSION_TYPE").ok();
    is_wayland_env(wd.as_deref(), st.as_deref())
}

#[cfg(not(target_os = "linux"))]
pub fn is_wayland_session() -> bool {
    false
}

pub struct PipManager {
    last_rect: Mutex<Option<PipRect>>,
    compact: AtomicBool,
    cursor_running: Arc<AtomicBool>,
    save_seq: AtomicU64,
}

impl Default for PipManager {
    fn default() -> Self {
        Self {
            last_rect: Mutex::new(None),
            compact: AtomicBool::new(false),
            cursor_running: Arc::new(AtomicBool::new(false)),
            save_seq: AtomicU64::new(0),
        }
    }
}

impl PipManager {
    pub fn is_open(&self, app: &AppHandle) -> bool {
        app.get_webview_window("pip").is_some()
    }

    pub fn is_shown(&self, app: &AppHandle) -> bool {
        app.get_webview_window("pip")
            .map(|w| !w.is_minimized().unwrap_or(false))
            .unwrap_or(false)
    }

    async fn read_saved(&self, app: &AppHandle) -> Option<(PipRect, bool)> {
        let st = app.state::<AppState>();
        let raw = st
            .sidecar
            .call("persist:readInternal", vec![Value::String("pip-rect".to_string())])
            .await
            .ok()?;
        let obj = raw.as_object()?;
        let x = obj.get("x")?.as_f64()?.round() as i32;
        let y = obj.get("y")?.as_f64()?.round() as i32;
        let w = obj
            .get("w")
            .and_then(|v| v.as_f64())
            .map(|v| (v.round() as i32).clamp(PIP_MIN_W, PIP_MAX_W))
            .unwrap_or(PIP_DEFAULT_W);
        let h = obj
            .get("h")
            .and_then(|v| v.as_f64())
            .map(|v| (v.round() as i32).clamp(PIP_MIN_H, PIP_MAX_H))
            .unwrap_or(PIP_DEFAULT_H);
        let compact = obj.get("compact").and_then(|v| v.as_bool()).unwrap_or(false);
        Some((PipRect { x, y, w, h }, compact))
    }

    pub async fn save_rect(&self, app: &AppHandle) {
        if let Some(win) = app.get_webview_window("pip") {
            if let Some(live) = self.live_rect(&win).await {
                *self.last_rect.lock().await = Some(live);
            }
        }
        let Some(rect) = *self.last_rect.lock().await else {
            return;
        };
        let compact = self.compact.load(Ordering::SeqCst);
        let st = app.state::<AppState>();
        let _ = st
            .sidecar
            .call(
                "persist:writeInternalSync",
                vec![
                    Value::String("pip-rect".to_string()),
                    json!({ "x": rect.x, "y": rect.y, "w": rect.w, "h": rect.h, "compact": compact }),
                ],
            )
            .await;
    }

    async fn live_rect(&self, win: &WebviewWindow) -> Option<PipRect> {
        let scale = win.scale_factor().unwrap_or(1.0);
        let pos = win.outer_position().ok()?.to_logical::<f64>(scale);
        let size = win.inner_size().ok()?.to_logical::<f64>(scale);
        let compact = self.compact.load(Ordering::SeqCst);
        if compact {
            let base = self.last_rect.lock().await.unwrap_or(PipRect {
                x: pos.x.round() as i32,
                y: pos.y.round() as i32,
                w: PIP_DEFAULT_W,
                h: PIP_DEFAULT_H,
            });
            Some(square_at(
                PipRect {
                    x: pos.x.round() as i32,
                    y: pos.y.round() as i32,
                    w: PIP_BAR_W,
                    h: PIP_BAR_H,
                },
                base,
            ))
        } else {
            Some(PipRect {
                x: pos.x.round() as i32,
                y: pos.y.round() as i32,
                w: (size.width.round() as i32).clamp(PIP_MIN_W, PIP_MAX_W),
                h: (size.height.round() as i32).clamp(PIP_MIN_H, PIP_MAX_H),
            })
        }
    }

    pub async fn open(&self, app: &AppHandle) -> Result<(), String> {
        if let Some(existing) = app.get_webview_window("pip") {
            let _ = existing.unminimize();
            let _ = existing.show();
            let _ = existing.set_focus();
            let _ = app.emit_to("main", "pip:open-changed", true);
            return Ok(());
        }

        let (areas, primary) = monitor_work_areas(app);
        let saved = self.read_saved(app).await;
        let is_compact = saved.map(|(_, c)| c).unwrap_or(false);
        self.compact.store(is_compact, Ordering::SeqCst);

        let square = saved.map(|(r, _)| r).unwrap_or(PipRect {
            x: primary.x + primary.width - PIP_DEFAULT_W - REST_MARGIN,
            y: primary.y + primary.height - PIP_DEFAULT_H - REST_MARGIN,
            w: PIP_DEFAULT_W,
            h: PIP_DEFAULT_H,
        });
        let rect = clamp_pip_rect(if is_compact { bar_box(square) } else { square }, &areas, primary);
        *self.last_rect.lock().await = Some(if is_compact { square_at(rect, square) } else { rect });

        let info = crate::build_runtime_info(app);
        let init_script = crate::runtime_init_script(&info);

        #[allow(unused_mut)]
        let mut builder = WebviewWindowBuilder::new(app, "pip", WebviewUrl::App("index.html?window=pip".into()))
            .title("ByTune Miniplayer")
            .inner_size(rect.w as f64, rect.h as f64)
            .min_inner_size(
                if is_compact { PIP_BAR_W } else { PIP_MIN_W } as f64,
                if is_compact { PIP_BAR_H } else { PIP_MIN_H } as f64,
            )
            .max_inner_size(
                if is_compact { PIP_BAR_W } else { PIP_MAX_W } as f64,
                if is_compact { PIP_BAR_H } else { PIP_MAX_H } as f64,
            )
            .decorations(false)
            .resizable(true)
            .minimizable(true)
            .maximizable(false)
            .always_on_top(true)
            .shadow(true)
            .background_color(tauri::window::Color(0, 0, 0, 255))
            .initialization_script(&init_script);

        if !is_wayland_session() {
            builder = builder.position(rect.x as f64, rect.y as f64);
        }

        #[cfg(target_os = "macos")]
        {
            builder = builder.visible_on_all_workspaces(true);
        }

        #[cfg(target_os = "windows")]
        {
            // Must match `main`'s WebView2 environment options so both windows share
            // the same userDataFolder without triggering ERROR_INVALID_STATE (0x8007139F).
            builder = builder.additional_browser_args(crate::window::WINDOWS_WEBVIEW_ARGS);
        }

        let win = builder.build().map_err(|e| format!("failed to open miniplayer: {e}"))?;
        crate::window::register_window_activity(app, &win, 2);

        let app_evt = app.clone();
        win.on_window_event(move |event| match event {
            WindowEvent::Focused(focused) => {
                if let Some(w) = app_evt.get_webview_window("pip") {
                    crate::window::emit_window_activity_focus(&app_evt, &w, 2, *focused);
                }
            }
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                let st = app_evt.state::<AppState>();
                let seq = st.pip.save_seq.fetch_add(1, Ordering::SeqCst) + 1;
                let handle = app_evt.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    let st = handle.state::<AppState>();
                    if st.pip.save_seq.load(Ordering::SeqCst) == seq {
                        st.pip.save_rect(&handle).await;
                    }
                });
            }
            WindowEvent::Destroyed => {
                let st = app_evt.state::<AppState>();
                st.pip.stop_cursor_watch();
                crate::window::unregister_window_activity(&app_evt, "pip");
                let _ = app_evt.emit_to("main", "pip:open-changed", false);
            }
            _ => {}
        });

        self.start_cursor_watch(app.clone());
        let _ = app.emit_to("main", "pip:open-changed", true);
        let _ = app.emit_to("main", "pip:need-state", ());

        // Bounded 500ms retry in case PiP's React listener mounted after first emit.
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(500)).await;
            if handle.get_webview_window("pip").is_some() {
                let _ = handle.emit_to("main", "pip:need-state", ());
            }
        });

        Ok(())
    }

    pub async fn close(&self, app: &AppHandle) {
        self.save_rect(app).await;
        self.stop_cursor_watch();
        if let Some(win) = app.get_webview_window("pip") {
            let _ = win.destroy();
        }
        let _ = app.emit_to("main", "pip:open-changed", false);
    }

    pub async fn set_compact(&self, app: &AppHandle, on: bool) {
        let Some(win) = app.get_webview_window("pip") else {
            return;
        };
        if self.compact.load(Ordering::SeqCst) == on {
            return;
        }
        let Some(square) = self.live_rect(&win).await else {
            return;
        };
        self.compact.store(on, Ordering::SeqCst);
        let (areas, primary) = monitor_work_areas(app);
        let target = clamp_pip_rect(if on { bar_box(square) } else { square }, &areas, primary);
        *self.last_rect.lock().await = Some(if on { square_at(target, square) } else { target });

        let _ = win.set_min_size(Some(Size::Logical(LogicalSize::new(
            PIP_BAR_W.min(PIP_MIN_W) as f64,
            PIP_BAR_H.min(PIP_MIN_H) as f64,
        ))));
        let _ = win.set_max_size(Some(Size::Logical(LogicalSize::new(
            PIP_BAR_W.max(PIP_MAX_W) as f64,
            PIP_BAR_H.max(PIP_MAX_H) as f64,
        ))));
        if !is_wayland_session() {
            let _ = win.set_position(Position::Logical(LogicalPosition::new(
                target.x as f64,
                target.y as f64,
            )));
        }
        let _ = win.set_size(Size::Logical(LogicalSize::new(target.w as f64, target.h as f64)));
        let _ = win.set_min_size(Some(Size::Logical(LogicalSize::new(
            if on { PIP_BAR_W } else { PIP_MIN_W } as f64,
            if on { PIP_BAR_H } else { PIP_MIN_H } as f64,
        ))));
        let _ = win.set_max_size(Some(Size::Logical(LogicalSize::new(
            if on { PIP_BAR_W } else { PIP_MAX_W } as f64,
            if on { PIP_BAR_H } else { PIP_MAX_H } as f64,
        ))));
        self.save_rect(app).await;
    }

    fn stop_cursor_watch(&self) {
        self.cursor_running.store(false, Ordering::SeqCst);
    }

    fn start_cursor_watch(&self, app: AppHandle) {
        // On Linux Wayland, tao::Window::cursor_position() and outer_position() both
        // return (0, 0), which would permanently report `inside = true` and freeze the
        // PiP hover overlay open. PipApp uses DOM pointerleave/mouseleave on Linux instead.
        if is_wayland_session() {
            return;
        }
        self.cursor_running.store(true, Ordering::SeqCst);
        let running = Arc::clone(&self.cursor_running);
        tauri::async_runtime::spawn(async move {
            let mut last: Option<bool> = None;
            let mut interval = tokio::time::interval(Duration::from_millis(CURSOR_WATCH_MS));
            while running.load(Ordering::SeqCst) {
                interval.tick().await;
                let Some(win) = app.get_webview_window("pip") else {
                    break;
                };
                if let (Ok(cursor), Ok(pos), Ok(size)) =
                    (win.cursor_position(), win.outer_position(), win.outer_size())
                {
                    let inside = cursor.x >= pos.x as f64
                        && cursor.x < (pos.x + size.width as i32) as f64
                        && cursor.y >= pos.y as f64
                        && cursor.y < (pos.y + size.height as i32) as f64;
                    if last != Some(inside) {
                        last = Some(inside);
                        let _ = app.emit_to("pip", "pip:cursor-inside", inside);
                    }
                }
            }
        });
    }
}

fn monitor_work_areas(app: &AppHandle) -> (Vec<Rect>, Rect) {
    let mut areas = Vec::new();
    let mut primary = Rect {
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
    };
    if let Ok(Some(m)) = app.primary_monitor() {
        let s = m.scale_factor();
        let wa = m.work_area();
        primary = Rect {
            x: (wa.position.x as f64 / s).round() as i32,
            y: (wa.position.y as f64 / s).round() as i32,
            width: (wa.size.width as f64 / s).round() as i32,
            height: (wa.size.height as f64 / s).round() as i32,
        };
    }
    if let Ok(monitors) = app.available_monitors() {
        for m in monitors {
            let s = m.scale_factor();
            let wa = m.work_area();
            areas.push(Rect {
                x: (wa.position.x as f64 / s).round() as i32,
                y: (wa.position.y as f64 / s).round() as i32,
                width: (wa.size.width as f64 / s).round() as i32,
                height: (wa.size.height as f64 / s).round() as i32,
            });
        }
    }
    if areas.is_empty() {
        areas.push(primary);
    }
    (areas, primary)
}

fn require_pip_or_main(window: &Window) -> Result<(), String> {
    if window.label() != "main" && window.label() != "pip" {
        return Err("Untrusted IPC sender".to_string());
    }
    Ok(())
}

fn require_pip_window(window: &Window) -> Result<(), String> {
    if window.label() != "pip" {
        return Err("Untrusted IPC sender".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn pip_toggle(
    app: AppHandle,
    window: Window,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    require_pip_or_main(&window)?;
    if state.pip.is_shown(&app) {
        state.pip.close(&app).await;
    } else {
        state.pip.open(&app).await?;
    }
    Ok(state.pip.is_shown(&app))
}

#[tauri::command]
pub fn pip_is_open(
    app: AppHandle,
    window: Window,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    require_pip_or_main(&window)?;
    Ok(state.pip.is_shown(&app))
}

#[tauri::command]
pub async fn pip_close(
    app: AppHandle,
    window: Window,
    state: State<'_, AppState>,
) -> Result<(), String> {
    require_pip_window(&window)?;
    state.pip.close(&app).await;
    Ok(())
}

#[tauri::command]
pub fn pip_minimize(app: AppHandle, window: Window) -> Result<(), String> {
    require_pip_window(&window)?;
    if let Some(pip) = app.get_webview_window("pip") {
        let _ = pip.minimize();
        let _ = app.emit_to("main", "pip:open-changed", false);
    }
    Ok(())
}

#[tauri::command]
pub async fn pip_set_compact(
    app: AppHandle,
    window: Window,
    state: State<'_, AppState>,
    on: bool,
) -> Result<(), String> {
    require_pip_window(&window)?;
    state.pip.set_compact(&app, on).await;
    Ok(())
}

#[tauri::command]
pub fn pip_show_main(app: AppHandle, window: Window) -> Result<(), String> {
    require_pip_window(&window)?;
    show_main_window(&app);
    Ok(())
}

#[tauri::command]
pub fn pip_send_state(app: AppHandle, window: Window, snapshot: Value) -> Result<(), String> {
    crate::require_main_window(&window)?;
    if app.get_webview_window("pip").is_some() {
        let _ = app.emit_to("pip", "pip:state", snapshot);
    }
    Ok(())
}

#[tauri::command]
pub fn pip_send_command(app: AppHandle, window: Window, command: Value) -> Result<(), String> {
    require_pip_window(&window)?;
    let _ = app.emit_to("main", "pip:command", command);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{bar_box, clamp_pip_rect, is_wayland_env, square_at, PipRect, PIP_BAR_H, PIP_BAR_W};
    use crate::window::Rect;

    #[test]
    fn detects_wayland_session_from_env() {
        assert!(is_wayland_env(Some("wayland-0"), None));
        assert!(is_wayland_env(None, Some("wayland")));
        assert!(is_wayland_env(Some(""), Some("WAYLAND")));
        assert!(!is_wayland_env(None, Some("x11")));
        assert!(!is_wayland_env(Some("  "), Some("x11")));
        assert!(!is_wayland_env(None, None));
    }

    #[test]
    fn bar_and_square_preserve_bottom_right_anchor() {
        let sq = PipRect { x: 1000, y: 600, w: 352, h: 353 };
        let bar = bar_box(sq);
        assert_eq!(bar.w, PIP_BAR_W);
        assert_eq!(bar.h, PIP_BAR_H);
        assert_eq!(bar.x + bar.w, sq.x + sq.w);
        assert_eq!(bar.y + bar.h, sq.y + sq.h);
        assert_eq!(square_at(bar, sq), sq);
    }

    #[test]
    fn clamps_offscreen_pip_to_primary_bottom_right() {
        let primary = Rect { x: 0, y: 0, width: 1920, height: 1040 };
        let off = PipRect { x: 4000, y: 2000, w: 352, h: 353 };
        let clamped = clamp_pip_rect(off, &[primary], primary);
        assert_eq!(clamped.x, 1920 - 352 - 16);
        assert_eq!(clamped.y, 1040 - 353 - 16);
    }
}
