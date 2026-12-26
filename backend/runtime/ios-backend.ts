/**
 * In-process iOS / iPadOS backend host (`backend/runtime/ios-backend.ts`).
 *
 * Replaces the desktop Node 24 SEA sidecar on mobile WITHOUT requiring a Web Worker
 * (iOS `WKWebView` blocks `new Worker(..., { type: "module" })` over Tauri's custom
 * `tauri://localhost` URI scheme). Also reusable inside `ios-worker.ts`.
 *
 * MUST contain ZERO `node:*` imports and ZERO Node-only packages.
 */
import { normalizeRoomAvatarUrl } from "../../src/lib/avatar";
import { configureHost } from "../host";
import { bytesToBase64, pathJoin } from "./iso";
import { installIosRuntime, type MobileInvokeFn } from "./ios-runtime";
import { getPlatformRuntime, type RuntimePaths } from "./types";

export interface MobileInitPayload {
  paths: RuntimePaths;
  locale: string;
  countryCode: string;
  version: string;
  isPackaged: boolean;
  masterKeyHex?: string;
  initialFiles?: Record<string, string>;
  target?: "ios" | "ipados" | "android";
  env?: Record<string, string>;
}

export interface IosBackendHostOptions {
  invoke: MobileInvokeFn;
  emitEvent: (event: string, payload?: unknown) => void;
  target?: "ios" | "ipados" | "android";
}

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

const strArg = (v: unknown): string => (typeof v === "string" ? v : "");
const textArg = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function assertRendererStore(name: unknown): asserts name is string {
  if (typeof name !== "string" || !RENDERER_STORES.has(name)) throw new Error("Store not allowed");
}

function moodArgs(browseId: unknown, params: unknown): [string, string] {
  if (
    browseId !== "FEmusic_moods_and_genres_category" ||
    typeof params !== "string" ||
    !/^[A-Za-z0-9_%=-]{1,300}$/.test(params)
  ) {
    throw new Error("Not a mood page");
  }
  return [browseId, params];
}

export function readBuildEnv(): Record<string, string> {
  const supabaseUrl =
    (typeof __BYTUNE_SUPABASE_URL__ === "string" && __BYTUNE_SUPABASE_URL__
      ? __BYTUNE_SUPABASE_URL__
      : undefined) ??
    (typeof process !== "undefined" ? process.env.BYTUNE_SUPABASE_URL : undefined) ??
    "";
  const supabaseKey =
    (typeof __BYTUNE_SUPABASE_KEY__ === "string" && __BYTUNE_SUPABASE_KEY__
      ? __BYTUNE_SUPABASE_KEY__
      : undefined) ??
    (typeof process !== "undefined" ? process.env.BYTUNE_SUPABASE_KEY : undefined) ??
    "";
  const googleClientId =
    (typeof __BYTUNE_GOOGLE_IOS_CLIENT_ID__ === "string" && __BYTUNE_GOOGLE_IOS_CLIENT_ID__
      ? __BYTUNE_GOOGLE_IOS_CLIENT_ID__
      : undefined) ??
    (typeof process !== "undefined" ? process.env.BYTUNE_GOOGLE_IOS_CLIENT_ID : undefined) ??
    "";
  const googleReversedId =
    (typeof __BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID__ === "string" && __BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID__
      ? __BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID__
      : undefined) ??
    (typeof process !== "undefined" ? process.env.BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID : undefined) ??
    "";
  return {
    BYTUNE_SUPABASE_URL: supabaseUrl,
    BYTUNE_SUPABASE_KEY: supabaseKey,
    BYTUNE_GOOGLE_IOS_CLIENT_ID: googleClientId,
    BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID: googleReversedId,
  };
}

/**
 * Returns true only for external `http://` / `https://` URLs that must be
 * routed through Rust `mobile_net_fetch` to bypass `WKWebView` CORS.
 * Local app assets (`tauri://`, `localart://`, relative paths, `blob:`, `data:`)
 * and loopback proxy (`127.0.0.1`, `localhost`, `[::1]`) stay on native `fetch`.
 */
export function shouldProxyViaRust(input: RequestInfo | URL): boolean {
  const raw =
    typeof input === "string" ? input : input instanceof URL ? input.toString() : input?.url ?? "";
  if (!raw || !/^https?:\/\//i.test(raw)) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase();
    if (
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "[::1]" ||
      host === "::1" ||
      // Tauri's own addresses on Android: the page, the covers, and the calls to Rust (ipc.localhost).
      host.endsWith(".localhost")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

let origFetchRef: typeof globalThis.fetch | null = null;
let fetchPatched = false;

export function installSelectiveRustFetch(rustFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): void {
  if (!origFetchRef && typeof globalThis.fetch === "function") {
    origFetchRef = globalThis.fetch.bind(globalThis);
  }
  const orig = origFetchRef;
  if (fetchPatched && orig) {
    globalThis.fetch = (input: RequestInfo | URL, reqInit?: RequestInit): Promise<Response> => {
      if (!shouldProxyViaRust(input)) return orig(input, reqInit);
      return rustFetch(input, reqInit);
    };
    return;
  }
  fetchPatched = true;
  globalThis.fetch = (input: RequestInfo | URL, reqInit?: RequestInit): Promise<Response> => {
    if (orig && !shouldProxyViaRust(input)) return orig(input, reqInit);
    return rustFetch(input, reqInit);
  };
}

/** As many as the desktop keeps (`local-library.ts`). */
const MAX_OPENED = 200;

interface OpenedFile {
  id: string;
  path: string;
  codec?: string;
}

export function createIosBackendHost(opts: IosBackendHostOptions) {
  const invokeRust = opts.invoke;
  const emitEvent = opts.emitEvent;
  let bootPromise: Promise<BootedServices> | null = null;
  let dataResetActive = false;
  let driveCloud: InstanceType<BootedServices["cloudDrive"]["DriveCloud"]> | null = null;

  const isDocVisible = (): boolean =>
    typeof document === "undefined" ? true : document.visibilityState !== "hidden";

  function sessionView(s: BootedServices) {
    const info = s.auth.sessionInfo();
    return info.kind === "drive"
      ? { ...info, googleSignInNeeded: s.google.needsSignIn() || !s.google.identity() }
      : info;
  }

  function cloudFor(s: BootedServices, userId: string) {
    if (!driveCloud || driveCloud.owner !== userId) {
      driveCloud = new s.cloudDrive.DriveCloud(userId, (name) => {
        void s.auth
          .adoptDriveName(name)
          .then((changed) => changed && emitEvent("auth:changed", sessionView(s)), () => undefined);
      });
    }
    return driveCloud;
  }

  function currentDrive(s: BootedServices) {
    const info = s.auth.sessionInfo();
    if (
      info.mode !== "account" ||
      info.kind !== "drive" ||
      !info.userId ||
      s.google.needsSignIn() ||
      !s.google.identity()
    ) {
      return null;
    }
    return cloudFor(s, info.userId);
  }

  function roomAvatarPrivacyOn(s: BootedServices): boolean {
    const raw = s.persist.readData("settings") as { state?: { shareGoogleAvatarInRooms?: unknown } } | null;
    return raw?.state?.shareGoogleAvatarInRooms !== false;
  }

  function currentGoogleAvatarUrl(s: BootedServices): string | null {
    return normalizeRoomAvatarUrl(s.auth.sessionInfo().avatarUrl ?? s.google.identity()?.picture ?? null);
  }

  async function shareProfileWithRooms(
    s: BootedServices,
    account: { client: NonNullable<ReturnType<BootedServices["auth"]["getClient"]>>; userId: string },
    name: string | null | undefined,
    opts?: { showAvatar?: boolean; avatarUrl?: string | null; strict?: boolean }
  ): Promise<void> {
    const info = s.auth.sessionInfo();
    const cleanName = s.validators.normalizeDisplayName(name ?? info.displayName ?? info.username ?? "") || "Listener";
    const showAvatar = opts?.showAvatar ?? roomAvatarPrivacyOn(s);
    const avatarUrl = showAvatar
      ? normalizeRoomAvatarUrl(opts?.avatarUrl !== undefined ? opts.avatarUrl : currentGoogleAvatarUrl(s))
      : null;
    const { error } = await account.client
      .from("display_names")
      .upsert({ user_id: account.userId, name: cleanName, avatar_url: avatarUrl, show_avatar: showAvatar });
    if (!error) return;
    // Older server (pre-0008): display_names has only user_id + name.
    if (!opts?.strict && /column .* does not exist|schema cache/i.test(error.message)) {
      if (!name) return;
      const { error: fallbackErr } = await account.client
        .from("display_names")
        .upsert({ user_id: account.userId, name: cleanName });
      if (fallbackErr) console.warn("[ios-backend] rooms name:", fallbackErr.message);
      return;
    }
    if (opts?.strict) throw new Error(error.message);
    console.warn("[ios-backend] rooms profile:", error.message);
  }

  async function roomsAccountNow(s: BootedServices) {
    const info = s.auth.sessionInfo();
    if (info.mode !== "account" || !info.userId) {
      throw new Error("Rooms need an account: sign in first.");
    }
    if (info.kind === "drive") {
      const account = await s.roomsAuth.roomsAccount(info.userId);
      await shareProfileWithRooms(s, account, info.displayName);
      return account;
    }
    const client = s.auth.getClient();
    if (!client) throw new Error("Rooms need an account: sign in first.");
    const account = { client, userId: info.userId };
    await shareProfileWithRooms(s, account, info.displayName ?? info.username);
    return account;
  }

  async function flushAndReload(s: BootedServices): Promise<void> {
    await s.persist.drainWrites().catch(() => undefined);
    await getPlatformRuntime().flushPendingWrites?.();
    emitEvent("host:reloadMain");
  }

  async function boot(init?: Partial<MobileInitPayload>): Promise<BootedServices> {
    if (bootPromise) return bootPromise;
    const p = (async () => {
      const rustInit = await invokeRust<Partial<MobileInitPayload>>("mobile_runtime_init").catch(
        () => ({} as Partial<MobileInitPayload>)
      );
      const snapshot = await invokeRust<Record<string, string>>("mobile_store_snapshot").catch(() => ({}));

      const paths: RuntimePaths = init?.paths ?? rustInit.paths ?? {
        userData: "/data",
        appData: "/data",
        downloads: "/data/downloads",
        music: "/data/music",
        appPath: "/app",
      };
      const locale =
        init?.locale ??
        rustInit.locale ??
        (typeof navigator !== "undefined" ? navigator.language : "en-US") ??
        "en-US";
      const countryCode = init?.countryCode ?? rustInit.countryCode ?? "";
      const version = init?.version ?? rustInit.version ?? "1.5.0";
      const isPackaged = init?.isPackaged ?? rustInit.isPackaged ?? true;
      const masterKeyHex = init?.masterKeyHex ?? rustInit.masterKeyHex;
      const mergedEnv = { ...readBuildEnv(), ...(init?.env ?? {}) };

      const rt = installIosRuntime({
        invoke: invokeRust,
        paths,
        locale,
        countryCode,
        version,
        isPackaged,
        masterKeyHex,
        initialFiles: { ...snapshot, ...(init?.initialFiles ?? {}) },
        target: init?.target ?? opts.target ?? "ios",
        env: mergedEnv,
      });

      // Route ONLY external http/https requests through Rust reqwest (zero CORS),
      // keeping tauri://, localart://, blob:, data:, and loopback 127.0.0.1 native.
      installSelectiveRustFetch((input, reqInit) => rt.fetch(input, reqInit));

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
              return invokeRust("plugin:bytune-auth|clear_auth_cookies").catch(() => undefined);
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

      const booted: BootedServices = {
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

      transition.initializeOwner();
      auth.initInstallMarker();
      sync.bindClient(() => auth.getClient());
      sync.bindDriveCloud(() => currentDrive(booted));
      rooms.bindRoomsAccount(() => roomsAccountNow(booted));
      roomsAuth.onRoomsAuthSignedOut(() => rooms.forgetAccount());
      sync.bindRestoredNotifier((stores, seq) => {
        if (stores.includes("library")) downloaded.noteLibrary(null);
        emitEvent("sync:restored", { stores, seq });
      });
      rooms.onRoomChange((view) => emitEvent("room:state", view));
      rooms.onRoomEphemeral((evt) => emitEvent("room:ephemeral", evt));
      stats.onStoreWrite(() => sync.noteLocalWrite(stats.HISTORY_STORE));
      stats.initStats();

      const deferAfterFirstFrame = <T,>(fn: () => T | Promise<T>): Promise<T> => {
        if (typeof requestAnimationFrame !== "function") {
          return Promise.resolve().then(fn);
        }
        return new Promise<T>((resolve, reject) => {
          requestAnimationFrame(() => {
            setTimeout(() => {
              Promise.resolve().then(fn).then(resolve, reject);
            }, 0);
          });
        });
      };

      // Re-register any existing local & downloaded tracks with Rust StreamProxy after first frame.
      void deferAfterFirstFrame(() => {
        const lib = persist.readData("local-library") as { tracks?: Array<{ id: string; path: string }> } | null;
        if (Array.isArray(lib?.tracks)) {
          void invokeRust("mobile_local_register", {
            tracks: lib.tracks.map((t) => ({ id: t.id, path: t.path })),
          }).catch(() => undefined);
        }
        const opened = persist.readData("opened-files") as Array<{ id: string; path: string }> | null;
        if (Array.isArray(opened) && opened.length) {
          void invokeRust("mobile_local_register", {
            tracks: opened.map((t) => ({ id: t.id, path: t.path })),
          }).catch(() => undefined);
        }
        const libStore = persist.readData("library") as {
          state?: { downloads?: Record<string, { status?: string; path?: string }> };
        } | null;
        if (libStore?.state?.downloads) {
          const pairs = Object.entries(libStore.state.downloads)
            .filter(([, d]) => d?.status === "done" && typeof d.path === "string" && d.path)
            .map(([id, d]) => ({ id, path: d.path as string }));
          if (pairs.length) {
            void invokeRust("mobile_downloads_register", { files: pairs }).catch(() => undefined);
          }
        }
      });

      const bootAuth = auth
        .initAuth()
        .then(() =>
          deferAfterFirstFrame(() => {
            const info = auth.sessionInfo();
            if (info.mode === "account") {
              void sync.syncNow().catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                console.warn("[ios-backend] boot sync failed:", msg);
                sync.noteSyncFailure(err);
              });
              if (info.kind === "drive") {
                sync.startWatching(isDocVisible);
              }
            }
            void auth
              .syncDisplayName()
              .then((changed) => {
                if (changed) emitEvent("auth:changed", sessionView(booted));
              })
              .catch(() => undefined);
            return rooms.recover().catch(() => undefined);
          })
        )
        .catch(() => undefined);
      rooms.registerBootRecovery(bootAuth);

      return booted;
    })();
    bootPromise = p;
    p.catch(() => {
      if (bootPromise === p) bootPromise = null;
    });
    return p;
  }

  async function preResolveQueueWindow(
    s: BootedServices,
    tracks: Array<{ id?: string; title?: string; artist?: string; duration?: number }>,
    currentIndex: number,
    maxKbps?: number
  ): Promise<void> {
    const start = Math.max(0, currentIndex);
    const windowItems = tracks.slice(start, start + 6);
    await invokeRust("mobile_queue_sync", {
      tracks: windowItems.map((t) => ({
        id: t.id ?? "",
        title: t.title ?? "",
        artist: t.artist ?? "",
        duration: t.duration ?? 0,
      })),
      currentIndex: 0,
      maxKbps: maxKbps ?? null,
    }).catch(() => undefined);

    for (const t of windowItems) {
      if (!t.id || t.id.startsWith("local:")) continue;
      await s.music.resolveStream(t.id, false, maxKbps, true).catch(() => undefined);
    }
  }

  const forgetCopies = async (paths: string[]): Promise<void> => {
    if (paths.length) await invokeRust("mobile_opened_forget", { paths }).catch(() => undefined);
  };

  async function readLocalLib(s: BootedServices) {
    return (
      (s.persist.readData("local-library") as {
        folders: Array<{ path: string; name: string; displayName?: string; addedAt: number; skip?: string[] }>;
        tracks: Array<{ id: string; path: string } & Record<string, unknown>>;
        lastScan: number;
      } | null) ?? { folders: [], tracks: [], lastScan: 0 }
    );
  }

  async function dispatch(method: string, params: unknown[] = []): Promise<unknown> {
    if (method === "init") {
      await boot((params[0] as Partial<MobileInitPayload>) ?? undefined);
      return { ready: true, target: getPlatformRuntime().capabilities.target };
    }
    if (method === "ping") {
      return { pong: true, runtime: "ios-inproc" };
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
        const resolved = await s.music.resolveStream(id, refresh, maxKbps, true);
        // Ensure MobileQueueCache is populated before the caller hits music_stream / StreamProxy.
        await invokeRust("mobile_stream_cache_put", {
          videoId: id,
          maxKbps: maxKbps ?? null,
          stream: resolved,
        });
        return resolved;
      }
      case "stream:retry":
        s.music.retryStream(strArg(params[0]));
        return true;
      case "queue:sync": {
        const tracks = Array.isArray(params[0])
          ? (params[0] as Array<{ id?: string; title?: string; artist?: string; duration?: number }>)
          : [];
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
        if (
          (ev.type === "progress" || ev.type === "stop" || ev.type === "pause") &&
          ev.track &&
          !ev.track.episode &&
          (ev.deltaMs ?? 0) > 0
        ) {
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
          s.sync.stopWatching();
          driveCloud = null;
          await s.roomsAuth.signOut().catch(() => undefined);
          await s.persist.resetAppData();
          await getPlatformRuntime().flushPendingWrites?.();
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
        return readLocalLib(s);
      case "library:setFolders": {
        const current = await readLocalLib(s);
        const folders = Array.isArray(params[0])
          ? params[0].filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, 8)
          : [];
        const nextFolders = folders.map((p) => {
          const prev = current.folders.find((f) => f.path === p);
          return prev ?? { path: p, name: p.split(/[\\/]/).pop() || p, addedAt: Date.now() };
        });
        const next = { ...current, folders: nextFolders };
        await s.persist.writeData("local-library", next);
        return next;
      }
      case "library:addFolders": {
        const current = await readLocalLib(s);
        const incoming = Array.isArray(params[0])
          ? params[0].filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, 8)
          : [];
        const added: typeof current.folders = [];
        const nextFolders = [...current.folders];
        for (const p of incoming) {
          if (nextFolders.some((f) => f.path === p)) continue;
          const entry = { path: p, name: p.split(/[\\/]/).pop() || p, addedAt: Date.now() };
          nextFolders.push(entry);
          added.push(entry);
        }
        const next = { ...current, folders: nextFolders };
        await s.persist.writeData("local-library", next);
        return { added, skipped: incoming.length - added.length };
      }
      case "library:renameFolder": {
        const current = await readLocalLib(s);
        const target = strArg(params[0]);
        const displayName = typeof params[1] === "string" ? params[1].trim() : "";
        const next = {
          ...current,
          folders: current.folders.map((f) =>
            f.path === target ? { ...f, displayName: displayName || undefined } : f
          ),
        };
        await s.persist.writeData("local-library", next);
        return next;
      }
      case "library:removeFolder": {
        const current = await readLocalLib(s);
        const target = strArg(params[0]);
        const next = {
          ...current,
          folders: current.folders.filter((f) => f.path !== target),
          tracks: current.tracks.filter((t) => !t.path.startsWith(target)),
        };
        await s.persist.writeData("local-library", next);
        return next;
      }
      case "library:folderStatuses": {
        const current = await readLocalLib(s);
        return current.folders.map((f) => ({ path: f.path, ok: true }));
      }
      case "library:scan": {
        const current = await readLocalLib(s);
        const folders = current.folders ?? [];
        const scanned = await invokeRust<
          Array<{
            id: string;
            path: string;
            title: string;
            artist: string;
            album: string;
            genre?: string;
            duration: number;
            size: number;
            mtime: number;
            art?: string;
            codec?: string;
            gainDb?: number;
          }>
        >("mobile_local_scan_tags", { paths: folders.map((f) => f.path), filterNonMusic: params[0] !== false });
        const next = { folders, tracks: scanned ?? [], lastScan: Date.now() };
        await s.persist.writeData("local-library", next);
        await invokeRust("mobile_local_register", {
          tracks: next.tracks.map((t) => ({ id: t.id, path: t.path })),
        }).catch(() => undefined);
        return next;
      }
      case "library:opened":
        return (s.persist.readData("opened-files") as unknown) ?? [];
      case "files:open": {
        // Files another app opened with ByTune, already copied into its own folder.
        const paths = (params[0] as string[]) ?? [];
        const scanned = await invokeRust<OpenedFile[]>("mobile_local_scan_tags", { paths, filterNonMusic: false });
        const playable = scanned.filter((t) => t.codec !== "alac");
        const tracks = paths.flatMap((p) => playable.filter((t) => t.path === p));
        const rejected = paths.filter((p) => !tracks.some((t) => t.path === p));
        const unplayable = rejected.map((p) =>
          scanned.some((t) => t.path === p) ? "ALAC" : (/\.([^./\\]+)$/.exec(p)?.[1] ?? "these").toUpperCase()
        );
        const ids = new Set(tracks.map((t) => t.id));
        const before = ((s.persist.readData("opened-files") as OpenedFile[]) ?? []).filter((t) => !ids.has(t.id));
        const list = [...tracks, ...before];
        await s.persist.writeData("opened-files", list.slice(0, MAX_OPENED));
        await invokeRust("mobile_local_register", { tracks: tracks.map((t) => ({ id: t.id, path: t.path })) });
        await forgetCopies([...rejected, ...list.slice(MAX_OPENED).map((t) => t.path)]);
        return { tracks, unplayable };
      }
      case "library:forgetOpened": {
        const id = strArg(params[0]);
        const opened = (s.persist.readData("opened-files") as OpenedFile[]) ?? [];
        const current = opened.filter((t) => t.id !== id);
        await s.persist.writeData("opened-files", current);
        await forgetCopies(opened.filter((t) => t.id === id).map((t) => t.path));
        return current;
      }
      case "library:artbytes": {
        const thumb = strArg(params[0]);
        return invokeRust<string | null>("mobile_local_art_bytes", { thumb }).catch(() => null);
      }
      case "art:remoteBytes": {
        const bytes = await s.remoteArt.remoteArtBytes(strArg(params[0]));
        return bytes ? bytesToBase64(bytes) : null;
      }

      // Backup (graceful fallback on iOS)
      case "backup:export":
        throw new Error("Use Playlist Export or Google Drive Sync on this device.");
      case "backup:import":
        throw new Error("Use Playlist Import or Google Drive Sync on this device.");

      // Canvas
      case "canvas:get": {
        const q = (params[0] as { title?: string; artist?: string; album?: string }) ?? {};
        return s.canvas.canvasFor(strArg(q.title), strArg(q.artist), q.album ? strArg(q.album) : undefined);
      }
      case "canvas:artistArtwork":
        return s.canvas.artistArtworkFor(strArg(params[0]), params[1] === true);

      // Spotify & Apple Music
      case "spotify:adoptCookie":
        return s.spotify.adoptSpotifyCookie(strArg(params[0]));
      case "spotify:publicPlaylist":
        return s.spotify.publicPlaylist(strArg(params[0]));
      case "spotify:status":
        return s.spotify.spotifyStatus();
      case "spotify:disconnect":
        await s.spotify.disconnectSpotify();
        return s.spotify.spotifyStatus();
      case "spotify:playlists":
        return s.spotify.spotifyPlaylists();
      case "spotify:playlist":
        return s.spotify.spotifyPlaylist(strArg(params[0]));
      case "apple:adoptToken":
        return s.appleMusic.adoptAppleToken(strArg(params[0]));
      case "apple:publicPlaylist":
        return s.appleMusic.publicPlaylist(strArg(params[0]));
      case "apple:status":
        return s.appleMusic.appleStatus();
      case "apple:disconnect":
        await s.appleMusic.disconnectAppleMusic();
        return s.appleMusic.appleStatus();
      case "apple:playlists":
        return s.appleMusic.applePlaylists();
      case "apple:playlist":
        return s.appleMusic.applePlaylist(strArg(params[0]));
      case "match:song":
        return s.spotify.matchSong(params[0] as never, strArg(params[1]), params[2] === true);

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
        return s.rooms.setMemberPerms(
          strArg(params[0]),
          strArg(params[1]) as never,
          (params[2] as number | null | undefined) ?? null
        );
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
        return sessionView(s);
      case "auth:continueGuest":
        return s.transition.serializeData(async () => {
          const name = s.validators.normalizeDisplayName(textArg(params[0]) ?? "");
          const problem = name ? s.validators.displayNameProblem(name) : null;
          if (problem) throw new Error(problem);
          await s.transition.changeOwner("guest", false);
          s.downloaded.noteLibrary(null);
          s.sync.resetSyncState();
          s.stats.reloadStore();
          const info = await s.auth.continueAsGuest(name || undefined);
          emitEvent("auth:changed", info);
          return info;
        });
      case "auth:clearGuestProfile":
        return s.auth.clearGuestProfile();
      case "auth:usernameAvailable": {
        const username = strArg(params[0]);
        const problem = s.auth.validateUsername(username);
        if (problem) return { available: false, reason: problem };
        try {
          return { available: await s.auth.usernameAvailableToUser(username, s.auth.sessionInfo().userId) };
        } catch (err) {
          return { available: null, reason: err instanceof Error ? err.message : "Network error" };
        }
      }
      case "auth:setUsername":
        return s.auth.setUsername(strArg(params[0]), textArg(params[1]));
      case "auth:skipUsername":
        return s.auth.skipUsernameClaim(textArg(params[0]));
      case "auth:signUp":
        return s.auth.signUp(strArg(params[0]), strArg(params[1]), strArg(params[2]));
      case "auth:signIn":
        return s.auth.signIn(strArg(params[0]), strArg(params[1]));
      case "auth:signInGoogle":
        return s.transition.serializeData(async () => {
          await s.persist.drainWrites();
          await s.rooms.leaveRoom().catch(() => undefined);
          const previous = s.transition.currentOwner();
          const info = await s.auth.signInGoogle();
          if (info.isNewAccount) {
            await s.auth.signOut();
            throw new Error(
              "No ByTune account uses that Google account. Go back and choose Continue with Google."
            );
          }
          await s.transition.changeOwner(info.userId ?? "guest", false);
          s.downloaded.noteLibrary(null);
          s.rooms.forgetAccount();
          s.rooms.bindRoomsAccount(() => roomsAccountNow(s));
          if (previous !== info.userId) {
            s.sync.resetSyncState(info.userId ?? undefined);
            s.stats.reloadStore();
          }
          await s.auth.syncDisplayName().catch(() => undefined);
          await s.sync.syncNowExclusive().catch((err) => {
            console.warn("[ios-backend] legacy login sync failed:", err instanceof Error ? err.message : String(err));
            s.sync.noteSyncFailure(err);
          });
          await flushAndReload(s);
          return sessionView(s);
        });
      case "auth:signInDrive":
        return s.transition.serializeData(async () => {
          await s.persist.drainWrites();
          await s.rooms.leaveRoom().catch(() => undefined);
          const previous = s.transition.currentOwner();
          const { identity } = await s.google.signIn();
          const userId = `google:${identity.sub}`;
          const cloud = cloudFor(s, userId);
          let inDrive = false;
          try {
            inDrive = await cloud.hasData();
          } catch (err) {
            console.warn("[ios-backend] Drive hasData check failed:", err instanceof Error ? err.message : String(err));
          }
          const migrateGuest = previous === "guest" && !inDrive;
          const rawName = (inDrive ? await cloud.name().catch(() => null) : null) ?? identity.name;
          const name = rawName ? s.validators.normalizeDisplayName(rawName) || undefined : undefined;
          await s.auth.setDriveProfile({
            userId,
            email: identity.email,
            displayName: name,
            avatarUrl: identity.picture,
          });
          await s.transition.changeOwner(userId, migrateGuest);
          s.downloaded.noteLibrary(null);
          s.rooms.forgetAccount();
          s.rooms.bindRoomsAccount(() => roomsAccountNow(s));
          if (previous !== userId) {
            s.sync.resetSyncState(userId);
            s.stats.reloadStore();
          }
          s.sync.bindDriveCloud(() => currentDrive(s));
          try {
            await s.sync.syncNowExclusive();
          } catch (err) {
            console.warn("[ios-backend] first Drive sync failed:", err instanceof Error ? err.message : String(err));
            s.sync.noteSyncFailure(err);
          }
          if (name && !inDrive) await cloud.setName(name).catch(() => undefined);
          s.sync.startWatching(isDocVisible);
          await flushAndReload(s);
          return sessionView(s);
        });
      case "auth:moveToDrive":
        return s.transition.serializeData(async () => {
          const before = s.auth.sessionInfo();
          if (before.mode !== "account" || before.kind !== "supabase") {
            throw new Error("There's no ByTune account to move.");
          }
          await s.persist.drainWrites();
          await s.rooms.leaveRoom().catch(() => undefined);
          await s.sync.syncNowExclusive().catch((err) => {
            console.warn("[ios-backend] pre-move sync failed:", err instanceof Error ? err.message : String(err));
          });
          const server = s.auth.legacyAccount();
          const hint = s.auth.legacyEmail();
          const { identity } = await s.google.signIn(hint ? { loginHint: hint } : {});
          const userId = `google:${identity.sub}`;
          const cloud = cloudFor(s, userId);
          const remoteName = await cloud.name().catch(() => null);
          const name =
            before.displayName ??
            remoteName ??
            (identity.name ? s.validators.normalizeDisplayName(identity.name) || undefined : undefined);
          const previousOwner = s.transition.currentOwner();
          await s.auth.setDriveProfile({
            userId,
            email: identity.email,
            displayName: name ?? undefined,
            avatarUrl: identity.picture,
            legacyUserId: server?.userId,
          });
          await s.transition.adoptOwner(userId);
          s.downloaded.noteLibrary(null);
          s.rooms.forgetAccount();
          s.rooms.bindRoomsAccount(() => roomsAccountNow(s));
          await s.spotify.moveSpotify(previousOwner, userId);
          await s.appleMusic.moveAppleMusic(previousOwner, userId);
          s.sync.resetSyncState(userId);
          s.stats.reloadStore();
          s.sync.bindDriveCloud(() => currentDrive(s));
          try {
            await s.sync.syncNowExclusive();
          } catch (err) {
            console.warn("[ios-backend] move Drive sync failed:", err instanceof Error ? err.message : String(err));
            s.sync.noteSyncFailure(err);
          }
          if (name && name !== remoteName) await cloud.setName(name).catch(() => undefined);
          s.sync.startWatching(isDocVisible);
          await flushAndReload(s);
          return sessionView(s);
        });
      case "auth:cancelGoogle":
        s.google.cancelSignIn();
        return null;
      case "auth:setDisplayName": {
        const info = await s.auth.setDisplayName(textArg(params[0]) ?? "");
        if (info.kind === "drive" && info.userId && info.displayName) {
          await currentDrive(s)?.setName(info.displayName).catch(() => undefined);
          const room = await s.roomsAuth.currentRoomsAccount(info.userId).catch(() => null);
          if (room) await shareProfileWithRooms(s, room, info.displayName);
        }
        return sessionView(s);
      }
      case "auth:setRoomAvatarPrivacy": {
        if (typeof params[0] !== "boolean") throw new Error("Invalid avatar privacy setting.");
        const show = params[0];
        const info = s.auth.sessionInfo();
        if (info.mode !== "account" || !info.userId) return sessionView(s);
        if (info.kind === "drive") {
          const existing = await s.roomsAuth.currentRoomsAccount(info.userId).catch(() => null);
          const account = existing ?? (s.rooms.roomView().state ? await s.roomsAuth.roomsAccount(info.userId) : null);
          if (account) await shareProfileWithRooms(s, account, info.displayName, { showAvatar: show, strict: true });
        } else {
          const c = s.auth.getClient();
          if (c) {
            await shareProfileWithRooms(s, { client: c, userId: info.userId }, info.displayName ?? info.username, {
              showAvatar: show,
              strict: true,
            });
          }
        }
        return sessionView(s);
      }
      case "auth:signOut":
        return s.transition.serializeData(async () => {
          s.sync.stopWatching();
          await s.persist.drainWrites();
          await s.rooms.leaveRoom().catch(() => undefined);
          if (s.auth.readProfile()?.kind === "drive") {
            await s.roomsAuth.signOut().catch(() => undefined);
            await s.google.signOut().catch(() => undefined);
          }
          driveCloud = null;
          s.rooms.forgetAccount();
          const info = await s.auth.signOut();
          await s.transition.changeOwner("guest", false);
          s.downloaded.noteLibrary(null);
          s.sync.resetSyncState();
          s.stats.reloadStore();
          await s.persist.drainWrites().catch(() => undefined);
          await getPlatformRuntime().flushPendingWrites?.();
          emitEvent("auth:changed", info);
          return info;
        });
      case "sync:status":
        return s.sync.syncStatus();
      case "sync:now":
        try {
          return await s.sync.syncNow();
        } catch (err) {
          console.warn("[ios-backend] sync error:", err instanceof Error ? err.message : String(err));
          throw err;
        }
      case "sync:backupNow":
        try {
          return await s.sync.backupNow();
        } catch (err) {
          console.warn("[ios-backend] backup sync error:", err instanceof Error ? err.message : String(err));
          throw err;
        }
      case "sync:restoreNow":
        try {
          return await s.sync.restoreNow();
        } catch (err) {
          console.warn("[ios-backend] restore sync error:", err instanceof Error ? err.message : String(err));
          throw err;
        }

      // Downloads (delegated to Rust Tokio streaming + lofty tagging)
      case "app:defaultDownloadDir":
        return getPlatformRuntime().getPaths().downloads;
      case "download:start": {
        const track = params[0] as { id: string; title: string; artist: string; album?: string; thumb?: string };
        const dir = typeof params[1] === "string" && params[1] ? params[1] : getPlatformRuntime().getPaths().downloads;
        const quality = typeof params[2] === "string" ? params[2] : undefined;
        const maxKbps = quality === "low" ? 64 : quality === "medium" ? 128 : undefined;
        const stream = await s.music.resolveStream(track.id, true, maxKbps, true);
        const ext = /webm|opus/i.test(stream.mime) ? "opus" : "m4a";
        const safeName =
          `${track.artist} - ${track.title}`.replace(/[\\/:*?"<>|]/g, " ").trim().slice(0, 120) || track.id;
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
        throw new Error(`Unsupported mobile backend RPC method: ${method}`);
    }
  }

  function handleHostEvent(event: string, payload: unknown): void {
    if (event === "auth:oauthCallback") {
      emitEvent("auth:oauthCallback", payload);
    }
  }

  return { boot, dispatch, handleHostEvent };
}
