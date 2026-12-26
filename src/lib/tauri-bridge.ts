/**
 * Transparent Tauri v2 adapter for `window.bytune` (`ByTuneApi`).
 *
 * Exposes the full `ByTuneApi` interface (`src/shared/api.ts`) so
 * zero React components, Zustand stores, or CSS files need to change.
 *
 * Also installs a transparent `.app-drag` / `.app-no-drag` listener when
 * running in Tauri so frameless titlebar dragging and double-click maximize
 * work identically on Windows, macOS, and Linux without modifying any CSS or
 * JSX.
 */
import { invoke as rawInvoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { appendDurationHint } from "./audio-duration";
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
import type { WindowActivity } from "./windowActivity";

interface InjectedRuntime {
  platform?: string;
  versions?: {
    app?: string;
    chrome?: string;
    node?: string;
    tauri?: string;
  };
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    __BYTUNE_RUNTIME__?: InjectedRuntime;
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function detectPlatformFallback(): string {
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent || "";
    const isIPad = /iPad/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (isIPad) return "ipados";
    if (/iPhone|iPod/i.test(ua)) return "ios";
    if (/Android/i.test(ua)) return "android";
    if (/Linux/i.test(ua)) return "linux";
  }
  return "win32";
}

function base64ToBytes(b64: unknown): Uint8Array | null {
  if (typeof b64 !== "string" || !b64) return null;
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Subscribe to a Tauri event with a synchronous unsubscribe function even if
 * unsubscribed before the async `listen()` promise resolves.
 */
function subscribe<T>(eventName: string, cb: (payload: T) => void): () => void {
  let disposed = false;
  let unlisten: UnlistenFn | null = null;
  void listen<T>(eventName, (event) => {
    if (!disposed) cb(event.payload);
  })
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => undefined);
  return () => {
    disposed = true;
    unlisten?.();
    unlisten = null;
  };
}

/**
 * Wraps Tauri v2's `invoke` so string rejections become real `Error` instances
 * (matching the `Error` contract expected by `ipcMessage` and `catch` blocks).
 */
function invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return rawInvoke<T>(cmd, args).catch((err: unknown) => {
    if (err instanceof Error) throw err;
    throw new Error(typeof err === "string" ? err : String(err ?? "IPC call failed"));
  });
}

function sidecarFallbackRemoved<T = unknown>(method: string, ...params: unknown[]): Promise<T> {
  return invoke<T>("sidecar_call", { method, params });
}
void sidecarFallbackRemoved;

function fireAndForget(promise: Promise<unknown>): void {
  void promise.catch(() => undefined);
}

function createMobileBackendClient(platform: string) {
  let hostPromise: Promise<ReturnType<typeof import("../../backend/runtime/ios-backend").createIosBackendHost>> | null =
    null;
  const listeners = new Map<string, Set<(payload: unknown) => void>>();

  const emitLocal = (eventName: string, payload?: unknown): void => {
    if (eventName === "host:reloadMain" && typeof window !== "undefined") {
      window.location.reload();
      return;
    }
    const set = listeners.get(eventName);
    if (set) {
      for (const cb of [...set]) cb(payload);
    }
  };

  const ensureHost = () => {
    if (!hostPromise) {
      hostPromise = import("../../backend/runtime/ios-backend")
        .then(({ createIosBackendHost }) =>
          createIosBackendHost({
            invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => invoke<T>(cmd, args),
            emitEvent: emitLocal,
            target: platform === "ipados" || platform === "android" ? platform : "ios",
          })
        )
        .catch((err) => {
          hostPromise = null;
          throw err;
        });
    }
    return hostPromise;
  };

  return {
    async call<T = unknown>(method: string, params: unknown[]): Promise<T> {
      const host = await ensureHost();
      return (await host.dispatch(method, params)) as T;
    },
    on<T = unknown>(eventName: string, cb: (payload: T) => void): () => void {
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      const wrapped = (payload: unknown): void => cb(payload as T);
      set.add(wrapped);
      return () => {
        set?.delete(wrapped);
      };
    },
  };
}

const lastResolvedClient = new Map<string, string>();

export function getLastResolvedClient(id: string): string | undefined {
  return lastResolvedClient.get(id);
}

export function createTauriApi(runtime?: InjectedRuntime): ByTuneApi {
  const platform = runtime?.platform || detectPlatformFallback();
  const isMobilePlatform = platform === "ios" || platform === "ipados" || platform === "android";
  const mobileWorker = isMobilePlatform ? createMobileBackendClient(platform) : null;
  const sidecar = <T = unknown>(method: string, ...params: unknown[]): Promise<T> =>
    mobileWorker ? mobileWorker.call<T>(method, params) : invoke<T>("sidecar_call", { method, params });
  const subscribeEvent = <T>(eventName: string, cb: (payload: T) => void): (() => void) => {
    const offNative = subscribe<T>(eventName, cb);
    const offWorker = mobileWorker ? mobileWorker.on<T>(eventName, cb) : null;
    return () => {
      offNative();
      offWorker?.();
    };
  };
  const versions = {
    app: runtime?.versions?.app ?? "",
    chrome: runtime?.versions?.chrome ?? "",
    node: runtime?.versions?.node ?? "",
  };

  // Lazy document scope capture (so the PiP window never causes an unhandled
  // rejection on open).
  let documentScopePromise: Promise<string> | null = null;
  const documentScope = (): Promise<string> => {
    if (documentScopePromise === null) {
      documentScopePromise = sidecar<string>("data:scope");
      documentScopePromise.catch(() => {
        documentScopePromise = null;
      });
    }
    return documentScopePromise;
  };

  const api: ByTuneApi = {
    platform: platform as NodeJS.Platform,
    versions,

    // Music (sidecar runs youtubei.js + po-token)
    search: (query: string, light = false) => sidecar("music:search", query, light),
    searchPage: (query: string, filter: string) => sidecar("music:searchPage", query, filter),
    searchMore: (token: string, filter: string) => sidecar("music:searchMore", token, filter),
    suggestions: (query: string): Promise<{ items: SearchSuggestion[] }> => sidecar("music:suggestions", query),
    getAlbum: (id: string) => sidecar("music:album", id),
    getArtist: (id: string, expandSongs?: boolean) => sidecar("music:artist", id, expandSongs),
    getPlaylist: (id: string) => sidecar("music:playlist", id),
    getPlaylistPage: (id: string) => sidecar("music:playlistPage", id),
    getHome: () => sidecar("music:home"),
    getRadio: (id: string, token?: string): Promise<RadioPage> => sidecar("music:radio", id, token),
    getCharts: () => sidecar("music:charts"),
    getMoods: () => sidecar("music:moods"),
    getMoodCovers: (browseId: string, params: string): Promise<string[]> =>
      sidecar("music:moodCovers", browseId, params),
    getMoodPage: (browseId: string, params: string): Promise<MoodPage> =>
      sidecar("music:moodPage", browseId, params),
    marketInfo: () => sidecar("market:current"),
    getLyrics: (track: { id: string; title: string; artist: string; album?: string; duration?: number }) =>
      sidecar("music:lyrics", track),
    enrichDurations: (ids: string[]) => sidecar("music:enrich", ids),
    playbackEvent: (event: { type: string; track?: unknown; positionSec: number; playedSec: number; deltaMs: number }) =>
      fireAndForget(sidecar("playback:event", event)),
    statsSummary: (period: string) => sidecar("stats:summary", period),
    getStreamUrl: async (id: string, forceRotate = false, quality?: string) => {
      if (isMobilePlatform) {
        const maxKbps = quality === "low" ? 64 : undefined;
        if (forceRotate) {
          await sidecar("stream:retry", id).catch(() => undefined);
        }
        let resolved: { url?: string; mime?: string; durationSec?: number; client?: string } | null = null;
        try {
          resolved = await sidecar<{ url?: string; mime?: string; durationSec?: number; client?: string }>(
            "stream:resolve",
            id,
            forceRotate,
            maxKbps
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err ?? "stream resolve failed");
          console.error(`[bytune-ios] stream:resolve failed for ${id}: ${msg}`);
          throw err instanceof Error ? err : new Error(msg);
        }
        if (!resolved?.url) {
          const msg = `No playable stream URL resolved for ${id}`;
          console.error(`[bytune-ios] ${msg}`);
          throw new Error(msg);
        }
        if (resolved.mime && /webm|opus/i.test(resolved.mime) && !/mp4|aac/i.test(resolved.mime)) {
          console.warn(
            `[bytune-ios] Non-MP4 stream selected for ${id} (${resolved.mime}); the iOS player may reject this codec.`
          );
        }
        if (resolved.client) {
          lastResolvedClient.set(id, resolved.client);
          if (lastResolvedClient.size > 128) {
            const oldest = lastResolvedClient.keys().next().value;
            if (oldest !== undefined) lastResolvedClient.delete(oldest);
          }
        }
        const proxyUrl = await invoke<string>("music_stream", { id, forceRotate: false, quality });
        return appendDurationHint(proxyUrl, resolved.durationSec);
      }
      return invoke<string>("music_stream", { id, forceRotate, quality });
    },

    // Local library & artwork
    localLibrary: () => sidecar("library:get"),
    scanLibrary: (filterNonMusic = true) => sidecar("library:scan", filterNonMusic),
    setLibraryFolders: (folders: string[]) => sidecar("library:setFolders", folders),
    addLibraryFolders: (paths: string[]) => sidecar("library:addFolders", paths),
    renameLibraryFolder: (folderPath: string, displayName: string) =>
      sidecar("library:renameFolder", folderPath, displayName),
    removeLibraryFolder: (folderPath: string) => sidecar("library:removeFolder", folderPath),
    libraryFolderStatuses: () => sidecar("library:folderStatuses"),
    localTrackUrl: (id: string) => invoke<string | null>("library_track_url", { id }),
    localArtBytes: async (thumb: string) => base64ToBytes(await sidecar("library:artbytes", thumb)),
    remoteArtBytes: async (url: string) => base64ToBytes(await sidecar("art:remoteBytes", url)),
    getCanvas: (q: { title: string; artist: string; album?: string }) => sidecar("canvas:get", q),
    getArtistArtwork: (name: string, animate: boolean): Promise<ArtistArtwork | null> =>
      sidecar("canvas:artistArtwork", name, animate),

    // Updates (wired in Phase 3)
    updateState: (): Promise<UpdateState> => invoke("updates_state"),
    checkForUpdates: (): Promise<void> => invoke("updates_check"),
    installUpdate: (): Promise<void> => invoke("updates_install"),
    restartToUpdate: (): Promise<void> => invoke("updates_restart"),
    onUpdateState: (cb: (state: UpdateState) => void) => subscribeEvent("updates:changed", cb),

    // Window controls & activity (full OS wiring in Phase 3, core controls active now)
    getWindowActivity: (): Promise<WindowActivity> =>
      isMobilePlatform
        ? Promise.resolve({
            windowId: 0,
            revision: 0,
            visible: true,
            focused: true,
            minimized: false,
            state: "focused",
          })
        : invoke("window_activity_get"),
    onWindowActivity: (cb: (state: WindowActivity) => void) =>
      isMobilePlatform ? () => undefined : subscribe("window:activity", cb),
    windowMinimize: () => (isMobilePlatform ? undefined : fireAndForget(getCurrentWindow().minimize())),
    windowMaximizeToggle: () => (isMobilePlatform ? undefined : fireAndForget(getCurrentWindow().toggleMaximize())),
    windowClose: () => (isMobilePlatform ? undefined : fireAndForget(getCurrentWindow().close())),
    isMaximized: () => (isMobilePlatform ? Promise.resolve(false) : getCurrentWindow().isMaximized()),
    introDone: () => (isMobilePlatform ? undefined : fireAndForget(invoke("window_intro_done"))),
    naturalScrolling: (): Promise<boolean | null> =>
      isMobilePlatform ? Promise.resolve(true) : invoke("input_natural_scrolling"),
    setOverlayChrome: (visible: boolean) =>
      isMobilePlatform ? Promise.resolve(true) : invoke("window_set_overlay_chrome", { visible }),
    setFullScreen: (fs: boolean) =>
      isMobilePlatform
        ? Promise.resolve(false)
        : getCurrentWindow()
            .setFullscreen(fs === true)
            .then(() => true),
    onMaximizeChange: (cb: (maximized: boolean) => void) =>
      isMobilePlatform ? () => undefined : subscribe("window:maximized", cb),
    onFullScreenChange: (cb: (fullscreen: boolean) => void) =>
      isMobilePlatform ? () => undefined : subscribe("window:fullscreen", cb),
    logClientError: (source: string, message: string) => {
      if (platform !== "linux") return;
      fireAndForget(invoke("linux_log_error", { source: source.slice(0, 64), message: message.slice(0, 512) }));
    },

    // Miniplayer (PiP)
    pipToggle: () => invoke("pip_toggle"),
    pipIsOpen: () => invoke("pip_is_open"),
    pipClose: () => fireAndForget(invoke("pip_close")),
    pipMinimize: () => fireAndForget(invoke("pip_minimize")),
    pipSetCompact: (on: boolean) => fireAndForget(invoke("pip_set_compact", { on: on === true })),
    pipShowMain: () => fireAndForget(invoke("pip_show_main")),
    pipSendState: (snapshot: unknown) => fireAndForget(invoke("pip_send_state", { snapshot })),
    pipSendCommand: (command: unknown) => fireAndForget(invoke("pip_send_command", { command })),
    onPipState: (cb: (snapshot: unknown) => void) => subscribe("pip:state", cb),
    onPipCommand: (cb: (command: unknown) => void) => subscribe("pip:command", cb),
    onPipOpenChange: (cb: (open: boolean) => void) => subscribe("pip:open-changed", cb),
    onPipNeedState: (cb: () => void) => subscribe("pip:need-state", () => cb()),
    onPipCursorInside: (cb: (inside: boolean) => void) => subscribe("pip:cursor-inside", cb),

    // Persistence
    readData: async (name: string) => {
      try {
        return await sidecar("data:read", name, await documentScope());
      } catch {
        return null;
      }
    },
    writeData: async (name: string, data: unknown) => {
      const scope = await documentScope();
      return sidecar("data:write", name, data, scope);
    },
    resetData: () => sidecar("app:resetData"),

    // Backup & Playlist export/import
    backupExport: () => sidecar("backup:export"),
    backupImport: () => sidecar("backup:import"),
    playlistExport: (name: string, m3u8: string, json: string, csv?: string): Promise<{ path?: string; cancelled?: boolean }> =>
      invoke("playlist_export", { name, m3u8, json, csv: csv ?? null }),
    playlistImport: (): Promise<{ name: string; ext: string; text: string } | null> => invoke("playlist_import"),

    // Spotify & Apple Music
    spotifyPublicPlaylist: (link: string): Promise<ImportedPlaylist> => sidecar("spotify:publicPlaylist", link),
    applePublicPlaylist: (link: string): Promise<ImportedPlaylist> => sidecar("apple:publicPlaylist", link),
    appleStatus: (): Promise<AppleStatus> => sidecar("apple:status"),
    appleConnect: async (): Promise<AppleStatus> => {
      if (!isMobilePlatform) return invoke("apple_connect");
      const res = await invoke<{ token?: string; cancelled?: boolean }>("plugin:bytune-auth|apple_connect");
      if (res?.token) await sidecar("apple:adoptToken", res.token);
      return sidecar("apple:status");
    },
    appleDisconnect: (): Promise<AppleStatus> => sidecar("apple:disconnect"),
    applePlaylists: (): Promise<ApplePlaylistInfo[]> => sidecar("apple:playlists"),
    applePlaylist: (id: string): Promise<ImportedPlaylist> => sidecar("apple:playlist", id),
    spotifyStatus: (): Promise<SpotifyStatus> => sidecar("spotify:status"),
    spotifyConnect: async (): Promise<SpotifyStatus> => {
      if (!isMobilePlatform) return invoke("spotify_connect");
      const res = await invoke<{ cookie?: string; cancelled?: boolean }>("plugin:bytune-auth|spotify_connect");
      if (res?.cookie) await sidecar("spotify:adoptCookie", res.cookie);
      return sidecar("spotify:status");
    },
    spotifyDisconnect: (): Promise<SpotifyStatus> => sidecar("spotify:disconnect"),
    spotifyPlaylists: (): Promise<SpotifyPlaylistInfo[]> => sidecar("spotify:playlists"),
    spotifyPlaylist: (id: string): Promise<ImportedPlaylist> => sidecar("spotify:playlist", id),
    matchSong: (song: ImportSong, prefer: string, force?: boolean): Promise<Track | null> =>
      force ? sidecar("match:song", song, prefer, true) : sidecar("match:song", song, prefer),

    // Rooms
    roomCurrent: (): Promise<RoomView> => sidecar("room:current"),
    roomCreate: (opts?: RoomCreateOptions): Promise<RoomView> => (opts ? sidecar("room:create", opts) : sidecar("room:create")),
    roomJoin: (code: string): Promise<RoomView> => sidecar("room:join", code),
    roomLeave: (): Promise<RoomView> => sidecar("room:leave"),
    roomUpdate: (change: RoomChange): Promise<RoomView> => sidecar("room:update", change),
    roomHostOnly: (on: boolean): Promise<RoomView> => sidecar("room:hostOnly", on),
    roomUpdateSettings: (patch: RoomSettingsPatch): Promise<RoomView> => sidecar("room:updateSettings", patch),
    roomSetMemberPerms: (userId: string, role: RoomMemberRole, permsOverride?: number | null): Promise<RoomView> =>
      sidecar("room:setMemberPerms", userId, role, permsOverride ?? null),
    roomVoteSkip: (): Promise<RoomView> => sidecar("room:voteSkip"),
    roomBroadcastEphemeral: (input: RoomEphemeralInput): Promise<RoomEphemeralEvent> => sidecar("room:broadcastEphemeral", input),
    roomResync: (): Promise<RoomView> => sidecar("room:resync"),
    roomMakeHost: (userId: string): Promise<RoomView> => sidecar("room:makeHost", userId),
    roomRemove: (userId: string): Promise<RoomView> => sidecar("room:remove", userId),
    roomStash: (snapshot: unknown): Promise<void> => sidecar("room:stash", snapshot),
    roomUnstash: (): Promise<unknown> => sidecar("room:unstash"),
    roomTakeInvite: (): Promise<string | null> => invoke("room_take_invite"),
    onRoomState: (cb: (view: RoomView) => void) => subscribeEvent("room:state", cb),
    onRoomEphemeral: (cb: (event: RoomEphemeralEvent) => void) => subscribeEvent("room:ephemeral", cb),
    onRoomInvite: (cb: () => void) => subscribeEvent("room:invite", () => cb()),

    // Discord Rich Presence (native Rust IPC on Desktop; unsupported on iOS/iPadOS)
    discordRpcUpdateConfig: (enabled: boolean): Promise<DiscordRpcStatus> =>
      isMobilePlatform
        ? Promise.resolve({ status: "disabled", hasClientId: false })
        : invoke("discord_rpc_update_config", { enabled }),
    discordRpcSetActivity: (activity: DiscordActivityPayload | null): Promise<void> =>
      isMobilePlatform ? Promise.resolve() : invoke("discord_rpc_set_activity", { activity }),
    discordRpcClearActivity: (): Promise<void> =>
      isMobilePlatform ? Promise.resolve() : invoke("discord_rpc_clear_activity"),
    discordRpcGetStatus: (): Promise<DiscordRpcStatus> =>
      isMobilePlatform
        ? Promise.resolve({ status: "disabled", hasClientId: false })
        : invoke("discord_rpc_get_status"),
    discordRpcReconnect: (): Promise<void> =>
      isMobilePlatform ? Promise.resolve() : invoke("discord_rpc_reconnect"),
    discordRpcReplyJoinRequest: (userId: string, accept: boolean): Promise<void> =>
      isMobilePlatform ? Promise.resolve() : invoke("discord_rpc_reply_join_request", { userId, accept }),
    discordRpcTakePendingJoin: (): Promise<string | null> =>
      isMobilePlatform ? Promise.resolve(null) : invoke("discord_rpc_take_pending_join"),
    onDiscordRpcStatus: (cb: (status: DiscordRpcStatus) => void) =>
      isMobilePlatform ? () => undefined : subscribe("discord-rpc://status", cb),
    onDiscordRpcJoin: (cb: (payload: { code: string }) => void) =>
      isMobilePlatform ? () => undefined : subscribe("discord-rpc://join", cb),
    onDiscordRpcJoinRequest: (cb: (req: Omit<DiscordJoinRequest, "receivedAt">) => void) =>
      isMobilePlatform ? () => undefined : subscribe("discord-rpc://join-request", cb),

    // Replay image export/copy
    saveReplayImage: (png: Uint8Array, name: string): Promise<{ path?: string; cancelled?: boolean }> =>
      isMobilePlatform
        ? invoke("plugin:bytune-files|save_image_to_photos", { pngBase64: bytesToBase64(png), name })
        : invoke("replay_save_image", { pngBase64: bytesToBase64(png), name }),
    copyReplayImage: (png: Uint8Array): Promise<boolean> =>
      isMobilePlatform
        ? invoke("plugin:bytune-files|copy_image", { pngBase64: bytesToBase64(png) })
        : invoke("replay_copy_image", { pngBase64: bytesToBase64(png) }),

    // Local ReplayGain & Podcasts
    localGainDb: (id: string): Promise<number | null> => sidecar("local:gainDb", id),
    getPodcast: (id: string): Promise<PodcastPage> => sidecar("music:podcast", id),
    getPodcasts: (): Promise<PodcastShelf[]> => sidecar("music:podcasts"),

    // Accounts & Sync
    authGetSession: () => sidecar("auth:getSession"),
    authSignUp: (username: string, password: string, displayName: string) =>
      sidecar("auth:signUp", username, password, displayName),
    authSignIn: (username: string, password: string) => sidecar("auth:signIn", username, password),
    authSignInGoogle: () => sidecar("auth:signInGoogle"),
    authSignInDrive: () => sidecar("auth:signInDrive"),
    authMoveToDrive: () => sidecar("auth:moveToDrive"),
    authCancelGoogle: () => sidecar("auth:cancelGoogle"),
    authContinueGuest: (displayName?: string) => sidecar("auth:continueGuest", displayName),
    authClearGuestProfile: () => sidecar("auth:clearGuestProfile"),
    authUsernameAvailable: (username: string) => sidecar("auth:usernameAvailable", username),
    authSetUsername: (username: string, displayName?: string) => sidecar("auth:setUsername", username, displayName),
    authSkipUsername: (displayName?: string) => sidecar("auth:skipUsername", displayName),
    authSetDisplayName: (name: string) => sidecar("auth:setDisplayName", name),
    authSetRoomAvatarPrivacy: (show: boolean) => sidecar("auth:setRoomAvatarPrivacy", show),
    authSignOut: () => sidecar("auth:signOut"),
    onAuthChanged: (cb) => subscribeEvent("auth:changed", cb),
    syncStatus: () => sidecar("sync:status"),
    syncNow: () => sidecar("sync:now"),
    syncBackupNow: () => sidecar("sync:backupNow"),
    syncRestoreNow: () => sidecar("sync:restoreNow"),
    onSyncRestored: (cb) => subscribeEvent("sync:restored", cb),

    // Native menus & Windows media flyout (iOS uses plugin:bytune-audio directly)
    onMenuCommand: (cb: (command: string) => void) =>
      isMobilePlatform ? () => undefined : subscribe("menu:command", cb),
    menuPushState: (state: { playing: boolean; shuffle: boolean; repeat: "off" | "all" | "one" }) =>
      isMobilePlatform ? undefined : fireAndForget(invoke("menu_push_state", { state })),
    mediaSetMetadata: (track: { title: string; artist: string; album: string; thumb: string } | null) =>
      isMobilePlatform ? undefined : fireAndForget(invoke("media_set_metadata", { track })),
    mediaSetPosition: (position: number, duration: number) =>
      isMobilePlatform ? undefined : fireAndForget(invoke("media_set_position", { position, duration })),
    onMediaAction: (cb: (a: { action: string; seekTime?: number }) => void) =>
      isMobilePlatform ? () => undefined : subscribe("media:action", cb),

    // Audio files opened with ByTune
    takeOpenedFiles: (): Promise<{ tracks: LocalTrack[]; unplayable: string[] }[]> => isMobilePlatform
        ? invoke<string[]>("mobile_opened_take").then(async (paths) => (paths.length ? [await sidecar("files:open", paths)] : []))
        : invoke("files_take"),
    onFilesOpened: (cb: () => void) => subscribe("files:opened", () => cb()),
    openedFiles: (): Promise<LocalTrack[]> => sidecar("library:opened"),
    forgetOpenedFile: (id: string): Promise<LocalTrack[]> => sidecar("library:forgetOpened", id),

    // Filesystem helpers
    defaultDownloadDir: () => sidecar("app:defaultDownloadDir"),
    pickFolder: async () => {
      if (!isMobilePlatform) return invoke("app_pick_folder");
      const res = await invoke<{ path?: string | null } | null>("plugin:bytune-files|pick_folder");
      return res?.path ?? null;
    },
    revealPath: (p: string) => invoke("app_reveal_path", { path: p }),
    openPath: (p: string) => invoke("app_open_path", { path: p }),

    // Downloads
    startDownload: (track: Track, dir?: string, quality?: string, exportCompat?: boolean) =>
      sidecar("download:start", track, dir, quality, exportCompat),
    cancelDownload: (id: string) => sidecar("download:cancel", id),
    downloadQueue: () => sidecar("download:queue"),
    onDownloadEvent: (cb) => subscribeEvent("download:event", cb),
    onDownloadProgress: (cb: (p: DownloadProgress) => void) => subscribeEvent("download:progress", cb),
  };

  return api;
}

const DRAG_SELECTOR = ".app-drag, [data-tauri-drag]";
const NO_DRAG_SELECTOR =
  ".app-no-drag, [data-tauri-no-drag], button, a, input, textarea, select, [role='button'], [contenteditable='true']";

/** Minimum pointer travel before starting a GTK3/Wayland interactive move or resize grab. */
export const LINUX_DRAG_THRESHOLD_PX = 5;

export function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(NO_DRAG_SELECTOR));
}

export function shouldStartLinuxDrag(
  startX: number,
  startY: number,
  curX: number,
  curY: number,
  buttons: number,
  threshold = LINUX_DRAG_THRESHOLD_PX
): boolean {
  if ((buttons & 1) !== 1) return false;
  return Math.hypot(curX - startX, curY - startY) >= threshold;
}

export function isInDragRegion(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const dragAncestor = target.closest(DRAG_SELECTOR);
  if (!dragAncestor) return false;
  const noDrag = target.closest(NO_DRAG_SELECTOR);
  // Only opt out if the no-drag element lives inside (or equals) the drag region.
  return !noDrag || !dragAncestor.contains(noDrag);
}

type ResizeEdge = "North" | "South" | "East" | "West" | "NorthEast" | "NorthWest" | "SouthEast" | "SouthWest";

const RESIZE_CURSORS: Record<ResizeEdge, string> = {
  North: "n-resize",
  South: "s-resize",
  East: "e-resize",
  West: "w-resize",
  NorthEast: "ne-resize",
  NorthWest: "nw-resize",
  SouthEast: "se-resize",
  SouthWest: "sw-resize",
};

/** Pure hit-test for frameless Linux window resize borders. */
export function resizeEdgeAt(x: number, y: number, width: number, height: number, edge = 6): ResizeEdge | null {
  if (!(width > 0 && height > 0)) return null;
  const left = x <= edge;
  const right = x >= width - edge;
  const top = y <= edge;
  const bottom = y >= height - edge;
  if (top && left) return "NorthWest";
  if (top && right) return "NorthEast";
  if (bottom && left) return "SouthWest";
  if (bottom && right) return "SouthEast";
  if (top) return "North";
  if (bottom) return "South";
  if (left) return "West";
  if (right) return "East";
  return null;
}

/**
 * On Linux Wayland, GTK undecorated windows (`decorations(false)`) do not provide
 * compositor resize handles. This lightweight Linux-only edge adapter delegates
 * border drags to Tauri's `startResizeDragging()` without touching Windows/macOS.
 */
function installLinuxResizeAdapter(platform: string): void {
  if (platform !== "linux" || typeof document === "undefined") return;
  const isPip = new URLSearchParams(window.location.search).get("window") === "pip";
  let maximized = false;
  let fullscreen = false;
  const win = getCurrentWindow();
  void win.isMaximized().then((m) => (maximized = m)).catch(() => undefined);
  void win.isFullscreen().then((f) => (fullscreen = f)).catch(() => undefined);
  subscribe<boolean>("window:maximized", (m) => (maximized = m));
  subscribe<boolean>("window:fullscreen", (f) => (fullscreen = f));

  const edgeFor = (e: MouseEvent): ResizeEdge | null => {
    if (maximized || fullscreen) return null;
    // Compact PiP bar (320x110) has fixed dimensions (min == max).
    if (isPip && window.innerHeight < 175) return null;
    return resizeEdgeAt(e.clientX, e.clientY, window.innerWidth, window.innerHeight, 6);
  };

  let activeCursor = "";
  let pendingResize: { edge: ResizeEdge; x: number; y: number } | null = null;
  const clearCursor = (): void => {
    if (activeCursor !== "") {
      activeCursor = "";
      document.documentElement.style.cursor = "";
    }
  };
  const cancelPending = (): void => {
    pendingResize = null;
    clearCursor();
  };

  document.addEventListener(
    "mousemove",
    (e) => {
      if (pendingResize) {
        if ((e.buttons & 1) !== 1) {
          cancelPending();
          return;
        }
        if (shouldStartLinuxDrag(pendingResize.x, pendingResize.y, e.clientX, e.clientY, e.buttons)) {
          const edge = pendingResize.edge;
          pendingResize = null;
          clearCursor();
          fireAndForget(win.startResizeDragging(edge));
        }
        return;
      }
      if (e.buttons !== 0) return;
      const edge = isInteractiveTarget(e.target) ? null : edgeFor(e);
      const next = edge ? RESIZE_CURSORS[edge] : "";
      if (next !== activeCursor) {
        activeCursor = next;
        document.documentElement.style.cursor = next;
      }
    },
    { passive: true }
  );

  // On Wayland/GTK3, invoking `startResizeDragging()` synchronously on `mousedown` (0 px
  // threshold) can enter a pointer grab on a plain click or fight tiling compositors. Wait
  // for explicit drag movement (`>= 5px`) and never hijack interactive controls near edges.
  document.addEventListener(
    "mousedown",
    (e) => {
      if (e.button !== 0 || e.detail !== 1) return;
      if (isInteractiveTarget(e.target)) return;
      const edge = edgeFor(e);
      if (!edge) return;
      pendingResize = { edge, x: e.clientX, y: e.clientY };
    },
    true
  );

  window.addEventListener("mouseup", cancelPending, true);
  window.addEventListener("pointerup", cancelPending, true);
  window.addEventListener("blur", cancelPending);
  document.addEventListener("mouseleave", cancelPending);
}

/**
 * Forwards uncaught JS errors, unhandled rejections, and severe main-thread stalls
 * to the Linux diagnostic log (capped per session so a noisy loop never floods disk).
 * No-op on Windows/macOS.
 */
function installLinuxErrorLogger(api: ByTuneApi): void {
  if (api.platform !== "linux" || typeof window === "undefined" || !api.logClientError) return;
  const isPip = new URLSearchParams(window.location.search).get("window") === "pip";
  let logged = 0;
  const MAX_SESSION_LOGS = 40;
  const send = (source: string, message: string): void => {
    if (logged >= MAX_SESSION_LOGS) return;
    logged += 1;
    api.logClientError?.(source, message);
  };
  window.addEventListener("error", (e) => {
    const msg = e.error instanceof Error ? `${e.error.name}: ${e.error.message}` : e.message || "Script error";
    send("window.error", msg);
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    const msg = r instanceof Error ? `${r.name}: ${r.message}` : String(r ?? "Unhandled rejection");
    send("unhandledrejection", msg);
  });

  // Lightweight visible main-thread stall detector (main window only, capped at 10 entries).
  if (!isPip) {
    let stallLogs = 0;
    const MAX_STALL_LOGS = 10;
    let lastTick = performance.now();
    const resetTick = (): void => {
      lastTick = performance.now();
    };
    window.addEventListener("focus", resetTick);
    document.addEventListener("visibilitychange", resetTick);
    window.setInterval(() => {
      const now = performance.now();
      const drift = now - lastTick - 1000;
      lastTick = now;
      if (
        drift >= 2000 &&
        stallLogs < MAX_STALL_LOGS &&
        document.visibilityState === "visible" &&
        document.hasFocus()
      ) {
        stallLogs += 1;
        send("stall", `main thread blocked ~${Math.round(drift)}ms`);
      }
    }, 1000);
  }
}

/**
 * Emulates `-webkit-app-region: drag` / `no-drag` natively across Windows,
 * macOS, and Linux via Tauri v2's `startDragging()` / `toggleMaximize()`,
 * without touching any React component or CSS file.
 */
function installDragRegionAdapter(platform: string): void {
  if (typeof document === "undefined") return;
  const isPip = new URLSearchParams(window.location.search).get("window") === "pip";

  if (platform === "linux") {
    // On Linux Wayland/GTK3, invoking `begin_move_drag` on a 0 px click can stall pointer
    // state or race with tiling compositors. Require explicit drag travel (`>= 5px`).
    let pendingDrag: { x: number; y: number } | null = null;
    const clearPending = (): void => {
      pendingDrag = null;
    };
    document.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || e.detail !== 1) return;
      if (!isInDragRegion(e.target)) return;
      pendingDrag = { x: e.clientX, y: e.clientY };
    });
    document.addEventListener(
      "mousemove",
      (e) => {
        if (!pendingDrag) return;
        if ((e.buttons & 1) !== 1) {
          pendingDrag = null;
          return;
        }
        if (shouldStartLinuxDrag(pendingDrag.x, pendingDrag.y, e.clientX, e.clientY, e.buttons)) {
          pendingDrag = null;
          fireAndForget(getCurrentWindow().startDragging());
        }
      },
      { passive: true }
    );
    window.addEventListener("mouseup", clearPending, true);
    window.addEventListener("pointerup", clearPending, true);
    window.addEventListener("blur", clearPending);
    document.addEventListener("dblclick", clearPending, true);
  } else {
    document.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || e.detail !== 1) return;
      if (!isInDragRegion(e.target)) return;
      fireAndForget(getCurrentWindow().startDragging());
    });
  }

  if (!isPip) {
    document.addEventListener("dblclick", (e) => {
      if (e.button !== 0) return;
      if (!isInDragRegion(e.target)) return;
      fireAndForget(getCurrentWindow().toggleMaximize());
    });

    // Chrome-style F11 OS fullscreen toggle (works even when a text field is focused).
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "F11" && !e.altKey && !e.ctrlKey && !e.metaKey) {
          e.preventDefault();
          const win = getCurrentWindow();
          fireAndForget(win.isFullscreen().then((fs) => win.setFullscreen(!fs)));
        }
      },
      true
    );
  }
}

/**
 * On Windows WebView2 and Android, custom URI schemes registered via Tauri's
 * `register_uri_scheme_protocol("localart", ...)` are routed under
 * `http://localart.localhost/<path>` rather than raw `localart://<path>`.
 *
 * This transparent DOM hook rewrites `localart://` only at the `<img>`
 * element boundary there so React state, Zustand stores, `artworkUrlOk()`,
 * and `localArtBytes("localart://...")` remain 100% untouched.
 */
function installLocalArtHook(platform: string): void {
  if ((platform !== "win32" && platform !== "android") || typeof HTMLImageElement === "undefined") return;

  const rewrite = (value: string): string =>
    /^localart:\/\//i.test(value) ? `http://localart.localhost/${value.slice("localart://".length).replace(/^\/+/, "")}` : value;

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

/**
 * Synchronously installs `window.bytune` when running inside Tauri v2.
 * No-op in plain browser dev.
 */
export function installTauriBridge(): void {
  if (!isTauriRuntime()) return;
  if (window.bytune) return;
  const api = createTauriApi(window.__BYTUNE_RUNTIME__);
  window.bytune = api;
  const isMobile = api.platform === ("ios" as string) || api.platform === ("ipados" as string) || api.platform === ("android" as string);
  installLocalArtHook(api.platform);
  if (api.platform === ("android" as string)) {
    // Android's web view would load the page over ByTune itself.
    window.open = (url) => {
      if (url) fireAndForget(invoke("plugin:opener|open_url", { url: String(url) }));
      return null;
    };
  }
  if (!isMobile) {
    installLinuxResizeAdapter(api.platform);
    installDragRegionAdapter(api.platform);
    installLinuxErrorLogger(api);
    if (api.platform === "linux") {
      // The window closes a moment after this: persist.ts writes what it still holds.
      subscribe("app:closing", () => window.dispatchEvent(new Event("bytune:closing")));
    }
  }

  // Refresh version metadata asynchronously if initialization_script wasn't present.
  if (!window.__BYTUNE_RUNTIME__?.versions?.app) {
    void invoke<InjectedRuntime>("get_runtime_info")
      .then((info) => {
        if (info?.versions) {
          api.versions.app = info.versions.app ?? api.versions.app;
        }
      })
      .catch(() => undefined);
  }
}

// Run immediately on module import (before `src/lib/platform.ts` and React).
installTauriBridge();
