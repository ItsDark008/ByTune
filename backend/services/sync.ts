/**
 * Cloud backup — replicates the synced renderer stores for signed-in users: to the person's own
 * Google Drive (cloud-drive.ts) or, for an account that hasn't moved there yet, to ByTune's server
 * (Supabase). Both sit behind the same CloudStore shape. The local copy is always the working source of truth:
 * writes push out (debounced), sign-in merges/pulls in. Cloud request
 * failure is never treated as "empty account" — local data is kept, the
 * failure is surfaced in sync status, and pushes retry. Any pull that
 * overwrites local data writes a backup of the losing version to
 * userData/data/backups first, so sync can never silently destroy data.
 *
 * Device-owned data (download registry, machine paths) is stripped before
 * upload and re-attached from the local copy on pull — it never travels.
 *
 * Account switching: sync-meta records the last account that synced here.
 * Signing in as a DIFFERENT account wipes local account-owned stores first
 * (they're safe in the previous account's cloud space) so data can never
 * leak from account A into account B. Guest → first account keeps local
 * data and migrates it up.
 */
import { ensureDefaultRuntime } from "#runtime-default";
import { hostApp as app } from "../host";
import { pathJoin } from "../runtime/iso";
import * as persist from "./persist";
import { serializeData } from "./data-transition";
import { validateCloudRows } from "./cloud-payload";
import { authenticatedUserId, readProfile, sessionInfo } from "./supabase";
import * as stats from "./stats";
import { accountsOpen, SYNCED_STORES } from "../../src/lib/config";
import { DEVICE_SETTINGS_FIELDS, mergeLibrary, mergeListening, mergeListeningHistory, mergeRecentItems, mergeRecentSearches, mergeSettings, mergeSyncMeta, stripDeviceSettings } from "./sync-merge";
import type { CloudRow, CloudStamp, CloudStore } from "./cloud-store";
import type { SupabaseClient } from "@supabase/supabase-js";

type SbClient = SupabaseClient<any, "public", any>;

/** ByTune's server: a quick change waits 10 s, since every request there costs log volume. */
const PUSH_DEBOUNCE_MS = 10_000;
/** Google Drive: a quick change goes up within a couple of seconds. */
const DRIVE_PUSH_DEBOUNCE_MS = 1_500;
/** Listening data (plays, Replay, taste, recents) goes up in one batch per window: every cloud request costs log volume. */
const LISTENING_PUSH_MS = 15 * 60_000;
/** On Drive, plays and stats go up every 7 minutes: they don't need to be instant, and each upload costs quota. */
const DRIVE_LISTENING_PUSH_MS = 7 * 60_000;
const RETRY_MS = 30_000;
/**
 * Drive accounts look for another device's changes this often while ByTune is the active window,
 * and while it isn't (behind other windows, minimized, hidden). Becoming active looks right away.
 */
const WATCH_ACTIVE_MS = 5_000;
const WATCH_BACKGROUND_MS = 30_000;
const WATCH_MAX_MS = 5 * 60_000;

/** A Drive cloud also says, cheaply, whether another device changed something. */
export interface WatchedCloud extends CloudStore {
  changed(): Promise<boolean>;
}

let clientRef: (() => SbClient | null) | null = null;
let driveRef: (() => WatchedCloud | null) | null = null;
let notifyRestored: ((stores: string[], seq: number) => void) | null = null;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Listening stores waiting for the shared batch upload, and its timer. */
const batch = new Set<string>();
let batchTimer: ReturnType<typeof setTimeout> | null = null;
/** JSON of what this device last uploaded per store: an unchanged store is not sent again. */
const uploaded = new Map<string, string>();
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let lastSyncAt: number | null = null;
let lastError: string | null = null;
let syncing = false;
let restoreSeq = 0;
let restoredStores: string[] = [];

interface StoreMeta {
  syncedAt: number;
  changedAt: number;
}
interface SyncMeta {
  stores: Record<string, StoreMeta>;
  lastUserId?: string;
  /** Per store, the newest ByTune-server copy already brought into this Drive account. */
  legacy?: Record<string, number>;
}

/** In-memory mirror of sync-meta — updated on every local write. */
let meta: SyncMeta = { stores: {} };

export function bindClient(get: () => SbClient | null): void {
  clientRef = get;
}

/** The signed-in Drive account's cloud (main.ts), or null when there is none or it can't be used. */
export function bindDriveCloud(get: () => WatchedCloud | null): void {
  driveRef = get;
}

/** ByTune's server as a CloudStore: the same requests the sync has always made. */
function supabaseCloud(sbc: SbClient, userId: string): CloudStore {
  return {
    kind: "supabase",
    owner: userId,
    async stamps() {
      const { data, error } = await sbc.from("user_data").select("store_name,updated_at").eq("user_id", userId);
      if (error) throw new Error("Cloud backup could not be read.");
      return data as CloudStamp[];
    },
    async read(names) {
      const query = names
        ? sbc.from("user_data").select("store_name,payload,updated_at").eq("user_id", userId).in("store_name", names)
        : sbc.from("user_data").select("store_name,payload").eq("user_id", userId);
      const { data, error } = await query;
      if (error) throw new Error("Cloud backup could not be read.");
      return data as CloudRow[];
    },
    async write(rows, stamp) {
      const out = rows.map((r) => ({ user_id: userId, store_name: r.store_name, payload: r.payload, updated_at: stamp }));
      const { error } = await sbc.from("user_data").upsert(out.length === 1 ? out[0] : out, { onConflict: "user_id,store_name" });
      if (error) throw new Error(error.message);
    },
  };
}

/** Where this account syncs: its Drive, or (not moved yet) ByTune's server. Null when it can't now. */
function activeCloud(): CloudStore | null {
  const profile = readProfile();
  if (profile?.mode === "account" && profile.kind === "drive") return driveRef?.() ?? null;
  // After accounts close ByTune's server isn't used for sync; the library stays here until it moves.
  if (!accountsOpen()) return null;
  const sbc = clientRef?.();
  // Cloud writes must act as a live, verified identity — never the stale
  // profile fallback (which can outlive a failed sign-in or an expiry).
  const uid = authenticatedUserId();
  return sbc && uid ? supabaseCloud(sbc, uid) : null;
}

const onDrive = (): boolean => readProfile()?.kind === "drive";

export function bindRestoredNotifier(fn: (stores: string[], seq: number) => void): void {
  notifyRestored = fn;
}

function noteRestored(stores: string[]): void {
  if (stores.length === 0) return;
  restoredStores = stores;
  restoreSeq += 1;
  try {
    notifyRestored?.(stores, restoreSeq);
  } catch {
    /* window gone */
  }
}

function loadMeta(): SyncMeta {
  const raw = persist.readData("sync-meta") as unknown;
  if (!raw || typeof raw !== "object") return { stores: {} };
  const obj = raw as Record<string, unknown>;
  // Legacy shape: { [storeName]: number } — migrate it.
  const stores: Record<string, StoreMeta> = {};
  if (obj.stores && typeof obj.stores === "object") {
    for (const [k, v] of Object.entries(obj.stores as Record<string, unknown>)) {
      if (v && typeof v === "object") {
        const m = v as Record<string, unknown>;
        stores[k] = { syncedAt: Number(m.syncedAt) || 0, changedAt: Number(m.changedAt) || 0 };
      }
    }
  } else {
    for (const [k, v] of Object.entries(obj)) {
      if (k === "lastUserId") continue;
      if (typeof v === "number") stores[k] = { syncedAt: v, changedAt: 0 };
    }
  }
  const legacy: Record<string, number> = {};
  if (obj.legacy && typeof obj.legacy === "object") {
    for (const [k, v] of Object.entries(obj.legacy as Record<string, unknown>)) if (Number.isFinite(Number(v))) legacy[k] = Number(v);
  }
  return { stores, lastUserId: typeof obj.lastUserId === "string" ? obj.lastUserId : undefined, ...(Object.keys(legacy).length > 0 ? { legacy } : {}) };
}

/**
 * A store going from clean to dirty reaches disk immediately: `changedAt >
 * syncedAt` is what tells the next boot "this store has local edits the cloud
 * has not seen", and a lost save is precisely how a stale cloud copy could
 * overwrite newer local data on the next start. Later writes to a store that
 * is already dirty only move `changedAt` in memory (Replay writes every 5s
 * while you listen); every push saves meta, and quitting runs flushMetaSync.
 */
function saveMeta(): void {
  persist.writeDataSync("sync-meta", meta);
}

/** Called inside the transition queue after outgoing work has completed. */
export function resetSyncState(userId?: string): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  clearBatch();
  uploaded.clear();
  unread.clear();
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  meta = { stores: {}, lastUserId: userId };
  lastSyncAt = null;
  lastError = null;
  restoredStores = [];
  saveMeta();
}

/**
 * Synchronous meta flush for app quit. The async save above usually lands,
 * but quit can beat it — and `before-quit` cannot await async work. This
 * guarantees every local edit made this session is recorded as unsynced
 * (changedAt > syncedAt) before the process exits, so the next boot PUSHES
 * the change instead of letting the pull comparison overwrite it. Never
 * throws; the worst case (meta file lost) degrades to "push everything",
 * never to "cloud wins over newer local data".
 */
export function flushMetaSync(): void {
  try {
    persist.writeDataSync("sync-meta", meta);
  } catch (err) {
    console.warn("[bytune] sync-meta flush failed:", err instanceof Error ? err.message : err);
  }
}

function storeMeta(name: string): StoreMeta {
  return meta.stores[name] ?? { syncedAt: 0, changedAt: 0 };
}

export function isSyncedStore(name: string): boolean {
  return (SYNCED_STORES as readonly string[]).includes(name);
}

export type SyncState = "idle" | "syncing" | "pending" | "error";

export function syncStatus(): {
  mode: string | null;
  lastSyncAt: number | null;
  restoreSeq: number;
  restoredStores: string[];
  state: SyncState;
  lastError: string | null;
  pending: number;
} {
  // A Drive account whose Google sign-in lapsed: nothing can sync until the person signs in again.
  const blocked = onDrive() && !driveRef?.() ? "Sign in with Google again to keep syncing." : null;
  const state: SyncState = syncing
    ? "syncing"
    : blocked || lastError
      ? "error"
      : timers.size > 0 // a waiting listening batch is routine, not "pending"
        ? "pending"
        : "idle";
  return {
    mode: sessionInfo().mode,
    lastSyncAt,
    restoreSeq,
    restoredStores,
    state,
    lastError: blocked ?? lastError,
    pending: timers.size + batch.size,
  };
}

/** Called by main.ts on every renderer store write. */
export function noteLocalWrite(name: string): void {
  if (!isSyncedStore(name)) return;
  if (sessionInfo().mode !== "account") return;
  const m = storeMeta(name);
  meta.stores[name] = { ...m, changedAt: Date.now() };
  if (m.changedAt <= m.syncedAt) saveMeta(); // clean → dirty: the edge the next boot must see
  schedulePush(name, isQuickChange(name));
}

/** Settings and library edits beyond recently played go up quickly; the rest is listening data. */
function isQuickChange(name: string): boolean {
  if (name === "settings") return true;
  if (name !== "library") return false;
  const last = uploaded.get(name);
  const data = persist.readData(name);
  if (last === undefined || data == null) return true;
  const core = (body: unknown): string => JSON.stringify(withoutKey(body, "history"));
  return core(stripForUpload(name, data)) !== core(JSON.parse(last));
}

/**
 * A quick change uploads 10 s after the last edit. Listening data joins one shared batch that
 * goes up in a single request LISTENING_PUSH_MS after it opened; later songs never push it out,
 * and a quick change takes its store out of the batch. Unsent changes are safe meanwhile:
 * noteLocalWrite has already marked the store dirty on disk.
 */
function schedulePush(name: string, quick: boolean): void {
  if (!quick) {
    if (timers.has(name)) return; // a quick upload of this store is already on its way
    batch.add(name);
    if (!batchTimer) {
      batchTimer = setTimeout(() => {
        batchTimer = null;
        const names = [...batch];
        batch.clear();
        void serializeData(() => pushStores(names)).catch((err) => onSyncFailure(err));
      }, onDrive() ? DRIVE_LISTENING_PUSH_MS : LISTENING_PUSH_MS);
    }
    return;
  }
  if (batch.delete(name) && batch.size === 0) clearBatch();
  const prev = timers.get(name);
  if (prev) clearTimeout(prev);
  timers.set(
    name,
    setTimeout(() => {
      timers.delete(name);
      void serializeData(() => pushStores([name])).catch((err) => onSyncFailure(err, name));
    }, onDrive() ? DRIVE_PUSH_DEBOUNCE_MS : PUSH_DEBOUNCE_MS)
  );
}

function clearBatch(): void {
  if (batchTimer) clearTimeout(batchTimer);
  batchTimer = null;
  batch.clear();
}

/** A failed push never drops the change — surface it and retry later. */
function onSyncFailure(err: unknown, name?: string): void {
  lastError = err instanceof Error ? err.message : String(err);
  console.warn(`[bytune] sync${name ? ` ${name}` : ""} failed (will retry):`, lastError);
  // Google refused the saved sign-in: nothing gets through until the person signs in again.
  if ((err as { problem?: unknown } | null)?.problem === "expired") return;
  if (!retryTimer) {
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flushPending();
    }, RETRY_MS);
  }
}

/**
 * Record a sync failure that happened outside the push path (a sign-in or
 * sign-out backup), so the account card reports an error instead of silently
 * claiming "Synced" over data that never reached the cloud.
 */
export function noteSyncFailure(err: unknown): void {
  lastError = err instanceof Error ? err.message : String(err);
}

/** A store envelope with one state key left out. */
function withoutKey(envelope: unknown, key: string): unknown {
  const e = envelope as { state?: Record<string, unknown> };
  if (!e?.state || !(key in e.state)) return envelope;
  const { [key]: _drop, ...state } = e.state;
  return { ...(envelope as object), state };
}

/** A track without its absolute file path (older local songs carried one). */
function withoutPath(track: unknown): unknown {
  if (!track || typeof track !== "object" || !("localPath" in track)) return track;
  const { localPath: _path, ...rest } = track as Record<string, unknown>;
  return rest;
}

/** Device-owned fields never leave the machine. */
function stripForUpload(name: string, data: unknown): unknown {
  if (!data || typeof data !== "object") return data;
  const envelope = data as { state?: Record<string, unknown>; version?: number };
  if (!envelope.state) return data;
  if (name === "library") {
    const { downloads: _drop, ...keep } = envelope.state;
    const tracks = (list: unknown): unknown => (Array.isArray(list) ? list.map(withoutPath) : list);
    return {
      ...envelope,
      state: {
        ...keep,
        // Songs from this computer never leave it: Liked Songs and playlists upload without them,
        // and a playlist made only of them doesn't upload at all. (`device` was a flag of an
        // earlier build.)
        liked: Array.isArray(keep.liked) ? tracks(keep.liked.filter((t) => !isLocalTrack(t))) : keep.liked,
        history: tracks(keep.history),
        playlists: Array.isArray(keep.playlists)
          ? keep.playlists
              .filter((p) => !staysOnDevice(p))
              .map((p) => {
                if (!p || typeof p !== "object") return p;
                const { device: _device, ...rest } = p as Record<string, unknown>;
                return { ...rest, tracks: tracksOf(p).filter((t) => !isLocalTrack(t)).map(withoutPath) };
              })
          : keep.playlists,
      },
    };
  }
  if (name === "settings") return stripDeviceSettings(data);
  if (name === "listening-history") return stats.fitForSync(data as { state?: { buckets?: unknown } });
  return data;
}

const idOf = (item: unknown): unknown => (item as { id?: unknown } | null)?.id;
const isLocalTrack = (t: unknown): boolean => typeof idOf(t) === "string" && (idOf(t) as string).startsWith("local:");
const tracksOf = (p: unknown): unknown[] => {
  const list = (p as { tracks?: unknown } | null)?.tracks;
  return Array.isArray(list) ? list : [];
};
/** Every song is from this computer: the playlist stays on this device altogether (src/lib/devicePlaylists.ts). */
const staysOnDevice = (p: unknown): boolean => tracksOf(p).length > 0 && tracksOf(p).every(isLocalTrack);

/** The cloud copy's songs, with this device's songs from this computer put back where they were: after
 *  the streamed song they followed here (or first, when none did or it's gone). */
function withLocalSongs(remote: unknown[], here: unknown[]): unknown[] {
  const out = remote.filter((t) => !isLocalTrack(t));
  let anchor: unknown = null;
  let run = 0; // local songs already put back after that anchor
  for (const t of here) {
    if (!isLocalTrack(t)) {
      anchor = idOf(t);
      run = 0;
      continue;
    }
    const at = anchor === null ? -1 : out.findIndex((o) => idOf(o) === anchor);
    out.splice(at + 1 + run, 0, t);
    run += 1;
  }
  return out;
}

/** Local device-owned fields, re-attached after any pull. */
function localDeviceState(name: string): Record<string, unknown> {
  return deviceStateOf(name, persist.readData(name));
}

/** A store copy's device-owned fields. */
function deviceStateOf(name: string, data: unknown): Record<string, unknown> {
  const state = (data as { state?: Record<string, unknown> } | null)?.state ?? {};
  if (name === "library") {
    // This device's playlists that hold songs from this computer, and its likes when they hold
    // some, as they are here.
    const playlists = Array.isArray(state.playlists) ? state.playlists.filter((p) => tracksOf(p).some(isLocalTrack)) : [];
    const likedHere = Array.isArray(state.liked) && state.liked.some(isLocalTrack) ? { likedHere: state.liked } : {};
    return { downloads: state.downloads ?? {}, localPlaylists: playlists, ...likedHere };
  }
  if (name === "settings") {
    const out: Record<string, unknown> = {};
    for (const f of DEVICE_SETTINGS_FIELDS) {
      if (state[f] !== undefined) out[f] = state[f];
    }
    return out;
  }
  return {};
}

/** A cloud copy that replaces a local store, with this device's own fields put back. */
function withDeviceState(name: string, payload: unknown, device: Record<string, unknown>): unknown {
  const state = (payload as { state?: Record<string, unknown> })?.state;
  if (!state || Object.keys(device).length === 0) return payload;
  if (name !== "library") return { ...(payload as object), state: { ...state, ...device } };
  const { localPlaylists, likedHere, ...fields } = device;
  const mine = Array.isArray(localPlaylists) ? localPlaylists : [];
  const here = new Map(mine.map((p) => [idOf(p), p]));
  const remote = Array.isArray(state.playlists) ? state.playlists : [];
  const remoteIds = new Set(remote.map(idOf));
  // A playlist of nothing but songs from this computer was never uploaded: it comes back whole.
  // The others get their songs from this computer put back.
  const playlists = [
    ...mine.filter((p) => staysOnDevice(p) && !remoteIds.has(idOf(p))),
    ...remote.map((p) => (here.has(idOf(p)) ? { ...(p as object), tracks: withLocalSongs(tracksOf(p), tracksOf(here.get(idOf(p)))) } : p)),
  ];
  // Likes too: this device's songs from this computer go back where they were, and the cloud
  // copy's (an older ByTune's, from another computer) stay out.
  const liked = withLocalSongs(Array.isArray(state.liked) ? state.liked : [], Array.isArray(likedHere) ? likedHere : []);
  return { ...(payload as object), state: { ...state, ...fields, liked, playlists } };
}

/**
 * A library copy from elsewhere without the songs from a computer in its likes: an older ByTune
 * uploaded its own, which can't play here, and this device's own never left it (the merge keeps
 * them from the local side).
 */
function likedWithoutLocalSongs(payload: unknown): unknown {
  const state = (payload as { state?: Record<string, unknown> } | null)?.state;
  if (!state || !Array.isArray(state.liked) || !state.liked.some(isLocalTrack)) return payload;
  return { ...(payload as object), state: { ...state, liked: state.liked.filter((t) => !isLocalTrack(t)) } };
}

/** Merge a fresh cloud payload into the local store when both sides changed. */
function mergeStore(name: string, local: unknown, remote: unknown, localDevice = localDeviceState(name)): { state: Record<string, unknown>; version: number } | null {
  switch (name) {
    case "library":
      return mergeLibrary(local, likedWithoutLocalSongs(remote), localDevice);
    case "listening-signals":
      return mergeListening(local, remote);
    case "listening-history":
      return mergeListeningHistory(local, remote);
    case "recent-searches":
      return mergeRecentSearches(local, remote);
    case "recent-items":
      return mergeRecentItems(local, remote);
    case "settings":
      return mergeSettings(local, remote, localDevice);
    default:
      return null;
  }
}

async function backupsDir(): Promise<string> {
  const dir = pathJoin(app.getPath("userData"), "data", "backups");
  await ensureDefaultRuntime().fs.mkdir(dir, true);
  return dir;
}

/**
 * Every local store write goes through here so the Replay module can drop its
 * in-memory bucket cache when the file it mirrors was just replaced by a
 * restore or an account switch — otherwise its next flush would write the
 * stale copy back over freshly restored data.
 */
async function writeLocalStore(name: string, data: unknown): Promise<void> {
  uploaded.delete(name); // replaced from the cloud: no longer what this device last sent
  await persist.writeData(name, data);
  unread.set(name, data); // the page holds the older copy until it reads this one back
  if (name === "listening-history") stats.reloadStore();
}

/** Stores sync replaced on disk that the page hasn't read back yet, with the copy it wrote. */
const unread = new Map<string, unknown>();

/** The page read a store (it rehydrates after every pull, syncRestore.ts): it holds the current copy. */
export function noteRead(name: string): void {
  unread.delete(name);
}

/**
 * A page write that lands after sync replaced the store on disk, but before the page read that copy
 * back, was made from the older state: written as it is, it would undo what the pull brought in, and
 * the next upload would take that away from every device. On Drive, where another device's changes
 * arrive within seconds, such a write is merged with the pulled copy instead. Settings keep the
 * page's write: their merge can't tell which setting the page just changed.
 */
export function settleWrite(name: string, data: unknown): unknown {
  if (!unread.has(name) || !onDrive() || name === "settings" || !isSyncedStore(name)) return data;
  const pulled = unread.get(name);
  if (pulled == null || data == null) return data;
  return mergeStore(name, data, pulled, deviceStateOf(name, data)) ?? data;
}

async function backupStore(name: string, data: unknown): Promise<void> {
  try {
    const rfs = ensureDefaultRuntime().fs;
    const dir = await backupsDir();
    const file = pathJoin(dir, `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    await rfs.writeFile(file, JSON.stringify(data));
    // Bound the snapshot directory: every merged store writes a file per sync,
    // so an adversarial account that flips values on each pull would otherwise
    // grow it indefinitely. Keep the newest few per store.
    const prefix = `${name}-`;
    const entries = rfs.readdir ? await rfs.readdir(dir) : rfs.readdirSync(dir);
    const siblings = entries.filter((f) => f.startsWith(prefix) && f.endsWith(".json")).sort();
    for (const stale of siblings.slice(0, Math.max(0, siblings.length - 5))) {
      try {
        await rfs.unlink(pathJoin(dir, stale));
      } catch {
        /* best effort */
      }
    }
  } catch (err) {
    console.warn("[bytune] pre-merge backup failed:", err);
  }
}

/** Each store's cloud update time from a timestamps-only read; unknown and unorderable rows are left out. */
function cloudTimes(rows: unknown): Map<string, number> {
  if (!Array.isArray(rows)) throw new Error("Invalid cloud backup data.");
  const out = new Map<string, number>();
  for (const row of rows as Array<{ store_name?: unknown; updated_at?: unknown } | null>) {
    const name = row?.store_name;
    const at = typeof row?.updated_at === "string" ? Date.parse(row.updated_at) : NaN;
    if (typeof name === "string" && isSyncedStore(name) && !out.has(name) && Number.isFinite(at)) out.set(name, at);
  }
  return out;
}

const pushStore = (name: string, cloud?: CloudStore): Promise<void> => pushStores([name], cloud);

/** Upload stores together (on ByTune's server all or none land); a store with nothing new for the cloud is only marked in sync. */
async function pushStores(names: string[], given?: CloudStore): Promise<void> {
  const cloud = given ?? activeCloud();
  if (!cloud) return;
  const stamp = new Date().toISOString();
  const rows: { store_name: string; payload: unknown }[] = [];
  const sent = new Map<string, string>();
  for (const name of names) {
    const data = persist.readData(name);
    if (data == null) continue;
    const payload = stripForUpload(name, data);
    const json = JSON.stringify(payload);
    if (uploaded.get(name) === json) {
      // Nothing the cloud keeps changed (only downloads or device-only fields): already in sync.
      const m = storeMeta(name);
      meta.stores[name] = { ...m, changedAt: m.syncedAt };
      continue;
    }
    rows.push({ store_name: name, payload });
    sent.set(name, json);
  }
  if (rows.length > 0) await cloud.write(rows, stamp);
  const at = Date.parse(stamp);
  for (const [name, json] of sent) {
    uploaded.set(name, json);
    // An edit made while this upload was on its way isn't in it: it stays unsent.
    meta.stores[name] = { syncedAt: at, changedAt: Math.max(at, storeMeta(name).changedAt) };
  }
  saveMeta();
  lastSyncAt = Date.now();
  lastError = null;
}

/**
 * Full two-way merge, run after sign-in / at boot. Per store:
 *  - only local → push up (guest migration, fresh edits)
 *  - only cloud  → pull down (new device, reset)
 *  - both        → record-level merge where semantics allow, else newest wins
 * Every overwrite of local data is backed up first.
 */
export function syncNow(): Promise<{ pushed: string[]; pulled: string[]; merged: string[] }> {
  return serializeData(syncNowExclusive);
}

export async function syncNowExclusive(): Promise<{ pushed: string[]; pulled: string[]; merged: string[] }> {
  const cloudStore = activeCloud();
  if (!cloudStore || syncing) return { pushed: [], pulled: [], merged: [] };
  const userId = cloudStore.owner;
  syncing = true;
  // Track committed local changes separately from successful cloud uploads.
  const restored = new Set<string>();
  try {
    // Timestamps first: a store's data is downloaded only when this sync needs it.
    const cloudAt = cloudTimes(await cloudStore.stamps());
    // Merge, never clobber: the in-memory mirror is authoritative for this
    // session, and reloading it from disk verbatim would roll changedAt back
    // for stores edited since the last meta save.
    meta = mergeSyncMeta(loadMeta(), meta);
    if (meta.lastUserId && meta.lastUserId !== userId) {
      // Account switch — wipe local account-owned stores so A's data can
      // never leak into B. Everything is already backed up under A.
      for (const name of SYNCED_STORES) {
        const local = persist.readData(name);
        if (local != null) {
          await backupStore(name, local);
          await writeLocalStore(name, null);
        }
        // Already-empty stores must also reset the outgoing renderer state.
        restored.add(name);
        delete meta.stores[name];
      }
      uploaded.clear();
    }
    meta.lastUserId = userId;
    saveMeta();

    // Replay's seconds still in memory are a local change too.
    stats.flushSync();
    // A store neither side changed needs nothing. Every other cloud copy is read: to restore,
    // to merge, or as the backup taken before a push overwrites it.
    const wanted = [...cloudAt]
      .filter(([name, at]) => {
        const m = storeMeta(name);
        return persist.readData(name) == null || at > m.syncedAt || m.changedAt > m.syncedAt;
      })
      .map(([name]) => name);
    const rows: unknown = wanted.length > 0 ? await cloudStore.read(wanted) : [];
    const validatedRows = validateCloudRows(rows, true);

    const cloud = new Map<string, { payload: unknown; updatedAt: number; sanitized: boolean }>();
    for (const row of validatedRows) {
      cloud.set(String(row.store_name), {
        payload: row.payload,
        updatedAt: new Date(String(row.updated_at)).getTime(),
        sanitized: row.sanitized === true,
      });
    }

    const pushed: string[] = [];
    const pulled: string[] = [];
    const merged: string[] = [];
    for (const name of SYNCED_STORES) {
      // Replay holds its last few seconds of listening in memory. Write them
      // out before reading the store, so the merge below includes them — the
      // reload that follows a write would otherwise drop them.
      if (name === stats.HISTORY_STORE) stats.flushSync();
      const local = persist.readData(name);
      const m = storeMeta(name);
      const remoteRow = cloud.get(name);
      // A cloud copy this sync didn't need: unchanged on both sides (a later local edit has its own push waiting).
      if (!remoteRow && cloudAt.has(name) && !wanted.includes(name)) continue;
      const remote = remoteRow ? { payload: remoteRow.payload, updatedAt: remoteRow.updatedAt } : undefined;
      const cloudHealed = remoteRow?.sanitized === true;
      // A store that has never been synced but has local data counts as
      // locally changed — that's the guest→account migration case (its
      // local content must survive into the account, via merge).
      const localChanged = local != null && (m.changedAt > m.syncedAt || m.syncedAt === 0);
      const remoteChanged = remote != null && remote.updatedAt > m.syncedAt;

      if (local == null && remote) {
        // Nothing local — restore from the cloud.
        await writeLocalStore(name, remote.payload);
        restored.add(name);
        meta.stores[name] = { syncedAt: remote.updatedAt, changedAt: remote.updatedAt };
        pulled.push(name);
        // Validation dropped something from the cloud copy — push the healed
        // version back so the account stops carrying the damage.
        if (cloudHealed) await pushStore(name, cloudStore);
        continue;
      }
      if (local == null || !remote) {
        if (local != null) {
          await pushStore(name, cloudStore);
          pushed.push(name);
        }
        continue;
      }
      if (remoteChanged && localChanged) {
        // Both sides moved — merge records, back up both inputs first.
        await backupStore(name, local);
        await backupStore(name, remote.payload);
        // A fresh install's first sync: its AutoPlay value is only the new
        // default (on), and an empty photo or no hidden shortcuts only means
        // nothing was set here yet, so the account's own choices win rather
        // than being overwritten on every device.
        const firstSettings = name === "settings" && m.syncedAt === 0 && local && typeof local === "object";
        const fresh = (local as { state?: Record<string, unknown> }).state ?? {};
        const unset = ["autoplay", ...(fresh.profilePhoto === "" ? ["profilePhoto"] : []), ...(Array.isArray(fresh.hiddenShortcuts) && fresh.hiddenShortcuts.length === 0 ? ["hiddenShortcuts"] : [])];
        const localForMerge = firstSettings ? unset.reduce(withoutKey, local) : local;
        const mergedEnvelope = mergeStore(name, localForMerge, remote.payload);
        const next = mergedEnvelope ?? (remote.updatedAt > m.syncedAt ? remote.payload : local);
        await writeLocalStore(name, next);
        restored.add(name);
        await pushStore(name, cloudStore); // records the upload, keeping any edit made meanwhile unsent
        merged.push(name);
        continue;
      }
      if (remoteChanged) {
        // Cloud is newer: keep a local backup, take the cloud copy, re-attach
        // device fields.
        await backupStore(name, local);
        const payload = withDeviceState(name, remote.payload, localDeviceState(name));
        await writeLocalStore(name, payload);
        restored.add(name);
        meta.stores[name] = { syncedAt: remote.updatedAt, changedAt: remote.updatedAt };
        pulled.push(name);
        if (cloudHealed) await pushStore(name, cloudStore);
        continue;
      }
      if (localChanged) {
        await backupStore(name, remote.payload);
        await pushStore(name, cloudStore);
        pushed.push(name);
      }
    }
    lastSyncAt = Date.now();
    lastError = null;
    return { pushed, pulled, merged };
  } finally {
    syncing = false;
    // A later write/upload failure must not hide earlier committed restores.
    noteRestored([...restored]);
  }
}

/** Manual "Back up now" — push every synced store immediately. */
export function backupNow(): Promise<void> { return serializeData(backupNowExclusive); }

async function backupNowExclusive(): Promise<void> {
  const cloud = activeCloud();
  if (!cloud) throw new Error("Sign in first.");
  uploaded.clear(); // asked for: send every store even if this device sent the same before
  await pushStores([...SYNCED_STORES], cloud);
  lastSyncAt = Date.now();
  lastError = null;
}

/**
 * Manual "Restore from cloud" — cloud always wins (except device-owned
 * fields); every replaced local store is backed up first.
 */
export function restoreNow(): Promise<string[]> { return serializeData(restoreNowExclusive); }

async function restoreNowExclusive(): Promise<string[]> {
  const cloud = activeCloud();
  if (!cloud) throw new Error("Sign in first.");
  const rows = await cloud.read();
  const validatedRows = validateCloudRows(rows, false);
  const pulled: string[] = [];
  try {
    for (const row of validatedRows) {
      const name = String(row.store_name);
      if (!isSyncedStore(name)) continue;
      const local = persist.readData(name);
      await backupStore(name, local);
      const payload = withDeviceState(name, row.payload, localDeviceState(name));
      await writeLocalStore(name, payload);
      pulled.push(name);
      meta.stores[name] = { syncedAt: Date.now(), changedAt: Date.now() };
      // Heal the cloud copy too: a manual restore that had to drop records
      // leaves the sanitized version behind for every future sync.
      if (row.sanitized) await pushStore(name, cloud);
    }
    saveMeta();
    lastSyncAt = Date.now();
    return pulled;
  } finally {
    noteRestored(pulled);
  }
}

/** Flush pending pushes right away (sign-out, quit, retry timer). */
export async function flushPending(): Promise<void> {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  for (const [, t] of timers) clearTimeout(t);
  timers.clear();
  clearBatch();
  try {
    if (sessionInfo().userId) await syncNow();
  } catch (err) {
    onSyncFailure(err);
  }
}

/* ------------------------------------------------------------------ */
/* Drive: noticing another device's changes                            */
/* ------------------------------------------------------------------ */

let watchTimer: ReturnType<typeof setTimeout> | null = null;
let watching = false;
let watchFailures = 0;
let watchError: string | null = null;
let isActive: () => boolean = () => true;

/**
 * Drive accounts look for another device's changes on their own: every 5 s while ByTune is the
 * active window, every 30 s while it isn't, and right away when it becomes active again
 * (checkSoon), so whenever someone looks at it, it's already up to date. A look is one read of the
 * head's version; only a change starts a sync. Errors back off, up to 5 minutes.
 */
export function startWatching(active: () => boolean): void {
  isActive = active;
  watching = true;
  scheduleWatch(0);
}

export function stopWatching(): void {
  watching = false;
  if (watchTimer) clearTimeout(watchTimer);
  watchTimer = null;
}

/** ByTune became the active window again, or the computer woke up: look now. */
export function checkSoon(): void {
  if (watching) scheduleWatch(0);
}

function scheduleWatch(ms: number): void {
  if (watchTimer) clearTimeout(watchTimer);
  watchTimer = setTimeout(() => void watchOnce(), ms);
  (watchTimer as { unref?: () => void }).unref?.();
}

async function watchOnce(): Promise<void> {
  watchTimer = null;
  let next = isActive() ? WATCH_ACTIVE_MS : WATCH_BACKGROUND_MS;
  const cloud = onDrive() ? (driveRef?.() ?? null) : null;
  if (cloud && !syncing) {
    try {
      if (await cloud.changed()) await syncNow();
      watchFailures = 0;
      // A look that failed before (offline) no longer stands as the sync's state.
      if (watchError !== null && lastError === watchError) lastError = null;
      watchError = null;
    } catch (err) {
      watchFailures = Math.min(watchFailures + 1, 6);
      next = Math.min(next * 2 ** watchFailures, WATCH_MAX_MS);
      watchError = lastError = err instanceof Error ? err.message : String(err);
    }
  }
  // A checkSoon while this look was out already set the next one.
  if (watching && !watchTimer) scheduleWatch(next);
}

/* ------------------------------------------------------------------ */
/* ByTune's server → a Drive account                                   */
/* ------------------------------------------------------------------ */

/**
 * Brings an account's copy on ByTune's server into this Drive account's library: at the move, and
 * after it (until accounts close) whatever another computer still on an older ByTune uploaded
 * since. Each store is merged into what's here and, when that changed anything, goes up to Drive
 * like any edit. What was read is remembered, so the same copy is never brought in twice; the
 * server copy itself goes later (dropLegacyCopy), once Drive has it. Returns the stores that changed.
 */
export async function importLegacyExclusive(sbc: SbClient, userId: string): Promise<string[]> {
  const { data: stamps, error } = await sbc.from("user_data").select("store_name,updated_at").eq("user_id", userId);
  if (error) throw new Error("Your library on ByTune's server couldn't be read.");
  meta = mergeSyncMeta(loadMeta(), meta);
  const seen = { ...(meta.legacy ?? {}) };
  const wanted = [...cloudTimes(stamps)].filter(([name, at]) => at > (seen[name] ?? 0)).map(([name]) => name);
  if (wanted.length === 0) return [];
  const res = await sbc.from("user_data").select("store_name,payload,updated_at").eq("user_id", userId).in("store_name", wanted);
  if (res.error) throw new Error("Your library on ByTune's server couldn't be read.");
  const imported: string[] = [];
  try {
    for (const row of validateCloudRows(res.data, true)) {
      const name = String(row.store_name);
      if (!isSyncedStore(name)) continue;
      seen[name] = new Date(String(row.updated_at)).getTime();
      if (name === stats.HISTORY_STORE) stats.flushSync();
      const local = persist.readData(name);
      const next = local == null ? row.payload : (mergeStore(name, local, row.payload) ?? local);
      // Already here (the usual case at a move, right after the last sync): nothing to do.
      if (local != null && JSON.stringify(stripForUpload(name, next)) === JSON.stringify(stripForUpload(name, local))) continue;
      if (local != null) await backupStore(name, local);
      await writeLocalStore(name, next);
      // A local change now: it goes up to Drive like any edit.
      const m = storeMeta(name);
      meta.stores[name] = { ...m, changedAt: Math.max(Date.now(), m.syncedAt + 1) };
      imported.push(name);
    }
  } finally {
    meta.legacy = seen;
    saveMeta();
    noteRestored(imported);
  }
  for (const name of imported) schedulePush(name, true);
  return imported;
}

/**
 * Deletes the account's copy on ByTune's server, store by store, where it's already been brought in
 * (no newer upload since). Call it once Drive has the library. Without the server's delete rule
 * (supabase/migrations/0006) nothing goes and the copy stays until accounts close.
 */
export async function dropLegacyCopy(sbc: SbClient, userId: string): Promise<void> {
  const { data: stamps, error } = await sbc.from("user_data").select("store_name,updated_at").eq("user_id", userId);
  if (error) return;
  const seen = meta.legacy ?? {};
  // Only what Drive has already: a store brought in but not uploaded yet keeps its server copy for a later pass.
  const inDrive = (name: string): boolean => storeMeta(name).changedAt <= storeMeta(name).syncedAt;
  const done = [...cloudTimes(stamps)].filter(([name, at]) => seen[name] !== undefined && at <= seen[name] && inDrive(name)).map(([name]) => name);
  if (done.length === 0) return;
  const { error: dropError } = await sbc.from("user_data").delete().eq("user_id", userId).in("store_name", done);
  if (dropError) console.warn("[bytune] old server copy kept:", dropError.message);
}
