/**
 * iOS / iPadOS implementation of `PlatformRuntime` running inside `ios-worker.ts`.
 *
 * Bridges all privileged primitives (no-CORS HTTP, atomic JSON store, Keychain
 * master key, InnerTube background cache) to Rust `src-tauri/src/mobile_bridge.rs`
 * via the Worker <-> Main `invoke` RPC channel.
 *
 * ZERO `node:*` imports, ZERO `Buffer` dependency.
 */
import { gunzipSync as fflateGunzipSync, gzipSync as fflateGzipSync } from "fflate";
import {
  base64ToBytes,
  bytesToBase64,
  hexToBytes,
  pathDirname,
  pathNormalize,
  utf8Decode,
  utf8Encode,
} from "./iso";
import { aesGcmOpen, aesGcmSeal } from "./iso-aes-gcm";
import { hmacSha1, hmacSha256, randomBytes, randomUuid, sha1Hex, sha256Base64Url, sha256Hex } from "./iso-crypto";
import {
  setPlatformRuntime,
  type PlatformRuntime,
  type RuntimeCompression,
  type RuntimeCrypto,
  type RuntimeFs,
  type RuntimePaths,
  type RuntimeSecrets,
} from "./types";

export type MobileInvokeFn = <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export interface IosRuntimeInitOptions {
  invoke: MobileInvokeFn;
  paths: RuntimePaths;
  locale: string;
  countryCode: string;
  version: string;
  isPackaged: boolean;
  masterKeyHex?: string;
  /** Preloaded store snapshot from Rust `mobile_store_snapshot` (`{ "<name>.json": "<json>" }`). */
  initialFiles?: Record<string, string>;
  target?: "ios" | "ipados" | "android";
  env?: Record<string, string>;
}

const DEFAULT_MAX_GZIP_BYTES = 16 * 1024 * 1024;
const DATA_DIR_RE = /\/data\/([^/]+)$/;
const YOUTUBE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

interface IosDiagNetEvent {
  kind: "net";
  method: string;
  url: string;
  status?: number;
  ms: number;
  error?: string;
}

function emitDiagNet(ev: IosDiagNetEvent): void {
  const hook = (globalThis as { __BYTUNE_IOS_DIAG_LOG__?: (e: IosDiagNetEvent) => void })
    .__BYTUNE_IOS_DIAG_LOG__;
  if (typeof hook !== "function") return;
  try {
    let safeUrl = ev.url;
    try {
      const u = new URL(ev.url);
      safeUrl = `${u.origin}${u.pathname}`;
    } catch {
      safeUrl = ev.url.split("?")[0].split("#")[0];
    }
    hook({ ...ev, url: safeUrl });
  } catch {
    /* diagnostics must never affect requests */
  }
}

function hasHeaderCI(headers: Record<string, string>, lowerName: string): boolean {
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lowerName) return true;
  }
  return false;
}

function deleteHeaderCI(headers: Record<string, string>, lowerName: string): void {
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lowerName) delete headers[k];
  }
}

function fileKey(rawPath: string): string {
  return pathNormalize(rawPath).replace(/\\/g, "/");
}

function storeNameFromPath(normPath: string): string | null {
  const m = DATA_DIR_RE.exec(normPath);
  if (!m) return null;
  const filename = m[1];
  if (filename.endsWith(".json.bak")) return null;
  if (filename.endsWith(".json") && !filename.includes(".tmp")) {
    return filename.slice(0, -5);
  }
  return null;
}

function isBakOrTmp(normPath: string): boolean {
  return normPath.endsWith(".tmp") || normPath.endsWith(".json.bak");
}

async function serializeBodyBase64(
  body: BodyInit | null | undefined
): Promise<{ bodyBase64: string | null; contentType?: string }> {
  if (body == null) return { bodyBase64: null };
  if (typeof body === "string") return { bodyBase64: bytesToBase64(utf8Encode(body)) };
  if (body instanceof Uint8Array) return { bodyBase64: bytesToBase64(body) };
  if (body instanceof ArrayBuffer) return { bodyBase64: bytesToBase64(new Uint8Array(body)) };
  if (ArrayBuffer.isView(body)) {
    return { bodyBase64: bytesToBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)) };
  }
  if (body instanceof URLSearchParams) return { bodyBase64: bytesToBase64(utf8Encode(body.toString())) };
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const synthetic = new Response(body);
    const contentType = synthetic.headers.get("content-type") ?? undefined;
    const buf = await synthetic.arrayBuffer();
    return { bodyBase64: bytesToBase64(new Uint8Array(buf)), contentType };
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return { bodyBase64: bytesToBase64(new Uint8Array(await body.arrayBuffer())) };
  }
  return { bodyBase64: bytesToBase64(utf8Encode(String(body))) };
}

function makeAbortError(signal: AbortSignal): Error {
  const reason = (signal as { reason?: unknown }).reason;
  if (reason instanceof Error) return reason;
  if (reason !== undefined) {
    const err = new Error(String(reason));
    err.name = "AbortError";
    return err;
  }
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function createMemoryBackedFs(
  invoke: MobileInvokeFn,
  userData: string,
  initialFiles: Record<string, string>
): RuntimeFs & { flushPendingWrites: () => Promise<void> } {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(["/", fileKey(userData), fileKey(`${userData}/data`), fileKey(`${userData}/local-art`)]);
  const pendingStoreOps = new Set<Promise<void>>();

  for (const [name, content] of Object.entries(initialFiles)) {
    const full = fileKey(`${userData}/data/${name}`);
    files.set(full, utf8Encode(content));
    dirs.add(pathDirname(full));
  }

  const trackStoreOp = (op: Promise<unknown>): Promise<void> => {
    const tracked = op
      .then(() => undefined)
      .catch(() => undefined);
    pendingStoreOps.add(tracked);
    void tracked.finally(() => {
      pendingStoreOps.delete(tracked);
    });
    return tracked;
  };

  const syncWriteToRust = (normPath: string, bytes: Uint8Array): Promise<void> => {
    if (isBakOrTmp(normPath)) return Promise.resolve();
    const storeName = storeNameFromPath(normPath);
    if (!storeName) return Promise.resolve();
    const raw = utf8Decode(bytes);
    return trackStoreOp(
      invoke("mobile_store_write_atomic", { name: storeName, json: raw }).catch((err) => {
        console.warn(`[ios-runtime] store write failed (${storeName}):`, err);
      })
    );
  };

  const syncDeleteToRust = (normPath: string): Promise<void> => {
    if (isBakOrTmp(normPath)) return Promise.resolve();
    const storeName = storeNameFromPath(normPath);
    if (!storeName) return Promise.resolve();
    return trackStoreOp(invoke("mobile_store_delete", { name: storeName }).catch(() => undefined));
  };

  const writeBytesInternal = (p: string, data: Uint8Array | string): Promise<void> => {
    const key = fileKey(p);
    const bytes = typeof data === "string" ? utf8Encode(data) : new Uint8Array(data);
    files.set(key, bytes);
    dirs.add(pathDirname(key));
    return syncWriteToRust(key, bytes);
  };

  const readBytesSync = (p: string): Uint8Array => {
    const key = fileKey(p);
    const hit = files.get(key);
    if (!hit) {
      const err = new Error(`ENOENT: no such file: ${p}`) as Error & { code?: string };
      err.code = "ENOENT";
      throw err;
    }
    return hit;
  };

  const unlinkInternal = (p: string): Promise<void> => {
    const key = fileKey(p);
    if (!files.has(key)) {
      const err = new Error(`ENOENT: no such file: ${p}`) as Error & { code?: string };
      err.code = "ENOENT";
      throw err;
    }
    files.delete(key);
    return syncDeleteToRust(key);
  };

  const readdirSync = (p: string): string[] => {
    const dir = fileKey(p).replace(/\/+$/, "") || "/";
    const prefix = dir === "/" ? "/" : `${dir}/`;
    const entries = new Set<string>();
    for (const k of files.keys()) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      const seg = rest.split("/")[0];
      if (seg) entries.add(seg);
    }
    for (const d of dirs) {
      if (!d.startsWith(prefix)) continue;
      const rest = d.slice(prefix.length);
      const seg = rest.split("/")[0];
      if (seg) entries.add(seg);
    }
    return [...entries];
  };

  const rmInternal = (p: string, opts?: { recursive?: boolean; force?: boolean }): Promise<void> => {
    const key = fileKey(p).replace(/\/+$/, "") || "/";
    if (files.has(key)) {
      files.delete(key);
      return syncDeleteToRust(key);
    }
    if (opts?.recursive) {
      const prefix = key === "/" ? "/" : `${key}/`;
      const ops: Promise<void>[] = [];
      for (const k of [...files.keys()]) {
        if (k.startsWith(prefix)) {
          files.delete(k);
          ops.push(syncDeleteToRust(k));
        }
      }
      for (const d of [...dirs]) {
        if (d === key || d.startsWith(prefix)) dirs.delete(d);
      }
      return ops.length ? Promise.allSettled(ops).then(() => undefined) : Promise.resolve();
    }
    if (!opts?.force) {
      const err = new Error(`ENOENT: no such file or directory: ${p}`) as Error & { code?: string };
      err.code = "ENOENT";
      throw err;
    }
    return Promise.resolve();
  };

  const flushPendingWrites = async (): Promise<void> => {
    while (pendingStoreOps.size > 0) {
      await Promise.allSettled([...pendingStoreOps]);
    }
  };

  return {
    flushPendingWrites,
    existsSync: (p) => {
      const key = fileKey(p).replace(/\/+$/, "") || "/";
      return files.has(key) || dirs.has(key);
    },
    readFileSync: readBytesSync,
    readTextSync: (p) => utf8Decode(readBytesSync(p)),
    writeFileSync: (p, data) => {
      void writeBytesInternal(p, data);
    },
    readFile: async (p) => readBytesSync(p),
    readText: async (p) => utf8Decode(readBytesSync(p)),
    writeFile: async (p, data) => {
      await writeBytesInternal(p, data);
    },
    mkdirSync: (p) => {
      const key = fileKey(p).replace(/\/+$/, "") || "/";
      dirs.add(key);
    },
    mkdir: async (p) => {
      const key = fileKey(p).replace(/\/+$/, "") || "/";
      dirs.add(key);
    },
    readdirSync,
    readdir: async (p) => readdirSync(p),
    stat: async (p) => {
      const key = fileKey(p).replace(/\/+$/, "") || "/";
      const hit = files.get(key);
      if (hit) {
        return { size: hit.byteLength, mtimeMs: Date.now(), isDirectory: false, isFile: true };
      }
      if (dirs.has(key)) {
        return { size: 0, mtimeMs: Date.now(), isDirectory: true, isFile: false };
      }
      const err = new Error(`ENOENT: no such file or directory: ${p}`) as Error & { code?: string };
      err.code = "ENOENT";
      throw err;
    },
    renameSync: (from, to) => {
      const bytes = readBytesSync(from);
      const fromKey = fileKey(from);
      const toKey = fileKey(to);
      files.set(toKey, bytes);
      files.delete(fromKey);
      void syncDeleteToRust(fromKey);
      void syncWriteToRust(toKey, bytes);
    },
    rename: async (from, to) => {
      const bytes = readBytesSync(from);
      const fromKey = fileKey(from);
      const toKey = fileKey(to);
      files.set(toKey, bytes);
      files.delete(fromKey);
      await Promise.allSettled([syncDeleteToRust(fromKey), syncWriteToRust(toKey, bytes)]);
    },
    copyFileSync: (from, to) => {
      const bytes = readBytesSync(from);
      void writeBytesInternal(to, bytes);
    },
    unlinkSync: (p) => {
      void unlinkInternal(p);
    },
    unlink: async (p) => {
      await unlinkInternal(p);
    },
    rm: async (p, opts) => {
      await rmInternal(p, opts);
    },
    rmSync: (p, opts) => {
      void rmInternal(p, opts);
    },
    truncate: async (p, len = 0) => {
      const existing = readBytesSync(p);
      await writeBytesInternal(p, existing.subarray(0, Math.max(0, len)));
    },
  };
}

function createIosCrypto(): RuntimeCrypto {
  return {
    sha1Hex: (data) => sha1Hex(data),
    sha256Hex: (data) => sha256Hex(data),
    sha256Base64Url: (data) => sha256Base64Url(data),
    hmacSha256: (key, data) => hmacSha256(key, data),
    hmacSha1: (key, data) => hmacSha1(key, data),
    randomBytes: (size) => randomBytes(size),
    randomUUID: () => randomUuid(),
    aesGcmSeal: (key, plaintext) => aesGcmSeal(key, plaintext),
    aesGcmOpen: (key, payload) => aesGcmOpen(key, payload),
  };
}

function createIosCompression(): RuntimeCompression {
  const gunzipBounded = (data: Uint8Array, maxOutputLength = DEFAULT_MAX_GZIP_BYTES): Uint8Array => {
    const out = fflateGunzipSync(data);
    if (out.byteLength > maxOutputLength) {
      throw new Error(`Decompressed payload exceeds maxOutputLength (${maxOutputLength})`);
    }
    return out;
  };
  return {
    gzipSync: (data) => fflateGzipSync(data),
    gunzipSync: (data, maxOutputLength) => gunzipBounded(data, maxOutputLength),
    gzip: async (data) => fflateGzipSync(data),
    gunzip: async (data, maxOutputLength) => gunzipBounded(data, maxOutputLength),
  };
}

function createIosSecrets(masterKeyHex?: string): RuntimeSecrets {
  const key =
    typeof masterKeyHex === "string" && /^[0-9a-f]{64}$/i.test(masterKeyHex)
      ? hexToBytes(masterKeyHex)
      : null;
  return {
    isAvailable: () => key !== null,
    encryptString: (plaintext) => {
      if (!key) throw new Error("iOS master key unavailable");
      return aesGcmSeal(key, plaintext);
    },
    decryptString: (payload) => {
      if (!key) throw new Error("iOS master key unavailable");
      return aesGcmOpen(key, payload);
    },
  };
}

interface NetFetchResult {
  status: number;
  statusText?: string;
  url?: string;
  headers: Record<string, string>;
  bodyBase64: string;
}

export function createIosRuntime(opts: IosRuntimeInitOptions): PlatformRuntime {
  const { invoke } = opts;
  const fs = createMemoryBackedFs(invoke, opts.paths.userData, opts.initialFiles ?? {});
  const crypto = createIosCrypto();
  const compression = createIosCompression();
  const secrets = createIosSecrets(opts.masterKeyHex);
  const target = opts.target ?? "ios";

  let oauthCancelled = false;
  let oauthInFlight = false;

  const runtime: PlatformRuntime = {
    capabilities: {
      target,
      supportsSidecar: false,
      supportsLocalHttpOAuth: false,
      supportsDiscordRpc: false,
      preferMp4Audio: true,
    },
    fs,
    crypto,
    compression,
    secrets,
    env: opts.env,
    poToken: {
      mint: async (visitorData: string) => {
        try {
          const token = await invoke<string | null>("plugin:bytune-auth|mint_po_token", { visitorData });
          return typeof token === "string" && token ? token : null;
        } catch {
          return null;
        }
      },
      invalidate: () => {
        void invoke("plugin:bytune-auth|invalidate_po_token").catch(() => undefined);
      },
    },
    oauth: {
      authorize: async ({ authUrl, state, redirectUri }) => {
        oauthCancelled = false;
        oauthInFlight = true;
        try {
          const cbScheme = opts.env?.BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID || "bytune";
          const resolvedRedirect = redirectUri || `${cbScheme}:/oauth2redirect`;
          const url = authUrl(resolvedRedirect);
          const res = await invoke<{ code?: string; redirect?: string; error?: string }>(
            "plugin:bytune-auth|oauth_authorize",
            { url, callbackScheme: cbScheme, state }
          );
          if (oauthCancelled) {
            throw { message: "Sign-in was cancelled.", problem: "cancelled" };
          }
          if (res?.error === "access_denied") {
            throw { message: "Sign-in was cancelled in the browser.", problem: "denied" };
          }
          if (!res?.code) {
            throw { message: "Google sign-in didn't finish. Please try again.", problem: "failed" };
          }
          return { code: res.code, redirect: res.redirect || resolvedRedirect };
        } finally {
          oauthInFlight = false;
        }
      },
      cancel: () => {
        if (!oauthInFlight) return;
        oauthCancelled = true;
        void invoke("plugin:bytune-auth|oauth_cancel").catch(() => undefined);
      },
      isConfigured: () => Boolean(opts.env?.BYTUNE_GOOGLE_IOS_CLIENT_ID),
      clientId: () => opts.env?.BYTUNE_GOOGLE_IOS_CLIENT_ID ?? "",
      clientSecret: () => "",
    },
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const isReq = typeof Request !== "undefined" && input instanceof Request;
      const url = isReq ? input.url : input instanceof URL ? input.toString() : String(input);
      const method = (init?.method ?? (isReq ? input.method : "GET")).toUpperCase();
      const merged = isReq ? new Headers(input.headers) : new Headers();
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          merged.set(k, v);
        });
      }
      const headers: Record<string, string> = {};
      merged.forEach((v, k) => {
        headers[k] = v;
      });
      // Let Rust reqwest negotiate & transparently decompress gzip/deflate/brotli.
      deleteHeaderCI(headers, "accept-encoding");
      // youtubei.js runs with Platform.shim.server === false inside WKWebView, so it
      // skips Origin & User-Agent; inject defaults for *.youtube.com when missing.
      let timeoutMs =
        typeof (init as (RequestInit & { timeoutMs?: number }) | undefined)?.timeoutMs === "number"
          ? (init as RequestInit & { timeoutMs?: number }).timeoutMs
          : undefined;
      try {
        const parsed = new URL(url);
        const host = parsed.hostname.toLowerCase();
        if (host === "youtube.com" || host.endsWith(".youtube.com")) {
          if (!hasHeaderCI(headers, "origin")) headers.Origin = parsed.origin;
          if (!hasHeaderCI(headers, "user-agent")) headers["User-Agent"] = YOUTUBE_UA;
        } else if (
          timeoutMs === undefined &&
          host === "www.googleapis.com" &&
          (parsed.pathname.startsWith("/drive/") || parsed.pathname.startsWith("/upload/drive/"))
        ) {
          timeoutMs = 60_000;
        }
      } catch {
        /* invalid URL will fail in Rust */
      }

      const signal = init?.signal ?? (isReq ? input.signal : undefined);
      const startedAt = Date.now();
      if (signal?.aborted) {
        const err = makeAbortError(signal);
        emitDiagNet({
          kind: "net",
          method,
          url,
          ms: Date.now() - startedAt,
          error: err.message,
        });
        throw err;
      }

      let bodySource: BodyInit | null | undefined = init?.body;
      if (bodySource === undefined && isReq && input.body !== null && method !== "GET" && method !== "HEAD") {
        bodySource = await input.clone().arrayBuffer();
      }
      const serialized = await serializeBodyBase64(bodySource);
      if (serialized.contentType && !hasHeaderCI(headers, "content-type")) {
        headers["Content-Type"] = serialized.contentType;
      }
      const redirect = init?.redirect ?? (isReq ? input.redirect : undefined);

      let result: NetFetchResult;
      const invokePromise = invoke<NetFetchResult>("mobile_net_fetch", {
        req: {
          url,
          method,
          headers,
          bodyBase64: serialized.bodyBase64,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(redirect ? { redirect } : {}),
          ...((init as { firstChunk?: boolean } | undefined)?.firstChunk ? { firstChunk: true } : {}),
        },
      });
      // Prevent late settlement rejections from becoming unhandled if aborted early.
      invokePromise.catch(() => undefined);

      let onAbort: (() => void) | null = null;
      try {
        if (signal) {
          result = await new Promise<NetFetchResult>((resolve, reject) => {
            onAbort = () => reject(makeAbortError(signal));
            if (signal.aborted) {
              reject(makeAbortError(signal));
              return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
            invokePromise.then(resolve, reject);
          });
        } else {
          result = await invokePromise;
        }
      } catch (err) {
        emitDiagNet({
          kind: "net",
          method,
          url,
          ms: Date.now() - startedAt,
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      } finally {
        if (signal && onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
      }

      const status = result.status ?? 502;
      emitDiagNet({
        kind: "net",
        method,
        url,
        status,
        ms: Date.now() - startedAt,
      });

      const responseHeaders = new Headers();
      for (const [k, v] of Object.entries(result.headers ?? {})) {
        const lower = k.toLowerCase();
        if (lower === "content-encoding" || lower === "content-length" || lower === "transfer-encoding") {
          continue;
        }
        responseHeaders.set(k, v);
      }
      // Null-body statuses (204, 205, 304) reject non-null body in Fetch Response constructor.
      const nullBody = status === 204 || status === 205 || status === 304;
      const bytes = nullBody || !result.bodyBase64 ? null : base64ToBytes(result.bodyBase64);
      return new Response(bytes ? new Uint8Array(bytes).buffer : null, {
        status,
        statusText: result.statusText ?? "",
        headers: responseHeaders,
      });
    },
    flushPendingWrites: () => fs.flushPendingWrites(),
    getPaths: () => ({ ...opts.paths }),
    getLocale: () => opts.locale,
    getCountryCode: () => opts.countryCode,
    getVersion: () => opts.version,
    isPackaged: () => opts.isPackaged,
    onInnerTubeSession: (ctx) => {
      void invoke("mobile_innertube_set_context", { ctx }).catch(() => undefined);
    },
    onStreamResolved: (videoId, maxKbps, stream) => {
      void invoke("mobile_stream_cache_put", {
        videoId,
        maxKbps: maxKbps ?? null,
        stream,
      }).catch(() => undefined);
    },
  };

  return runtime;
}

export function installIosRuntime(opts: IosRuntimeInitOptions): PlatformRuntime {
  const rt = createIosRuntime(opts);
  setPlatformRuntime(rt);
  return rt;
}
