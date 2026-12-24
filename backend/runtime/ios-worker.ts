/**
 * Dedicated iOS / iPadOS Backend Web Worker (`backend/runtime/ios-worker.ts`).
 *
 * Replaces the desktop Node 24 SEA sidecar on mobile: runs the exact same
 * `backend/services/*` business logic in-process inside a Web Worker, with
 * `PlatformRuntimeIos` bridging HTTP, atomic storage, crypto, tagging, and
 * `MobileQueueCache` to Rust `src-tauri/src/mobile_bridge.rs`.
 *
 * MUST contain ZERO `node:*` imports and ZERO Node-only packages (`jsdom`, `undici`, `music-metadata`).
 */
import { configureHost } from "../host";
import { bytesToBase64, pathJoin } from "./iso";
import { installIosRuntime, type MobileInvokeFn } from "./ios-runtime";
import { getPlatformRuntime, type RuntimePaths } from "./types";

/* ------------------------------------------------------------------ */
/* Worker <-> Main message protocol                                   */
/* ------------------------------------------------------------------ */

type MainToWorker =
  | { kind: "rpc"; id: number; method: string; params: unknown[] }
  | { kind: "invoke-res"; callId: number; ok: true; result: unknown }
  | { kind: "invoke-res"; callId: number; ok: false; error: string }
  | { kind: "host-event"; event: string; payload: unknown };

let invokeSeq = 0;
const pendingInvokes = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

const post = (msg: Record<string, unknown>): void => {
  self.postMessage(msg);
};

const invokeRust: MobileInvokeFn = <T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
  const callId = ++invokeSeq;
  return new Promise<T>((resolve, reject) => {
    pendingInvokes.set(callId, {
      resolve: (v) => resolve(v as T),
      reject,
    });
    post({ kind: "invoke", callId, cmd, args: args ?? {} });
  });
};

const emitEvent = (event: string, payload?: unknown): void => {
  post({ kind: "event", event, payload: payload ?? null });
};

/* ------------------------------------------------------------------ */
/* Lazy boot (services imported AFTER PlatformRuntimeIos is installed)*/
/* ------------------------------------------------------------------ */

interface BootedServices {
  music: typeof import("../services/music-service");
  persist: typeof import("../services/persist");
  transition: typeof import("../services/data-transition");
  stats: typeof import("../services/stats");
  downloaded: typeof import("../services/downloaded-files");
  auth: typeof import("../services/supabase");
  google: typeof import("../services/google-auth");
  drive: typeof import("../services/drive");
  cloudDrive: typeof import("../services/cloud-drive");
  sync: typeof import("../services/sync");
  rooms: typeof import("../services/rooms");
  roomsAuth: typeof import("../services/rooms-auth");
  spotify: typeof import("../services/spotify");
  appleMusic: typeof import("../services/apple-music");
  canvas: typeof import("../services/canvas");
  remoteArt: typeof import("../services/remote-art");
  validators: typeof import("../../src/lib/account-validators");
  config: typeof import("../../src/lib/config");
}

let bootPromise: Promise<BootedServices> | null = null;
let dataResetActive = false;

interface MobileInitPayload {
  paths: RuntimePaths;
  locale: string;
  countryCode: string;
  version: string;
  isPackaged: boolean;
  masterKeyHex?: string;
  initialFiles?: Record<string, string>;
  target?: "ios" | "ipados";
  env?: Record<string, string>;
}

async function boot(init?: Partial<MobileInitPayload>): Promise<BootedServices> {
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    const rustInit = await invokeRust<Partial<MobileInitPayload>>("mobile_runtime_init").catch(() => ({} as Partial<MobileInitPayload>));
    const snapshot = await invokeRust<Record<string, string>>("mobile_store_snapshot").catch(() => ({}));

    const paths: RuntimePaths = init?.paths ?? rustInit.paths ?? {
      userData: "/data",
      appData: "/data",
      downloads: "/data/downloads",
      music: "/data/music",
      appPath: "/app",
    };
    const locale = init?.locale ?? rustInit.locale ?? navigator.language ?? "en-US";
    const countryCode = init?.countryCode ?? rustInit.countryCode ?? "";
    const version = init?.version ?? rustInit.version ?? "1.5.0";
    const isPackaged = init?.isPackaged ?? rustInit.isPackaged ?? true;
    const masterKeyHex = init?.masterKeyHex ?? rustInit.masterKeyHex;

    const rt = installIosRuntime({
      invoke: invokeRust,
      paths,
      locale,
      countryCode,
      version,
      isPackaged,
      masterKeyHex,
      initialFiles: { ...snapshot, ...(init?.initialFiles ?? {}) },
      target: init?.target ?? "ios",
      env: init?.env,
    });

    // Route all Worker-side global `fetch` calls (youtubei.js, lyrics, Spotify, Apple, Drive, Supabase)
    // through Rust reqwest so WKWebView CORS never blocks backend API calls.
    globalThis.fetch = (input: RequestInfo | URL, reqInit?: RequestInit): Promise<Response> =>
      rt.fetch(input instanceof Request ? input.url : input, reqInit);

    configureHost(
      { paths, locale, countryCode, version, isPackaged, masterKeyHex },
      {
        callHost: async (method, params) => {
          if (method === "host:openExternal" && typeof params[0] === "string") {
            return invokeRust("plugin:opener|open_url", { url: params[0] });
          }
          if (method === "host:reloadMain") {
            emitEvent("host:reloadMain");
            return null;
          }
          if (method === "host:clearAuthStorage") {
            return invokeRust("plugin:bytune-auth|clear_storage", { partition: params[0] }).catch(() => undefined);
          }
          return null;
        },
        emitEvent,
      }
    );

    const [
      music,
      persist,
      transition,
      stats,
      downloaded,
      auth,
      google,
      drive,
      cloudDrive,
      sync,
      rooms,
      roomsAuth,
      spotify,
      appleMusic,
      canvas,
      remoteArt,
      validators,
      config,
    ] = await Promise.all([
      import("../services/music-service"),
      import("../services/persist"),
      import("../services/data-transition"),
      import("../services/stats"),
      import("../services/downloaded-files"),
      import("../services/supabase"),
      import("../services/google-auth"),
      import("../services/drive"),
      import("../services/cloud-drive"),
      import("../services/sync"),
      import("../services/rooms"),
      import("../services/rooms-auth"),
      import("../services/spotify"),
      import("../services/apple-music"),
      import("../services/canvas"),
      import("../services/remote-art"),
      import("../../src/lib/account-validators"),
      import("../../src/lib/config"),
    ]);

    transition.initializeOwner();
    stats.initStats();
    sync.bindClient(() => auth.getClient());
    sync.bindRestoredNotifier((stores, seq) => emitEvent("sync:restored", { stores, seq }));

    // Re-register any existing local & downloaded tracks with Rust StreamProxy.
    const lib = persist.readData("local-library") as { tracks?: Array<{ id: string; path: string }> } | null;
    if (Array.isArray(lib?.tracks)) {
      void invokeRust("mobile_local_register", { tracks: lib.tracks.map((t) => ({ id: t.id, path: t.path })) }).catch(() => undefined);
    }
    const libStore = persist.readData("library") as { state?: { downloads?: Record<string, { status?: string; path?: string }> } } | null;
    if (libStore?.state?.downloads) {
      const pairs = Object.entries(libStore.state.downloads)
        .filter(([, d]) => d?.status === "done" && typeof d.path === "string" && d.path)
        .map(([id, d]) => ({ id, path: d.path as string }));
      if (pairs.length) {
        void invokeRust("mobile_downloads_register", { files: pairs }).catch(() => undefined);
      }
    }

    return {
      music,
      persist,
      transition,
      stats,
      downloaded,
      auth,
      google,
      drive,
      cloudDrive,
      sync,
      rooms,
      roomsAuth,
      spotify,
      appleMusic,
      canvas,
      remoteArt,
      validators,
      config,
    };
  })();
  return bootPromise;
}

/* ------------------------------------------------------------------ */
/* RPC dispatch table (mirrors backend/entry.ts)                      */
/* ------------------------------------------------------------------ */

const strArg = (v: unknown): string => (typeof v === "string" ? v : "");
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

function moodArgs(browseId: unknown, params: unknown): [string, string] {
  if (browseId !== "FEmusic_moods_and_genres_category" || typeof params !== "string" || !/^[A-Za-z0-9_%=-]{1,300}$/.test(params)) {
    throw new Error("Not a mood page");
  }
  return [browseId, params];
}

async function preResolveQueueWindow(s: BootedServices, tracks: Array<{ id?: string; title?: string; artist?: string; duration?: number }>, currentIndex: number, maxKbps?: number): Promise<void> {
  const start = Math.max(0, currentIndex);
  const window = tracks.slice(start, start + 6);
  await invokeRust("mobile_queue_sync", {
    tracks: window.map((t) => ({
      id: t.id ?? "",
      title: t.title ?? "",
      artist: t.artist ?? "",
      duration: t.duration ?? 0,
    })),
    currentIndex: 0,
    maxKbps: maxKbps ?? null,
  }).catch(() => undefined);

  // Best-effort background pre-resolve for rolling window (current + next 5).
  for (const t of window) {
    if (!t.id || t.id.startsWith("local:")) continue;
    await s.music.resolveStream(t.id, false, maxKbps, true).catch(() => undefined);
  }
}

async function dispatch(method: string, params: unknown[]): Promise<unknown> {
  if (method === "init") {
    await boot((params[0] as Partial<MobileInitPayload>) ?? undefined);
    return { ready: true, target: getPlatformRuntime().capabilities.target };
  }
  if (method === "ping") {
    return { pong: true, runtime: "ios-worker" };
  }

  const s = await boot();

  switch (method) {
    // Music
    case "music:search":
      return s.music.searchAll(strArg(params[0]), params[1] === true);
    case "music:searchPage":
      return s.music.searchPage(strArg(params[0]), strArg(params[1]) as never);
    case "music:searchMore":
      return s.music.searchMore(strArg(params[0]), strArg(params[1]) as never);
    case "music:suggestions":
      return s.music.getSuggestions(strArg(params[0]));
    case "music:album":
      return s.music.getAlbum(strArg(params[0]));
    case "music:artist":
      return s.music.getArtistPage(strArg(params[0]), params[1] === true);
    case "music:playlist":
      return s.music.getPlaylist(strArg(params[0]));
    case "music:playlistPage":
      return s.music.getPlaylistPage(strArg(params[0]));
    case "music:home":
      return s.music.getHome();
    case "music:radio":
      return s.music.getRadio(strArg(params[0]), typeof params[1] === "string" ? params[1] : undefined);
    case "music:charts":
      return s.music.getCharts();
    case "music:moods":
      return s.music.getMoods();
    case "music:moodCovers":
      return s.music.getMoodCovers(...moodArgs(params[0], params[1]));
    case "music:moodPage":
      return s.music.getMoodPage(...moodArgs(params[0], params[1]));
    case "market:current":
      return s.music.currentMarket();
    case "music:lyrics":
      return s.music.getLyrics(params[0] as never);
    case "music:podcast":
      return s.music.getPodcast(strArg(params[0]));
    case "music:podcasts":
      return s.music.getPodcasts();
    case "music:enrich":
      return s.music.enrichDurations(Array.isArray(params[0]) ? (params[0] as string[]) : []);
    case "local:gainDb":
      return s.music.localGainDb(strArg(params[0]));

    // Streams & rolling queue pre-resolve for locked-screen background playback
    case "stream:resolve": {
      const id = strArg(params[0]);
      const refresh = params[1] === true;
      const maxKbps = typeof params[2] === "number" ? params[2] : undefined;
      return s.music.resolveStream(id, refresh, maxKbps, true);
    }
    case "stream:retry":
      s.music.retryStream(strArg(params[0]));
      return true;
    case "queue:sync": {
      const tracks = Array.isArray(params[0]) ? (params[0] as Array<{ id?: string; title?: string; artist?: string; duration?: number }>) : [];
      const currentIndex = typeof params[1] === "number" ? params[1] : 0;
      const maxKbps = typeof params[2] === "number" ? params[2] : undefined;
      void preResolveQueueWindow(s, tracks, currentIndex, maxKbps);
      return true;
    }

    // Telemetry & stats
    case "playback:event": {
      const ev = (params[0] as { type: string; track?: { id: string; episode?: boolean }; deltaMs?: number }) ?? {};
      if (dataResetActive) return null;
      if (ev.type === "start" && ev.track?.id) s.stats.noteTrackStart(ev.track.id);
      if ((ev.type === "progress" || ev.type === "stop" || ev.type === "pause") && ev.track && !ev.track.episode && (ev.deltaMs ?? 0) > 0) {
        s.stats.recordListening(ev.track as never, ev.deltaMs as number);
      }
      return null;
    }
    case "stats:summary": {
      const p = (["month", "lastMonth", "year", "all"] as const).find((x) => x === params[0]) ?? "month";
      return s.stats.summary(p);
    }

    // Persistence
    case "data:scope":
      return s.transition.serializeData(async () => s.transition.documentScope());
    case "data:read": {
      const [name, scope] = params;
      assertRendererStore(name);
      return s.transition.serializeData(async () => {
        const value = s.transition.readForDocument(name, strArg(scope));
        s.sync.noteRead(name);
        return value;
      });
    }
    case "data:write": {
      const [name, data, scope] = params;
      assertRendererStore(name);
      return s.transition.serializeData(async () => {
        const settled = s.sync.settleWrite(name, data);
        const current = await s.transition.writeForDocument(name, settled, strArg(scope));
        if (current && name === "library") s.downloaded.noteLibrary(settled);
        if (current) s.sync.noteLocalWrite(name);
        return true;
      });
    }
    case "app:resetData": {
      dataResetActive = true;
      try {
        await s.persist.resetAppData();
        await invokeRust("mobile_store_reset").catch(() => undefined);
        s.transition.invalidateResetDocuments();
        s.downloaded.noteLibrary(null);
        s.google.forgetLocal();
        s.rooms.forgetAccount();
        s.sync.resetSyncState();
        s.stats.reloadStore();
        return true;
      } finally {
        dataResetActive = false;
      }
    }

    // Local library & artwork (backed by Rust lofty)
    case "library:get":
      return (s.persist.readData("local-library") as unknown) ?? { folders: [], tracks: [], lastScan: 0 };
    case "library:scan": {
      const current = (s.persist.readData("local-library") as { folders?: Array<{ path: string; name: string; displayName?: string; addedAt: number; skip?: string[] }> } | null) ?? { folders: [] };
      const folders = current.folders ?? [];
      const scanned = await invokeRust<Array<{ id: string; path: string; title: string; artist: string; album: string; genre?: string; duration: number; size: number; mtime: number; art?: string; codec?: string; gainDb?: number }>>(
        "mobile_local_scan_tags",
        { paths: folders.map((f) => f.path), filterNonMusic: params[0] !== false }
      );
      const next = { folders, tracks: scanned ?? [], lastScan: Date.now() };
      await s.persist.writeData("local-library", next);
      await invokeRust("mobile_local_register", { tracks: next.tracks.map((t) => ({ id: t.id, path: t.path })) }).catch(() => undefined);
      return next;
    }
    case "library:opened":
      return (s.persist.readData("opened-files") as unknown) ?? [];
    case "library:forgetOpened": {
      const id = strArg(params[0]);
      const current = ((s.persist.readData("opened-files") as Array<{ id: string }>) ?? []).filter((t) => t.id !== id);
      await s.persist.writeData("opened-files", current);
      return current;
    }
    case "library:artbytes": {
      const thumb = strArg(params[0]);
      const b64 = await invokeRust<string | null>("mobile_local_art_bytes", { thumb }).catch(() => null);
      return b64;
    }
    case "art:remoteBytes": {
      const bytes = await s.remoteArt.remoteArtBytes(strArg(params[0]));
      return bytes ? bytesToBase64(bytes) : null;
    }

    // Canvas
    case "canvas:get": {
      const q = (params[0] as { title?: string; artist?: string; album?: string }) ?? {};
      return s.canvas.canvasFor(strArg(q.title), strArg(q.artist), q.album ? strArg(q.album) : undefined);
    }
    case "canvas:artistArtwork":
      return s.canvas.artistArtworkFor(strArg(params[0]), params[1] === true);

    // Spotify & Apple Music
    case "spotify:publicPlaylist":
      return s.spotify.publicPlaylist(strArg(params[0]));
    case "spotify:status":
      return s.spotify.spotifyStatus();
    case "spotify:disconnect":
      return s.spotify.disconnectSpotify();
    case "spotify:playlists":
      return s.spotify.spotifyPlaylists();
    case "spotify:playlist":
      return s.spotify.spotifyPlaylist(strArg(params[0]));
    case "apple:publicPlaylist":
      return s.appleMusic.publicPlaylist(strArg(params[0]));
    case "apple:status":
      return s.appleMusic.appleStatus();
    case "apple:disconnect":
      return s.appleMusic.disconnectAppleMusic();
    case "apple:playlists":
      return s.appleMusic.applePlaylists();
    case "apple:playlist":
      return s.appleMusic.applePlaylist(strArg(params[0]));
    case "match:song":
      return s.spotify.matchSong(params[0] as never, strArg(params[1]));

    // Rooms
    case "room:current":
      return s.rooms.roomView();
    case "room:create":
      return s.rooms.createRoom(params[0] as never);
    case "room:join":
      return s.rooms.joinRoom(strArg(params[0]));
    case "room:leave":
      return s.rooms.leaveRoom();
    case "room:update":
      return s.rooms.updateRoom(params[0] as never);
    case "room:hostOnly":
      return s.rooms.setHostOnly(params[0] === true);
    case "room:updateSettings":
      return s.rooms.updateRoomSettings(params[0] as never);
    case "room:setMemberPerms":
      return s.rooms.setMemberPerms(strArg(params[0]), strArg(params[1]) as never, (params[2] as number | null | undefined) ?? null);
    case "room:voteSkip":
      return s.rooms.voteSkip();
    case "room:broadcastEphemeral":
      return s.rooms.broadcastEphemeral(params[0] as never);
    case "room:resync":
      return s.rooms.resync();
    case "room:makeHost":
      return s.rooms.makeHost(strArg(params[0]));
    case "room:remove":
      return s.rooms.removeMember(strArg(params[0]));
    case "room:stash":
      await s.persist.writeData("room-stash", params[0] ?? null);
      return null;
    case "room:unstash": {
      const snap = s.persist.readData("room-stash");
      await s.persist.writeData("room-stash", null);
      return snap;
    }

    // Accounts & sync
    case "auth:getSession":
      return s.auth.sessionInfo();
    case "auth:continueGuest":
      return s.auth.continueAsGuest(typeof params[0] === "string" ? params[0] : undefined);
    case "auth:clearGuestProfile":
      return s.auth.clearGuestProfile();
    case "auth:signUp":
      return s.auth.signUp(strArg(params[0]), strArg(params[1]), strArg(params[2]));
    case "auth:signIn":
      return s.auth.signIn(strArg(params[0]), strArg(params[1]));
    case "auth:signInDrive":
      return s.transition.serializeData(async () => {
        await s.persist.drainWrites();
        await s.rooms.leaveRoom().catch(() => undefined);
        const previous = s.transition.currentOwner();
        const { identity } = await s.google.signIn();
        const userId = `google:${identity.sub}`;
        const cloud = new s.cloudDrive.DriveCloud(userId);
        const inDrive = await cloud.hasData();
        const migrateGuest = previous === "guest" && !inDrive;
        const rawName = (inDrive ? await cloud.name().catch(() => null) : null) ?? identity.name;
        const name = rawName ? s.validators.normalizeDisplayName(rawName) || undefined : undefined;
        await s.auth.setDriveProfile({ userId, email: identity.email, displayName: name, avatarUrl: identity.picture });
        await s.transition.changeOwner(userId, migrateGuest);
        s.downloaded.noteLibrary(null);
        s.rooms.forgetAccount();
        if (previous !== userId) {
          s.sync.resetSyncState(userId);
          s.stats.reloadStore();
        }
        s.sync.bindDriveCloud(() => cloud);
        await s.sync.syncNow().catch((err) => {
          console.error("[ios-worker] first Drive sync failed:", err instanceof Error ? err.message : err);
          s.sync.noteSyncFailure(err);
        });
        if (name && !inDrive) await cloud.setName(name).catch(() => undefined);
        emitEvent("host:reloadMain");
        return s.auth.sessionInfo();
      });
    case "auth:cancelGoogle":
      s.google.cancelSignIn();
      return null;
    case "auth:setDisplayName":
      return s.auth.setDisplayName(strArg(params[0]));
    case "auth:signOut":
      await s.auth.signOut();
      return s.auth.sessionInfo();
    case "sync:status":
      return s.sync.syncStatus();
    case "sync:now":
      return s.sync.syncNow();
    case "sync:backupNow":
      return s.sync.backupNow();
    case "sync:restoreNow":
      return s.sync.restoreNow();

    // Downloads (delegated to Rust Tokio streaming + lofty tagging)
    case "app:defaultDownloadDir":
      return getPlatformRuntime().getPaths().downloads;
    case "download:start": {
      const track = params[0] as { id: string; title: string; artist: string; album?: string; thumb?: string };
      const dir = typeof params[1] === "string" && params[1] ? params[1] : getPlatformRuntime().getPaths().downloads;
      const quality = typeof params[2] === "string" ? params[2] : undefined;
      const maxKbps = quality === "low" ? 64 : quality === "medium" ? 128 : undefined;
      const stream = await s.music.resolveStream(track.id, false, maxKbps, true);
      const ext = /webm|opus/i.test(stream.mime) ? "opus" : "m4a";
      const safeName = `${track.artist} - ${track.title}`.replace(/[\\/:*?"<>|]/g, " ").trim().slice(0, 120) || track.id;
      const destPath = pathJoin(dir, `${safeName}.${ext}`);
      emitEvent("download:event", { type: "started", id: track.id });
      const res = await invokeRust<{ path: string }>("mobile_download_start", {
        req: {
          id: track.id,
          url: stream.url,
          destPath,
          title: track.title,
          artist: track.artist,
          album: track.album ?? null,
        },
      });
      s.downloaded.noteDownloaded(track.id, res.path);
      emitEvent("download:event", { type: "done", id: track.id, path: res.path });
      return { ok: true, path: res.path };
    }
    case "download:cancel":
      return invokeRust("mobile_download_cancel", { id: strArg(params[0]) });
    case "download:queue":
      return [];

    default:
      throw new Error(`Unsupported iOS worker RPC method: ${method}`);
  }
}

/* ------------------------------------------------------------------ */
/* Message loop                                                       */
/* ------------------------------------------------------------------ */

self.addEventListener("message", (event: MessageEvent<MainToWorker>) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.kind === "invoke-res") {
    const pending = pendingInvokes.get(msg.callId);
    if (!pending) return;
    pendingInvokes.delete(msg.callId);
    if (msg.ok) pending.resolve(msg.result);
    else pending.reject(new Error(msg.error));
    return;
  }

  if (msg.kind === "host-event") {
    if (msg.event === "auth:oauthCallback") {
      // Forwarded from deep link listener if needed by active OAuth flows.
      emitEvent("auth:oauthCallback", msg.payload);
    }
    return;
  }

  if (msg.kind === "rpc") {
    void dispatch(msg.method, msg.params ?? [])
      .then((result) => post({ kind: "rpc-res", id: msg.id, ok: true, result }))
      .catch((err: unknown) =>
        post({
          kind: "rpc-res",
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err ?? "RPC error"),
        })
      );
  }
});
