//! Sidecar lifecycle & bidirectional NDJSON-RPC bridge (`backend/entry.ts`).
//!
//! - In dev mode (`cfg!(debug_assertions)`): runs `node dist-sidecar/sidecar.cjs`
//!   directly for instant startup without rebuilding the SEA binary.
//! - In release mode: launches the bundled Node 24 SEA binary (`bytune-sidecar`).
//! - Orphan prevention:
//!   - Closing stdin triggers immediate flush + `process.exit(0)` in the sidecar.
//!   - On Windows, attaches the child process to a Win32 Job Object configured
//!     with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so even a hard crash terminates
//!     the sidecar cleanly.

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};

use crate::stream_proxy::{ResolvedStream, StreamBackend};

#[cfg(target_os = "windows")]
mod win_job {
    use std::os::windows::io::RawHandle;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    /// Wraps a Win32 Job Object handle that kills all assigned children when dropped
    /// or when the parent process exits/crashes.
    pub struct KillOnCloseJob(HANDLE);

    unsafe impl Send for KillOnCloseJob {}
    unsafe impl Sync for KillOnCloseJob {}

    impl KillOnCloseJob {
        pub fn new() -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(None, None).ok()?;
                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok.is_err() {
                    let _ = CloseHandle(job);
                    return None;
                }
                Some(Self(job))
            }
        }

        pub fn assign_process(&self, raw_handle: RawHandle) -> bool {
            unsafe { AssignProcessToJobObject(self.0, HANDLE(raw_handle)).is_ok() }
        }
    }

    impl Drop for KillOnCloseJob {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

struct RunningProcess {
    stdin: ChildStdin,
    _child: Child,
    #[cfg(target_os = "windows")]
    _job: Option<win_job::KillOnCloseJob>,
}

type PendingMap = HashMap<u64, oneshot::Sender<Result<Value, String>>>;

pub struct SidecarManager {
    app: AppHandle,
    next_id: AtomicU64,
    quitting: AtomicBool,
    initialized: AtomicBool,
    start_lock: Mutex<()>,
    process: Mutex<Option<RunningProcess>>,
    pending: Arc<Mutex<PendingMap>>,
}

/// Pure gate predicate: concurrent RPC callers may only bypass `start_lock` once both the
/// process handle is live AND the `init` handshake (paths, master key, bindings) has succeeded.
pub fn sidecar_ready_for_rpc(has_process: bool, initialized: bool) -> bool {
    has_process && initialized
}

impl SidecarManager {
    pub fn new(app: AppHandle) -> Arc<Self> {
        Arc::new(Self {
            app,
            next_id: AtomicU64::new(1),
            quitting: AtomicBool::new(false),
            initialized: AtomicBool::new(false),
            start_lock: Mutex::new(()),
            process: Mutex::new(None),
            pending: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// Starts the sidecar (if not already running and initialized) and completes the `init`
    /// handshake before releasing any concurrent callers. Serialized by `start_lock` so boot
    /// RPCs (`window-state`, `auth:getSession`, `data:read`, `room:current`) can never overtake
    /// `init` and execute against uninitialized paths or a null master key.
    pub async fn ensure_started(self: &Arc<Self>) -> Result<(), String> {
        if self.initialized.load(Ordering::Acquire) {
            let guard = self.process.lock().await;
            if sidecar_ready_for_rpc(guard.is_some(), true) {
                return Ok(());
            }
        }
        let _start_guard = self.start_lock.lock().await;
        {
            let guard = self.process.lock().await;
            if sidecar_ready_for_rpc(guard.is_some(), self.initialized.load(Ordering::Acquire)) {
                return Ok(());
            }
        }
        self.spawn_and_init().await
    }

    async fn spawn_and_init(self: &Arc<Self>) -> Result<(), String> {
        self.initialized.store(false, Ordering::SeqCst);
        {
            // Drop any stale half-initialized handle before spawning a fresh child.
            let mut guard = self.process.lock().await;
            *guard = None;
        }
        let mut cmd = build_sidecar_command(&self.app)?;
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        #[cfg(target_os = "windows")]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn ByTune sidecar: {e}"))?;

        #[cfg(target_os = "windows")]
        let job = {
            let j = win_job::KillOnCloseJob::new();
            if let (Some(ref job_obj), Some(handle)) = (&j, child.raw_handle()) {
                let _ = job_obj.assign_process(handle);
            }
            j
        };

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "sidecar stdin unavailable".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "sidecar stdout unavailable".to_string())?;
        let stderr = child.stderr.take();

        {
            let mut guard = self.process.lock().await;
            *guard = Some(RunningProcess {
                stdin,
                _child: child,
                #[cfg(target_os = "windows")]
                _job: job,
            });
        }

        // Forward sidecar stderr to host stderr.
        if let Some(err_stream) = stderr {
            tokio::spawn(async move {
                let mut lines = BufReader::new(err_stream).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    eprintln!("{line}");
                }
            });
        }

        // Read NDJSON lines from sidecar stdout.
        let manager = Arc::clone(self);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                let parsed: Value = match serde_json::from_str(&line) {
                    Ok(v) => v,
                    Err(_) => continue,
                };

                // 1. Response to Rust -> Sidecar RPC
                if let Some(id) = parsed.get("id").and_then(|v| v.as_u64()) {
                    let tx = manager.pending.lock().await.remove(&id);
                    if let Some(tx) = tx {
                        let ok = parsed.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                        if ok {
                            let res = parsed.get("result").cloned().unwrap_or(Value::Null);
                            let _ = tx.send(Ok(res));
                        } else {
                            let err = parsed
                                .get("error")
                                .and_then(|v| v.as_str())
                                .unwrap_or("Sidecar error")
                                .to_string();
                            let _ = tx.send(Err(err));
                        }
                    }
                    continue;
                }

                // 2. Reverse RPC: Sidecar -> Rust host
                if let (Some(host_id), Some(host_method)) = (
                    parsed.get("hostId").and_then(|v| v.as_str()),
                    parsed.get("hostMethod").and_then(|v| v.as_str()),
                ) {
                    let host_id = host_id.to_string();
                    let host_method = host_method.to_string();
                    let params = parsed
                        .get("params")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    let mgr = Arc::clone(&manager);
                    tokio::spawn(async move {
                        let outcome = mgr.handle_host_rpc(&host_method, params).await;
                        let reply = match outcome {
                            Ok(result) => json!({ "hostId": host_id, "ok": true, "result": result }),
                            Err(error) => json!({ "hostId": host_id, "ok": false, "error": error }),
                        };
                        let _ = mgr.write_json_line(&reply).await;
                    });
                    continue;
                }

                // 3. Push event: Sidecar -> Main WebView
                if let Some(event_name) = parsed.get("event").and_then(|v| v.as_str()) {
                    if event_name == "sidecar:booted" {
                        continue;
                    }
                    let payload = parsed.get("payload").cloned().unwrap_or(Value::Null);
                    let _ = manager.app.emit_to("main", event_name, payload);
                }
            }

            // Sidecar exited: mark uninitialized, fail all in-flight RPCs, and clear handle.
            manager.initialized.store(false, Ordering::SeqCst);
            if !manager.quitting.load(Ordering::SeqCst) {
                crate::linux_log::log_line("sidecar", "sidecar process exited unexpectedly");
            }
            {
                let mut guard = manager.process.lock().await;
                *guard = None;
            }
            let mut pending = manager.pending.lock().await;
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err("Sidecar exited unexpectedly".to_string()));
            }
        });

        let init_cfg = build_init_payload(&self.app).await;
        if let Err(err) = self.call_raw("init", vec![init_cfg]).await {
            self.initialized.store(false, Ordering::SeqCst);
            let mut guard = self.process.lock().await;
            *guard = None;
            crate::linux_log::log_line("sidecar", &format!("sidecar init failed: {err}"));
            return Err(err);
        }
        self.initialized.store(true, Ordering::Release);
        crate::linux_log::log_line("sidecar", "sidecar initialized");
        Ok(())
    }

    async fn write_json_line(&self, value: &Value) -> Result<(), String> {
        let mut line = serde_json::to_string(value).map_err(|e| e.to_string())?;
        line.push('\n');
        let mut guard = self.process.lock().await;
        let proc = guard
            .as_mut()
            .ok_or_else(|| "Sidecar is not running".to_string())?;
        proc.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("sidecar write failed: {e}"))?;
        proc.stdin
            .flush()
            .await
            .map_err(|e| format!("sidecar flush failed: {e}"))?;
        Ok(())
    }

    pub async fn call(self: &Arc<Self>, method: &str, params: Vec<Value>) -> Result<Value, String> {
        if self.quitting.load(Ordering::SeqCst) && method != "app:shutdown" {
            return Err("Application is shutting down".to_string());
        }
        self.ensure_started().await?;
        self.call_raw(method, params).await
    }

    async fn call_raw(&self, method: &str, params: Vec<Value>) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let payload = json!({
            "id": id,
            "method": method,
            "params": params,
        });
        if let Err(err) = self.write_json_line(&payload).await {
            self.pending.lock().await.remove(&id);
            return Err(err);
        }

        match tokio::time::timeout(Duration::from_secs(120), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("Sidecar response channel closed".to_string()),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(format!("Sidecar call timed out: {method}"))
            }
        }
    }

    async fn handle_host_rpc(&self, method: &str, params: Vec<Value>) -> Result<Value, String> {
        match method {
            "host:openExternal" => {
                let url = params
                    .first()
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing url".to_string())?;
                self.app
                    .opener()
                    .open_url(url, None::<&str>)
                    .map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
            "host:revealPath" => {
                let path = params
                    .first()
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing path".to_string())?;
                self.app
                    .opener()
                    .reveal_item_in_dir(path)
                    .map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
            "host:openPath" => {
                let path = params
                    .first()
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "missing path".to_string())?;
                self.app
                    .opener()
                    .open_path(path, None::<&str>)
                    .map_err(|e| e.to_string())?;
                Ok(Value::String(String::new()))
            }
            "host:reloadMain" => {
                if let Some(win) = self.app.get_webview_window("main") {
                    let _ = win.eval("window.location.reload()");
                }
                Ok(Value::Null)
            }
            "host:showSaveDialog" => {
                let opts = params.first().cloned().unwrap_or(Value::Null);
                let app = self.app.clone();
                let picked = tokio::task::spawn_blocking(move || {
                    let mut builder = app.dialog().file();
                    if let Some(title) = opts.get("title").and_then(|v| v.as_str()) {
                        builder = builder.set_title(title);
                    }
                    if let Some(default_path) = opts.get("defaultPath").and_then(|v| v.as_str()) {
                        builder = builder.set_file_name(default_path);
                    }
                    if let Some(filters) = opts.get("filters").and_then(|v| v.as_array()) {
                        for f in filters {
                            let name = f.get("name").and_then(|v| v.as_str()).unwrap_or("Files");
                            let exts: Vec<&str> = f
                                .get("extensions")
                                .and_then(|v| v.as_array())
                                .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
                                .unwrap_or_default();
                            if !exts.is_empty() {
                                builder = builder.add_filter(name, &exts);
                            }
                        }
                    }
                    builder.blocking_save_file()
                })
                .await
                .map_err(|e| e.to_string())?;
                match picked.and_then(|p| p.into_path().ok()) {
                    Some(path) => Ok(json!({ "canceled": false, "filePath": path.to_string_lossy() })),
                    None => Ok(json!({ "canceled": true })),
                }
            }
            "host:showOpenDialog" => {
                let opts = params.first().cloned().unwrap_or(Value::Null);
                let app = self.app.clone();
                let picked = tokio::task::spawn_blocking(move || {
                    let mut builder = app.dialog().file();
                    if let Some(title) = opts.get("title").and_then(|v| v.as_str()) {
                        builder = builder.set_title(title);
                    }
                    if let Some(filters) = opts.get("filters").and_then(|v| v.as_array()) {
                        for f in filters {
                            let name = f.get("name").and_then(|v| v.as_str()).unwrap_or("Files");
                            let exts: Vec<&str> = f
                                .get("extensions")
                                .and_then(|v| v.as_array())
                                .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
                                .unwrap_or_default();
                            if !exts.is_empty() {
                                builder = builder.add_filter(name, &exts);
                            }
                        }
                    }
                    builder.blocking_pick_file()
                })
                .await
                .map_err(|e| e.to_string())?;
                match picked.and_then(|p| p.into_path().ok()) {
                    Some(path) => Ok(json!({ "canceled": false, "filePaths": [path.to_string_lossy()] })),
                    None => Ok(json!({ "canceled": true, "filePaths": [] })),
                }
            }
            "host:clearAuthStorage" => {
                for label in ["auth-spotify", "auth-apple"] {
                    if let Some(win) = self.app.get_webview_window(label) {
                        let _ = win.clear_all_browsing_data();
                        let _ = win.destroy();
                    }
                }
                Ok(Value::Null)
            }
            _ => Err(format!("Unsupported host RPC: {method}")),
        }
    }

    /// Graceful shutdown: tells sidecar to flush/drain, then closes stdin so it exits.
    pub async fn shutdown(self: &Arc<Self>) {
        self.quitting.store(true, Ordering::SeqCst);
        if self.initialized.load(Ordering::Acquire) {
            let _ = tokio::time::timeout(
                Duration::from_secs(3),
                self.call_raw("app:shutdown", vec![]),
            )
            .await;
        }
        self.initialized.store(false, Ordering::SeqCst);
        // Dropping RunningProcess closes stdin (EOF -> sidecar exits) and drops
        // the Windows Job Object (kernel terminates child if still alive).
        let mut guard = self.process.lock().await;
        *guard = None;
    }
}

impl StreamBackend for SidecarManager {
    fn resolve_stream(
        &self,
        video_id: String,
        refresh: bool,
        max_kbps: Option<u32>,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedStream, String>> + Send>> {
        // StreamBackend is held behind Arc<SidecarManager> in practice, so we
        // delegate via a lightweight wrapper (`SidecarStreamBackend`) below.
        let _ = (video_id, refresh, max_kbps);
        Box::pin(async { Err("Use SidecarStreamBackend wrapper".to_string()) })
    }

    fn lookup_local(&self, _local_id: String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> {
        Box::pin(async { None })
    }

    fn lookup_downloaded(&self, _track_id: String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> {
        Box::pin(async { None })
    }
}

/// Bridges `Arc<SidecarManager>` to `StreamBackend` for `StreamProxy`.
pub struct SidecarStreamBackend(pub Arc<SidecarManager>);

impl StreamBackend for SidecarStreamBackend {
    fn resolve_stream(
        &self,
        video_id: String,
        refresh: bool,
        max_kbps: Option<u32>,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedStream, String>> + Send>> {
        let mgr = Arc::clone(&self.0);
        Box::pin(async move {
            let val = mgr
                .call(
                    "stream:resolve",
                    vec![
                        Value::String(video_id),
                        Value::Bool(refresh),
                        max_kbps.map(Value::from).unwrap_or(Value::Null),
                        Value::Bool(false),
                    ],
                )
                .await?;
            serde_json::from_value::<ResolvedStream>(val)
                .map_err(|e| format!("invalid stream payload: {e}"))
        })
    }

    fn lookup_local(&self, local_id: String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> {
        let mgr = Arc::clone(&self.0);
        Box::pin(async move {
            mgr.call("stream:lookupLocal", vec![Value::String(local_id)])
                .await
                .ok()
                .and_then(|v| v.as_str().map(|s| s.to_string()))
        })
    }

    fn lookup_downloaded(&self, track_id: String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> {
        let mgr = Arc::clone(&self.0);
        Box::pin(async move {
            mgr.call("stream:lookupDownloaded", vec![Value::String(track_id)])
                .await
                .ok()
                .and_then(|v| v.as_str().map(|s| s.to_string()))
        })
    }
}

fn build_sidecar_command(app: &AppHandle) -> Result<Command, String> {
    if cfg!(debug_assertions) {
        // Dev mode: run bundled CJS directly with `node` for instant startup.
        let candidates = [
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join("dist-sidecar")
                .join("sidecar.cjs"),
            PathBuf::from("dist-sidecar").join("sidecar.cjs"),
        ];
        if let Some(script) = candidates.into_iter().find(|p| p.exists()) {
            let mut cmd = Command::new("node");
            cmd.arg("--max-old-space-size=256").arg(script);
            return Ok(cmd);
        }
    }

    // Release (or dev fallback): locate the compiled Node 24 SEA executable.
    let ext = if cfg!(target_os = "windows") { ".exe" } else { "" };
    let plain_name = format!("bytune-sidecar{ext}");
    let compile_triple = option_env!("BYTUNE_TARGET_TRIPLE").unwrap_or("");
    let triple_name = if compile_triple.is_empty() {
        None
    } else {
        Some(format!("bytune-sidecar-{compile_triple}{ext}"))
    };

    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            search_dirs.push(dir.to_path_buf());
        }
    }
    if let Ok(res_dir) = app.path().resource_dir() {
        search_dirs.push(res_dir);
    }
    if cfg!(debug_assertions) {
        search_dirs.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries"));
    }

    for dir in &search_dirs {
        let plain = dir.join(&plain_name);
        if plain.exists() {
            return Ok(Command::new(plain));
        }
        if let Some(ref tname) = triple_name {
            let suffixed = dir.join(tname);
            if suffixed.exists() {
                return Ok(Command::new(suffixed));
            }
        }
        // Windows cross-toolchain dev fallback: accept either gnu or msvc SEA binary.
        #[cfg(target_os = "windows")]
        for fallback in [
            "bytune-sidecar-x86_64-pc-windows-msvc.exe",
            "bytune-sidecar-x86_64-pc-windows-gnu.exe",
            "bytune-sidecar-aarch64-pc-windows-msvc.exe",
        ] {
            let cand = dir.join(fallback);
            if cand.exists() {
                return Ok(Command::new(cand));
            }
        }
    }

    Err(format!(
        "ByTune sidecar not found (expected dist-sidecar/sidecar.cjs in dev or {plain_name})"
    ))
}

async fn build_init_payload(app: &AppHandle) -> Value {
    let resolver = app.path();
    let app_data = resolver
        .data_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    let user_data = app_data.join("ByTune");
    let downloads = resolver
        .download_dir()
        .unwrap_or_else(|_| user_data.join("Downloads"));
    let music = resolver
        .audio_dir()
        .unwrap_or_else(|_| user_data.join("Music"));
    let app_path = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| user_data.clone());

    let locale = std::env::var("LANG")
        .or_else(|_| std::env::var("LC_ALL"))
        .unwrap_or_else(|_| "en-US".to_string());
    let country_code = locale
        .split(['_', '-', '.'])
        .nth(1)
        .filter(|s| s.len() == 2 && s.chars().all(|c| c.is_ascii_alphabetic()))
        .map(|s| s.to_ascii_uppercase())
        .unwrap_or_default();

    // Run OS keyring access on a dedicated OS thread without blocking a Tokio worker.
    // On Linux, bound Secret Service D-Bus access so a locked/stalled KWallet or keyring
    // daemon never hangs startup or keeps the main window invisible indefinitely.
    let ud_clone = user_data.clone();
    let (key_tx, key_rx) = oneshot::channel::<Option<String>>();
    std::thread::spawn(move || {
        let _ = key_tx.send(load_or_create_master_key(&ud_clone));
    });
    #[cfg(target_os = "linux")]
    let master_key_hex = match tokio::time::timeout(Duration::from_secs(4), key_rx).await {
        Ok(Ok(key)) => key,
        Ok(Err(_)) => None,
        Err(_) => {
            eprintln!("[bytune] OS keyring timed out after 4s; continuing without blocking startup");
            crate::linux_log::log_line("keyring", "OS keyring timed out after 4s");
            read_fallback_master_key(&user_data)
        }
    };
    #[cfg(not(target_os = "linux"))]
    let master_key_hex = key_rx.await.ok().flatten();

    json!({
        "paths": {
            "userData": user_data.to_string_lossy(),
            "appData": app_data.to_string_lossy(),
            "downloads": downloads.to_string_lossy(),
            "music": music.to_string_lossy(),
            "appPath": app_path.to_string_lossy(),
        },
        "isPackaged": !cfg!(debug_assertions),
        "version": app.package_info().version.to_string(),
        "locale": locale,
        "countryCode": country_code,
        "masterKeyHex": master_key_hex,
    })
}

fn is_valid_master_key_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn read_fallback_master_key(user_data: &std::path::Path) -> Option<String> {
    let path = user_data.join(".master-key");
    let raw = std::fs::read_to_string(path).ok()?;
    let trimmed = raw.trim();
    if is_valid_master_key_hex(trimmed) {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn write_fallback_master_key(user_data: &std::path::Path, hex: &str) -> bool {
    if std::fs::create_dir_all(user_data).is_err() {
        return false;
    }
    let path = user_data.join(".master-key");
    let tmp = user_data.join(format!(".master-key.{}.tmp", std::process::id()));
    if std::fs::write(&tmp, hex.as_bytes()).is_err() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    if std::fs::rename(&tmp, &path).is_ok() {
        true
    } else {
        let _ = std::fs::remove_file(&tmp);
        false
    }
}

/// Retrieves (or creates once) a 256-bit master key stored in the OS keyring
/// (Windows Credential Manager / macOS Keychain / Linux Secret Service).
///
/// Safety guarantees:
/// - Never overwrites an existing OS keyring entry on transient OS errors; only creates a
///   fresh key when the keyring reports `NoEntry`.
/// - On minimal Linux environments without a Secret Service daemon, falls back to a
///   permission-locked `userData/.master-key` file so logins survive restarts and updates.
fn load_or_create_master_key(user_data: &std::path::Path) -> Option<String> {
    if let Ok(entry) = keyring::Entry::new("com.bytune.music", "master-key") {
        match entry.get_password() {
            Ok(existing) if is_valid_master_key_hex(&existing) => return Some(existing),
            Ok(_) => {
                // Corrupted entry in keyring: fall through to regenerate only if no fallback key exists.
                if let Some(fb) = read_fallback_master_key(user_data) {
                    let _ = entry.set_password(&fb);
                    return Some(fb);
                }
            }
            Err(keyring::Error::NoEntry) => {
                // If a fallback key already existed from a prior run without keyring, adopt it.
                if let Some(fb) = read_fallback_master_key(user_data) {
                    let _ = entry.set_password(&fb);
                    return Some(fb);
                }
                let mut raw = [0u8; 32];
                if fill_random_bytes(&mut raw).is_err() {
                    return None;
                }
                let hex: String = raw.iter().map(|b| format!("{b:02x}")).collect();
                if entry.set_password(&hex).is_ok() {
                    return Some(hex);
                }
                // Keyring rejected write: persist in fallback file instead of losing key on restart.
                return if write_fallback_master_key(user_data, &hex) {
                    Some(hex)
                } else {
                    None
                };
            }
            Err(keyring::Error::NoStorageAccess(err)) => {
                // Keyring daemon unavailable (e.g. minimal Linux without Secret Service):
                // safe to use/create the permission-locked fallback file.
                eprintln!("[bytune] OS keyring unavailable ({err}); using fallback key file");
                if let Some(fb) = read_fallback_master_key(user_data) {
                    return Some(fb);
                }
                let mut raw = [0u8; 32];
                if fill_random_bytes(&mut raw).is_err() {
                    return None;
                }
                let hex: String = raw.iter().map(|b| format!("{b:02x}")).collect();
                return if write_fallback_master_key(user_data, &hex) {
                    Some(hex)
                } else {
                    None
                };
            }
            Err(err) => {
                // Transient OS error (e.g. locked keyring): NEVER mint a divergent key in
                // `.master-key` or overwrite the OS keyring entry.
                eprintln!("[bytune] OS keyring read failed ({err}); refusing to mint divergent key");
                return read_fallback_master_key(user_data);
            }
        }
    }

    // Keyring entry constructor failed (unsupported environment): use fallback file.
    if let Some(fb) = read_fallback_master_key(user_data) {
        return Some(fb);
    }
    let mut raw = [0u8; 32];
    if fill_random_bytes(&mut raw).is_err() {
        return None;
    }
    let hex: String = raw.iter().map(|b| format!("{b:02x}")).collect();
    if write_fallback_master_key(user_data, &hex) {
        Some(hex)
    } else {
        None
    }
}

fn fill_random_bytes(dest: &mut [u8]) -> Result<(), ()> {
    getrandom::getrandom(dest).map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::sidecar_ready_for_rpc;

    #[test]
    fn sidecar_rpc_gate_requires_both_live_process_and_completed_init() {
        assert!(!sidecar_ready_for_rpc(false, false));
        assert!(!sidecar_ready_for_rpc(true, false));
        assert!(!sidecar_ready_for_rpc(false, true));
        assert!(sidecar_ready_for_rpc(true, true));
    }
}
