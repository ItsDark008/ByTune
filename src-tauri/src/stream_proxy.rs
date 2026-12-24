//! Local loopback HTTP stream proxy (`127.0.0.1:<ephemeral>`).
//!
//! Mirrors `electron/stream-proxy.ts`:
//! - Origin + Host gate (blocks DNS rebinding and foreign web origins, allows
//!   loopback dev servers, Tauri WebView origins, and media `<audio>` requests).
//! - Serves local library tracks (`/?lid=<id>`) and downloaded tracks with full
//!   HTTP byte-range (`200`, `206`, `416`) support.
//! - Serves loudness metadata (`/?id=<ytId>&meta=1` -> `{"lufs": ...}`).
//! - Proxies upstream YouTube/googlevideo audio with Chrome User-Agent, Range
//!   passthrough, single 403 self-heal re-resolve, 409 mid-song rendition
//!   change guard, and 20s header/chunk idle watchdog.

use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::future::Future;
use std::net::SocketAddr;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use futures_util::StreamExt;
use http_body_util::{combinators::BoxBody, BodyExt, Full, StreamBody};
use hyper::body::Frame;
use hyper::header::{HeaderValue, ACCEPT_RANGES, ACCESS_CONTROL_ALLOW_ORIGIN, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, HOST, ORIGIN, RANGE, USER_AGENT};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde::{Deserialize, Serialize};
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt, SeekFrom};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, Mutex};

const CHROME_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(20);
const SERVED_MAX: usize = 500;
const LOCAL_CHUNK_BYTES: usize = 64 * 1024;
const PASSTHROUGH_HEADERS: [&str; 4] = ["content-type", "content-length", "content-range", "accept-ranges"];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResolvedStream {
    pub url: String,
    pub mime: String,
    pub lufs: Option<f64>,
    pub itag: Option<u32>,
    pub clen: Option<u64>,
    #[serde(default)]
    pub user_agent: Option<String>,
}

pub trait StreamBackend: Send + Sync + 'static {
    fn resolve_stream(
        &self,
        video_id: String,
        refresh: bool,
        max_kbps: Option<u32>,
    ) -> Pin<Box<dyn Future<Output = Result<ResolvedStream, String>> + Send>>;

    fn lookup_local(&self, local_id: String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>>;

    fn lookup_downloaded(&self, track_id: String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>>;
}

#[derive(Default)]
struct ServedCache {
    map: HashMap<String, String>,
    order: VecDeque<String>,
}

impl ServedCache {
    fn get(&self, key: &str) -> Option<&String> {
        self.map.get(key)
    }

    fn insert(&mut self, key: String, value: String) {
        if !self.map.contains_key(&key) {
            self.order.push_back(key.clone());
        }
        self.map.insert(key, value);
        while self.map.len() > SERVED_MAX {
            if let Some(oldest) = self.order.pop_front() {
                self.map.remove(&oldest);
            } else {
                break;
            }
        }
    }
}

struct ProxyInner {
    backend: Arc<dyn StreamBackend>,
    client: reqwest::Client,
    served: Mutex<ServedCache>,
}

#[derive(Clone)]
pub struct StreamProxy {
    port: u16,
}

impl StreamProxy {
    pub async fn start(backend: Arc<dyn StreamBackend>) -> Result<Self, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("stream proxy bind failed: {e}"))?;
        let addr: SocketAddr = listener
            .local_addr()
            .map_err(|e| format!("stream proxy local_addr failed: {e}"))?;
        let port = addr.port();

        let client = reqwest::Client::builder()
            .connect_timeout(UPSTREAM_TIMEOUT)
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .pool_max_idle_per_host(2)
            .pool_idle_timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| format!("stream proxy http client failed: {e}"))?;

        let inner = Arc::new(ProxyInner {
            backend,
            client,
            served: Mutex::new(ServedCache::default()),
        });

        tokio::spawn(async move {
            loop {
                let (stream, _) = match listener.accept().await {
                    Ok(conn) => conn,
                    Err(_) => continue,
                };
                let io = TokioIo::new(stream);
                let inner_clone = Arc::clone(&inner);
                tokio::spawn(async move {
                    let svc = service_fn(move |req| {
                        let inner_req = Arc::clone(&inner_clone);
                        async move { Ok::<_, Infallible>(handle_request(req, inner_req).await) }
                    });
                    let _ = http1::Builder::new()
                        .keep_alive(true)
                        .serve_connection(io, svc)
                        .await;
                });
            }
        });

        Ok(Self { port })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn proxy_url_for(&self, track_id: &str, retry: bool, max_kbps: Option<u32>) -> String {
        let mut url = format!(
            "http://127.0.0.1:{}/?id={}",
            self.port,
            urlencoding_component(track_id)
        );
        if retry {
            let nonce = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            url.push_str(&format!("&retry={nonce:x}"));
        }
        if let Some(kbps) = max_kbps.filter(|&k| k > 0) {
            url.push_str(&format!("&kbps={kbps}"));
        }
        url
    }

    pub fn proxy_url_for_local(&self, local_id: &str) -> String {
        format!(
            "http://127.0.0.1:{}/?lid={}",
            self.port,
            urlencoding_component(local_id)
        )
    }
}

fn urlencoding_component(input: &str) -> String {
    url::form_urlencoded::byte_serialize(input.as_bytes()).collect()
}

/// Loopback Host + allowed renderer Origin gate.
pub fn origin_allowed(origin: Option<&str>, host: Option<&str>) -> bool {
    if let Some(h) = host {
        if !is_loopback_authority(h) {
            return false;
        }
    }
    let Some(orig) = origin else {
        return true; // <audio> / non-CORS clients
    };
    if orig == "null" {
        return true;
    }
    if orig.eq_ignore_ascii_case("tauri://localhost")
        || orig.eq_ignore_ascii_case("http://tauri.localhost")
        || orig.eq_ignore_ascii_case("https://tauri.localhost")
    {
        return true;
    }
    if let Ok(parsed) = url::Url::parse(orig) {
        let scheme_ok = parsed.scheme() == "http" || parsed.scheme() == "https";
        let host_ok = matches!(parsed.host_str(), Some("127.0.0.1") | Some("localhost"));
        let path_ok = parsed.path() == "/" && parsed.query().is_none() && parsed.fragment().is_none();
        return scheme_ok && host_ok && path_ok;
    }
    false
}

fn is_loopback_authority(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    let (h, port) = if let Some(rest) = lower.strip_prefix("[::1]") {
        ("[::1]", rest)
    } else if let Some((left, right)) = lower.split_once(':') {
        (left, right)
    } else {
        (lower.as_str(), "")
    };
    let host_ok = matches!(h, "127.0.0.1" | "localhost" | "[::1]");
    if !host_ok {
        return false;
    }
    if port.is_empty() {
        return true;
    }
    let port_digits = port.strip_prefix(':').unwrap_or(port);
    !port_digits.is_empty() && port_digits.bytes().all(|b| b.is_ascii_digit())
}

pub fn audio_mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("mp3") => "audio/mpeg",
        Some("m4a") | Some("aac") | Some("mp4") => "audio/mp4",
        Some("flac") => "audio/flac",
        Some("ogg") | Some("oga") => "audio/ogg",
        Some("opus") => "audio/opus",
        Some("wav") => "audio/wav",
        Some("webm") => "audio/webm",
        _ => "application/octet-stream",
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ByteRange {
    Full,
    Partial { start: u64, end: u64 },
    Unsatisfiable,
}

/// Parses a single `Range: bytes=...` header against a file of `size` bytes.
pub fn parse_byte_range(range: Option<&str>, size: u64) -> ByteRange {
    let Some(raw) = range.map(str::trim) else {
        return ByteRange::Full;
    };
    let Some(spec) = raw.strip_prefix("bytes=") else {
        return ByteRange::Full;
    };
    let Some((start_str, end_str)) = spec.split_once('-') else {
        return ByteRange::Full;
    };
    if start_str.is_empty() && end_str.is_empty() {
        return ByteRange::Full;
    }
    if size == 0 {
        return ByteRange::Unsatisfiable;
    }
    let (start, end) = if start_str.is_empty() {
        let Ok(suffix) = end_str.parse::<u64>() else {
            return ByteRange::Full;
        };
        if suffix == 0 {
            return ByteRange::Unsatisfiable;
        }
        let clamped = suffix.min(size);
        (size - clamped, size - 1)
    } else {
        let Ok(s) = start_str.parse::<u64>() else {
            return ByteRange::Full;
        };
        let e = if end_str.is_empty() {
            size - 1
        } else {
            let Ok(parsed_end) = end_str.parse::<u64>() else {
                return ByteRange::Full;
            };
            parsed_end.min(size - 1)
        };
        (s, e)
    };
    if start > end || start >= size {
        return ByteRange::Unsatisfiable;
    }
    ByteRange::Partial { start, end }
}

fn is_mid_song_range(range: Option<&str>) -> bool {
    match range.map(str::trim) {
        Some(r) if !r.is_empty() => !r.starts_with("bytes=0-"),
        _ => false,
    }
}

fn text_response(status: StatusCode, body: &'static str) -> Response<BoxBody<Bytes, std::io::Error>> {
    Response::builder()
        .status(status)
        .body(Full::new(Bytes::from_static(body.as_bytes())).map_err(|never| match never {}).boxed())
        .unwrap()
}

fn json_response(status: StatusCode, body: String) -> Response<BoxBody<Bytes, std::io::Error>> {
    Response::builder()
        .status(status)
        .header(ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(CACHE_CONTROL, "no-store")
        .header(CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from(body)).map_err(|never| match never {}).boxed())
        .unwrap()
}

async fn serve_local_file(
    file_path: Option<String>,
    range_header: Option<&str>,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let Some(path_str) = file_path else {
        return text_response(StatusCode::NOT_FOUND, "local file missing");
    };
    let path = Path::new(&path_str);
    let mut file = match File::open(path).await {
        Ok(f) => f,
        Err(_) => return text_response(StatusCode::NOT_FOUND, "local file missing"),
    };
    let size = match file.metadata().await {
        Ok(m) => m.len(),
        Err(_) => return text_response(StatusCode::NOT_FOUND, "local file missing"),
    };

    let (status, start, end, content_range) = match parse_byte_range(range_header, size) {
        ByteRange::Unsatisfiable => {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(CONTENT_RANGE, format!("bytes */{size}"))
                .body(Full::new(Bytes::new()).map_err(|never| match never {}).boxed())
                .unwrap();
        }
        ByteRange::Full => (StatusCode::OK, 0, size.saturating_sub(1), None),
        ByteRange::Partial { start, end } => (
            StatusCode::PARTIAL_CONTENT,
            start,
            end,
            Some(format!("bytes {start}-{end}/{size}")),
        ),
    };

    let length = if size == 0 { 0 } else { end - start + 1 };
    if start > 0 && file.seek(SeekFrom::Start(start)).await.is_err() {
        return text_response(StatusCode::INTERNAL_SERVER_ERROR, "seek error");
    }

    let (tx, rx) = mpsc::channel::<Result<Frame<Bytes>, std::io::Error>>(8);
    tokio::spawn(async move {
        let mut remaining = length;
        let mut buf = vec![0u8; LOCAL_CHUNK_BYTES];
        while remaining > 0 {
            let to_read = (remaining as usize).min(buf.len());
            match file.read(&mut buf[..to_read]).await {
                Ok(0) => break,
                Ok(n) => {
                    remaining -= n as u64;
                    let chunk = Bytes::copy_from_slice(&buf[..n]);
                    if tx.send(Ok(Frame::data(chunk))).await.is_err() {
                        break;
                    }
                }
                Err(e) => {
                    let _ = tx.send(Err(e)).await;
                    break;
                }
            }
        }
    });

    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    let body = BodyExt::boxed(StreamBody::new(stream));

    let mut builder = Response::builder()
        .status(status)
        .header(ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(CACHE_CONTROL, "no-store")
        .header(ACCEPT_RANGES, "bytes")
        .header(CONTENT_TYPE, audio_mime(path))
        .header(CONTENT_LENGTH, length.to_string());
    if let Some(cr) = content_range {
        builder = builder.header(CONTENT_RANGE, cr);
    }
    builder.body(body).unwrap()
}

async fn serve_local_file_pcm(
    file_path: Option<String>,
    seek_sec: Option<f64>,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let Some(path_str) = file_path else {
        return text_response(StatusCode::NOT_FOUND, "local file missing");
    };
    let path = std::path::PathBuf::from(&path_str);
    if !path.is_file() {
        return text_response(StatusCode::NOT_FOUND, "local file missing");
    }
    let (meta, rx) = match crate::mobile_bridge::spawn_symphonia_pcm_stream(path, seek_sec) {
        Ok(res) => res,
        Err(_) => return text_response(StatusCode::UNSUPPORTED_MEDIA_TYPE, "pcm transcode failed"),
    };
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item.map(Frame::data), rx))
    });
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(CACHE_CONTROL, "no-store")
        .header(CONTENT_TYPE, "audio/wav")
        .header("x-bytune-sample-rate", meta.sample_rate.to_string())
        .header("x-bytune-channels", meta.channels.to_string());
    if let Some(dur) = meta.duration_sec {
        builder = builder.header("x-bytune-duration", format!("{dur:.3}"));
    }
    builder.body(BodyExt::boxed(StreamBody::new(stream))).unwrap()
}

async fn fetch_upstream(
    client: &reqwest::Client,
    stream_url: &str,
    range: Option<&str>,
    user_agent: Option<&str>,
) -> Result<reqwest::Response, String> {
    let ua = user_agent.filter(|s| !s.is_empty()).unwrap_or(CHROME_UA);
    let mut req = client.get(stream_url).header(USER_AGENT, ua);
    if let Some(r) = range {
        req = req.header(RANGE, r);
    }
    tokio::time::timeout(UPSTREAM_TIMEOUT, req.send())
        .await
        .map_err(|_| "upstream timed out".to_string())?
        .map_err(|e| format!("upstream request failed: {e}"))
}

async fn handle_request(
    req: Request<hyper::body::Incoming>,
    inner: Arc<ProxyInner>,
) -> Response<BoxBody<Bytes, std::io::Error>> {
    let origin = req.headers().get(ORIGIN).and_then(|v| v.to_str().ok());
    let host = req.headers().get(HOST).and_then(|v| v.to_str().ok());
    if !origin_allowed(origin, host) {
        return text_response(StatusCode::FORBIDDEN, "");
    }

    let uri_str = req.uri().to_string();
    let parsed = match url::Url::parse(&format!("http://127.0.0.1{uri_str}")) {
        Ok(u) => u,
        Err(_) => return text_response(StatusCode::BAD_REQUEST, "bad url"),
    };

    let mut track_id: Option<String> = None;
    let mut local_id: Option<String> = None;
    let mut meta_only = false;
    let mut pcm_mode = false;
    let mut seek_sec: Option<f64> = None;
    let mut max_kbps: Option<u32> = None;
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "id" => track_id = Some(v.into_owned()),
            "lid" => local_id = Some(v.into_owned()),
            "meta" => meta_only = v == "1",
            "pcm" => pcm_mode = v == "1",
            "seek" => {
                if let Ok(s) = v.parse::<f64>() {
                    if s.is_finite() && s >= 0.0 {
                        seek_sec = Some(s);
                    }
                }
            }
            "kbps" => {
                if let Ok(n) = v.parse::<u32>() {
                    if n > 0 {
                        max_kbps = Some(n);
                    }
                }
            }
            _ => {}
        }
    }

    let range = req
        .headers()
        .get(RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    if let Some(lid) = local_id {
        let local_path = inner.backend.lookup_local(lid).await;
        if pcm_mode {
            return serve_local_file_pcm(local_path, seek_sec).await;
        }
        return serve_local_file(local_path, range.as_deref()).await;
    }

    let Some(tid) = track_id else {
        return text_response(StatusCode::BAD_REQUEST, "missing id");
    };

    // Prefer downloaded local file when available.
    if let Some(downloaded_file) = inner.backend.lookup_downloaded(tid.clone()).await {
        if meta_only {
            return json_response(StatusCode::OK, "{\"lufs\":null}".to_string());
        }
        if pcm_mode {
            return serve_local_file_pcm(Some(downloaded_file), seek_sec).await;
        }
        let identity = format!("file:{downloaded_file}");
        {
            let mut served = inner.served.lock().await;
            if is_mid_song_range(range.as_deref()) {
                if let Some(before) = served.get(&uri_str) {
                    if before != &identity {
                        return Response::builder()
                            .status(StatusCode::CONFLICT)
                            .header(ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                            .body(Full::new(Bytes::new()).map_err(|never| match never {}).boxed())
                            .unwrap();
                    }
                }
            }
            served.insert(uri_str, identity);
        }
        return serve_local_file(Some(downloaded_file), range.as_deref()).await;
    }

    // Metadata-only loudness lookup.
    if meta_only {
        return match inner.backend.resolve_stream(tid, false, max_kbps).await {
            Ok(meta) => {
                let body = serde_json::json!({ "lufs": meta.lufs }).to_string();
                json_response(StatusCode::OK, body)
            }
            Err(_) => json_response(StatusCode::BAD_GATEWAY, "{\"lufs\":null}".to_string()),
        };
    }

    // Resolve stream URL + single 403 self-heal retry.
    let mut stream = match inner.backend.resolve_stream(tid.clone(), false, max_kbps).await {
        Ok(s) => s,
        Err(_) => return text_response(StatusCode::BAD_GATEWAY, "proxy error"),
    };

    let mut upstream = match fetch_upstream(
        &inner.client,
        &stream.url,
        range.as_deref(),
        stream.user_agent.as_deref(),
    )
    .await
    {
        Ok(r) => r,
        Err(_) => return text_response(StatusCode::BAD_GATEWAY, "proxy error"),
    };

    if upstream.status() == reqwest::StatusCode::FORBIDDEN {
        if let Ok(fresh) = inner.backend.resolve_stream(tid.clone(), true, max_kbps).await {
            stream = fresh;
            match fetch_upstream(
                &inner.client,
                &stream.url,
                range.as_deref(),
                stream.user_agent.as_deref(),
            )
            .await
            {
                Ok(r) => upstream = r,
                Err(_) => return text_response(StatusCode::BAD_GATEWAY, "proxy error"),
            }
        }
    }

    if !upstream.status().is_success() {
        let code = if upstream.status() == reqwest::StatusCode::FORBIDDEN {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY)
        };
        return text_response(code, "");
    }

    // Guard against mid-song rendition switch (byte offsets wouldn't match).
    let itag_str = stream
        .itag
        .map(|v| v.to_string())
        .unwrap_or_else(|| "?".to_string());
    let clen_str = stream
        .clen
        .map(|v| v.to_string())
        .unwrap_or_else(|| "?".to_string());
    let identity = format!("{itag_str}:{clen_str}");
    {
        let mut served = inner.served.lock().await;
        if is_mid_song_range(range.as_deref()) {
            if let Some(before) = served.get(&uri_str) {
                if before != &identity {
                    return Response::builder()
                        .status(StatusCode::CONFLICT)
                        .header(ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                        .body(Full::new(Bytes::new()).map_err(|never| match never {}).boxed())
                        .unwrap();
                }
            }
        }
        served.insert(uri_str, identity);
    }

    let status = StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::OK);
    let mut builder = Response::builder()
        .status(status)
        .header(ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(CACHE_CONTROL, "no-store");

    let mut saw_accept_ranges = false;
    for h in PASSTHROUGH_HEADERS {
        if let Some(val) = upstream.headers().get(h) {
            if let Ok(s) = val.to_str() {
                if let Ok(hv) = HeaderValue::from_str(s) {
                    if h == "accept-ranges" {
                        saw_accept_ranges = true;
                    }
                    builder = builder.header(h, hv);
                }
            }
        }
    }
    if !saw_accept_ranges {
        builder = builder.header(ACCEPT_RANGES, "bytes");
    }

    // Stream upstream chunks with a 20s idle watchdog and backpressure.
    let (tx, rx) = mpsc::channel::<Result<Frame<Bytes>, std::io::Error>>(8);
    tokio::spawn(async move {
        let mut byte_stream = upstream.bytes_stream();
        loop {
            match tokio::time::timeout(UPSTREAM_TIMEOUT, byte_stream.next()).await {
                Ok(Some(Ok(chunk))) => {
                    if !chunk.is_empty() && tx.send(Ok(Frame::data(chunk))).await.is_err() {
                        break; // Client hung up (seek/skip)
                    }
                }
                Ok(Some(Err(e))) => {
                    let _ = tx.send(Err(std::io::Error::other(e.to_string()))).await;
                    break;
                }
                Ok(None) => break,
                Err(_) => {
                    let _ = tx
                        .send(Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "upstream stalled",
                        )))
                        .await;
                    break;
                }
            }
        }
    });

    let stream_out = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    builder.body(BodyExt::boxed(StreamBody::new(stream_out))).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct MockBackend {
        local_map: HashMap<String, String>,
        streams: std::sync::Mutex<VecDeque<ResolvedStream>>,
        resolve_calls: AtomicUsize,
    }

    impl StreamBackend for MockBackend {
        fn resolve_stream(
            &self,
            _video_id: String,
            _refresh: bool,
            _max_kbps: Option<u32>,
        ) -> Pin<Box<dyn Future<Output = Result<ResolvedStream, String>> + Send>> {
            self.resolve_calls.fetch_add(1, Ordering::SeqCst);
            let next = {
                let mut q = self.streams.lock().unwrap();
                if q.len() > 1 {
                    q.pop_front()
                } else {
                    q.front().cloned()
                }
            };
            Box::pin(async move { next.ok_or_else(|| "no stream".to_string()) })
        }

        fn lookup_local(&self, local_id: String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> {
            let hit = self.local_map.get(&local_id).cloned();
            Box::pin(async move { hit })
        }

        fn lookup_downloaded(&self, _track_id: String) -> Pin<Box<dyn Future<Output = Option<String>> + Send>> {
            Box::pin(async move { None })
        }
    }

    async fn spawn_mock_upstream(
        handler: impl Fn(Request<hyper::body::Incoming>) -> Response<BoxBody<Bytes, std::io::Error>>
            + Send
            + Sync
            + 'static,
    ) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handler = Arc::new(handler);
        tokio::spawn(async move {
            loop {
                let (stream, _) = match listener.accept().await {
                    Ok(c) => c,
                    Err(_) => break,
                };
                let io = TokioIo::new(stream);
                let h = Arc::clone(&handler);
                tokio::spawn(async move {
                    let svc = service_fn(move |req| {
                        let h = Arc::clone(&h);
                        async move { Ok::<_, Infallible>(h(req)) }
                    });
                    let _ = http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });
        port
    }

    #[test]
    fn origin_gate_blocks_foreign_hosts_and_origins() {
        assert!(origin_allowed(None, Some("127.0.0.1:12345")));
        assert!(origin_allowed(Some("null"), Some("127.0.0.1:12345")));
        assert!(origin_allowed(Some("tauri://localhost"), Some("127.0.0.1:12345")));
        assert!(origin_allowed(Some("http://tauri.localhost"), Some("localhost:12345")));
        assert!(origin_allowed(Some("https://tauri.localhost"), Some("[::1]:12345")));
        assert!(origin_allowed(Some("http://127.0.0.1:5173"), Some("127.0.0.1:12345")));
        assert!(origin_allowed(Some("http://localhost:5173"), Some("127.0.0.1:12345")));

        // Foreign origins and DNS rebinding hosts must be refused.
        assert!(!origin_allowed(Some("https://evil.example"), Some("127.0.0.1:12345")));
        assert!(!origin_allowed(Some("http://127.0.0.1.evil.com"), Some("127.0.0.1:12345")));
        assert!(!origin_allowed(None, Some("rebind.evil.com:12345")));
    }

    #[test]
    fn range_parser_handles_open_closed_suffix_and_invalid() {
        assert_eq!(parse_byte_range(None, 100), ByteRange::Full);
        assert_eq!(
            parse_byte_range(Some("bytes=0-9"), 100),
            ByteRange::Partial { start: 0, end: 9 }
        );
        assert_eq!(
            parse_byte_range(Some("bytes=50-"), 100),
            ByteRange::Partial { start: 50, end: 99 }
        );
        assert_eq!(
            parse_byte_range(Some("bytes=-10"), 100),
            ByteRange::Partial { start: 90, end: 99 }
        );
        assert_eq!(parse_byte_range(Some("bytes=100-120"), 100), ByteRange::Unsatisfiable);
        assert_eq!(parse_byte_range(Some("bytes=20-10"), 100), ByteRange::Unsatisfiable);
    }

    #[tokio::test]
    async fn local_file_streaming_supports_full_206_and_416() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "bytune-proxy-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let file = tmp_dir.join("sample.m4a");
        std::fs::write(&file, b"0123456789ABCDEF").unwrap();

        let mut local_map = HashMap::new();
        local_map.insert("local:abc".to_string(), file.to_string_lossy().to_string());
        let backend = Arc::new(MockBackend {
            local_map,
            streams: std::sync::Mutex::new(VecDeque::new()),
            resolve_calls: AtomicUsize::new(0),
        });
        let proxy = StreamProxy::start(backend).await.unwrap();
        let client = reqwest::Client::new();
        let url = proxy.proxy_url_for_local("local:abc");

        // Full 200
        let res = client.get(&url).send().await.unwrap();
        assert_eq!(res.status(), 200);
        assert_eq!(res.headers().get("content-type").unwrap(), "audio/mp4");
        assert_eq!(res.bytes().await.unwrap().as_ref(), b"0123456789ABCDEF");

        // Partial 206
        let res = client.get(&url).header("Range", "bytes=4-9").send().await.unwrap();
        assert_eq!(res.status(), 206);
        assert_eq!(res.headers().get("content-range").unwrap(), "bytes 4-9/16");
        assert_eq!(res.bytes().await.unwrap().as_ref(), b"456789");

        // Unsatisfiable 416
        let res = client.get(&url).header("Range", "bytes=99-120").send().await.unwrap();
        assert_eq!(res.status(), 416);

        // Foreign Origin blocked -> 403
        let res = client
            .get(&url)
            .header("Origin", "https://attacker.example")
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), 403);

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[tokio::test]
    async fn rendition_change_mid_song_returns_409_and_start_range_resets() {
        let up_port = spawn_mock_upstream(|req| {
            let is_range = req.headers().get(RANGE).is_some();
            let status = if is_range { StatusCode::PARTIAL_CONTENT } else { StatusCode::OK };
            Response::builder()
                .status(status)
                .header(CONTENT_TYPE, "audio/mp4")
                .header(ACCEPT_RANGES, "bytes")
                .body(Full::new(Bytes::from_static(b"ABCD")).map_err(|never| match never {}).boxed())
                .unwrap()
        })
        .await;

        let mut streams = VecDeque::new();
        streams.push_back(ResolvedStream {
            url: format!("http://127.0.0.1:{up_port}/a"),
            mime: "audio/mp4".into(),
            lufs: Some(-14.2),
            itag: Some(251),
            clen: Some(1000),
            user_agent: None,
        });
        streams.push_back(ResolvedStream {
            url: format!("http://127.0.0.1:{up_port}/b"),
            mime: "audio/mp4".into(),
            lufs: Some(-14.2),
            itag: Some(140),
            clen: Some(900),
            user_agent: None,
        });

        let backend = Arc::new(MockBackend {
            local_map: HashMap::new(),
            streams: std::sync::Mutex::new(streams),
            resolve_calls: AtomicUsize::new(0),
        });
        let proxy = StreamProxy::start(backend).await.unwrap();
        let client = reqwest::Client::new();
        let url = proxy.proxy_url_for("dQw4w9WgXcQ", false, None);

        // First request (bytes=0-3) records itag 251:1000
        let r1 = client.get(&url).header("Range", "bytes=0-3").send().await.unwrap();
        assert_eq!(r1.status(), 206);

        // Second request (mid-song range bytes=4-7) gets itag 140:900 -> 409 Conflict
        let r2 = client.get(&url).header("Range", "bytes=4-7").send().await.unwrap();
        assert_eq!(r2.status(), 409);

        // Fresh start range (bytes=0-3) resets served identity -> 206 OK
        let r3 = client.get(&url).header("Range", "bytes=0-3").send().await.unwrap();
        assert_eq!(r3.status(), 206);
    }

    #[tokio::test]
    async fn upstream_403_triggers_single_self_heal_retry() {
        let up_port = spawn_mock_upstream(|req| {
            if req.uri().path() == "/stale" {
                return text_response(StatusCode::FORBIDDEN, "expired");
            }
            Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(CONTENT_TYPE, "audio/mp4")
                .body(Full::new(Bytes::from_static(b"OKDATA")).map_err(|never| match never {}).boxed())
                .unwrap()
        })
        .await;

        let mut streams = VecDeque::new();
        streams.push_back(ResolvedStream {
            url: format!("http://127.0.0.1:{up_port}/stale"),
            mime: "audio/mp4".into(),
            lufs: None,
            itag: Some(140),
            clen: Some(6),
            user_agent: None,
        });
        streams.push_back(ResolvedStream {
            url: format!("http://127.0.0.1:{up_port}/fresh"),
            mime: "audio/mp4".into(),
            lufs: None,
            itag: Some(140),
            clen: Some(6),
            user_agent: None,
        });

        let backend = Arc::new(MockBackend {
            local_map: HashMap::new(),
            streams: std::sync::Mutex::new(streams),
            resolve_calls: AtomicUsize::new(0),
        });
        let proxy = StreamProxy::start(backend.clone()).await.unwrap();
        let client = reqwest::Client::new();
        let url = proxy.proxy_url_for("dQw4w9WgXcQ", false, None);

        let res = client.get(&url).header("Range", "bytes=0-5").send().await.unwrap();
        assert_eq!(res.status(), 206);
        assert_eq!(res.bytes().await.unwrap().as_ref(), b"OKDATA");
        assert_eq!(backend.resolve_calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn meta_endpoint_returns_lufs_json() {
        let mut streams = VecDeque::new();
        streams.push_back(ResolvedStream {
            url: "http://127.0.0.1:9/unused".into(),
            mime: "audio/mp4".into(),
            lufs: Some(-13.5),
            itag: Some(140),
            clen: Some(100),
            user_agent: None,
        });
        let backend = Arc::new(MockBackend {
            local_map: HashMap::new(),
            streams: std::sync::Mutex::new(streams),
            resolve_calls: AtomicUsize::new(0),
        });
        let proxy = StreamProxy::start(backend).await.unwrap();
        let client = reqwest::Client::new();
        let url = format!("http://127.0.0.1:{}/?id=dQw4w9WgXcQ&meta=1", proxy.port());

        let res = client.get(&url).send().await.unwrap();
        assert_eq!(res.status(), 200);
        let body: serde_json::Value = res.json().await.unwrap();
        assert_eq!(body["lufs"], serde_json::json!(-13.5));
    }

    #[tokio::test]
    async fn local_file_pcm_transcode_streams_valid_wav_and_supports_seek() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "bytune-pcm-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let file = tmp_dir.join("tone.wav");

        // Build a 0.1s 8kHz mono 16-bit PCM WAV fixture (800 samples = 1600 bytes).
        let sample_count = 800u32;
        let data_bytes = sample_count * 2;
        let mut wav = Vec::with_capacity(44 + data_bytes as usize);
        wav.extend_from_slice(&crate::mobile_bridge::build_wav_header(8000, 1, data_bytes));
        for i in 0..sample_count {
            let s = (((i as f32) * 0.1).sin() * 12_000.0) as i16;
            wav.extend_from_slice(&s.to_le_bytes());
        }
        std::fs::write(&file, &wav).unwrap();

        let mut local_map = HashMap::new();
        local_map.insert("local:pcm".to_string(), file.to_string_lossy().to_string());
        let backend = Arc::new(MockBackend {
            local_map,
            streams: std::sync::Mutex::new(VecDeque::new()),
            resolve_calls: AtomicUsize::new(0),
        });
        let proxy = StreamProxy::start(backend).await.unwrap();
        let client = reqwest::Client::new();

        let url = format!("{}&pcm=1", proxy.proxy_url_for_local("local:pcm"));
        let res = client.get(&url).send().await.unwrap();
        assert_eq!(res.status(), 200);
        assert_eq!(res.headers().get("content-type").unwrap(), "audio/wav");
        assert_eq!(res.headers().get("x-bytune-sample-rate").unwrap(), "8000");
        assert_eq!(res.headers().get("x-bytune-channels").unwrap(), "1");
        let bytes = res.bytes().await.unwrap();
        assert!(bytes.len() > 44);
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WAVE");

        let seek_url = format!("{url}&seek=0.05");
        let seek_res = client.get(&seek_url).send().await.unwrap();
        assert_eq!(seek_res.status(), 200);
        let seek_bytes = seek_res.bytes().await.unwrap();
        assert!(seek_bytes.len() > 44);
        assert_eq!(&seek_bytes[0..4], b"RIFF");
        assert_eq!(&seek_bytes[8..12], b"WAVE");
        assert!(seek_bytes.len() <= bytes.len());

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[tokio::test]
    async fn avurlasset_probe_range_0_1_returns_206_with_exact_headers() {
        // 1. Local file path
        let tmp_dir = std::env::temp_dir().join(format!(
            "bytune-probe-range-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let file = tmp_dir.join("probe.m4a");
        std::fs::write(&file, b"ABCDEFGH12345678").unwrap();

        let mut local_map = HashMap::new();
        local_map.insert("local:probe".to_string(), file.to_string_lossy().to_string());

        // 2. Upstream proxy path (upstream omits Accept-Ranges to test proxy fallback)
        let up_port = spawn_mock_upstream(|req| {
            let range = req.headers().get(RANGE).and_then(|v| v.to_str().ok()).unwrap_or("");
            if range == "bytes=0-1" {
                return Response::builder()
                    .status(StatusCode::PARTIAL_CONTENT)
                    .header(CONTENT_TYPE, "audio/mp4")
                    .header(CONTENT_RANGE, "bytes 0-1/16")
                    .header(CONTENT_LENGTH, "2")
                    .body(Full::new(Bytes::from_static(b"AB")).map_err(|never| match never {}).boxed())
                    .unwrap();
            }
            text_response(StatusCode::BAD_REQUEST, "unexpected range")
        })
        .await;

        let mut streams = VecDeque::new();
        streams.push_back(ResolvedStream {
            url: format!("http://127.0.0.1:{up_port}/audio"),
            mime: "audio/mp4".into(),
            lufs: None,
            itag: Some(140),
            clen: Some(16),
            user_agent: None,
        });

        let backend = Arc::new(MockBackend {
            local_map,
            streams: std::sync::Mutex::new(streams),
            resolve_calls: AtomicUsize::new(0),
        });
        let proxy = StreamProxy::start(backend).await.unwrap();
        let client = reqwest::Client::new();

        for url in [
            proxy.proxy_url_for_local("local:probe"),
            proxy.proxy_url_for("dQw4w9WgXcQ", false, None),
        ] {
            let res = client.get(&url).header("Range", "bytes=0-1").send().await.unwrap();
            assert_eq!(res.status(), 206);
            assert_eq!(res.headers().get("accept-ranges").and_then(|v| v.to_str().ok()), Some("bytes"));
            assert_eq!(res.headers().get("content-range").and_then(|v| v.to_str().ok()), Some("bytes 0-1/16"));
            assert_eq!(res.headers().get("content-length").and_then(|v| v.to_str().ok()), Some("2"));
            assert_eq!(res.bytes().await.unwrap().len(), 2);
        }

        let _ = std::fs::remove_dir_all(&tmp_dir);
    }
}
