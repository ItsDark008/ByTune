/**
 * Lightweight in-memory diagnostics collector for iOS / iPadOS.
 *
 * Captures console warnings/errors, uncaught exceptions, unhandled rejections,
 * and sanitized `mobile_net_fetch` outcomes (method, host+path, status, latency).
 * NEVER stores or exposes secrets, OAuth tokens, cookies, or Authorization headers.
 */
import {
  GOOGLE_IOS_CLIENT_ID,
  GOOGLE_IOS_REVERSED_CLIENT_ID,
  SUPABASE_ANON_KEY,
  SUPABASE_URL,
} from "./config";
import { isAppleMobile, platform } from "./platform";

export type DiagnosticLevel = "info" | "warn" | "error" | "net";

export interface DiagnosticEntry {
  id: number;
  ts: number;
  level: DiagnosticLevel;
  tag: string;
  message: string;
}

export interface DiagnosticConfigStatus {
  platform: string;
  appVersion: string;
  hasSupabase: boolean;
  hasGoogleIosClientId: boolean;
  hasGoogleReversedScheme: boolean;
}

interface RawNetDiagEvent {
  kind: "net";
  method: string;
  url: string;
  status?: number;
  ms: number;
  error?: string;
}

const MAX_ENTRIES = 150;
let nextId = 1;
let installed = false;
const entries: DiagnosticEntry[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  for (const cb of [...listeners]) {
    try {
      cb();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

export function sanitizeDiagnosticText(raw: string): string {
  return raw
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[JWT_REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._\-~+/=]+/gi, "Bearer [REDACTED]")
    .replace(/([?&](?:access_token|refresh_token|id_token|code|token|key|api_key)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/sp_dc=[^;\s]+/gi, "sp_dc=[REDACTED]")
    .replace(/media-user-token=[^;\s]+/gi, "media-user-token=[REDACTED]")
    .slice(0, 600);
}

export function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return rawUrl.split("?")[0].split("#")[0].slice(0, 200);
  }
}

function formatArg(arg: unknown): string {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

export function logDiagnostic(level: DiagnosticLevel, tag: string, message: string): void {
  entries.push({
    id: nextId++,
    ts: Date.now(),
    level,
    tag,
    message: sanitizeDiagnosticText(message),
  });
  if (entries.length > MAX_ENTRIES) {
    entries.splice(0, entries.length - MAX_ENTRIES);
  }
  notify();
}

export function getDiagnosticEntries(): readonly DiagnosticEntry[] {
  return entries;
}

export function clearDiagnosticEntries(): void {
  entries.length = 0;
  notify();
}

export function subscribeDiagnostics(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function getDiagnosticsConfigStatus(): DiagnosticConfigStatus {
  const appVersion =
    (typeof window !== "undefined" ? window.bytune?.versions?.app : undefined) || "1.5.0";
  return {
    platform,
    appVersion,
    hasSupabase: Boolean(SUPABASE_URL && SUPABASE_ANON_KEY),
    hasGoogleIosClientId: Boolean(GOOGLE_IOS_CLIENT_ID),
    hasGoogleReversedScheme: Boolean(GOOGLE_IOS_REVERSED_CLIENT_ID),
  };
}

export function installIosDiagnostics(): void {
  if (installed || !isAppleMobile || typeof window === "undefined") return;
  installed = true;

  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);

  console.warn = (...args: unknown[]) => {
    try {
      logDiagnostic("warn", "console", args.map(formatArg).join(" "));
    } catch {
      /* ignore */
    }
    origWarn(...args);
  };

  console.error = (...args: unknown[]) => {
    try {
      logDiagnostic("error", "console", args.map(formatArg).join(" "));
    } catch {
      /* ignore */
    }
    origError(...args);
  };

  window.addEventListener("error", (ev) => {
    const loc = ev.filename ? ` (${ev.filename.split("/").pop()}:${ev.lineno})` : "";
    logDiagnostic("error", "window", `${ev.message || "Script error"}${loc}`);
  });

  window.addEventListener("unhandledrejection", (ev) => {
    logDiagnostic("error", "promise", formatArg(ev.reason));
  });

  (globalThis as { __BYTUNE_IOS_DIAG_LOG__?: (e: RawNetDiagEvent) => void }).__BYTUNE_IOS_DIAG_LOG__ = (ev) => {
    if (!ev || ev.kind !== "net") return;
    const safeUrl = sanitizeUrlForLog(ev.url);
    const statusText = ev.error ? `ERR ${ev.error}` : String(ev.status ?? "?");
    logDiagnostic(
      ev.error || (typeof ev.status === "number" && ev.status >= 400) ? "error" : "net",
      "net",
      `${ev.method} ${safeUrl} -> ${statusText} (${ev.ms}ms)`
    );
  };

  const cfg = getDiagnosticsConfigStatus();
  logDiagnostic(
    "info",
    "boot",
    `platform=${cfg.platform} v=${cfg.appVersion} supabase=${cfg.hasSupabase} googleId=${cfg.hasGoogleIosClientId} googleScheme=${cfg.hasGoogleReversedScheme}`
  );
}

export interface SelfTestResult {
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * Rooms: is the server reachable with this build's key, is Google sign-in on there, and does its
 * Realtime socket open. Signs nobody in and changes nothing. The server doesn't publish which client
 * IDs it accepts; a refused one shows in the log as "Unacceptable audience" when a room is opened.
 */
export async function checkRooms(url: string, key: string): Promise<SelfTestResult> {
  const name = "Rooms auth/config";
  if (!url || !key) return { name, ok: false, detail: "Supabase URL/key missing in this build" };
  try {
    const res = await fetch(`${url}/auth/v1/settings`, { headers: { apikey: key } });
    const body = (await res.json().catch(() => null)) as { external?: { google?: boolean } } | null;
    const google = body?.external?.google === true;
    const socket = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${url.replace(/^http/, "ws")}/realtime/v1/websocket?apikey=${encodeURIComponent(key)}&vsn=1.0.0`);
      const done = (ok: boolean): void => {
        clearTimeout(timer);
        ws.onopen = ws.onerror = null;
        ws.close();
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), 6000);
      ws.onopen = () => done(true);
      ws.onerror = () => done(false);
    });
    return { name, ok: res.ok && google && socket, detail: `HTTP ${res.status} google=${google} realtime=${socket}` };
  } catch (err) {
    return { name, ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function runIosNetworkSelfTest(): Promise<SelfTestResult[]> {
  const results: SelfTestResult[] = [];
  const cfg = getDiagnosticsConfigStatus();
  results.push({
    name: "Build config",
    ok: cfg.hasGoogleIosClientId && cfg.hasSupabase,
    detail: `supabase=${cfg.hasSupabase} googleId=${cfg.hasGoogleIosClientId} googleScheme=${cfg.hasGoogleReversedScheme}`,
  });
  logDiagnostic("info", "selftest", `Build config: ${results[0].detail}`);

  // 1. Direct external reachability via patched fetch -> mobile_net_fetch
  const t0 = Date.now();
  try {
    const res = await fetch("https://music.youtube.com/robots.txt");
    const ok = res.ok;
    const detail = `HTTP ${res.status} (${Date.now() - t0}ms)`;
    results.push({ name: "mobile_net_fetch", ok, detail });
    logDiagnostic(ok ? "info" : "error", "selftest", `mobile_net_fetch: ${detail}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name: "mobile_net_fetch", ok: false, detail });
    logDiagnostic("error", "selftest", `mobile_net_fetch failed: ${detail}`);
  }

  // 2. InnerTube Search
  const t1 = Date.now();
  try {
    const page = await window.bytune?.searchPage("daft punk", "songs");
    const count = Array.isArray(page?.rows) ? page.rows.length : 0;
    const ok = count > 0;
    const detail = `${count} rows (${Date.now() - t1}ms)`;
    results.push({ name: "InnerTube search", ok, detail });
    logDiagnostic(ok ? "info" : "warn", "selftest", `InnerTube search: ${detail}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name: "InnerTube search", ok: false, detail });
    logDiagnostic("error", "selftest", `InnerTube search failed: ${detail}`);
  }

  // 3. Explore moods
  const t2 = Date.now();
  try {
    const moods = await window.bytune?.getMoods();
    const count = Array.isArray(moods) ? moods.length : 0;
    const ok = count > 0;
    const detail = `${count} moods (${Date.now() - t2}ms)`;
    results.push({ name: "Explore moods", ok, detail });
    logDiagnostic(ok ? "info" : "warn", "selftest", `Explore moods: ${detail}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name: "Explore moods", ok: false, detail });
    logDiagnostic("error", "selftest", `Explore moods failed: ${detail}`);
  }

  // 4. Lyrics lookup (status/provider/timing only; never prints lyric text)
  const t3 = Date.now();
  try {
    const res = await window.bytune?.getLyrics({
      id: "fHI8X4OXluQ",
      title: "Blinding Lights",
      artist: "The Weeknd",
      duration: 200,
    });
    const syncedCount = Array.isArray(res?.synced) ? res.synced.length : 0;
    const hasPlain = Boolean(res?.plain && res.plain.trim());
    const ok = syncedCount > 0 || hasPlain;
    const detail = res
      ? `source=${res.source ?? "unknown"} synced=${syncedCount} plain=${hasPlain} (${Date.now() - t3}ms)`
      : `no lyrics (${Date.now() - t3}ms)`;
    results.push({ name: "Lyrics lookup", ok, detail });
    logDiagnostic(ok ? "info" : "warn", "selftest", `Lyrics lookup: ${detail}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    results.push({ name: "Lyrics lookup", ok: false, detail });
    logDiagnostic("error", "selftest", `Lyrics lookup failed: ${detail}`);
  }

  // 5. Rooms
  const rooms = await checkRooms(SUPABASE_URL, SUPABASE_ANON_KEY);
  results.push(rooms);
  logDiagnostic(rooms.ok ? "info" : "error", "selftest", `${rooms.name}: ${rooms.detail}`);

  return results;
}

export function formatDiagnosticsReport(): string {
  const cfg = getDiagnosticsConfigStatus();
  const lines = [
    `ByTune iOS Diagnostics (${new Date().toISOString()})`,
    `platform=${cfg.platform} version=${cfg.appVersion}`,
    `config: supabase=${cfg.hasSupabase} googleIosClientId=${cfg.hasGoogleIosClientId} googleReversedScheme=${cfg.hasGoogleReversedScheme}`,
    "---",
  ];
  for (const e of entries) {
    const time = new Date(e.ts).toISOString().slice(11, 23);
    lines.push(`[${time}] [${e.level.toUpperCase()}] [${e.tag}] ${e.message}`);
  }
  return lines.join("\n");
}
