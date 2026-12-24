/**
 * Local PC dev preview server for ByTune (Milestone 1).
 *
 * Launches the real ByTune Node sidecar (`dist-sidecar/sidecar.cjs`) and
 * exposes its RPC, SSE push events, localart:// assets, and HTTP Range
 * stream proxy over `http://127.0.0.1:5174` (proxied by Vite under
 * `/__bytune_preview/*`). Zero new npm dependencies required.
 */
import { execFileSync, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.BYTUNE_PREVIEW_PORT || 5174);
const host = process.env.BYTUNE_PREVIEW_HOST || "127.0.0.1";
const sidecarPath = path.join(root, "dist-sidecar", "sidecar.cjs");

const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const BLOCKED_RPC_PREFIXES = ["stream:", "persist:"];
const BLOCKED_RPC_METHODS = new Set([
  "init",
  "app:shutdown",
  "app:approveDir",
  "spotify:adoptCookie",
  "apple:adoptToken",
]);

function readAppVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "1.5.0";
  } catch {
    return "1.5.0";
  }
}

function resolveUserDataDir() {
  if (process.env.BYTUNE_PREVIEW_DATA_DIR) {
    return path.resolve(process.env.BYTUNE_PREVIEW_DATA_DIR);
  }
  const home = os.homedir();
  const base =
    process.platform === "win32"
      ? process.env.APPDATA || path.join(home, "AppData", "Roaming")
      : process.platform === "darwin"
        ? path.join(home, "Library", "Application Support")
        : process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return path.join(base, "ByTune");
}

function loadOrCreatePreviewMasterKey(userData) {
  try {
    fs.mkdirSync(userData, { recursive: true });
    const keyFile = path.join(userData, ".preview-master-key");
    if (fs.existsSync(keyFile)) {
      const existing = fs.readFileSync(keyFile, "utf8").trim();
      if (/^[0-9a-f]{64}$/i.test(existing)) return existing;
    }
    const generated = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(keyFile, generated, { encoding: "utf8", mode: 0o600 });
    return generated;
  } catch {
    return crypto.randomBytes(32).toString("hex");
  }
}

function ensureSidecarBundle() {
  if (fs.existsSync(sidecarPath)) return;
  console.log("[preview-server] dist-sidecar/sidecar.cjs missing; building dev bundle...");
  execFileSync(process.execPath, [path.join(root, "scripts", "build-sidecar.mjs"), "--bundle-only"], {
    cwd: root,
    stdio: "inherit",
  });
}

function audioMime(filePath) {
  switch (path.extname(filePath).toLowerCase()) {
    case ".mp3":
      return "audio/mpeg";
    case ".m4a":
    case ".aac":
    case ".mp4":
      return "audio/mp4";
    case ".flac":
      return "audio/flac";
    case ".ogg":
    case ".oga":
      return "audio/ogg";
    case ".opus":
      return "audio/opus";
    case ".wav":
      return "audio/wav";
    case ".webm":
      return "audio/webm";
    default:
      return "application/octet-stream";
  }
}

function parseByteRange(rangeHeader, size) {
  if (!rangeHeader || typeof rangeHeader !== "string") return { kind: "full" };
  const raw = rangeHeader.trim();
  if (!raw.startsWith("bytes=")) return { kind: "full" };
  const spec = raw.slice(6);
  const dash = spec.indexOf("-");
  if (dash === -1) return { kind: "full" };
  const startStr = spec.slice(0, dash);
  const endStr = spec.slice(dash + 1);
  if (!startStr && !endStr) return { kind: "full" };
  if (size === 0) return { kind: "unsatisfiable" };
  let start = 0;
  let end = size - 1;
  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isInteger(suffix)) return { kind: "full" };
    if (suffix <= 0) return { kind: "unsatisfiable" };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startStr);
    if (!Number.isInteger(start) || start < 0) return { kind: "full" };
    if (endStr) {
      const parsedEnd = Number(endStr);
      if (!Number.isInteger(parsedEnd) || parsedEnd < 0) return { kind: "full" };
      end = Math.min(parsedEnd, size - 1);
    }
  }
  if (start > end || start >= size) return { kind: "unsatisfiable" };
  return { kind: "partial", start, end };
}

function isRpcBlocked(method) {
  if (typeof method !== "string" || !method) return true;
  if (BLOCKED_RPC_METHODS.has(method)) return true;
  return BLOCKED_RPC_PREFIXES.some((prefix) => method.startsWith(prefix));
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(payload);
}

function readJsonBody(req, limitBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function serveLocalFile(res, filePath, rangeHeader) {
  if (!filePath || !fs.existsSync(filePath)) {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("local file missing");
    return;
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("local file missing");
    return;
  }
  const size = stat.size;
  const parsed = parseByteRange(rangeHeader, size);
  if (parsed.kind === "unsatisfiable") {
    res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
    return;
  }
  const isPartial = parsed.kind === "partial";
  const start = isPartial ? parsed.start : 0;
  const end = isPartial ? parsed.end : Math.max(0, size - 1);
  const length = size === 0 ? 0 : end - start + 1;
  const headers = {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
    "Accept-Ranges": "bytes",
    "Content-Type": audioMime(filePath),
    "Content-Length": String(length),
  };
  if (isPartial) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  res.writeHead(isPartial ? 206 : 200, headers);
  if (length === 0) {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath, { start, end });
  stream.on("error", () => {
    if (!res.headersSent) res.writeHead(500).end("read error");
    else res.destroy();
  });
  stream.pipe(res);
}

/* ------------------------------------------------------------------ */
/* Sidecar bridge + SSE broadcast                                     */
/* ------------------------------------------------------------------ */

const version = readAppVersion();
const userDataDir = resolveUserDataDir();
const appDataDir = path.dirname(userDataDir);
const homeDir = os.homedir();
const locale = Intl.DateTimeFormat().resolvedOptions().locale || "en-US";
const countryCode = (locale.split(/[-_]/)[1] || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 2);

ensureSidecarBundle();

const sidecar = spawn(process.execPath, ["--max-old-space-size=256", sidecarPath], {
  cwd: root,
  stdio: ["pipe", "pipe", "pipe"],
});

sidecar.stderr.on("data", (buf) => {
  process.stderr.write(buf);
});

let nextRpcId = 1;
let sidecarReady = false;
let shuttingDown = false;
const pendingRpcs = new Map();
const sseClients = new Set();

function writeSidecar(obj) {
  if (!sidecar.stdin || sidecar.stdin.destroyed || !sidecar.stdin.writable) return false;
  sidecar.stdin.write(JSON.stringify(obj) + "\n");
  return true;
}

function broadcastEvent(event, payload = null) {
  const frame = `data: ${JSON.stringify({ event, payload })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

function callSidecar(method, params = [], timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const id = nextRpcId++;
    const timer = setTimeout(() => {
      pendingRpcs.delete(id);
      reject(new Error(`Sidecar call timed out: ${method}`));
    }, timeoutMs);
    pendingRpcs.set(id, {
      resolve: (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    if (!writeSidecar({ id, method, params })) {
      clearTimeout(timer);
      pendingRpcs.delete(id);
      reject(new Error("Sidecar is not running"));
    }
  });
}

function handleHostRpc(hostId, hostMethod, params) {
  let result = null;
  if (hostMethod === "host:openExternal") {
    const url = typeof params[0] === "string" ? params[0] : "";
    if (url) {
      console.log(`[preview-server] openExternal -> ${url}`);
      broadcastEvent("preview:openExternal", { url });
    }
  } else if (hostMethod === "host:reloadMain") {
    broadcastEvent("host:reloadMain", null);
  } else if (hostMethod === "host:showSaveDialog") {
    result = { canceled: true };
  } else if (hostMethod === "host:showOpenDialog") {
    result = { canceled: true, filePaths: [] };
  } else if (hostMethod === "host:openPath") {
    result = "";
  }
  writeSidecar({ hostId, ok: true, result });
}

const rl = readline.createInterface({ input: sidecar.stdout, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (typeof msg.id === "number" && pendingRpcs.has(msg.id)) {
    const pending = pendingRpcs.get(msg.id);
    pendingRpcs.delete(msg.id);
    if (msg.ok) pending.resolve(msg.result);
    else pending.reject(new Error(typeof msg.error === "string" ? msg.error : "Sidecar error"));
    return;
  }
  if (typeof msg.hostId === "string" && typeof msg.hostMethod === "string") {
    handleHostRpc(msg.hostId, msg.hostMethod, Array.isArray(msg.params) ? msg.params : []);
    return;
  }
  if (typeof msg.event === "string") {
    if (msg.event === "sidecar:booted") return;
    broadcastEvent(msg.event, msg.payload ?? null);
  }
});

sidecar.on("exit", (code) => {
  sidecarReady = false;
  for (const [, pending] of pendingRpcs) {
    pending.reject(new Error(`Sidecar exited (${code ?? "unknown"})`));
  }
  pendingRpcs.clear();
  if (!shuttingDown) {
    console.error(`[preview-server] sidecar exited unexpectedly with code ${code}`);
    process.exit(code || 1);
  }
});

const masterKeyHex = loadOrCreatePreviewMasterKey(userDataDir);

async function initSidecar() {
  await callSidecar(
    "init",
    [
      {
        paths: {
          userData: userDataDir,
          appData: appDataDir,
          downloads: path.join(homeDir, "Downloads"),
          music: path.join(homeDir, "Music"),
          appPath: root,
        },
        isPackaged: false,
        version,
        locale,
        countryCode,
        masterKeyHex,
      },
    ],
    30_000
  );
  sidecarReady = true;
  console.log(`[preview-server] sidecar ready (v${version}, data=${userDataDir})`);
}

/* ------------------------------------------------------------------ */
/* HTTP server                                                        */
/* ------------------------------------------------------------------ */

async function handleStreamRequest(req, res, url) {
  const localId = url.searchParams.get("lid");
  const trackId = url.searchParams.get("id");
  const metaOnly = url.searchParams.get("meta") === "1";
  const kbpsRaw = Number(url.searchParams.get("kbps"));
  const maxKbps = Number.isFinite(kbpsRaw) && kbpsRaw > 0 ? Math.floor(kbpsRaw) : null;
  const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;

  if (localId) {
    const filePath = await callSidecar("stream:lookupLocal", [localId]);
    serveLocalFile(res, typeof filePath === "string" ? filePath : null, rangeHeader);
    return;
  }

  if (!trackId || !/^[A-Za-z0-9_-]{11}$/.test(trackId)) {
    res.writeHead(400, { "Content-Type": "text/plain" }).end("missing or invalid id");
    return;
  }

  // Prefer downloaded local file when present.
  const downloaded = await callSidecar("stream:lookupDownloaded", [trackId]).catch(() => null);
  if (typeof downloaded === "string" && downloaded) {
    if (metaOnly) {
      sendJson(res, 200, { lufs: null });
      return;
    }
    serveLocalFile(res, downloaded, rangeHeader);
    return;
  }

  if (metaOnly) {
    try {
      const meta = await callSidecar("stream:resolve", [trackId, false, maxKbps, false]);
      sendJson(res, 200, { lufs: meta?.lufs ?? null });
    } catch {
      sendJson(res, 502, { lufs: null });
    }
    return;
  }

  const fetchUpstream = async (streamUrl) => {
    const headers = { "User-Agent": CHROME_UA };
    if (rangeHeader) headers.Range = rangeHeader;
    return fetch(streamUrl, { headers, signal: AbortSignal.timeout(20_000) });
  };

  let stream = await callSidecar("stream:resolve", [trackId, false, maxKbps, false]);
  let upstream = await fetchUpstream(stream.url);
  if (upstream.status === 403) {
    stream = await callSidecar("stream:resolve", [trackId, true, maxKbps, false]);
    upstream = await fetchUpstream(stream.url);
  }

  if (!upstream.ok) {
    const code = upstream.status === 403 ? 404 : upstream.status;
    res.writeHead(code, { "Access-Control-Allow-Origin": "*" }).end();
    return;
  }

  const outHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
  };
  for (const h of ["content-type", "content-length", "content-range", "accept-ranges"]) {
    const v = upstream.headers.get(h);
    if (v) outHeaders[h] = v;
  }
  res.writeHead(upstream.status, outHeaders);
  if (!upstream.body) {
    res.end();
    return;
  }
  const nodeStream = Readable.fromWeb(upstream.body);
  req.on("close", () => nodeStream.destroy());
  nodeStream.on("error", () => res.destroy());
  nodeStream.pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || `${host}:${port}`}`);

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Range",
      });
      res.end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true, ready: sidecarReady, version });
      return;
    }

    if (!sidecarReady) {
      sendJson(res, 503, { ok: false, error: "Preview sidecar is starting" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/rpc") {
      const body = await readJsonBody(req);
      const method = body?.method;
      const params = Array.isArray(body?.params) ? body.params : [];
      if (isRpcBlocked(method)) {
        sendJson(res, 403, { ok: false, error: "Method not allowed" });
        return;
      }
      try {
        const result = await callSidecar(method, params);
        sendJson(res, 200, { ok: true, result: result === undefined ? null : result });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/stream-retry") {
      const body = await readJsonBody(req);
      const id = typeof body?.id === "string" ? body.id : "";
      if (!/^[A-Za-z0-9_-]{11}$/.test(id)) {
        sendJson(res, 400, { ok: false, error: "Invalid track id" });
        return;
      }
      await callSidecar("stream:retry", [id]);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && url.pathname === "/local-track-url") {
      const id = url.searchParams.get("id") || "";
      const found = await callSidecar("stream:lookupLocal", [id]);
      sendJson(res, 200, { ok: true, found: typeof found === "string" && found.length > 0 });
      return;
    }

    if (req.method === "GET" && url.pathname === "/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });
      res.write(": connected\n\n");
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/stream") {
      await handleStreamRequest(req, res, url);
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/localart/")) {
      const name = url.pathname.slice("/localart/".length).replace(/^\/+/, "");
      if (!/^[a-f0-9]{16}\.(jpg|png)$/.test(name)) {
        res.writeHead(404).end("not found");
        return;
      }
      const fullPath = path.join(userDataDir, "local-art", name);
      if (!fs.existsSync(fullPath)) {
        res.writeHead(404).end("not found");
        return;
      }
      const mime = name.endsWith(".png") ? "image/png" : "image/jpeg";
      res.writeHead(200, {
        "Content-Type": mime,
        "Cache-Control": "public, max-age=31536000, immutable",
        "Access-Control-Allow-Origin": "*",
      });
      fs.createReadStream(fullPath).pipe(res);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" }).end("not found");
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
    } else {
      res.destroy();
    }
  }
});

const keepalive = setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(": ping\n\n");
    } catch {
      sseClients.delete(res);
    }
  }
}, 15_000);
keepalive.unref();

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(keepalive);
  for (const res of sseClients) {
    try {
      res.end();
    } catch {
      /* ignore */
    }
  }
  sseClients.clear();
  try {
    await callSidecar("app:shutdown", [], 2000);
  } catch {
    /* best effort */
  }
  try {
    sidecar.stdin?.end();
  } catch {
    /* ignore */
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

server.listen(port, host, () => {
  console.log(`[preview-server] listening on http://${host}:${port}`);
  void initSidecar().catch((err) => {
    console.error("[preview-server] failed to initialize sidecar:", err);
    process.exit(1);
  });
});
