/**
 * Shared typed contracts between the Tauri desktop host, Node sidecar, and renderer.
 */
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
import type { WindowActivity } from "../lib/windowActivity";

/* ------------------------------------------------------------------ */
/* Local library shared types                                         */
/* ------------------------------------------------------------------ */

export interface LocalTrack {
  /** stable id — hash of the absolute path */
  id: string;
  path: string;
  title: string;
  artist: string;
  album: string;
  genre?: string;
  duration: number;
  /** seconds, 0 = unknown */
  size: number;
  mtime: number;
  /** localart:// URL for the extracted cover, when one was found */
  art?: string;
  /** the file's own codec (filled in by a scan; also marks an entry as read with these fields) */
  codec?: string;
  /** ReplayGain track gain from the tags, dB */
  gainDb?: number;
}

export interface LocalFolderEntry {
  /** normalized absolute path on the user's machine — the reference only */
  path: string;
  /** the folder's own name at import time (fallback display name) */
  name: string;
  /** ByTune-only display name set by a rename; the disk folder is untouched */
  displayName?: string;
  /** 0 for entries carried over from the pre-1.1 single-folder format */
  addedAt: number;
  /** subfolders removed from ByTune while imported inside this folder: the scan leaves them out of it */
  skip?: string[];
}

export interface LocalLibrary {
  folders: LocalFolderEntry[];
  scannedAt: number;
  tracks: LocalTrack[];
  /** files the last scan left out because their format can't play here, per format */
  unplayable?: { format: string; count: number }[];
}

export interface AddFoldersResult {
  lib: LocalLibrary;
  /** entries actually stored (picked roots + their music-bearing subfolders) */
  added: LocalFolderEntry[];
  /** inputs ignored: already imported, missing, or not a directory */
  skipped: string[];
}

export interface FolderStatus {
  path: string;
  exists: boolean;
}

/* ------------------------------------------------------------------ */
/* Updates shared types                                               */
/* ------------------------------------------------------------------ */

export type UpdateStatus = "idle" | "checking" | "current" | "available" | "downloading" | "ready" | "error";

export interface UpdateState {
  status: UpdateStatus;
  /** the version running now */
  current: string;
  /** the newer version, once one is found */
  version?: string;
  /** download progress, 0–100 */
  percent?: number;
  /** what went wrong, in words */
  error?: string;
  /** this app installs updates itself; elsewhere Download opens `page` */
  installs: boolean;
  /** where a newer version is downloaded by hand */
  page: string;
}

/* ------------------------------------------------------------------ */
/* Listening stats / Replay shared types                              */
/* ------------------------------------------------------------------ */

export interface TrackEntry {
  title: string;
  artist: string;
  thumb: string;
  ms: number;
  plays: number;
  lastAt: number;
}

export interface NameEntry {
  name: string;
  artist?: string;
  thumb?: string;
  ms: number;
  plays: number;
}

export type ReplayPeriod = "month" | "lastMonth" | "year" | "all";

export interface ReplaySummary {
  totalMs: number;
  plays: number;
  tracks: (TrackEntry & { id: string })[];
  artists: NameEntry[];
  albums: NameEntry[];
  hours: number[];
  days: { date: string; ms: number }[];
  period: ReplayPeriod;
  months: string[];
  /** how many different songs, artists and albums the period holds (the lists stop at 50) */
  counts: { tracks: number; artists: number; albums: number };
}

/* ------------------------------------------------------------------ */
/* Renderer bridge contract (`window.bytune`)                         */
/* ------------------------------------------------------------------ */

export interface ByTuneApi {
  platform: string;
  versions: {
    app: string;
    chrome: string;
    node: string;
  };

  // Music
  search: (query: string, light?: boolean) => Promise<any>;
  searchPage: (query: string, filter: string) => Promise<any>;
  searchMore: (token: string, filter: string) => Promise<any>;
  suggestions: (query: string) => Promise<{ items: SearchSuggestion[] }>;
  getAlbum: (id: string) => Promise<any>;
  getArtist: (id: string, expandSongs?: boolean) => Promise<any>;
  getPlaylist: (id: string) => Promise<any>;
  getPlaylistPage: (id: string) => Promise<any>;
  getHome: () => Promise<any>;
  getRadio: (id: string, token?: string) => Promise<RadioPage>;
  getCharts: () => Promise<any>;
  getMoods: () => Promise<any>;
  getMoodCovers: (browseId: string, params: string) => Promise<string[]>;
  getMoodPage: (browseId: string, params: string) => Promise<MoodPage>;
  marketInfo: () => Promise<any>;
  getLyrics: (track: { id: string; title: string; artist: string; album?: string; duration?: number }) => Promise<any>;
  enrichDurations: (ids: string[]) => Promise<any>;
  playbackEvent: (event: { type: string; track?: unknown; positionSec: number; playedSec: number; deltaMs: number }) => void;
  statsSummary: (period: string) => Promise<any>;
  getStreamUrl: (id: string, forceRotate?: boolean, quality?: string) => Promise<any>;
  localLibrary: () => Promise<any>;
  scanLibrary: (filterNonMusic?: boolean) => Promise<any>;
  setLibraryFolders: (folders: string[]) => Promise<any>;
  addLibraryFolders: (paths: string[]) => Promise<any>;
  renameLibraryFolder: (folderPath: string, displayName: string) => Promise<any>;
  removeLibraryFolder: (folderPath: string) => Promise<any>;
  libraryFolderStatuses: () => Promise<any>;
  localTrackUrl: (id: string) => Promise<any>;
  localArtBytes: (thumb: string) => Promise<any>;
  remoteArtBytes: (url: string) => Promise<any>;
  getCanvas: (q: { title: string; artist: string; album?: string }) => Promise<any>;
  getArtistArtwork: (name: string, animate: boolean) => Promise<ArtistArtwork | null>;

  // Updates
  updateState: () => Promise<UpdateState>;
  checkForUpdates: () => Promise<void>;
  installUpdate: () => Promise<void>;
  restartToUpdate: () => Promise<void>;
  onUpdateState: (cb: (state: UpdateState) => void) => () => void;

  // Window controls
  getWindowActivity: () => Promise<WindowActivity>;
  onWindowActivity: (cb: (state: WindowActivity) => void) => () => void;
  windowMinimize: () => void;
  windowMaximizeToggle: () => void;
  windowClose: () => void;
  isMaximized: () => Promise<any>;
  introDone: () => void;
  naturalScrolling: () => Promise<boolean | null>;
  setOverlayChrome: (visible: boolean) => Promise<any>;
  setFullScreen: (fs: boolean) => Promise<any>;
  onMaximizeChange: (cb: (maximized: boolean) => void) => () => void;
  onFullScreenChange: (cb: (fullscreen: boolean) => void) => () => void;
  logClientError?: (source: string, message: string) => void;

  // Native miniplayer (PiP)
  pipToggle: () => Promise<any>;
  pipIsOpen: () => Promise<any>;
  pipClose: () => void;
  pipMinimize: () => void;
  pipSetCompact: (on: boolean) => void;
  pipShowMain: () => void;
  pipSendState: (snapshot: unknown) => void;
  pipSendCommand: (command: unknown) => void;
  onPipState: (cb: (snapshot: unknown) => void) => () => void;
  onPipCommand: (cb: (command: unknown) => void) => () => void;
  onPipOpenChange: (cb: (open: boolean) => void) => () => void;
  onPipNeedState: (cb: () => void) => () => void;
  onPipCursorInside: (cb: (inside: boolean) => void) => () => void;

  // Persistence
  readData: (name: string) => Promise<any>;
  writeData: (name: string, data: unknown) => Promise<any>;
  resetData: () => Promise<any>;

  // Backup & Playlist import/export
  backupExport: () => Promise<any>;
  playlistExport: (name: string, m3u8: string, json: string, csv?: string) => Promise<{ path?: string; cancelled?: boolean }>;
  playlistImport: () => Promise<{ name: string; ext: string; text: string } | null>;
  spotifyPublicPlaylist: (link: string) => Promise<ImportedPlaylist>;
  applePublicPlaylist: (link: string) => Promise<ImportedPlaylist>;
  appleStatus: () => Promise<AppleStatus>;
  appleConnect: () => Promise<AppleStatus>;
  appleDisconnect: () => Promise<AppleStatus>;
  applePlaylists: () => Promise<ApplePlaylistInfo[]>;
  applePlaylist: (id: string) => Promise<ImportedPlaylist>;
  spotifyStatus: () => Promise<SpotifyStatus>;
  spotifyConnect: () => Promise<SpotifyStatus>;
  spotifyDisconnect: () => Promise<SpotifyStatus>;
  spotifyPlaylists: () => Promise<SpotifyPlaylistInfo[]>;
  spotifyPlaylist: (id: string) => Promise<ImportedPlaylist>;
  matchSong: (song: ImportSong, prefer: string, force?: boolean) => Promise<Track | null>;

  // Rooms
  roomCurrent: () => Promise<RoomView>;
  roomCreate: (opts?: RoomCreateOptions) => Promise<RoomView>;
  roomJoin: (code: string) => Promise<RoomView>;
  roomLeave: () => Promise<RoomView>;
  roomUpdate: (change: RoomChange) => Promise<RoomView>;
  roomHostOnly: (on: boolean) => Promise<RoomView>;
  roomUpdateSettings: (patch: RoomSettingsPatch) => Promise<RoomView>;
  roomSetMemberPerms: (userId: string, role: RoomMemberRole, permsOverride?: number | null) => Promise<RoomView>;
  roomVoteSkip: () => Promise<RoomView>;
  roomBroadcastEphemeral: (input: RoomEphemeralInput) => Promise<RoomEphemeralEvent>;
  roomResync: () => Promise<RoomView>;
  roomMakeHost: (userId: string) => Promise<RoomView>;
  roomRemove: (userId: string) => Promise<RoomView>;
  roomStash: (snapshot: unknown) => Promise<void>;
  roomUnstash: () => Promise<unknown>;
  roomTakeInvite: () => Promise<string | null>;
  onRoomState: (cb: (view: RoomView) => void) => () => void;
  onRoomEphemeral: (cb: (event: RoomEphemeralEvent) => void) => () => void;
  onRoomInvite: (cb: () => void) => () => void;

  // Discord Rich Presence (native Rust IPC)
  discordRpcUpdateConfig: (enabled: boolean) => Promise<DiscordRpcStatus>;
  discordRpcSetActivity: (activity: DiscordActivityPayload | null) => Promise<void>;
  discordRpcClearActivity: () => Promise<void>;
  discordRpcGetStatus: () => Promise<DiscordRpcStatus>;
  discordRpcReconnect: () => Promise<void>;
  discordRpcReplyJoinRequest: (userId: string, accept: boolean) => Promise<void>;
  discordRpcTakePendingJoin?: () => Promise<string | null>;
  onDiscordRpcStatus: (cb: (status: DiscordRpcStatus) => void) => () => void;
  onDiscordRpcJoin: (cb: (payload: { code: string }) => void) => () => void;
  onDiscordRpcJoinRequest: (cb: (req: Omit<DiscordJoinRequest, "receivedAt">) => void) => () => void;

  // Replay & podcasts
  saveReplayImage: (png: Uint8Array, name: string) => Promise<{ path?: string; cancelled?: boolean }>;
  copyReplayImage: (png: Uint8Array) => Promise<boolean>;
  localGainDb: (id: string) => Promise<number | null>;
  getPodcast: (id: string) => Promise<PodcastPage>;
  getPodcasts: () => Promise<PodcastShelf[]>;
  backupImport: () => Promise<any>;

  // Auth & Sync
  authGetSession: () => Promise<any>;
  authSignUp: (username: string, password: string, displayName: string) => Promise<any>;
  authSignIn: (username: string, password: string) => Promise<any>;
  authSignInGoogle: () => Promise<any>;
  authSignInDrive: () => Promise<any>;
  authMoveToDrive: () => Promise<any>;
  authCancelGoogle: () => Promise<any>;
  authContinueGuest: (displayName?: string) => Promise<any>;
  authClearGuestProfile: () => Promise<any>;
  authUsernameAvailable: (username: string) => Promise<any>;
  authSetUsername: (username: string, displayName?: string) => Promise<any>;
  authSkipUsername: (displayName?: string) => Promise<any>;
  authSetDisplayName: (name: string) => Promise<any>;
  authSetRoomAvatarPrivacy: (show: boolean) => Promise<any>;
  authSignOut: () => Promise<any>;
  onAuthChanged: (cb: (info: { mode: string | null; userId: string | null; username: string | null; freshInstall?: boolean }) => void) => () => void;
  syncStatus: () => Promise<any>;
  syncNow: () => Promise<any>;
  syncBackupNow: () => Promise<any>;
  syncRestoreNow: () => Promise<any>;
  onSyncRestored: (cb: (info: { stores: string[]; seq: number }) => void) => () => void;

  // Menu & Media controls
  onMenuCommand: (cb: (command: string) => void) => () => void;
  menuPushState: (state: { playing: boolean; shuffle: boolean; repeat: "off" | "all" | "one" }) => void;
  mediaSetMetadata: (track: { title: string; artist: string; album: string; thumb: string } | null) => void;
  mediaSetPosition: (position: number, duration: number) => void;
  onMediaAction: (cb: (a: { action: string; seekTime?: number }) => void) => () => void;

  // Opened audio files
  takeOpenedFiles: () => Promise<{ tracks: LocalTrack[]; unplayable: string[] }[]>;
  onFilesOpened: (cb: () => void) => () => void;
  openedFiles: () => Promise<LocalTrack[]>;
  forgetOpenedFile: (id: string) => Promise<LocalTrack[]>;

  // Filesystem helpers
  defaultDownloadDir: () => Promise<any>;
  pickFolder: () => Promise<any>;
  revealPath: (p: string) => Promise<any>;
  openPath: (p: string) => Promise<any>;

  // Downloads
  startDownload: (track: Track, dir?: string, quality?: string, exportCompat?: boolean) => Promise<any>;
  cancelDownload: (id: string) => Promise<any>;
  downloadQueue: () => Promise<any>;
  onDownloadEvent: (cb: (e: { type: string; id: string; downloaded?: number; total?: number; path?: string; reason?: string }) => void) => () => void;
  onDownloadProgress: (cb: (p: DownloadProgress) => void) => () => void;
}
