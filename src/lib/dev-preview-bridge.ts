/**
 * Browser dev-preview adapter for `window.bytune` (`ByTuneApi`).
 *
 * Active ONLY when running in Vite dev mode outside Tauri (and not on the
 * outer `?preview=ios` workbench page). Routes all sidecar RPCs, SSE push
 * events, localart:// artwork, and HTTP Range audio streams through
 * `/__bytune_preview/*` -> `scripts/dev-preview-server.mjs`.
 *
 * Also bridges Now Playing metadata, position, and remote commands between
 * the simulated iPhone/iPad iframe and the DevicePreviewShell Lockscreen widget.
 */
import type { ByTuneApi, LocalTrack, UpdateState } from "../shared/api";
import type {
  ApplePlaylistInfo,
  AppleStatus,
  ArtistArtwork,
  DiscordActivityPayload,
  DiscordJoinRequest,
  DiscordRpcStatus,
  DownloadProgress,
  ImportedPlaylist,
  ImportSong,
  MoodPage,
  PodcastPage,
  PodcastShelf,
  RadioPage,
  RoomChange,
  RoomCreateOptions,
  RoomEphemeralEvent,
  RoomEphemeralInput,
  RoomMemberRole,
  RoomSettingsPatch,
  RoomView,
  SearchSuggestion,
  SpotifyPlaylistInfo,
  SpotifyStatus,
  Track,
} from "../types";
import { isTauriRuntime } from "./tauri-bridge";
import type { WindowActivity } from "./windowActivity";

const PREVIEW_BASE = "/__bytune_preview";

function base64ToBytes(b64: unknown): Uint8Array | null {
  if (typeof b64 !== "string" || !b64) return null;
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function detectPreviewPlatform(): string {
  if (typeof window === "undefined") return "win32";
  const params = new URLSearchParams(window.location.search);
  const qp = params.get("platform")?.toLowerCase();
  if (qp === "ios" || qp === "ipados" || qp === "win32" || qp === "darwin" || qp === "linux") {
    return qp;
  }
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (/\b(iPhone|iPod)\b/i.test(ua)) return "ios";
  if (/\biPad\b/i.test(ua)) return "ipados";
  if (/\bMacintosh\b/i.test(ua) && (navigator.maxTouchPoints || 0) > 1) return "ipados";
  return "ios";
}

function installLocalArtPreviewHook(): void {
  if (typeof HTMLImageElement === "undefined") return;
  const rewrite = (value: string): string =>
    /^localart:\/\//i.test(value)
      ? `${PREVIEW_BASE}/localart/${value.slice("localart://".length).replace(/^\/+/, "")}`
      : value;

  const desc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  if (desc?.set && desc.get) {
    Object.defineProperty(HTMLImageElement.prototype, "src", {
      configurable: true,
      enumerable: desc.enumerable,
      get() {
        return desc.get!.call(this);
      },
      set(val: string) {
        desc.set!.call(this, typeof val === "string" ? rewrite(val) : val);
      },
    });
  }
  const origSetAttribute = HTMLImageElement.prototype.setAttribute;
  HTMLImageElement.prototype.setAttribute = function (name: string, value: string): void {
    if (name.toLowerCase() === "src" && typeof value === "string") {
      return origSetAttribute.call(this, name, rewrite(value));
    }
    return origSetAttribute.call(this, name, value);
  };
}

function createEventBus() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  let source: EventSource | null = null;

  const ensureSource = (): void => {
    if (source || typeof EventSource === "undefined") return;
    source = new EventSource(`${PREVIEW_BASE}/events`);
    source.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data) as { event?: string; payload?: unknown };
        if (!msg?.event) return;
        if (msg.event === "host:reloadMain") {
          window.location.reload();
          return;
        }
        const set = listeners.get(msg.event);
        if (set) {
          for (const cb of set) cb(msg.payload);
        }
      } catch {
        /* ignore malformed frame */
      }
    };
  };

  const subscribe = <T>(eventName: string, cb: (payload: T) => void): (() => void) => {
    ensureSource();
    let set = listeners.get(eventName);
    if (!set) {
      set = new Set();
      listeners.set(eventName, set);
    }
    const wrapped = (payload: unknown) => cb(payload as T);
    set.add(wrapped);
    return () => {
      set?.delete(wrapped);
    };
  };

  return { subscribe };
}

async function rpc<T = unknown>(method: string, ...params: unknown[]): Promise<T> {
  const res = await fetch(`${PREVIEW_BASE}/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; error?: string };
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `Preview RPC failed: ${method} (${res.status})`);
  }
  return data.result as T;
}

function createDevPreviewApi(platform: string): ByTuneApi {
  const { subscribe } = createEventBus();

  let documentScopePromise: Promise<string> | null = null;
  const documentScope = (): Promise<string> => {
    if (documentScopePromise === null) {
      documentScopePromise = rpc<string>("data:scope");
      documentScopePromise.catch(() => {
        documentScopePromise = null;
      });
    }
    return documentScopePromise;
  };

  let activityRev = 0;
  const currentActivity = (): WindowActivity => {
    const visible = typeof document === "undefined" ? true : document.visibilityState !== "hidden";
    const focused = typeof document === "undefined" ? true : document.hasFocus();
    return {
      windowId: 1,
      revision: ++activityRev,
      visible,
      focused,
      minimized: false,
      state: !visible ? "hidden" : focused ? "focused" : "unfocused",
    };
  };

  const mediaListeners = new Set<(a: { action: string; seekTime?: number }) => void>();
  if (typeof window !== "undefined") {
    window.addEventListener("message", (evt) => {
      if (evt.origin !== window.location.origin) return;
      const msg = evt.data as { type?: string; action?: string; seekTime?: number } | null;
      if (msg?.type === "bytune:preview:media-action" && typeof msg.action === "string") {
        for (const cb of mediaListeners) cb({ action: msg.action, seekTime: msg.seekTime });
      }
    });
  }

  const postToWorkbench = (payload: Record<string, unknown>): void => {
    if (typeof window === "undefined" || window.parent === window) return;
    try {
      window.parent.postMessage(payload, window.location.origin);
    } catch {
      /* ignore cross-frame issues */
    }
  };

  const api: ByTuneApi = {
    platform,
    versions: {
      app: "1.5.0-preview",
      chrome: "",
      node: "",
    },

    // Music
    search: (query: string, light = false) => rpc("music:search", query, light),
    searchPage: (query: string, filter: string) => rpc("music:searchPage", query, filter),
    searchMore: (token: string, filter: string) => rpc("music:searchMore", token, filter),
    suggestions: (query: string): Promise<{ items: SearchSuggestion[] }> => rpc("music:suggestions", query),
    getAlbum: (id: string) => rpc("music:album", id),
    getArtist: (id: string, expandSongs?: boolean) => rpc("music:artist", id, expandSongs),
    getPlaylist: (id: string) => rpc("music:playlist", id),
    getPlaylistPage: (id: string) => rpc("music:playlistPage", id),
    getHome: () => rpc("music:home"),
    getRadio: (id: string, token?: string): Promise<RadioPage> => rpc("music:radio", id, token),
    getCharts: () => rpc("music:charts"),
    getMoods: () => rpc("music:moods"),
    getMoodCovers: (browseId: string, params: string): Promise<string[]> =>
      rpc("music:moodCovers", browseId, params),
    getMoodPage: (browseId: string, params: string): Promise<MoodPage> =>
      rpc("music:moodPage", browseId, params),
    marketInfo: () => rpc("market:current"),
    getLyrics: (track) => rpc("music:lyrics", track),
    enrichDurations: (ids: string[]) => rpc("music:enrich", ids),
    playbackEvent: (event) => {
      void rpc("playback:event", event).catch(() => undefined);
    },
    statsSummary: (period: string) => rpc("stats:summary", period),
    getStreamUrl: async (id: string, forceRotate = false, quality?: string) => {
      if (forceRotate) {
        await fetch(`${PREVIEW_BASE}/stream-retry`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id }),
        }).catch(() => undefined);
      }
      const q = new URLSearchParams({ id });
      if (forceRotate) q.set("retry", Date.now().toString(16));
      if (quality === "low") q.set("kbps", "64");
      return `${window.location.origin}${PREVIEW_BASE}/stream?${q.toString()}`;
    },

    // Local library & artwork
    localLibrary: () => rpc("library:get"),
    scanLibrary: (filterNonMusic = true) => rpc("library:scan", filterNonMusic),
    setLibraryFolders: (folders: string[]) => rpc("library:setFolders", folders),
    addLibraryFolders: (paths: string[]) => rpc("library:addFolders", paths),
    renameLibraryFolder: (folderPath: string, displayName: string) =>
      rpc("library:renameFolder", folderPath, displayName),
    removeLibraryFolder: (folderPath: string) => rpc("library:removeFolder", folderPath),
    libraryFolderStatuses: () => rpc("library:folderStatuses"),
    localTrackUrl: async (id: string) => {
      const res = await fetch(`${PREVIEW_BASE}/local-track-url?id=${encodeURIComponent(id)}`);
      const data = (await res.json().catch(() => ({}))) as { found?: boolean };
      if (!data.found) return null;
      return `${window.location.origin}${PREVIEW_BASE}/stream?lid=${encodeURIComponent(id)}`;
    },
    localArtBytes: async (thumb: string) => base64ToBytes(await rpc("library:artbytes", thumb)),
    remoteArtBytes: async (url: string) => base64ToBytes(await rpc("art:remoteBytes", url)),
    getCanvas: (q) => rpc("canvas:get", q),
    getArtistArtwork: (name: string, animate: boolean): Promise<ArtistArtwork | null> =>
      rpc("canvas:artistArtwork", name, animate),

    // Updates (no-op in preview)
    updateState: async (): Promise<UpdateState> => ({
      status: "current",
      current: "1.5.0",
      installs: false,
      page: "",
    }),
    checkForUpdates: async () => undefined,
    installUpdate: async () => undefined,
    restartToUpdate: async () => undefined,
    onUpdateState: () => () => undefined,

    // Window controls & activity
    getWindowActivity: async () => currentActivity(),
    onWindowActivity: (cb) => {
      const fire = () => cb(currentActivity());
      window.addEventListener("focus", fire);
      window.addEventListener("blur", fire);
      document.addEventListener("visibilitychange", fire);
      return () => {
        window.removeEventListener("focus", fire);
        window.removeEventListener("blur", fire);
        document.removeEventListener("visibilitychange", fire);
      };
    },
    windowMinimize: () => undefined,
    windowMaximizeToggle: () => undefined,
    windowClose: () => undefined,
    isMaximized: async () => false,
    introDone: () => undefined,
    naturalScrolling: async () => true,
    setOverlayChrome: async () => undefined,
    setFullScreen: async () => true,
    onMaximizeChange: () => () => undefined,
    onFullScreenChange: () => () => undefined,

    // PiP (desktop-only)
    pipToggle: async () => false,
    pipIsOpen: async () => false,
    pipClose: () => undefined,
    pipMinimize: () => undefined,
    pipSetCompact: () => undefined,
    pipShowMain: () => undefined,
    pipSendState: () => undefined,
    pipSendCommand: () => undefined,
    onPipState: () => () => undefined,
    onPipCommand: () => () => undefined,
    onPipOpenChange: () => () => undefined,
    onPipNeedState: () => () => undefined,
    onPipCursorInside: () => () => undefined,

    // Persistence
    readData: async (name: string) => {
      try {
        return await rpc("data:read", name, await documentScope());
      } catch {
        return null;
      }
    },
    writeData: async (name: string, data: unknown) => {
      const scope = await documentScope();
      return rpc("data:write", name, data, scope);
    },
    resetData: () => rpc("app:resetData"),

    // Backup & Playlist export/import
    backupExport: () => rpc("backup:export"),
    backupImport: () => rpc("backup:import"),
    playlistExport: async () => ({ cancelled: true }),
    playlistImport: async () => null,

    // Spotify & Apple Music
    spotifyPublicPlaylist: (link: string): Promise<ImportedPlaylist> => rpc("spotify:publicPlaylist", link),
    applePublicPlaylist: (link: string): Promise<ImportedPlaylist> => rpc("apple:publicPlaylist", link),
    appleStatus: (): Promise<AppleStatus> => rpc("apple:status"),
    appleConnect: (): Promise<AppleStatus> => rpc("apple:status"),
    appleDisconnect: (): Promise<AppleStatus> => rpc("apple:disconnect"),
    applePlaylists: (): Promise<ApplePlaylistInfo[]> => rpc("apple:playlists"),
    applePlaylist: (id: string): Promise<ImportedPlaylist> => rpc("apple:playlist", id),
    spotifyStatus: (): Promise<SpotifyStatus> => rpc("spotify:status"),
    spotifyConnect: (): Promise<SpotifyStatus> => rpc("spotify:status"),
    spotifyDisconnect: (): Promise<SpotifyStatus> => rpc("spotify:disconnect"),
    spotifyPlaylists: (): Promise<SpotifyPlaylistInfo[]> => rpc("spotify:playlists"),
    spotifyPlaylist: (id: string): Promise<ImportedPlaylist> => rpc("spotify:playlist", id),
    matchSong: (song: ImportSong, prefer: string, force?: boolean): Promise<Track | null> =>
      force ? rpc("match:song", song, prefer, true) : rpc("match:song", song, prefer),

    // Rooms
    roomCurrent: (): Promise<RoomView> => rpc("room:current"),
    roomCreate: (opts?: RoomCreateOptions): Promise<RoomView> => (opts ? rpc("room:create", opts) : rpc("room:create")),
    roomJoin: (code: string): Promise<RoomView> => rpc("room:join", code),
    roomLeave: (): Promise<RoomView> => rpc("room:leave"),
    roomUpdate: (change: RoomChange): Promise<RoomView> => rpc("room:update", change),
    roomHostOnly: (on: boolean): Promise<RoomView> => rpc("room:hostOnly", on),
    roomUpdateSettings: (patch: RoomSettingsPatch): Promise<RoomView> => rpc("room:updateSettings", patch),
    roomSetMemberPerms: (userId: string, role: RoomMemberRole, permsOverride?: number | null): Promise<RoomView> =>
      rpc("room:setMemberPerms", userId, role, permsOverride ?? null),
    roomVoteSkip: (): Promise<RoomView> => rpc("room:voteSkip"),
    roomBroadcastEphemeral: (input: RoomEphemeralInput): Promise<RoomEphemeralEvent> =>
      rpc("room:broadcastEphemeral", input),
    roomResync: (): Promise<RoomView> => rpc("room:resync"),
    roomMakeHost: (userId: string): Promise<RoomView> => rpc("room:makeHost", userId),
    roomRemove: (userId: string): Promise<RoomView> => rpc("room:remove", userId),
    roomStash: (snapshot: unknown): Promise<void> => rpc("room:stash", snapshot),
    roomUnstash: (): Promise<unknown> => rpc("room:unstash"),
    roomTakeInvite: async () => null,
    onRoomState: (cb: (view: RoomView) => void) => subscribe("room:state", cb),
    onRoomEphemeral: (cb: (event: RoomEphemeralEvent) => void) => subscribe("room:ephemeral", cb),
    onRoomInvite: (cb: () => void) => subscribe("room:invite", () => cb()),

    // Discord RPC (disabled cleanly on iOS/preview)
    discordRpcUpdateConfig: async (): Promise<DiscordRpcStatus> => ({
      status: "disabled",
      hasClientId: false,
    }),
    discordRpcSetActivity: async (_activity: DiscordActivityPayload | null) => undefined,
    discordRpcClearActivity: async () => undefined,
    discordRpcGetStatus: async (): Promise<DiscordRpcStatus> => ({
      status: "disabled",
      hasClientId: false,
    }),
    discordRpcReconnect: async () => undefined,
    discordRpcReplyJoinRequest: async () => undefined,
    discordRpcTakePendingJoin: async () => null,
    onDiscordRpcStatus: () => () => undefined,
    onDiscordRpcJoin: () => () => undefined,
    onDiscordRpcJoinRequest: (_cb: (req: Omit<DiscordJoinRequest, "receivedAt">) => void) => () => undefined,

    // Replay & podcasts
    saveReplayImage: async () => ({ cancelled: true }),
    copyReplayImage: async () => false,
    localGainDb: (id: string): Promise<number | null> => rpc("local:gainDb", id),
    getPodcast: (id: string): Promise<PodcastPage> => rpc("music:podcast", id),
    getPodcasts: (): Promise<PodcastShelf[]> => rpc("music:podcasts"),

    // Auth & Sync
    authGetSession: () => rpc("auth:getSession"),
    authSignUp: (username: string, password: string, displayName: string) =>
      rpc("auth:signUp", username, password, displayName),
    authSignIn: (username: string, password: string) => rpc("auth:signIn", username, password),
    authSignInGoogle: () => rpc("auth:signInGoogle"),
    authSignInDrive: () => rpc("auth:signInDrive"),
    authMoveToDrive: () => rpc("auth:moveToDrive"),
    authCancelGoogle: () => rpc("auth:cancelGoogle"),
    authContinueGuest: (displayName?: string) => rpc("auth:continueGuest", displayName),
    authClearGuestProfile: () => rpc("auth:clearGuestProfile"),
    authUsernameAvailable: (username: string) => rpc("auth:usernameAvailable", username),
    authSetUsername: (username: string, displayName?: string) => rpc("auth:setUsername", username, displayName),
    authSkipUsername: (displayName?: string) => rpc("auth:skipUsername", displayName),
    authSetDisplayName: (name: string) => rpc("auth:setDisplayName", name),
    authSetRoomAvatarPrivacy: (show: boolean) => rpc("auth:setRoomAvatarPrivacy", show),
    authSignOut: () => rpc("auth:signOut"),
    onAuthChanged: (cb) => subscribe("auth:changed", cb),
    syncStatus: () => rpc("sync:status"),
    syncNow: () => rpc("sync:now"),
    syncBackupNow: () => rpc("sync:backupNow"),
    syncRestoreNow: () => rpc("sync:restoreNow"),
    onSyncRestored: (cb) => subscribe("sync:restored", cb),

    // Menu & Media controls (bridged to DevicePreviewShell Lockscreen widget)
    onMenuCommand: () => () => undefined,
    menuPushState: (state) => {
      postToWorkbench({ type: "bytune:preview:media", kind: "status", ...state });
    },
    mediaSetMetadata: (track) => {
      postToWorkbench({ type: "bytune:preview:media", kind: "metadata", track });
    },
    mediaSetPosition: (position: number, duration: number) => {
      postToWorkbench({ type: "bytune:preview:media", kind: "position", position, duration });
    },
    onMediaAction: (cb) => {
      mediaListeners.add(cb);
      return () => {
        mediaListeners.delete(cb);
      };
    },

    // Opened audio files
    takeOpenedFiles: async () => [],
    onFilesOpened: () => () => undefined,
    openedFiles: (): Promise<LocalTrack[]> => rpc("library:opened"),
    forgetOpenedFile: (id: string): Promise<LocalTrack[]> => rpc("library:forgetOpened", id),

    // Filesystem helpers
    defaultDownloadDir: () => rpc("app:defaultDownloadDir"),
    pickFolder: async () => null,
    revealPath: async () => undefined,
    openPath: async () => "",

    // Downloads
    startDownload: (track: Track, dir?: string, quality?: string, exportCompat?: boolean) =>
      rpc("download:start", track, dir, quality, exportCompat),
    cancelDownload: (id: string) => rpc("download:cancel", id),
    downloadQueue: () => rpc("download:queue"),
    onDownloadEvent: (cb) => subscribe("download:event", cb),
    onDownloadProgress: (cb: (p: DownloadProgress) => void) => subscribe("download:progress", cb),
  };

  return api;
}

export function installDevPreviewBridge(): void {
  if (!import.meta.env.DEV) return;
  if (typeof window === "undefined") return;
  if (isTauriRuntime() || window.bytune) return;
  const params = new URLSearchParams(window.location.search);
  if (params.get("preview") === "ios") return;

  const platform = detectPreviewPlatform();
  window.__BYTUNE_RUNTIME__ = {
    platform,
    versions: { app: "1.5.0-preview" },
  };
  window.bytune = createDevPreviewApi(platform);
  installLocalArtPreviewHook();
}

installDevPreviewBridge();
