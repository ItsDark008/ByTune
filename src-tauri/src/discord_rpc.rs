//! Native bidirectional Discord Rich Presence (IPC) client in pure Rust.
//!
//! - Zero native C dependencies: uses Windows Named Pipes (`\\.\pipe\discord-ipc-0..9`
//!   with `PeekNamedPipe`) and Unix domain sockets (`discord-ipc-0..9`, including
//!   Linux Flatpak/Snap sandbox paths).
//! - Runs on a dedicated OS worker thread so it never blocks UI or Tokio workers,
//!   survives sidecar restarts, and continues updating while ByTune is minimized to tray.
//! - Handles `READY`, `ACTIVITY_JOIN`, `ACTIVITY_JOIN_REQUEST`, `PING`/`PONG`,
//!   exponential backoff (`2s -> 30s`), 5-second rate-limit with trailing flush,
//!   and clean `SET_ACTIVITY(null)` + `CLOSE` on exit or disable.

use std::io::{Read, Write};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State, Window};

use crate::AppState;

pub const OP_HANDSHAKE: u32 = 0;
pub const OP_FRAME: u32 = 1;
pub const OP_CLOSE: u32 = 2;
pub const OP_PING: u32 = 3;
pub const OP_PONG: u32 = 4;

pub const MAX_FRAME_BYTES: usize = 128 * 1024;
const SET_ACTIVITY_FLOOR: Duration = Duration::from_secs(5);
const BACKOFF_INITIAL: Duration = Duration::from_secs(2);
const BACKOFF_MAX: Duration = Duration::from_secs(30);
const COMPILE_TIME_CLIENT_ID: Option<&str> = option_env!("BYTUNE_DISCORD_CLIENT_ID");

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscordRpcStatus {
    /// "disabled" | "not_configured" | "connecting" | "connected" | "disconnected"
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    pub has_client_id: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordButtonInput {
    pub label: String,
    pub url: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordTimestampsInput {
    pub start: Option<i64>,
    pub end: Option<i64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordAssetsInput {
    pub large_image: Option<String>,
    pub large_text: Option<String>,
    pub small_text: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordPartyInput {
    pub id: String,
    pub current: u32,
    pub max: u32,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordSecretsInput {
    pub join: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordActivityInput {
    #[serde(rename = "type")]
    pub activity_type: Option<u8>,
    pub details: Option<String>,
    pub state: Option<String>,
    pub timestamps: Option<DiscordTimestampsInput>,
    pub assets: Option<DiscordAssetsInput>,
    pub party: Option<DiscordPartyInput>,
    pub secrets: Option<DiscordSecretsInput>,
    pub buttons: Option<Vec<DiscordButtonInput>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiscordJoinEvent {
    code: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiscordJoinRequestEvent {
    user_id: String,
    username: String,
    display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    avatar_url: Option<String>,
}

/* ------------------------------------------------------------------ */
/* Pure protocol framing & strict validation (unit-tested)            */
/* ------------------------------------------------------------------ */

pub fn encode_frame(opcode: u32, payload: &Value) -> Result<Vec<u8>, String> {
    let body = serde_json::to_vec(payload).map_err(|e| format!("encode error: {e}"))?;
    if body.len() > MAX_FRAME_BYTES {
        return Err("IPC frame exceeds 128 KB limit".to_string());
    }
    let mut buf = Vec::with_capacity(8 + body.len());
    buf.extend_from_slice(&opcode.to_le_bytes());
    buf.extend_from_slice(&(body.len() as u32).to_le_bytes());
    buf.extend_from_slice(&body);
    Ok(buf)
}

pub fn decode_frame_header(header: [u8; 8]) -> Result<(u32, usize), String> {
    let opcode = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
    let len = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
    if len > MAX_FRAME_BYTES {
        return Err(format!("IPC frame too large: {len} bytes"));
    }
    Ok((opcode, len))
}

pub fn is_valid_snowflake(s: &str) -> bool {
    (17..=20).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
}

/// Strictly validates `bytune-room:v1:XXXXXX` where `XXXXXX` is 6 uppercase alphanumeric chars.
pub fn parse_room_join_secret(secret: &str) -> Option<String> {
    let code = secret.strip_prefix("bytune-room:v1:")?;
    if code.len() == 6 && code.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()) {
        Some(code.to_string())
    } else {
        None
    }
}

pub fn is_safe_https_url(raw: &str, max_len: usize) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > max_len {
        return false;
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let Ok(u) = url::Url::parse(trimmed) else {
        return false;
    };
    if u.scheme() != "https" {
        return false;
    }
    let Some(host) = u.host_str() else {
        return false;
    };
    let lower = host.to_ascii_lowercase();
    if lower == "localhost" || lower == "127.0.0.1" || lower == "::1" || lower.ends_with(".local") {
        return false;
    }
    true
}

pub fn is_discord_cdn_avatar(raw: &str) -> bool {
    if !is_safe_https_url(raw, 256) {
        return false;
    }
    url::Url::parse(raw)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.eq_ignore_ascii_case("cdn.discordapp.com")))
        .unwrap_or(false)
}

/// Sanitizes Discord text fields to meet Discord's 2..=128 char constraint.
pub fn clamp_discord_text(raw: &str, max_chars: usize) -> Option<String> {
    let clean: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let count = clean.chars().count();
    if count == 0 {
        return None;
    }
    if count == 1 {
        // Discord rejects 1-char strings in details/state/asset texts; pad invisibly to 2 chars.
        return Some(format!("{clean}\u{200B}"));
    }
    if count <= max_chars {
        return Some(clean);
    }
    let keep = max_chars.saturating_sub(1);
    let mut truncated: String = clean.chars().take(keep).collect();
    truncated.push('…');
    Some(truncated)
}

/// Builds a strictly compliant Discord `activity` JSON object (mutual exclusion of `secrets` and `buttons`).
pub fn sanitize_activity(input: &DiscordActivityInput) -> Value {
    let mut obj = serde_json::Map::new();
    let act_type = match input.activity_type {
        Some(2) => 2,
        _ => 0,
    };
    obj.insert("type".to_string(), json!(act_type));

    if let Some(ref d) = input.details {
        if let Some(clean) = clamp_discord_text(d, 128) {
            obj.insert("details".to_string(), json!(clean));
        }
    }
    if let Some(ref s) = input.state {
        if let Some(clean) = clamp_discord_text(s, 128) {
            obj.insert("state".to_string(), json!(clean));
        }
    }

    if let Some(ref ts) = input.timestamps {
        let mut ts_obj = serde_json::Map::new();
        if let Some(start) = ts.start.filter(|&v| v > 0) {
            ts_obj.insert("start".to_string(), json!(start));
            if let Some(end) = ts.end.filter(|&e| e > start) {
                ts_obj.insert("end".to_string(), json!(end));
            }
        }
        if !ts_obj.is_empty() {
            obj.insert("timestamps".to_string(), Value::Object(ts_obj));
        }
    }

    if let Some(ref assets) = input.assets {
        let mut a_obj = serde_json::Map::new();
        if let Some(ref img) = assets.large_image {
            if is_safe_https_url(img, 256) {
                a_obj.insert("large_image".to_string(), json!(img.trim()));
            }
        }
        if let Some(ref lt) = assets.large_text {
            if let Some(clean) = clamp_discord_text(lt, 128) {
                a_obj.insert("large_text".to_string(), json!(clean));
            }
        }
        if let Some(ref st) = assets.small_text {
            if let Some(clean) = clamp_discord_text(st, 128) {
                a_obj.insert("small_text".to_string(), json!(clean));
            }
        }
        if !a_obj.is_empty() {
            obj.insert("assets".to_string(), Value::Object(a_obj));
        }
    }

    if let Some(ref party) = input.party {
        let id_clean = party.id.trim();
        if !id_clean.is_empty() && id_clean.len() <= 128 {
            let max = party.max.clamp(1, 50);
            let cur = party.current.clamp(1, max);
            obj.insert(
                "party".to_string(),
                json!({
                    "id": id_clean,
                    "size": [cur, max],
                }),
            );
        }
    }

    let valid_join = input
        .secrets
        .as_ref()
        .and_then(|s| s.join.as_deref())
        .and_then(|raw| parse_room_join_secret(raw).map(|code| format!("bytune-room:v1:{code}")));

    if let Some(join_secret) = valid_join {
        // Discord Desktop only enables chat "+ Invite" and "Ask to Join" buttons when
        // `type` is 0 (Playing) and `instance` is true alongside `party` + `secrets.join`.
        obj.insert("type".to_string(), json!(0));
        obj.insert("instance".to_string(), json!(true));
        obj.insert("secrets".to_string(), json!({ "join": join_secret }));
        // Discord strictly forbids combining `secrets` and `buttons` in the same activity.
    } else if let Some(ref buttons) = input.buttons {
        let mut clean_btns = Vec::new();
        for b in buttons.iter().take(2) {
            if let Some(label) = clamp_discord_text(&b.label, 32) {
                if is_safe_https_url(&b.url, 256) {
                    clean_btns.push(json!({ "label": label, "url": b.url.trim() }));
                }
            }
        }
        if !clean_btns.is_empty() {
            obj.insert("buttons".to_string(), Value::Array(clean_btns));
        }
    }

    Value::Object(obj)
}

pub fn resolve_client_id(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| is_valid_snowflake(s))
        .map(|s| s.to_string())
}

/* ------------------------------------------------------------------ */
/* IPC transport (Windows named pipe / Unix domain socket)            */
/* ------------------------------------------------------------------ */

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const PARTIAL_FRAME_TIMEOUT: Duration = Duration::from_secs(2);
const SHUTDOWN_WAIT_MAX: Duration = Duration::from_millis(500);

fn pipe_scan_order(start: usize) -> [usize; 10] {
    let mut order = [0usize; 10];
    let base = start % 10;
    for (offset, slot) in order.iter_mut().enumerate() {
        *slot = (base + offset) % 10;
    }
    order
}

#[cfg(target_os = "windows")]
struct IpcConn {
    file: std::fs::File,
    pipe_index: usize,
    partial_since: Option<Instant>,
}

#[cfg(target_os = "windows")]
impl IpcConn {
    fn connect_from(start_index: usize) -> Option<Self> {
        for i in pipe_scan_order(start_index) {
            let path = format!(r"\\.\pipe\discord-ipc-{i}");
            if let Ok(file) = std::fs::OpenOptions::new().read(true).write(true).open(&path) {
                return Some(Self {
                    file,
                    pipe_index: i,
                    partial_since: None,
                });
            }
        }
        None
    }

    fn write_frame(&mut self, opcode: u32, payload: &Value) -> Result<(), String> {
        let bytes = encode_frame(opcode, payload)?;
        self.file
            .write_all(&bytes)
            .map_err(|e| format!("pipe write failed: {e}"))?;
        let _ = self.file.flush();
        Ok(())
    }

    /// Reads one complete frame without blocking: peeks the 8-byte header first and only reads
    /// when all `8 + len` bytes are already buffered in the pipe (fails if a partial frame stalls > 2s).
    fn try_read_frame(&mut self) -> Result<Option<(u32, Value)>, String> {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::Pipes::PeekNamedPipe;

        let mut hdr = [0u8; 8];
        let mut read_hdr: u32 = 0;
        let mut avail: u32 = 0;
        let ok = unsafe {
            PeekNamedPipe(
                HANDLE(self.file.as_raw_handle()),
                Some(hdr.as_mut_ptr() as *mut core::ffi::c_void),
                8,
                Some(&mut read_hdr),
                Some(&mut avail),
                None,
            )
        };
        if ok.is_err() {
            return Err("pipe disconnected".to_string());
        }
        if avail < 8 || read_hdr < 8 {
            if avail > 0 {
                let since = self.partial_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= PARTIAL_FRAME_TIMEOUT {
                    return Err("pipe header stalled".to_string());
                }
            } else {
                self.partial_since = None;
            }
            return Ok(None);
        }
        let (opcode, len) = decode_frame_header(hdr)?;
        let total = 8usize.saturating_add(len);
        if (avail as usize) < total {
            let since = self.partial_since.get_or_insert_with(Instant::now);
            if since.elapsed() >= PARTIAL_FRAME_TIMEOUT {
                return Err("pipe body stalled".to_string());
            }
            return Ok(None);
        }
        self.partial_since = None;
        let mut full = vec![0u8; total];
        self.file
            .read_exact(&mut full)
            .map_err(|e| format!("pipe frame read failed: {e}"))?;
        let val = serde_json::from_slice::<Value>(&full[8..]).unwrap_or(Value::Null);
        Ok(Some((opcode, val)))
    }
}

/// Folders that may hold Discord's `discord-ipc-N` socket: the session's own, then the ones
/// Flatpak and Snap give the sandboxed Discord, Discord Canary and Vesktop.
#[cfg(any(unix, test))]
fn unix_socket_dirs(var: impl Fn(&str) -> Option<String>) -> Vec<std::path::PathBuf> {
    const SANDBOXED: [&str; 5] = [
        "app/com.discordapp.Discord",
        "app/com.discordapp.DiscordCanary",
        ".flatpak/dev.vencord.Vesktop/xdg-run",
        "snap.discord",
        "snap.discord-canary",
    ];
    let mut dirs: Vec<std::path::PathBuf> = Vec::new();
    let mut add = |dir: std::path::PathBuf| {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    };
    for name in ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"] {
        let Some(base) = var(name).filter(|v| !v.trim().is_empty()).map(std::path::PathBuf::from) else {
            continue;
        };
        add(base.clone());
        if name == "XDG_RUNTIME_DIR" {
            for sub in SANDBOXED {
                add(base.join(sub));
            }
        }
    }
    add(std::path::PathBuf::from("/tmp"));
    dirs
}

#[cfg(unix)]
struct IpcConn {
    stream: std::os::unix::net::UnixStream,
    pipe_index: usize,
    partial_since: Option<Instant>,
    /// Bytes received that don't make a whole frame yet.
    buffer: Vec<u8>,
}

#[cfg(unix)]
impl IpcConn {
    fn connect_from(start_index: usize) -> Option<Self> {
        let dirs = unix_socket_dirs(|name| std::env::var(name).ok());
        for i in pipe_scan_order(start_index) {
            for dir in &dirs {
                if let Ok(stream) = std::os::unix::net::UnixStream::connect(dir.join(format!("discord-ipc-{i}"))) {
                    return Self::from_stream(stream, i);
                }
            }
        }
        None
    }

    fn from_stream(stream: std::os::unix::net::UnixStream, pipe_index: usize) -> Option<Self> {
        stream.set_write_timeout(Some(Duration::from_secs(2))).ok()?;
        Some(Self {
            stream,
            pipe_index,
            partial_since: None,
            buffer: Vec::new(),
        })
    }

    fn write_frame(&mut self, opcode: u32, payload: &Value) -> Result<(), String> {
        let bytes = encode_frame(opcode, payload)?;
        self.stream
            .write_all(&bytes)
            .map_err(|e| format!("socket write failed: {e}"))
    }

    /// Reads one complete frame without blocking, keeping a partial one for the next call
    /// (fails if it stalls > 2s).
    fn try_read_frame(&mut self) -> Result<Option<(u32, Value)>, String> {
        let closed = self.fill_buffer()?;
        if let Some(hdr) = self.buffer.first_chunk::<8>() {
            let (opcode, len) = decode_frame_header(*hdr)?;
            let total = 8usize.saturating_add(len);
            if self.buffer.len() >= total {
                self.partial_since = None;
                let frame: Vec<u8> = self.buffer.drain(..total).collect();
                let val = serde_json::from_slice::<Value>(&frame[8..]).unwrap_or(Value::Null);
                return Ok(Some((opcode, val)));
            }
        }
        if closed {
            return Err("socket disconnected".to_string());
        }
        if self.buffer.is_empty() {
            self.partial_since = None;
        } else if self.partial_since.get_or_insert_with(Instant::now).elapsed() >= PARTIAL_FRAME_TIMEOUT {
            return Err("socket frame stalled".to_string());
        }
        Ok(None)
    }

    /// Takes in what the socket has ready; `true` once the other end closed it.
    fn fill_buffer(&mut self) -> Result<bool, String> {
        self.stream
            .set_nonblocking(true)
            .map_err(|e| format!("socket mode failed: {e}"))?;
        let mut chunk = [0u8; 4096];
        let outcome = loop {
            if self.buffer.len() >= 8 + MAX_FRAME_BYTES {
                break Ok(false);
            }
            match self.stream.read(&mut chunk) {
                Ok(0) => break Ok(true),
                Ok(n) => self.buffer.extend_from_slice(&chunk[..n]),
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break Ok(false),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(e) => break Err(format!("socket read failed: {e}")),
            }
        };
        self.stream
            .set_nonblocking(false)
            .map_err(|e| format!("socket mode failed: {e}"))?;
        outcome
    }
}

/* ------------------------------------------------------------------ */
/* Worker thread & Tauri manager                                      */
/* ------------------------------------------------------------------ */

enum WorkerCmd {
    UpdateConfig { enabled: bool },
    SetActivity(Option<Value>),
    Reconnect,
    ReplyJoinRequest { user_id: String, accept: bool },
    Shutdown,
}

pub struct DiscordRpcManager {
    tx: Mutex<Option<Sender<WorkerCmd>>>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    worker_done: Arc<std::sync::atomic::AtomicBool>,
    status: Arc<Mutex<DiscordRpcStatus>>,
    pending_join: Arc<Mutex<Option<String>>>,
}

impl DiscordRpcManager {
    pub fn new(app: AppHandle) -> Arc<Self> {
        let initial_has_id = resolve_client_id(COMPILE_TIME_CLIENT_ID).is_some();
        let initial_status = DiscordRpcStatus {
            status: if initial_has_id {
                "disconnected".to_string()
            } else {
                "not_configured".to_string()
            },
            username: None,
            has_client_id: initial_has_id,
        };
        let status = Arc::new(Mutex::new(initial_status));
        let pending_join = Arc::new(Mutex::new(None));
        let worker_done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (tx, rx) = mpsc::channel::<WorkerCmd>();
        let status_bg = Arc::clone(&status);
        let pending_bg = Arc::clone(&pending_join);
        let done_bg = Arc::clone(&worker_done);
        let handle = std::thread::Builder::new()
            .name("bytune-discord-rpc".to_string())
            .spawn(move || {
                worker_loop(app, rx, status_bg, pending_bg);
                done_bg.store(true, std::sync::atomic::Ordering::Release);
            })
            .ok();

        Arc::new(Self {
            tx: Mutex::new(Some(tx)),
            worker: Mutex::new(handle),
            worker_done,
            status,
            pending_join,
        })
    }

    pub fn take_pending_join(&self) -> Option<String> {
        self.pending_join.lock().ok().and_then(|mut g| g.take())
    }

    pub fn status(&self) -> DiscordRpcStatus {
        self.status
            .lock()
            .map(|g| g.clone())
            .unwrap_or(DiscordRpcStatus {
                status: "disabled".to_string(),
                username: None,
                has_client_id: false,
            })
    }

    fn send(&self, cmd: WorkerCmd) {
        if let Ok(guard) = self.tx.lock() {
            if let Some(ref tx) = *guard {
                let _ = tx.send(cmd);
            }
        }
    }

    pub fn update_config(&self, enabled: bool) {
        self.send(WorkerCmd::UpdateConfig { enabled });
    }

    pub fn set_activity(&self, activity: Option<DiscordActivityInput>) {
        let sanitized = activity.map(|a| sanitize_activity(&a));
        self.send(WorkerCmd::SetActivity(sanitized));
    }

    pub fn reconnect(&self) {
        self.send(WorkerCmd::Reconnect);
    }

    pub fn reply_join_request(&self, user_id: String, accept: bool) -> Result<(), String> {
        if !is_valid_snowflake(&user_id) {
            return Err("Invalid Discord user id".to_string());
        }
        self.send(WorkerCmd::ReplyJoinRequest { user_id, accept });
        Ok(())
    }

    /// Clears activity, closes pipe, and waits briefly for worker exit without ever hanging app shutdown.
    pub fn shutdown(&self) {
        self.send(WorkerCmd::Shutdown);
        if let Ok(mut tx) = self.tx.lock() {
            *tx = None;
        }
        let deadline = Instant::now() + SHUTDOWN_WAIT_MAX;
        while !self.worker_done.load(std::sync::atomic::Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(15));
        }
        if let Ok(mut handle) = self.worker.lock() {
            if let Some(h) = handle.take() {
                if self.worker_done.load(std::sync::atomic::Ordering::Acquire) {
                    let _ = h.join();
                }
            }
        }
    }
}

fn set_status(app: &AppHandle, shared: &Arc<Mutex<DiscordRpcStatus>>, next: DiscordRpcStatus) {
    let changed = {
        let Ok(mut guard) = shared.lock() else {
            return;
        };
        if *guard == next {
            false
        } else {
            *guard = next.clone();
            true
        }
    };
    if changed {
        let _ = app.emit_to("main", "discord-rpc://status", next);
    }
}

fn worker_loop(
    app: AppHandle,
    rx: Receiver<WorkerCmd>,
    shared_status: Arc<Mutex<DiscordRpcStatus>>,
    pending_join: Arc<Mutex<Option<String>>>,
) {
    let mut enabled = false;
    let client_id: Option<String> = resolve_client_id(COMPILE_TIME_CLIENT_ID);
    let mut conn: Option<IpcConn> = None;
    let mut ready = false;
    let mut handshake_started_at: Option<Instant> = None;
    let mut next_pipe_index: usize = 0;
    let mut connected_user: Option<String> = None;
    let mut nonce_seq: u64 = 1;

    let mut desired_activity: Option<Value> = None;
    let mut last_sent_activity: Option<Option<Value>> = None;
    let mut last_send_at: Option<Instant> = None;
    let mut dirty = false;

    let mut backoff = BACKOFF_INITIAL;
    let mut next_connect_at = Instant::now();

    let next_nonce = |seq: &mut u64| -> String {
        *seq += 1;
        format!("bt-{}", *seq)
    };

    let disconnect = |conn: &mut Option<IpcConn>,
                      ready: &mut bool,
                      handshake_started_at: &mut Option<Instant>,
                      user: &mut Option<String>,
                      last_sent: &mut Option<Option<Value>>,
                      last_send_at: &mut Option<Instant>,
                      send_clear: bool| {
        if let Some(mut c) = conn.take() {
            if send_clear && *ready {
                let clear_frame = json!({
                    "cmd": "SET_ACTIVITY",
                    "args": { "pid": std::process::id(), "activity": Value::Null },
                    "nonce": "bt-clear"
                });
                let _ = c.write_frame(OP_FRAME, &clear_frame);
            }
            let _ = c.write_frame(OP_CLOSE, &json!({}));
        }
        *ready = false;
        *handshake_started_at = None;
        *user = None;
        *last_sent = None;
        *last_send_at = None;
    };

    loop {
        // 1. Drain commands (short timeout so we poll pipe frames and trailing flushes).
        let tick = if conn.is_some() {
            Duration::from_millis(100)
        } else {
            Duration::from_millis(250)
        };

        let first_cmd = rx.recv_timeout(tick).ok();
        let mut cmds: Vec<WorkerCmd> = Vec::new();
        if let Some(c) = first_cmd {
            cmds.push(c);
            while let Ok(more) = rx.try_recv() {
                cmds.push(more);
            }
        }

        for cmd in cmds {
            match cmd {
                WorkerCmd::Shutdown => {
                    disconnect(&mut conn, &mut ready, &mut handshake_started_at, &mut connected_user, &mut last_sent_activity, &mut last_send_at, true);
                    return;
                }
                WorkerCmd::UpdateConfig { enabled: next_en } => {
                    let was_enabled = enabled;
                    enabled = next_en;

                    if !enabled || client_id.is_none() {
                        disconnect(&mut conn, &mut ready, &mut handshake_started_at, &mut connected_user, &mut last_sent_activity, &mut last_send_at, true);
                        let st = if !enabled { "disabled" } else { "not_configured" };
                        set_status(
                            &app,
                            &shared_status,
                            DiscordRpcStatus {
                                status: st.to_string(),
                                username: None,
                                has_client_id: client_id.is_some(),
                            },
                        );
                    } else if !was_enabled {
                        disconnect(&mut conn, &mut ready, &mut handshake_started_at, &mut connected_user, &mut last_sent_activity, &mut last_send_at, false);
                        next_pipe_index = 0;
                        backoff = BACKOFF_INITIAL;
                        next_connect_at = Instant::now();
                        dirty = true;
                    }
                }
                WorkerCmd::Reconnect => {
                    if enabled && client_id.is_some() {
                        disconnect(&mut conn, &mut ready, &mut handshake_started_at, &mut connected_user, &mut last_sent_activity, &mut last_send_at, false);
                        next_pipe_index = 0;
                        backoff = BACKOFF_INITIAL;
                        next_connect_at = Instant::now();
                        dirty = true;
                    }
                }
                WorkerCmd::SetActivity(act) => {
                    if desired_activity != act {
                        desired_activity = act;
                        dirty = true;
                    }
                }
                WorkerCmd::ReplyJoinRequest { user_id, accept } => {
                    if let Some(ref mut c) = conn {
                        if ready {
                            let rpc_cmd = if accept {
                                "SEND_ACTIVITY_JOIN_INVITE"
                            } else {
                                "CLOSE_ACTIVITY_JOIN_REQUEST"
                            };
                            let frame = json!({
                                "cmd": rpc_cmd,
                                "args": { "user_id": user_id },
                                "nonce": next_nonce(&mut nonce_seq)
                            });
                            if c.write_frame(OP_FRAME, &frame).is_err() {
                                disconnect(&mut conn, &mut ready, &mut handshake_started_at, &mut connected_user, &mut last_sent_activity, &mut last_send_at, false);
                                next_connect_at = Instant::now() + backoff;
                                backoff = (backoff * 2).min(BACKOFF_MAX);
                                set_status(
                                    &app,
                                    &shared_status,
                                    DiscordRpcStatus {
                                        status: "disconnected".to_string(),
                                        username: None,
                                        has_client_id: true,
                                    },
                                );
                            }
                        }
                    }
                }
            }
        }

        if !enabled || client_id.is_none() {
            continue;
        }

        // 2. Connect + handshake when disconnected and backoff elapsed.
        if conn.is_none() && Instant::now() >= next_connect_at {
            set_status(
                &app,
                &shared_status,
                DiscordRpcStatus {
                    status: "connecting".to_string(),
                    username: None,
                    has_client_id: true,
                },
            );
            if let Some(mut c) = IpcConn::connect_from(next_pipe_index) {
                let cid = client_id.as_deref().unwrap_or_default();
                let pipe_idx = c.pipe_index;
                if c.write_frame(OP_HANDSHAKE, &json!({ "v": 1, "client_id": cid })).is_ok() {
                    conn = Some(c);
                    ready = false;
                    handshake_started_at = Some(Instant::now());
                    backoff = BACKOFF_INITIAL;
                } else {
                    next_pipe_index = (pipe_idx + 1) % 10;
                    next_connect_at = Instant::now() + backoff;
                    backoff = (backoff * 2).min(BACKOFF_MAX);
                    set_status(
                        &app,
                        &shared_status,
                        DiscordRpcStatus {
                            status: "disconnected".to_string(),
                            username: None,
                            has_client_id: true,
                        },
                    );
                }
            } else {
                next_pipe_index = 0;
                next_connect_at = Instant::now() + backoff;
                backoff = (backoff * 2).min(BACKOFF_MAX);
                set_status(
                    &app,
                    &shared_status,
                    DiscordRpcStatus {
                        status: "disconnected".to_string(),
                        username: None,
                        has_client_id: true,
                    },
                );
            }
        }

        // 2b. Handshake timeout: if a pipe never answers READY within 5s, advance to the next pipe.
        if conn.is_some() && !ready {
            if let Some(started) = handshake_started_at {
                if started.elapsed() >= HANDSHAKE_TIMEOUT {
                    if let Some(ref c) = conn {
                        next_pipe_index = (c.pipe_index + 1) % 10;
                    }
                    disconnect(&mut conn, &mut ready, &mut handshake_started_at, &mut connected_user, &mut last_sent_activity, &mut last_send_at, false);
                    next_connect_at = Instant::now() + Duration::from_millis(250);
                    set_status(
                        &app,
                        &shared_status,
                        DiscordRpcStatus {
                            status: "disconnected".to_string(),
                            username: None,
                            has_client_id: true,
                        },
                    );
                    continue;
                }
            }
        }

        // 3. Read incoming frames from Discord (READY, ACTIVITY_JOIN, ACTIVITY_JOIN_REQUEST, PING, CLOSE).
        let mut drop_conn = false;
        if let Some(ref mut c) = conn {
            for _ in 0..8 {
                match c.try_read_frame() {
                    Ok(None) => break,
                    Ok(Some((OP_CLOSE, _))) => {
                        drop_conn = true;
                        break;
                    }
                    Ok(Some((OP_PING, payload))) => {
                        if c.write_frame(OP_PONG, &payload).is_err() {
                            drop_conn = true;
                            break;
                        }
                    }
                    Ok(Some((OP_FRAME, payload))) => {
                        let cmd_str = payload.get("cmd").and_then(|v| v.as_str()).unwrap_or("");
                        let evt_str = payload.get("evt").and_then(|v| v.as_str()).unwrap_or("");
                        if cmd_str == "DISPATCH" && evt_str == "READY" {
                            ready = true;
                            handshake_started_at = None;
                            dirty = true;
                            let user = payload.get("data").and_then(|d| d.get("user"));
                            let uname = user
                                .and_then(|u| u.get("global_name").or_else(|| u.get("username")))
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());
                            connected_user = uname.clone();
                            set_status(
                                &app,
                                &shared_status,
                                DiscordRpcStatus {
                                    status: "connected".to_string(),
                                    username: uname,
                                    has_client_id: true,
                                },
                            );
                            // Subscribe to Listen Together join & join-request events.
                            for evt in ["ACTIVITY_JOIN", "ACTIVITY_JOIN_REQUEST"] {
                                let sub = json!({
                                    "cmd": "SUBSCRIBE",
                                    "evt": evt,
                                    "args": {},
                                    "nonce": next_nonce(&mut nonce_seq)
                                });
                                if c.write_frame(OP_FRAME, &sub).is_err() {
                                    drop_conn = true;
                                    break;
                                }
                            }
                            if drop_conn {
                                break;
                            }
                        } else if cmd_str == "DISPATCH" && evt_str == "ACTIVITY_JOIN" {
                            if let Some(secret) = payload
                                .get("data")
                                .and_then(|d| d.get("secret"))
                                .and_then(|v| v.as_str())
                            {
                                if let Some(code) = parse_room_join_secret(secret) {
                                    if let Ok(mut slot) = pending_join.lock() {
                                        *slot = Some(code.clone());
                                    }
                                    crate::window::show_main_window(&app);
                                    let _ = app.emit_to("main", "discord-rpc://join", DiscordJoinEvent { code });
                                }
                            }
                        } else if cmd_str == "DISPATCH" && evt_str == "ACTIVITY_JOIN_REQUEST" {
                            if let Some(u) = payload.get("data").and_then(|d| d.get("user")) {
                                let uid = u.get("id").and_then(|v| v.as_str()).unwrap_or("");
                                if is_valid_snowflake(uid) {
                                    let username = u
                                        .get("username")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("Discord user")
                                        .chars()
                                        .take(40)
                                        .collect::<String>();
                                    let display_name = u
                                        .get("global_name")
                                        .and_then(|v| v.as_str())
                                        .filter(|s| !s.trim().is_empty())
                                        .map(|s| s.chars().take(40).collect::<String>())
                                        .unwrap_or_else(|| username.clone());
                                    let avatar_url = u
                                        .get("avatar")
                                        .and_then(|v| v.as_str())
                                        .filter(|a| !a.is_empty() && a.len() <= 64 && a.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'))
                                        .map(|hash| format!("https://cdn.discordapp.com/avatars/{uid}/{hash}.png?size=64"))
                                        .filter(|url| is_discord_cdn_avatar(url));
                                    let _ = app.emit_to(
                                        "main",
                                        "discord-rpc://join-request",
                                        DiscordJoinRequestEvent {
                                            user_id: uid.to_string(),
                                            username,
                                            display_name,
                                            avatar_url,
                                        },
                                    );
                                }
                            }
                        } else if evt_str == "ERROR" {
                            let code = payload.get("data").and_then(|d| d.get("code")).and_then(|v| v.as_i64()).unwrap_or(0);
                            eprintln!("[bytune] discord rpc error code {code}");
                        }
                    }
                    Ok(Some(_)) => {}
                    Err(_) => {
                        drop_conn = true;
                        break;
                    }
                }
            }
        }

        if drop_conn {
            disconnect(&mut conn, &mut ready, &mut handshake_started_at, &mut connected_user, &mut last_sent_activity, &mut last_send_at, false);
            next_connect_at = Instant::now() + backoff;
            backoff = (backoff * 2).min(BACKOFF_MAX);
            set_status(
                &app,
                &shared_status,
                DiscordRpcStatus {
                    status: "disconnected".to_string(),
                    username: None,
                    has_client_id: true,
                },
            );
            continue;
        }

        // 4. Rate-limited SET_ACTIVITY with trailing flush (5s minimum interval).
        if ready && dirty {
            let can_send = match last_send_at {
                None => true,
                Some(t) => t.elapsed() >= SET_ACTIVITY_FLOOR,
            };
            if can_send {
                let already_same = last_sent_activity.as_ref() == Some(&desired_activity);
                if already_same {
                    dirty = false;
                } else if let Some(ref mut c) = conn {
                    let frame = json!({
                        "cmd": "SET_ACTIVITY",
                        "args": {
                            "pid": std::process::id(),
                            "activity": desired_activity.clone().unwrap_or(Value::Null),
                        },
                        "nonce": next_nonce(&mut nonce_seq)
                    });
                    if c.write_frame(OP_FRAME, &frame).is_ok() {
                        last_sent_activity = Some(desired_activity.clone());
                        last_send_at = Some(Instant::now());
                        dirty = false;
                    } else {
                        disconnect(&mut conn, &mut ready, &mut handshake_started_at, &mut connected_user, &mut last_sent_activity, &mut last_send_at, false);
                        next_connect_at = Instant::now() + backoff;
                        backoff = (backoff * 2).min(BACKOFF_MAX);
                        set_status(
                            &app,
                            &shared_status,
                            DiscordRpcStatus {
                                status: "disconnected".to_string(),
                                username: None,
                                has_client_id: true,
                            },
                        );
                    }
                }
            }
        }
    }
}

/* ------------------------------------------------------------------ */
/* Tauri commands (main-window guarded)                               */
/* ------------------------------------------------------------------ */

#[tauri::command]
pub fn discord_rpc_update_config(
    window: Window,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<DiscordRpcStatus, String> {
    crate::require_main_window(&window)?;
    state.discord.update_config(enabled);
    Ok(state.discord.status())
}

#[tauri::command]
pub fn discord_rpc_set_activity(
    window: Window,
    state: State<'_, AppState>,
    activity: Option<DiscordActivityInput>,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    state.discord.set_activity(activity);
    Ok(())
}

#[tauri::command]
pub fn discord_rpc_clear_activity(
    window: Window,
    state: State<'_, AppState>,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    state.discord.set_activity(None);
    Ok(())
}

#[tauri::command]
pub fn discord_rpc_get_status(
    window: Window,
    state: State<'_, AppState>,
) -> Result<DiscordRpcStatus, String> {
    crate::require_main_window(&window)?;
    Ok(state.discord.status())
}

#[tauri::command]
pub fn discord_rpc_reconnect(
    window: Window,
    state: State<'_, AppState>,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    state.discord.reconnect();
    Ok(())
}

#[tauri::command]
pub fn discord_rpc_reply_join_request(
    window: Window,
    state: State<'_, AppState>,
    user_id: String,
    accept: bool,
) -> Result<(), String> {
    crate::require_main_window(&window)?;
    state.discord.reply_join_request(user_id, accept)
}

#[tauri::command]
pub fn discord_rpc_take_pending_join(
    window: Window,
    state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    crate::require_main_window(&window)?;
    Ok(state.discord.take_pending_join())
}

/* ------------------------------------------------------------------ */
/* Unit tests                                                         */
/* ------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn unix_socket_keeps_partial_frames_and_reports_a_closed_peer() {
        let (ours, mut theirs) = std::os::unix::net::UnixStream::pair().unwrap();
        let mut conn = IpcConn::from_stream(ours, 0).unwrap();
        assert!(matches!(conn.try_read_frame(), Ok(None)));

        let first = encode_frame(OP_FRAME, &json!({ "evt": "READY" })).unwrap();
        let second = encode_frame(OP_PING, &json!({ "n": 2 })).unwrap();
        theirs.write_all(&first[..5]).unwrap();
        assert!(matches!(conn.try_read_frame(), Ok(None)));
        theirs.write_all(&first[5..]).unwrap();
        theirs.write_all(&second).unwrap();
        assert_eq!(conn.try_read_frame().unwrap(), Some((OP_FRAME, json!({ "evt": "READY" }))));
        assert_eq!(conn.try_read_frame().unwrap(), Some((OP_PING, json!({ "n": 2 }))));

        conn.write_frame(OP_FRAME, &json!({ "ok": true })).unwrap();
        let mut hdr = [0u8; 8];
        theirs.read_exact(&mut hdr).unwrap();
        assert_eq!(decode_frame_header(hdr).unwrap().0, OP_FRAME);

        drop(theirs);
        assert!(conn.try_read_frame().is_err());
    }

    #[test]
    fn looks_for_discord_in_flatpak_and_snap_folders() {
        let dirs = unix_socket_dirs(|name| (name == "XDG_RUNTIME_DIR").then(|| "/run/user/1000".to_string()));
        assert_eq!(dirs[0], std::path::Path::new("/run/user/1000"));
        assert!(dirs.contains(&"/run/user/1000/app/com.discordapp.Discord".into()));
        assert!(dirs.contains(&"/run/user/1000/snap.discord".into()));
        assert_eq!(dirs.last().unwrap(), std::path::Path::new("/tmp"));
    }

    #[test]
    fn encodes_and_decodes_le_ipc_frames_with_128kb_cap() {
        let payload = json!({ "v": 1, "client_id": "123456789012345678" });
        let bytes = encode_frame(OP_HANDSHAKE, &payload).unwrap();
        let hdr: [u8; 8] = bytes[0..8].try_into().unwrap();
        let (op, len) = decode_frame_header(hdr).unwrap();
        assert_eq!(op, OP_HANDSHAKE);
        assert_eq!(len, bytes.len() - 8);
        let decoded: Value = serde_json::from_slice(&bytes[8..]).unwrap();
        assert_eq!(decoded, payload);

        // Reject oversized header (> 128 KB)
        let mut bad_hdr = [0u8; 8];
        bad_hdr[0..4].copy_from_slice(&OP_FRAME.to_le_bytes());
        bad_hdr[4..8].copy_from_slice(&((MAX_FRAME_BYTES as u32) + 1).to_le_bytes());
        assert!(decode_frame_header(bad_hdr).is_err());
    }

    #[test]
    fn validates_snowflakes_join_secrets_and_cdn_avatars() {
        assert!(is_valid_snowflake("12345678901234567"));
        assert!(is_valid_snowflake("12345678901234567890"));
        assert!(!is_valid_snowflake("12345"));
        assert!(!is_valid_snowflake("12345678901234567a"));

        assert_eq!(parse_room_join_secret("bytune-room:v1:K7M2QX"), Some("K7M2QX".to_string()));
        assert_eq!(parse_room_join_secret("bytune-room:v1:k7m2qx"), None);
        assert_eq!(parse_room_join_secret("bytune-room:v1:K7M2QX;rm"), None);
        assert_eq!(parse_room_join_secret("other:v1:K7M2QX"), None);

        assert!(is_discord_cdn_avatar("https://cdn.discordapp.com/avatars/123/abc.png?size=64"));
        assert!(!is_discord_cdn_avatar("http://cdn.discordapp.com/avatars/123/abc.png"));
        assert!(!is_discord_cdn_avatar("https://evil.example/avatars/123/abc.png"));

        // Build-time BYTUNE_DISCORD_CLIENT_ID resolution: valid (trimmed), missing/empty, malformed
        assert_eq!(resolve_client_id(Some("  123456789012345678 \n")), Some("123456789012345678".to_string()));
        assert_eq!(resolve_client_id(None), None);
        assert_eq!(resolve_client_id(Some("")), None);
        assert_eq!(resolve_client_id(Some("   ")), None);
        assert_eq!(resolve_client_id(Some("not-a-snowflake")), None);
        assert_eq!(resolve_client_id(Some("1234567890123456")), None);
    }

    #[test]
    fn sanitizes_activity_enforces_lengths_https_party_and_mutual_exclusion() {
        let long_title = "A".repeat(200);
        let input = DiscordActivityInput {
            activity_type: Some(2),
            details: Some(long_title),
            state: Some("X".to_string()), // 1 char -> padded to >= 2 chars
            timestamps: Some(DiscordTimestampsInput { start: Some(1_700_000_000_000), end: Some(1_700_000_180_000) }),
            assets: Some(DiscordAssetsInput {
                large_image: Some("http://insecure.example/a.jpg".to_string()), // rejected
                large_text: Some("My Album".to_string()),
                small_text: Some("Host · 3/10".to_string()),
            }),
            party: Some(DiscordPartyInput { id: "bytune-party-1".to_string(), current: 15, max: 10 }), // clamped to 10/10
            secrets: Some(DiscordSecretsInput { join: Some("bytune-room:v1:AB12CD".to_string()) }),
            buttons: Some(vec![DiscordButtonInput {
                label: "Get ByTune".to_string(),
                url: "https://github.com/TaxPhobiaDevs/ByTune".to_string(),
            }]),
        };

        let out = sanitize_activity(&input);
        assert_eq!(out["type"], 0, "joinable room uses type 0 so Discord enables chat/profile invites");
        assert_eq!(out["instance"], true, "joinable room sets instance=true for Discord invites");
        assert_eq!(out["details"].as_str().unwrap().chars().count(), 128);
        assert!(out["state"].as_str().unwrap().chars().count() >= 2);
        assert!(out["assets"].get("large_image").is_none(), "http:// image stripped");
        assert_eq!(out["party"]["size"], json!([10, 10]));
        assert_eq!(out["secrets"]["join"], "bytune-room:v1:AB12CD");
        assert!(out.get("buttons").is_none(), "buttons omitted when secrets.join is present");

        // Without secrets, safe https buttons are kept and custom schemes are rejected
        let solo = DiscordActivityInput {
            activity_type: Some(2),
            details: Some("Track".to_string()),
            state: Some("Artist".to_string()),
            timestamps: None,
            assets: Some(DiscordAssetsInput {
                large_image: Some("https://i.ytimg.com/vi/abc/hqdefault.jpg".to_string()),
                large_text: None,
                small_text: None,
            }),
            party: None,
            secrets: None,
            buttons: Some(vec![
                DiscordButtonInput { label: "Bad".to_string(), url: "bytune://room/AB12CD".to_string() },
                DiscordButtonInput { label: "Get ByTune".to_string(), url: "https://github.com/TaxPhobiaDevs/ByTune".to_string() },
            ]),
        };
        let solo_out = sanitize_activity(&solo);
        assert_eq!(solo_out["type"], 2);
        assert!(solo_out.get("instance").is_none());
        assert_eq!(solo_out["assets"]["large_image"], "https://i.ytimg.com/vi/abc/hqdefault.jpg");
        assert_eq!(solo_out["buttons"].as_array().unwrap().len(), 1);
        assert_eq!(solo_out["buttons"][0]["label"], "Get ByTune");
    }

    #[test]
    fn pipe_scan_order_rotates_cleanly_across_all_ten_ipc_slots() {
        assert_eq!(pipe_scan_order(0), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        assert_eq!(pipe_scan_order(3), [3, 4, 5, 6, 7, 8, 9, 0, 1, 2]);
        assert_eq!(pipe_scan_order(10), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
        assert_eq!(pipe_scan_order(12), [2, 3, 4, 5, 6, 7, 8, 9, 0, 1]);
    }
}
