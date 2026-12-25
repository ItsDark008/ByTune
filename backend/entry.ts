/**
 * ByTune Sidecar Core — Node.js backend service (Option B1).
 *
 * Speaks NDJSON-RPC over stdin/stdout with the Tauri Rust shell (`sidecar.rs`):
 *   Rust → Sidecar request:  { "id": number, "method": string, "params": unknown[] }
 *   Sidecar → Rust response: { "id": number, "ok": true, "result": unknown } | { "id": number, "ok": false, "error": string }
 *   Sidecar → Rust event:    { "event": string, "payload": unknown }
 *   Sidecar → Rust host RPC: { "hostId": string, "hostMethod": string, "params": unknown[] }
 *   Rust → Sidecar host res: { "hostId": string, "ok": boolean, "result"?: unknown, "error"?: string }
 *
 * All console output is routed to stderr so stdout stays strictly valid NDJSON.
 * Exiting stdin (EOF/close) immediately flushes critical state and exits to
 * prevent orphaned processes on parent crash.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import * as util from "node:util";
import { Agent, setGlobalDispatcher } from "undici";
import { callHost, configureHost, emitEvent, getHostPath, type HostConfig } from "./host";

// Route all console.* logs to stderr before importing services so stdout stays
// clean NDJSON for Rust (skipped when loaded in unit-test harness).
if (process.env.BYTUNE_SIDECAR_TEST !== "1") {
  const writeStderr = (...args: unknown[]): void => {
    try {
      process.stderr.write(util.format(...args) + "\n");
    } catch {
      /* ignore broken stderr */
    }
  };
  console.log = writeStderr;
  console.info = writeStderr;
  console.warn = writeStderr;
  console.error = writeStderr;
  console.debug = writeStderr;

  // YouTube pages can send >16 KB response headers (Node default limit).
  // Cap idle connection retention so undici releases sockets and buffers promptly.
  setGlobalDispatcher(
    new Agent({
      maxHeaderSize: 64 * 1024,
      keepAliveTimeout: 10_000,
      keepAliveMaxTimeout: 30_000,
      connections: 16,
    })
  );

  process.on("uncaughtException", (err) => {
    console.error("[bytune-sidecar] uncaught exception:", err);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("[bytune-sidecar] unhandled rejection:", reason);
  });
}

import * as appleMusic from "./services/apple-music";
import { isPlayableAudio } from "./services/audio-types";
import { backupExport, backupImport } from "./services/backup";
import * as canvas from "./services/canvas";
import { DriveCloud } from "./services/cloud-drive";
import * as transition from "./services/data-transition";
import * as downloaded from "./services/downloaded-files";
import * as downloads from "./services/downloads";
import * as drive from "./services/drive";
import * as google from "./services/google-auth";
import * as locallib from "./services/local-library";
import * as music from "./services/music-service";
import * as persist from "./services/persist";
import { remoteArtBytes } from "./services/remote-art";
import * as rooms from "./services/rooms";
import * as roomsAuth from "./services/rooms-auth";
import * as spotify from "./services/spotify";
import * as stats from "./services/stats";
import * as auth from "./services/supabase";
import * as sync from "./services/sync";
import { DISPLAY_NAME_MAX, displayNameProblem, normalizeDisplayName } from "../src/lib/account-validators";
import { normalizeRoomAvatarUrl } from "../src/lib/avatar";
import { accountsOpen } from "../src/lib/config";
import { roomCodeIn } from "../src/lib/roomSync";
import type { RoomCreateOptions, RoomEphemeralInput, RoomMemberRole, RoomSettingsPatch, Track } from "../src/types";

/* ------------------------------------------------------------------ */
/* NDJSON stdio transport                                             */
/* ------------------------------------------------------------------ */

let hostSeq = 0;
const pendingHostCalls = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

function sendLine(msg: Record<string, unknown>): void {
  try {
    process.stdout.write(JSON.stringify(msg) + "\n");
  } catch (err) {
    console.error("[bytune-sidecar] failed writing stdout:", err);
  }
}

function sendHostRpc(method: string, params: unknown[]): Promise<unknown> {
  const hostId = `h${++hostSeq}`;
  return new Promise((resolve, reject) => {
    pendingHostCalls.set(hostId, { resolve, reject });
    sendLine({ hostId, hostMethod: method, params });
  });
}

function sendHostEvent(event: string, payload?: unknown): void {
  sendLine({ event, payload: payload ?? null });
}

/* ------------------------------------------------------------------ */
/* Approved directories & renderer store allowlist                    */
/* ------------------------------------------------------------------ */

const RENDERER_STORES = new Set([
  "settings",
  "panel-layout",
  "library",
  "player",
  "recent-searches",
  "listening-signals",
  "artist-meta-cache",
  "artist-bundle-cache",
  "artist-about-cache",
  "home-market-cache",
  "lyrics-nudges",
  "recent-items",
  "explore-covers",
  "listen-journal",
  "home-engagement",
]);

function assertRendererStore(name: unknown): asserts name is string {
  if (typeof name !== "string" || !RENDERER_STORES.has(name)) throw new Error("Store not allowed");
}

const approvedDirs = new Set<string>();

function approveDir(dir: string): void {
  const resolved = path.resolve(dir);
  if (approvedDirs.has(resolved)) return;
  approvedDirs.add(resolved);
  const stored = (persist.readData("approved-dirs") as string[] | null) ?? [];
  if (!stored.includes(resolved)) void persist.writeData("approved-dirs", [...stored, resolved]);
}

function isApprovedPath(p: string): boolean {
  const resolved = path.resolve(strArg(p));
  const userData = getHostPath("userData");
  if (resolved === userData || resolved.startsWith(userData + path.sep)) return true;
  for (const dir of approvedDirs) {
    if (resolved === dir || resolved.startsWith(dir + path.sep)) return true;
  }
  return false;
}

function approvedFolderInputs(value: unknown, max: number): string[] {
  if (!Array.isArray(value) || value.length > max) throw new Error("Invalid folder list");
  return value.map((dir) => {
    if (typeof dir !== "string" || !dir.trim() || !isApprovedPath(dir)) throw new Error("Folder not approved");
    return path.resolve(dir);
  });
}

/* ------------------------------------------------------------------ */
/* Google Drive / Supabase / Rooms orchestration (mirrors main.ts)    */
/* ------------------------------------------------------------------ */

let initialized = false;
let dataResetActive = false;
let driveCloud: DriveCloud | null = null;
let exiting = false;

function sessionView(): auth.SessionInfo & { googleSignInNeeded?: boolean } {
  const info = auth.sessionInfo();
  return info.kind === "drive" ? { ...info, googleSignInNeeded: google.needsSignIn() || !google.identity() } : info;
}

function sendAuthChanged(): void {
  emitEvent("auth:changed", sessionView());
}

function cloudFor(userId: string): DriveCloud {
  if (!driveCloud || driveCloud.owner !== userId) {
    driveCloud = new DriveCloud(userId, (name) => {
      void auth.adoptDriveName(name).then((changed) => changed && sendAuthChanged(), () => undefined);
    });
  }
  return driveCloud;
}

function currentDrive(): DriveCloud | null {
  const s = auth.sessionInfo();
  if (s.mode !== "account" || s.kind !== "drive" || !s.userId || google.needsSignIn() || !google.identity()) return null;
  return cloudFor(s.userId);
}

function googleDisplayName(name: string): string | null {
  const clean = normalizeDisplayName([...normalizeDisplayName(name)].slice(0, DISPLAY_NAME_MAX).join(""));
  return clean && !displayNameProblem(clean) ? clean : null;
}

type ServerAccount = { client: NonNullable<ReturnType<typeof auth.getClient>>; userId: string };

function roomAvatarPrivacyOn(): boolean {
  const raw = persist.readData("settings") as { state?: { shareGoogleAvatarInRooms?: unknown } } | null;
  return raw?.state?.shareGoogleAvatarInRooms !== false;
}

function currentGoogleAvatarUrl(): string | null {
  return normalizeRoomAvatarUrl(auth.sessionInfo().avatarUrl ?? google.identity()?.picture ?? null);
}

async function shareProfileWithRooms(
  account: ServerAccount,
  name: string | null | undefined,
  opts?: { showAvatar?: boolean; avatarUrl?: string | null; strict?: boolean }
): Promise<void> {
  const s = auth.sessionInfo();
  const cleanName = normalizeDisplayName(name ?? s.displayName ?? s.username ?? "") || "Listener";
  const showAvatar = opts?.showAvatar ?? roomAvatarPrivacyOn();
  const avatarUrl = showAvatar ? normalizeRoomAvatarUrl(opts?.avatarUrl !== undefined ? opts.avatarUrl : currentGoogleAvatarUrl()) : null;
  const { error } = await account.client
    .from("display_names")
    .upsert({ user_id: account.userId, name: cleanName, avatar_url: avatarUrl, show_avatar: showAvatar });
  if (!error) return;
  // Older server (pre-0008): display_names has only user_id + name.
  if (!opts?.strict && /column .* does not exist|schema cache/i.test(error.message)) {
    if (!name) return;
    const { error: fallbackErr } = await account.client.from("display_names").upsert({ user_id: account.userId, name: cleanName });
    if (fallbackErr) console.warn("[bytune-sidecar] rooms name:", fallbackErr.message);
    return;
  }
  if (opts?.strict) throw new Error(error.message);
  console.warn("[bytune-sidecar] rooms profile:", error.message);
}

async function roomsAccountNow(): Promise<rooms.RoomsAccount> {
  const s = auth.sessionInfo();
  if (s.mode !== "account" || !s.userId) throw new Error("Rooms need an account: sign in first.");
  if (s.kind === "drive") {
    const account = await roomsAuth.roomsAccount(s.userId);
    await shareProfileWithRooms(account, s.displayName);
    return account;
  }
  const c = auth.getClient();
  if (!c) throw new Error("Rooms need an account: sign in first.");
  const account = { client: c, userId: s.userId };
  await shareProfileWithRooms(account, s.displayName ?? s.username);
  return account;
}

async function bringOldGoogleLibrary(): Promise<void> {
  const profile = auth.readProfile();
  if (profile?.mode !== "account" || profile.kind !== "drive" || !profile.userId || !accountsOpen()) return;
  if (await auth.googleAccountHasLibrary(profile.userId.replace(/^google:/, ""))) {
    const server = await roomsAuth.roomsAccount(profile.userId);
    await auth.setOldAccount({ legacyUserId: server.userId });
    const brought = await sync.importLegacyExclusive(server.client, server.userId);
    if (brought.length > 0) await sync.syncNowExclusive();
    await sync.dropLegacyCopy(server.client, server.userId);
  }
  await auth.setOldAccount({ lookForOld: undefined });
}

async function catchUpWithServer(): Promise<void> {
  const profile = auth.readProfile();
  if (profile?.mode !== "account" || profile.kind !== "drive") return;
  if (!accountsOpen()) {
    if (profile.legacyUserId) await auth.dropLegacySession();
    return;
  }
  if (profile.lookForOld) await transition.serializeData(() => bringOldGoogleLibrary());
  const legacyUserId = auth.readProfile()?.legacyUserId;
  if (!legacyUserId) return;
  let legacy = auth.legacyAccount();
  if (legacy?.userId !== legacyUserId) {
    const viaGoogle = profile.userId ? await roomsAuth.currentRoomsAccount(profile.userId) : null;
    legacy = viaGoogle?.userId === legacyUserId ? viaGoogle : null;
  }
  if (!legacy) return;
  const server = legacy;
  await transition.serializeData(async () => {
    const brought = await sync.importLegacyExclusive(server.client, server.userId);
    if (brought.length > 0) await sync.syncNowExclusive();
    await sync.dropLegacyCopy(server.client, server.userId);
  });
}

function useDevGoogle(isPackaged: boolean): void {
  const base = isPackaged ? "" : (process.env.BYTUNE_DEV_GOOGLE ?? "");
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) return;
  const approve = async (url: string): Promise<void> => {
    await new Promise((r) => setTimeout(r, 2500));
    const asked = new URL(url).searchParams;
    const page = new URL("/approve", base);
    for (const key of ["redirect_uri", "state", "code_challenge", "scope"]) page.searchParams.set(key, asked.get(key) ?? "");
    const hop = await fetch(page, { redirect: "manual" });
    const back = hop.headers.get("location");
    if (back) await fetch(back);
  };
  google.configureForTest({
    endpoints: { auth: `${base}/o/oauth2/v2/auth`, token: `${base}/token` },
    clientId: "bytune-dev.apps.googleusercontent.com",
    clientSecret: "dev",
    open: approve,
  });
  drive.configureForTest({ api: `${base}/drive/v3`, upload: `${base}/upload/drive/v3` });
}

async function initSidecar(cfg: Partial<HostConfig>): Promise<{ ready: true }> {
  configureHost(cfg, { callHost: sendHostRpc, emitEvent: sendHostEvent });
  if (initialized) return { ready: true };
  initialized = true;

  persist.migrateLegacyData();
  transition.initializeOwner();
  auth.initInstallMarker();
  useDevGoogle(cfg.isPackaged === true);
  sync.bindClient(auth.getClient);
  sync.bindDriveCloud(currentDrive);
  rooms.bindRoomsAccount(roomsAccountNow);
  roomsAuth.onRoomsAuthSignedOut(() => {
    rooms.forgetAccount();
  });
  sync.bindRestoredNotifier((stores, seq) => {
    if (stores.includes("library")) downloaded.noteLibrary(null);
    emitEvent("sync:restored", { stores, seq });
  });
  rooms.onRoomChange((view) => {
    emitEvent("room:state", view);
  });
  rooms.onRoomEphemeral((evt) => {
    emitEvent("room:ephemeral", evt);
  });
  downloads.addDownloadListener((e) => {
    if (e.type === "done" && e.path) downloaded.noteDownloaded(e.id, e.path);
    emitEvent("download:event", e);
  });
  stats.onStoreWrite(() => sync.noteLocalWrite(stats.HISTORY_STORE));
  stats.initStats();

  // Seed approved dirs from defaults, local library, and persisted approvals.
  try {
    approveDir(await downloads.defaultDownloadDir());
  } catch {
    /* ignore */
  }
  try {
    approveDir(downloads.exportDownloadDir());
  } catch {
    /* ignore */
  }
  const lib = locallib.readLocalLibrary();
  for (const f of lib.folders) approveDir(f.path);
  for (const d of (persist.readData("approved-dirs") as string[] | null) ?? []) {
    if (typeof d === "string") approvedDirs.add(path.resolve(d));
  }

  const bootAuth = auth.initAuth().then(() => {
    if (auth.sessionInfo().mode === "account") void sync.syncNow().catch(() => undefined);
    void auth.syncDisplayName().then((changed) => {
      if (changed) emitEvent("auth:changed", auth.sessionInfo());
    });
    const rec = rooms.recover().catch(() => undefined);
    void catchUpWithServer().catch((err) => console.warn("[bytune-sidecar] legacy catchup:", err instanceof Error ? err.message : err));
    setTimeout(() => void locallib.upgradeArtCache().catch(() => undefined), 8000).unref();
    return rec;
  });
  rooms.registerBootRecovery(bootAuth);

  return { ready: true };
}

function flushSyncForExit(): void {
  if (exiting) return;
  exiting = true;
  try {
    stats.flushSync();
  } catch {
    /* best effort */
  }
  try {
    downloads.abandonDownloads();
  } catch {
    /* best effort */
  }
  try {
    sync.flushMetaSync();
  } catch {
    /* best effort */
  }
}

/* ------------------------------------------------------------------ */
/* Smoke check (verifies SEA bundling of youtubei.js + jsdom + bgutils)*/
/* ------------------------------------------------------------------ */

async function runSmokeCheck(): Promise<Record<string, unknown>> {
  const { Innertube } = await import("youtubei.js");
  const { JSDOM } = await import("jsdom");
  const { BotGuardClient } = await import("bgutils-js/botguard");
  const { WebPoMinter } = await import("bgutils-js/webpo");
  const mm = await import("music-metadata");

  const dom = new JSDOM("<!doctype html><html><body><div id='probe'>ok</div></body></html>", {
    url: "https://www.youtube.com/",
  });
  const el = dom.window.document.getElementById("probe");
  // Exercises computed-style.js (inlined default-stylesheet.css in SEA!).
  const display = el ? dom.window.getComputedStyle(el).display : "";

  return {
    ok: true,
    node: process.version,
    innertube: typeof Innertube === "function",
    jsdomOrigin: dom.window.origin,
    jsdomComputedDisplay: display,
    botguard: typeof BotGuardClient?.create === "function",
    webPoMinter: typeof WebPoMinter?.create === "function",
    musicMetadata: typeof mm.parseFile === "function",
  };
}

/* ------------------------------------------------------------------ */
/* RPC dispatch table                                                 */
/* ------------------------------------------------------------------ */

const textArg = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const strArg = (value: unknown): string => (typeof value === "string" ? value : "");
const uuidArg = (v: unknown): string => {
  if (typeof v !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) {
    throw new Error("Not a member");
  }
  return v;
};

const signInFlow = (authenticate: () => Promise<auth.SessionInfo>) =>
  transition.serializeData(async () => {
    await persist.drainWrites();
    await rooms.leaveRoom().catch(() => undefined);
    const previous = transition.currentOwner();
    const info = await authenticate();
    const migrateGuest = previous === "guest" && info.isNewAccount === true;
    await transition.changeOwner(info.userId ?? "guest", migrateGuest);
    downloaded.noteLibrary(null);
    rooms.forgetAccount();
    if (previous !== info.userId) {
      sync.resetSyncState(info.userId ?? undefined);
      stats.reloadStore();
    }
    if (migrateGuest && info.userId) {
      await spotify.moveGuestSpotify(info.userId);
      await appleMusic.moveAppleMusic("guest", info.userId);
    }
    await auth.syncDisplayName();
    await sync.syncNowExclusive().catch((err) => {
      console.error("[bytune-sidecar] login sync failed:", err instanceof Error ? err.message : err);
      sync.noteSyncFailure(err);
    });
    void callHost("host:reloadMain").catch(() => undefined);
    return info;
  });

const moodArgs = (browseId: unknown, params: unknown): [string, string] => {
  if (browseId !== "FEmusic_moods_and_genres_category" || typeof params !== "string" || !/^[A-Za-z0-9_%=-]{1,300}$/.test(params)) {
    throw new Error("Not a mood page");
  }
  return [browseId, params];
};

export async function dispatch(method: string, params: unknown[]): Promise<unknown> {
  switch (method) {
    case "init":
      return initSidecar((params[0] as Partial<HostConfig>) ?? {});
    case "ping":
      return { pong: true, node: process.version };
    case "smoke:check":
      return runSmokeCheck();
    case "app:shutdown": {
      flushSyncForExit();
      void rooms.leaveRoom().catch(() => undefined);
      void sync.flushPending();
      await transition.drainData().catch(() => undefined);
      await persist.drainWrites().catch(() => undefined);
      return { ok: true };
    }

    // Stream proxy helpers (called by Rust stream_proxy.rs)
    case "stream:resolve": {
      const [id, refresh, maxKbps, mp4Only] = params;
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(id)) throw new Error("Invalid track id");
      return music.resolveStream(
        id,
        refresh === true,
        typeof maxKbps === "number" && maxKbps > 0 ? Math.floor(maxKbps) : undefined,
        mp4Only === true
      );
    }
    case "stream:retry": {
      const id = strArg(params[0]);
      if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new Error("Invalid track id");
      music.retryStream(id);
      return true;
    }
    case "stream:lookupLocal": {
      const id = strArg(params[0]);
      return locallib.localStreamPath(id);
    }
    case "stream:lookupDownloaded": {
      const id = strArg(params[0]);
      const file = downloaded.downloadedFilePath(id);
      return file && isApprovedPath(file) && isPlayableAudio(file) ? file : null;
    }
    case "stream:artFile": {
      const name = strArg(params[0]);
      const art = locallib.readArtFile(name);
      return art ? { dataBase64: art.data.toString("base64"), mime: art.mime } : null;
    }

    // Music catalogue & search
    case "music:search":
      return music.searchAll(strArg(params[0]), params[1] === true);
    case "music:searchPage":
      return music.searchPage(strArg(params[0]), params[1] as music.SearchFilter);
    case "music:searchMore":
      return music.searchMore(strArg(params[0]), params[1] as music.SearchFilter);
    case "music:suggestions":
      return typeof params[0] === "string" && params[0].length <= 200 ? music.getSuggestions(params[0]) : { items: [] };
    case "music:album":
      return music.getAlbum(strArg(params[0]));
    case "music:artist":
      return music.getArtistPage(strArg(params[0]), params[1] === true);
    case "music:playlist":
      return music.getPlaylist(strArg(params[0]));
    case "music:playlistPage":
      return music.getPlaylistPage(strArg(params[0]));
    case "music:home":
      return music.getHome();
    case "music:radio": {
      const videoId = typeof params[0] === "string" ? params[0] : "";
      if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw new Error("No radio for this track");
      const token = typeof params[1] === "string" && params[1].length > 0 && params[1].length <= 4096 ? params[1] : undefined;
      return music.getRadio(videoId, token);
    }
    case "music:charts":
      return music.getCharts();
    case "music:moods":
      return music.getMoods();
    case "music:moodCovers":
      return music.getMoodCovers(...moodArgs(params[0], params[1]));
    case "music:moodPage":
      return music.getMoodPage(...moodArgs(params[0], params[1]));
    case "market:current":
      return music.currentMarket();
    case "music:lyrics":
      return music.getLyrics(params[0] as music.LyricsMeta);
    case "music:podcast": {
      if (typeof params[0] !== "string" || !/^MPSP[A-Za-z0-9_-]{8,80}$/.test(params[0])) throw new Error("Not a podcast");
      return music.getPodcast(params[0]);
    }
    case "music:podcasts":
      return music.getPodcasts();
    case "music:enrich":
      return music.enrichDurations(Array.isArray(params[0]) ? (params[0] as string[]) : []);
    case "local:gainDb":
      return typeof params[0] === "string" && params[0].startsWith("local:") && params[0].length <= 200
        ? music.localGainDb(params[0])
        : null;

    // Local library & artwork
    case "library:get":
      return locallib.readLocalLibrary();
    case "library:scan":
      return locallib.scanLibrary(params[0] !== false);
    case "library:setFolders":
      return locallib.setLibraryFolders(approvedFolderInputs(params[0], 8));
    case "library:addFolders": {
      const clean = approvedFolderInputs(Array.isArray(params[0]) ? params[0].slice(0, 8) : [], 8);
      const res = await locallib.addLibraryFolders(clean);
      for (const f of res.added) approveDir(f.path);
      return res;
    }
    case "library:renameFolder":
      return locallib.renameLibraryFolder(strArg(params[0]), params[1]);
    case "library:removeFolder":
      return locallib.removeLibraryFolder(strArg(params[0]));
    case "library:folderStatuses":
      return locallib.folderStatuses();
    case "library:opened":
      return locallib.openedFiles();
    case "library:forgetOpened":
      return typeof params[0] === "string" && params[0].startsWith("local:")
        ? locallib.forgetOpenedFile(params[0])
        : locallib.openedFiles();
    case "files:open": {
      const batch = Array.isArray(params[0]) ? (params[0] as string[]) : [];
      return locallib.openFiles(batch);
    }
    case "library:artbytes": {
      const art = locallib.readLocalArtThumb(strArg(params[0]));
      return art ? art.data.toString("base64") : null;
    }
    case "art:remoteBytes": {
      const bytes = await remoteArtBytes(typeof params[0] === "string" ? params[0] : "");
      return bytes ? Buffer.from(bytes).toString("base64") : null;
    }

    // Canvas & artist artwork
    case "canvas:get": {
      const q = (params[0] as { title?: string; artist?: string; album?: string }) ?? {};
      return canvas.canvasFor(strArg(q.title), strArg(q.artist), q.album ? strArg(q.album) : undefined);
    }
    case "canvas:artistArtwork":
      return typeof params[0] === "string" && params[0].trim() && params[0].length <= 200 && params[0] !== "Unknown artist"
        ? canvas.artistArtworkFor(params[0].trim(), params[1] === true)
        : null;

    // Listening telemetry & stats
    case "playback:event": {
      const ev = (params[0] as { type: string; track?: Track; positionSec?: number; playedSec?: number; deltaMs?: number }) ?? {};
      if (dataResetActive) return null;
      if (ev.type === "start" && ev.track?.id) stats.noteTrackStart(ev.track.id);
      if ((ev.type === "progress" || ev.type === "stop" || ev.type === "pause") && ev.track && !ev.track.episode && (ev.deltaMs ?? 0) > 0) {
        stats.recordListening(ev.track, ev.deltaMs as number);
      }
      return null;
    }
    case "stats:summary": {
      const p = (["month", "lastMonth", "year", "all"] as const).find((x) => x === params[0]) ?? "month";
      return stats.summary(p);
    }

    // Persistence & reset
    case "data:scope":
      return transition.serializeData(async () => transition.documentScope());
    case "data:read": {
      const [name, scope] = params;
      assertRendererStore(name);
      return transition.serializeData(async () => {
        const value = transition.readForDocument(name, strArg(scope));
        if (transition.isCurrentDocument(strArg(scope))) sync.noteRead(name);
        return value;
      });
    }
    case "data:write": {
      const [name, data, scope] = params;
      assertRendererStore(name);
      return transition.serializeData(async () => {
        const scopeStr = strArg(scope);
        const settled = transition.isCurrentDocument(scopeStr) ? sync.settleWrite(name, data) : data;
        if (await transition.writeForDocument(name, settled, scopeStr)) {
          sync.noteLocalWrite(strArg(name));
          if (name === "library") downloaded.noteLibrary(settled);
        }
      });
    }
    case "persist:readInternal": {
      const name = strArg(params[0]);
      return persist.readData(name);
    }
    case "persist:writeInternalSync": {
      const name = strArg(params[0]);
      persist.writeDataSync(name, params[1]);
      return true;
    }
    case "app:resetData":
      return transition.serializeData(async () => {
        dataResetActive = true;
        try {
          await rooms.leaveRoom().catch(() => undefined);
          transition.invalidateResetDocuments();
          sync.resetSyncState();
          await roomsAuth.signOut();
          await google.signOut();
          driveCloud = null;
          rooms.forgetAccount();
          await auth.signOut();
          stats.resetStats();
          await Promise.all([downloads.resetDownloads(), locallib.resetLocalLibrary(), spotify.forgetSpotify(), appleMusic.forgetAppleMusic()]);
          await persist.resetAppData();
          downloaded.noteLibrary(null);
          approvedDirs.clear();
          try {
            approveDir(await downloads.defaultDownloadDir());
          } catch {
            /* ignore */
          }
        } finally {
          dataResetActive = false;
        }
      });

    // Approved directories & downloads
    case "app:defaultDownloadDir":
      return downloads.defaultDownloadDir();
    case "app:approveDir":
      if (typeof params[0] === "string" && params[0].trim()) approveDir(params[0]);
      return true;
    case "app:isApprovedPath":
      return typeof params[0] === "string" && isApprovedPath(params[0]);
    case "download:start": {
      const [track, dir, quality, exportCompat] = params as [Track, string | undefined, string | undefined, boolean | undefined];
      if (!track || typeof track !== "object" || typeof track.id !== "string" || !track.id.trim()) {
        throw new Error("Invalid track");
      }
      if (dir !== undefined && (typeof dir !== "string" || (dir && !isApprovedPath(dir)))) throw new Error("Download folder not approved");
      if (exportCompat === true) approveDir(downloads.exportDownloadDir());
      const caps: Record<string, number | undefined> = { standard: 128, high: 192, lossless: undefined };
      return downloads.enqueueDownload(track, dir, quality ? caps[quality] : undefined, exportCompat === true);
    }
    case "download:cancel":
      return downloads.cancelDownload(strArg(params[0]));
    case "download:queue":
      return downloads.queueSnapshot();

    // Backup export / import
    case "backup:export":
      return backupExport(null);
    case "backup:import":
      return backupImport(null);

    // Spotify & Apple Music
    case "spotify:status":
      return spotify.spotifyStatus();
    case "spotify:adoptCookie":
      return spotify.adoptSpotifyCookie(strArg(params[0]));
    case "spotify:disconnect":
      await spotify.disconnectSpotify();
      return spotify.spotifyStatus();
    case "spotify:playlists":
      return spotify.spotifyPlaylists();
    case "spotify:playlist": {
      const id = params[0];
      if (typeof id !== "string" || (id !== spotify.LIKED_ID && !/^[A-Za-z0-9]{22}$/.test(id))) {
        throw new Error("Not a Spotify playlist");
      }
      return spotify.spotifyPlaylist(id);
    }
    case "spotify:publicPlaylist": {
      const link = params[0];
      if (typeof link !== "string" || link.length > 500) throw new Error("That isn't a link to a Spotify playlist.");
      return spotify.publicPlaylist(link);
    }
    case "apple:publicPlaylist": {
      const link = params[0];
      if (typeof link !== "string" || link.length > 500) throw new Error("That isn't a link to an Apple Music playlist.");
      return appleMusic.publicPlaylist(link);
    }
    case "apple:status":
      return appleMusic.appleStatus();
    case "apple:adoptToken":
      return appleMusic.adoptAppleToken(strArg(params[0]));
    case "apple:disconnect":
      await appleMusic.disconnectAppleMusic();
      return appleMusic.appleStatus();
    case "apple:playlists":
      return appleMusic.applePlaylists();
    case "apple:playlist": {
      const id = params[0];
      if (typeof id !== "string" || !/^p\.[A-Za-z0-9]{1,64}$/.test(id)) throw new Error("Not an Apple Music playlist");
      return appleMusic.applePlaylist(id);
    }
    case "match:song": {
      const s = params[0] as Record<string, unknown> | null;
      const prefer = params[1];
      const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
      if (!s || typeof s !== "object" || !text(s.title, 300) || !s.title.trim() || !text(s.artist, 300)) {
        throw new Error("Not a song");
      }
      const duration = typeof s.duration === "number" && Number.isFinite(s.duration) && s.duration > 0 && s.duration < 86_400 ? Math.round(s.duration) : 0;
      const force = params[2] === true;
      return spotify.matchSong(
        {
          title: s.title,
          artist: s.artist,
          duration,
          ...(text(s.album, 300) ? { album: s.album } : {}),
          ...(typeof s.spotifyId === "string" && /^[A-Za-z0-9]{22}$/.test(s.spotifyId) ? { spotifyId: s.spotifyId } : {}),
        },
        typeof prefer === "string" ? prefer : "",
        force
      );
    }

    // Rooms
    case "room:current":
      return rooms.roomView();
    case "room:create": {
      const raw = params[0];
      if (raw === undefined || raw === null) return rooms.createRoom();
      if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid room options.");
      const o = raw as Record<string, unknown>;
      const opts: RoomCreateOptions = {};
      if (o.title !== undefined) {
        if (o.title !== null && (typeof o.title !== "string" || o.title.length > 60)) throw new Error("Invalid room name.");
        opts.title = o.title;
      }
      if (o.mood !== undefined) {
        if (o.mood !== null && (typeof o.mood !== "string" || o.mood.length > 100)) throw new Error("Invalid room description.");
        opts.mood = o.mood;
      }
      if (o.defaultPerms !== undefined) {
        if (typeof o.defaultPerms !== "number" || !Number.isInteger(o.defaultPerms) || o.defaultPerms < 0 || o.defaultPerms > 15) {
          throw new Error("Invalid room permissions.");
        }
        opts.defaultPerms = o.defaultPerms;
      }
      if (o.maxMembers !== undefined) {
        if (typeof o.maxMembers !== "number" || !Number.isInteger(o.maxMembers) || o.maxMembers < 2 || o.maxMembers > 50) {
          throw new Error("Room limit must be between 2 and 50.");
        }
        opts.maxMembers = o.maxMembers;
      }
      return rooms.createRoom(opts);
    }
    case "room:join": {
      const code = params[0];
      const c = typeof code === "string" && code.length <= 100 ? roomCodeIn(code) : null;
      if (!c) throw new Error("That isn't a room code.");
      return rooms.joinRoom(c);
    }
    case "room:leave":
      return rooms.leaveRoom();
    case "room:update": {
      const c = params[0] as Record<string, unknown> | null;
      const ok =
        !!c &&
        typeof c === "object" &&
        typeof c.baseSeq === "number" &&
        Number.isSafeInteger(c.baseSeq) &&
        c.baseSeq >= 0 &&
        (c.track === null || (typeof c.track === "object" && !Array.isArray(c.track))) &&
        typeof c.positionMs === "number" &&
        Number.isFinite(c.positionMs) &&
        c.positionMs >= 0 &&
        c.positionMs <= 86_400_000 &&
        typeof c.playing === "boolean" &&
        typeof c.lead === "boolean" &&
        Array.isArray(c.queue) &&
        c.queue.length <= 200 &&
        typeof c.note === "string" &&
        c.note.length <= 200;
      if (!ok) throw new Error("Not a room change");
      return rooms.updateRoom(c as unknown as Parameters<typeof rooms.updateRoom>[0]);
    }
    case "room:hostOnly": {
      if (typeof params[0] !== "boolean") throw new Error("Not a setting");
      return rooms.setHostOnly(params[0]);
    }
    case "room:updateSettings": {
      const raw = params[0];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid room settings.");
      const o = raw as Record<string, unknown>;
      const patch: RoomSettingsPatch = {};
      if (o.title !== undefined) {
        if (o.title !== null && (typeof o.title !== "string" || o.title.length > 60)) throw new Error("Invalid room name.");
        patch.title = o.title;
      }
      if (o.mood !== undefined) {
        if (o.mood !== null && (typeof o.mood !== "string" || o.mood.length > 100)) throw new Error("Invalid room description.");
        patch.mood = o.mood;
      }
      if (o.defaultPerms !== undefined) {
        if (typeof o.defaultPerms !== "number" || !Number.isInteger(o.defaultPerms) || o.defaultPerms < 0 || o.defaultPerms > 15) {
          throw new Error("Invalid room permissions.");
        }
        patch.defaultPerms = o.defaultPerms;
      }
      if (o.maxMembers !== undefined) {
        if (typeof o.maxMembers !== "number" || !Number.isInteger(o.maxMembers) || o.maxMembers < 2 || o.maxMembers > 50) {
          throw new Error("Room limit must be between 2 and 50.");
        }
        patch.maxMembers = o.maxMembers;
      }
      if (o.locked !== undefined) {
        if (typeof o.locked !== "boolean") throw new Error("Invalid lock setting.");
        patch.locked = o.locked;
      }
      if (o.themeMode !== undefined) {
        if (o.themeMode !== "artwork" && o.themeMode !== "custom") throw new Error("Invalid theme mode.");
        patch.themeMode = o.themeMode;
      }
      if (o.accentColor !== undefined) {
        if (o.accentColor !== null && (typeof o.accentColor !== "string" || !/^#[0-9A-Fa-f]{6}$/.test(o.accentColor))) {
          throw new Error("Invalid accent color.");
        }
        patch.accentColor = o.accentColor;
      }
      if (o.voteSkipEnabled !== undefined) {
        if (typeof o.voteSkipEnabled !== "boolean") throw new Error("Invalid vote-skip setting.");
        patch.voteSkipEnabled = o.voteSkipEnabled;
      }
      return rooms.updateRoomSettings(patch);
    }
    case "room:setMemberPerms": {
      const userId = uuidArg(params[0]);
      const role = params[1];
      if (role !== "member" && role !== "dj" && role !== "listener") throw new Error("Invalid role.");
      const override = params[2];
      if (override !== undefined && override !== null && (typeof override !== "number" || !Number.isInteger(override) || override < 0 || override > 15)) {
        throw new Error("Invalid member permissions.");
      }
      return rooms.setMemberPerms(userId, role as RoomMemberRole, (override ?? null) as number | null);
    }
    case "room:voteSkip":
      return rooms.voteSkip();
    case "room:broadcastEphemeral": {
      const raw = params[0];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid room message.");
      const o = raw as Record<string, unknown>;
      let input: RoomEphemeralInput;
      if (o.kind === "chat") {
        if (typeof o.text !== "string" || o.text.length > 200) throw new Error("Invalid message.");
        input = { kind: "chat", text: o.text };
      } else if (o.kind === "control_request") {
        input = { kind: "control_request" };
      } else {
        throw new Error("Invalid room message kind.");
      }
      return rooms.broadcastEphemeral(input);
    }
    case "room:makeHost":
      return rooms.makeHost(uuidArg(params[0]));
    case "room:remove":
      return rooms.removeMember(uuidArg(params[0]));
    case "room:stash": {
      const s = params[0] as { queue?: unknown } | null;
      if (!s || typeof s !== "object" || !Array.isArray(s.queue) || s.queue.length > 5000 || JSON.stringify(s).length > 5_000_000) {
        throw new Error("Not a queue");
      }
      return rooms.stash(s);
    }
    case "room:unstash":
      return rooms.unstash();
    case "room:resync":
      return rooms.resync();

    // Auth & Sync
    case "auth:getSession":
      return sessionView();
    case "auth:oauthCallback":
      await auth.handleOAuthCallback(strArg(params[0]));
      return true;
    case "auth:signUp":
      return signInFlow(() => auth.signUp(strArg(params[0]), strArg(params[1]), textArg(params[2]) ?? ""));
    case "auth:signIn":
      return signInFlow(() => auth.signIn(strArg(params[0]), strArg(params[1])));
    case "auth:signInGoogle":
      return signInFlow(async () => {
        const info = await auth.signInGoogle();
        if (info.isNewAccount) {
          await auth.signOut();
          throw new Error("No ByTune account uses that Google account. Go back and choose Continue with Google.");
        }
        return info;
      });
    case "auth:signInDrive":
      return transition.serializeData(async () => {
        await persist.drainWrites();
        await rooms.leaveRoom().catch(() => undefined);
        const previous = transition.currentOwner();
        const { identity } = await google.signIn();
        const userId = `google:${identity.sub}`;
        const cloud = cloudFor(userId);
        const inDrive = await cloud.hasData();
        const migrateGuest = previous === "guest" && !inDrive;
        const name =
          (inDrive ? await cloud.name().catch(() => null) : null) ??
          (migrateGuest ? auth.carriedGuestName() : null) ??
          googleDisplayName(identity.name);
        await auth.setDriveProfile({ userId, email: identity.email, displayName: name ?? undefined, avatarUrl: identity.picture });
        await transition.changeOwner(userId, migrateGuest);
        downloaded.noteLibrary(null);
        rooms.forgetAccount();
        if (previous !== userId) {
          sync.resetSyncState(userId);
          stats.reloadStore();
        }
        if (migrateGuest) {
          await spotify.moveGuestSpotify(userId);
          await appleMusic.moveAppleMusic("guest", userId);
        }
        await sync.syncNowExclusive().catch((err) => {
          console.error("[bytune-sidecar] first Drive sync failed:", err instanceof Error ? err.message : err);
          sync.noteSyncFailure(err);
        });
        if (name && !inDrive) await cloud.setName(name).catch(() => undefined);
        if (accountsOpen()) {
          await auth.setOldAccount({ lookForOld: true });
          await bringOldGoogleLibrary().catch((err) => console.warn("[bytune-sidecar] old library:", err instanceof Error ? err.message : err));
        }
        void callHost("host:reloadMain").catch(() => undefined);
        return sessionView();
      });
    case "auth:moveToDrive":
      return transition.serializeData(async () => {
        const before = auth.sessionInfo();
        if (before.mode !== "account" || before.kind !== "supabase") throw new Error("There's no ByTune account to move.");
        await persist.drainWrites();
        await rooms.leaveRoom().catch(() => undefined);
        await sync.syncNowExclusive().catch((err) => console.warn("[bytune-sidecar] last sync before move:", err instanceof Error ? err.message : err));
        const server = auth.legacyAccount();
        const hint = auth.legacyEmail();
        const { identity } = await google.signIn(hint ? { loginHint: hint } : {});
        const userId = `google:${identity.sub}`;
        const cloud = cloudFor(userId);
        const remoteName = await cloud.name().catch(() => null);
        const name = before.displayName ?? remoteName ?? googleDisplayName(identity.name);
        const previousOwner = transition.currentOwner();
        await auth.setDriveProfile({ userId, email: identity.email, displayName: name ?? undefined, avatarUrl: identity.picture, legacyUserId: server?.userId });
        await transition.adoptOwner(userId);
        downloaded.noteLibrary(null);
        rooms.forgetAccount();
        await spotify.moveSpotify(previousOwner, userId);
        await appleMusic.moveAppleMusic(previousOwner, userId);
        sync.resetSyncState(userId);
        stats.reloadStore();
        let upInDrive = false;
        await sync.syncNowExclusive().then(
          () => (upInDrive = true),
          (err) => {
            console.error("[bytune-sidecar] first Drive sync failed:", err instanceof Error ? err.message : err);
            sync.noteSyncFailure(err);
          }
        );
        if (name && name !== remoteName) await cloud.setName(name).catch(() => undefined);
        if (upInDrive && server) {
          await sync
            .importLegacyExclusive(server.client, server.userId)
            .then(async (brought) => {
              if (brought.length > 0) await sync.syncNowExclusive();
              await sync.dropLegacyCopy(server.client, server.userId);
            })
            .catch((err) => console.warn("[bytune-sidecar] server copy kept:", err instanceof Error ? err.message : err));
        }
        void callHost("host:reloadMain").catch(() => undefined);
        return sessionView();
      });
    case "auth:cancelGoogle":
      google.cancelSignIn();
      return null;
    case "auth:continueGuest":
      return transition.serializeData(async () => {
        const name = normalizeDisplayName(textArg(params[0]) ?? "");
        const problem = name ? displayNameProblem(name) : null;
        if (problem) throw new Error(problem);
        await transition.changeOwner("guest", false);
        downloaded.noteLibrary(null);
        sync.resetSyncState();
        stats.reloadStore();
        const info = await auth.continueAsGuest(name || undefined);
        void callHost("host:reloadMain").catch(() => undefined);
        return info;
      });
    case "auth:clearGuestProfile":
      return auth.clearGuestProfile();
    case "auth:usernameAvailable": {
      const username = strArg(params[0]);
      const problem = auth.validateUsername(username);
      if (problem) return { available: false, reason: problem };
      try {
        return { available: await auth.usernameAvailableToUser(username, auth.sessionInfo().userId) };
      } catch (err) {
        return { available: null, reason: err instanceof Error ? err.message : "Network error" };
      }
    }
    case "auth:setUsername":
      return auth.setUsername(strArg(params[0]), textArg(params[1]));
    case "auth:skipUsername":
      return auth.skipUsernameClaim(textArg(params[0]));
    case "auth:setDisplayName": {
      const info = await auth.setDisplayName(textArg(params[0]) ?? "");
      if (info.kind === "drive" && info.userId && info.displayName) {
        await currentDrive()?.setName(info.displayName).catch(() => undefined);
        const room = await roomsAuth.currentRoomsAccount(info.userId).catch(() => null);
        if (room) await shareProfileWithRooms(room, info.displayName);
      }
      return sessionView();
    }
    case "auth:setRoomAvatarPrivacy": {
      if (typeof params[0] !== "boolean") throw new Error("Invalid avatar privacy setting.");
      const show = params[0];
      const s = auth.sessionInfo();
      if (s.mode !== "account" || !s.userId) return sessionView();
      if (s.kind === "drive") {
        const existing = await roomsAuth.currentRoomsAccount(s.userId).catch(() => null);
        const account = existing ?? (rooms.roomView().state ? await roomsAuth.roomsAccount(s.userId) : null);
        if (account) await shareProfileWithRooms(account, s.displayName, { showAvatar: show, strict: true });
      } else {
        const c = auth.getClient();
        if (c) await shareProfileWithRooms({ client: c, userId: s.userId }, s.displayName ?? s.username, { showAvatar: show, strict: true });
      }
      return sessionView();
    }
    case "auth:signOut":
      return transition.serializeData(async () => {
        await persist.drainWrites();
        await sync.syncNowExclusive().catch((err) => {
          console.error("[bytune-sidecar] logout backup failed:", err instanceof Error ? err.message : err);
          sync.noteSyncFailure(err);
        });
        await rooms.leaveRoom().catch(() => undefined);
        if (auth.readProfile()?.kind === "drive") {
          await roomsAuth.signOut();
          await google.signOut();
          driveCloud = null;
        }
        rooms.forgetAccount();
        const info = await auth.signOut();
        await transition.changeOwner("guest", false);
        downloaded.noteLibrary(null);
        sync.resetSyncState();
        stats.reloadStore();
        void callHost("host:reloadMain").catch(() => undefined);
        return info;
      });
    case "sync:status":
      return sync.syncStatus();
    case "sync:now":
      return sync.syncNow();
    case "sync:backupNow":
      return sync.backupNow();
    case "sync:restoreNow":
      return sync.restoreNow();
    case "sync:checkSoon":
      sync.checkSoon();
      return true;

    default:
      throw new Error(`Unknown sidecar method: ${method}`);
  }
}

/* ------------------------------------------------------------------ */
/* Main stdin loop + automatic exit on stdin EOF/close                */
/* ------------------------------------------------------------------ */

if (process.env.BYTUNE_SIDECAR_TEST !== "1") {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      console.warn("[bytune-sidecar] invalid JSON line ignored");
      return;
    }

    // Reverse-RPC answer from Rust
    if (typeof msg.hostId === "string" && pendingHostCalls.has(msg.hostId)) {
      const pending = pendingHostCalls.get(msg.hostId)!;
      pendingHostCalls.delete(msg.hostId);
      if (msg.ok) pending.resolve(msg.result);
      else pending.reject(new Error(typeof msg.error === "string" ? msg.error : "Host RPC failed"));
      return;
    }

    // Normal RPC request from Rust
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : "";
    const params = Array.isArray(msg.params) ? msg.params : [];
    if (id === undefined || !method) return;

    void dispatch(method, params)
      .then((result) => {
        sendLine({ id, ok: true, result: result === undefined ? null : result });
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        sendLine({ id, ok: false, error: message });
      });
  });

  // Automatic exit on stdin EOF / close — prevents orphaned sidecars on parent crash.
  const exitOnParentGone = (): void => {
    flushSyncForExit();
    process.exit(0);
  };
  rl.once("close", exitOnParentGone);
  process.stdin.once("end", exitOnParentGone);
  process.stdin.once("close", exitOnParentGone);
  process.on("SIGTERM", exitOnParentGone);
  process.on("SIGINT", exitOnParentGone);

  // Signal ready to accept NDJSON requests.
  sendLine({ event: "sidecar:booted", payload: { pid: process.pid, node: process.version } });
}
