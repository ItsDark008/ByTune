/**
 * Local music library — folder scan, tags, artwork, and the non-music filter
 * for real desktop filesystems.
 *
 *  - scans the user's imported folders recursively for audio files
 *  - reads tags (title/artist/album/genre/duration/cover) with music-metadata,
 *    falling back to filename parsing when tags are empty
 *  - filters non-music audio: files under 30
 *    seconds, and recordings/voice-notes by path and name
 *  - extracts cover art once into userData/local-art and serves it to the
 *    renderer over the localart:// protocol
 *
 * Folders are entries, not bare strings, so ByTune can hold several
 * independent (and even nested/overlapping) roots with display metadata:
 * renaming a folder in ByTune only edits the entry — the directory on disk
 * is never renamed, moved or deleted, and removing a folder only drops its
 * index. The scan result is persisted in the `local-library` store, so the
 * view renders instantly from cache and only rescans on request.
 */
import { hostApp as app, hostNativeImage as nativeImage } from "../host";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as persist from "./persist";
import { registerLocalTrackLookup } from "./local-index";
import { folderHolds, isUnderPath } from "../../src/shared/local-paths";
import { isKnownAudio, isPlayableAudio, unplayableFormat } from "./audio-types";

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

const MIN_DURATION_SEC = 30;
/** Hard ceiling on stored folder entries — protects against pathological picks. */
const MAX_FOLDERS = 200;
/** Same depth limit the scan walk uses. */
const MAX_WALK_DEPTH = 8;
/**
 * Path fragments that are recordings/voice notes/ringtones, not music —
 * the desktop port of mobile's ineligible-local-music gates (MediaStore
 * IS_ALARM/IS_NOTIFICATION/IS_RINGTONE/IS_PODCAST plus its path denylist).
 */
const NON_MUSIC_PATHS = [
  "recordings",
  "voice recorder",
  "sound_recorder",
  "voicenotes",
  "whatsapp voice notes",
  "telegram",
  "screen recorder",
  "call recordings",
  "call_rec",
  "alarms",
  "notifications",
  "ringtones",
  "podcasts",
  "audiobooks",
];
const NON_MUSIC_NAMES = ["voice", "recording", "record_", "call_", "memo", "note", "audio_", "clip"];

/**
 * A path as the file system tells files apart: lowercase on Windows and macOS,
 * whose file systems ignore case (erring toward "same file" never indexes one
 * twice), exact on Linux, where Song.mp3 and song.mp3 are two files.
 */
const CASE_SENSITIVE = os.platform() === "linux";
const caseKey = (p: string): string => (CASE_SENSITIVE ? p : p.toLowerCase());

function hashPath(p: string): string {
  return crypto.createHash("sha1").update(caseKey(p)).digest("hex").slice(0, 16);
}

/**
 * Canonical folder identity: absolute, separator-clean, compared as the file
 * system compares names (caseKey, the same convention as the track-id hash).
 */
function normalizeFolderPath(p: string): string | null {
  if (typeof p !== "string" || !p.trim()) return null;
  try {
    const abs = path.resolve(p.trim());
    // A drive root must remain C:\\, never C: (which is drive-relative).
    const root = path.parse(abs).root;
    return abs.length === root.length ? root : abs.replace(/[\\/]+$/, "");
  } catch {
    return null;
  }
}

function folderKey(p: string): string {
  return caseKey(p);
}

function isNonMusic(relPath: string, fileName: string): boolean {
  const rp = relPath.toLowerCase();
  if (NON_MUSIC_PATHS.some((frag) => rp.includes(frag))) return true;
  const name = fileName.toLowerCase();
  return NON_MUSIC_NAMES.some((frag) => name.startsWith(frag) || name.includes(` ${frag} `));
}

function titleFromFile(fileName: string): { title: string; artist?: string } {
  const stem = fileName.replace(/\.[^.]+$/, "").replace(/_/g, " ").trim();
  const dash = /^(.*?)\s*[-–]\s*(.+)$/.exec(stem);
  if (dash && dash[1] && dash[2]) {
    return { artist: dash[1].trim(), title: dash[2].trim() };
  }
  return { title: stem };
}

/** Accept both the current entry shape and the legacy bare-string folders. */
function toFolderEntry(raw: unknown): LocalFolderEntry | null {
  if (typeof raw === "string") {
    const norm = normalizeFolderPath(raw);
    return norm ? { path: norm, name: path.basename(norm) || norm, addedAt: 0 } : null;
  }
  if (raw && typeof raw === "object") {
    const o = raw as { path?: unknown; name?: unknown; displayName?: unknown; addedAt?: unknown; skip?: unknown };
    const norm = normalizeFolderPath(typeof o.path === "string" ? o.path : "");
    if (!norm) return null;
    const entry: LocalFolderEntry = {
      path: norm,
      name: typeof o.name === "string" && o.name.trim() ? o.name : path.basename(norm) || norm,
      addedAt: typeof o.addedAt === "number" ? o.addedAt : 0,
    };
    if (typeof o.displayName === "string" && o.displayName.trim()) entry.displayName = o.displayName;
    // Only real subfolders of this one, each once.
    const skip = new Map<string, string>();
    for (const s of Array.isArray(o.skip) ? o.skip.slice(0, MAX_FOLDERS) : []) {
      const sub = normalizeFolderPath(typeof s === "string" ? s : "");
      if (sub && folderKey(sub) !== folderKey(norm) && isUnderPath(sub, norm)) skip.set(folderKey(sub), sub);
    }
    if (skip.size) entry.skip = [...skip.values()];
    return entry;
  }
  return null;
}

/**
 * Parsed-store cache. The hot path is local playback: every media range
 * request funnels through localTrackById → readLocalLibrary, and re-reading +
 * JSON.parsing the whole store file per request (seeks issue several) is pure
 * overhead. Writes update the cache directly; a generation bump (reset)
 * invalidates it.
 */
let cachedRawLibrary: LocalLibrary | null = null;
let cachedLibraryGeneration = -1;

function readRawLibrary(): LocalLibrary | null {
  if (cachedLibraryGeneration === libraryGeneration && cachedRawLibrary) return cachedRawLibrary;
  const raw = persist.readData("local-library") as LocalLibrary | null;
  cachedRawLibrary = raw && Array.isArray(raw.tracks) ? raw : null;
  cachedLibraryGeneration = libraryGeneration;
  return cachedRawLibrary;
}

export function readLocalLibrary(): LocalLibrary {
  const raw = readRawLibrary();
  if (raw && Array.isArray(raw.tracks)) {
    const byKey = new Map<string, LocalFolderEntry>();
    for (const f of (Array.isArray(raw.folders) ? raw.folders : []).map(toFolderEntry)) {
      if (f && !byKey.has(folderKey(f.path))) byKey.set(folderKey(f.path), f);
    }
    return {
      folders: [...byKey.values()],
      scannedAt: typeof raw.scannedAt === "number" ? raw.scannedAt : 0,
      tracks: raw.tracks,
      ...(Array.isArray(raw.unplayable) ? { unplayable: raw.unplayable } : {}),
    };
  }
  return { folders: [], scannedAt: 0, tracks: [] };
}

/**
 * Serialized store writes. Mutations must land in call order and the last
 * one must win — unordered overlapping writes could persist a stale snapshot
 * over a newer one, and a follow-up read (the scan re-reads the store) must
 * never race the write before it. Every mutator awaits its own save, so by
 * the time the IPC response reaches the renderer the disk copy is current.
 */
let writeChain: Promise<void> = Promise.resolve();
let mutationChain: Promise<unknown> = Promise.resolve();
let libraryGeneration = 0;

/** Serialize the entire read-modify-save, not just writes of stale snapshots. */
function mutateLibrary<T>(work: () => Promise<T>): Promise<T> {
  const generation = libraryGeneration;
  const result = mutationChain.catch(() => undefined).then(() => {
    checkGeneration(generation);
    return work();
  });
  mutationChain = result;
  return result;
}
function checkGeneration(generation: number): void {
  if (generation !== libraryGeneration) throw new Error("Local library operation cancelled by reset");
}
function saveLocalLibrary(lib: LocalLibrary, generation = libraryGeneration): Promise<void> {
  const write = writeChain.then(() => {
    checkGeneration(generation);
    return persist.writeData("local-library", lib);
  });
  writeChain = write.catch((err) => console.warn("[bytune] local-library save failed:", err));
  // A successful save IS the new on-disk state; keep the read cache hot
  // instead of re-parsing the file on the next local-media request.
  void write.then(() => {
    if (generation === libraryGeneration) {
      cachedRawLibrary = lib;
      cachedLibraryGeneration = generation;
    }
  });
  return write;
}

/**
 * Cancel scans and queued saves, and drain a save already writing to disk.
 * Call before persist.resetAppData(), with new IPC mutations blocked. A
 * metadata parser cannot be aborted, but its late result cannot extract art,
 * emit progress or save the old index. User folders/audio are never touched.
 */
export async function resetLocalLibrary(): Promise<void> {
  libraryGeneration += 1;
  openedCache = null; // its store goes with the reset's data wipe
  await writeChain;
}

function newFolderEntry(norm: string): LocalFolderEntry {
  return { path: norm, name: path.basename(norm) || norm, addedAt: Date.now() };
}

/** Only real directories become entries — a removed drive or a typo must not. */
function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Whether any music file sits anywhere under dir (depth-limited like scan). */
function containsAudio(dir: string, root: string, depth: number): boolean {
  if (depth > MAX_WALK_DEPTH) return false;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (containsAudio(abs, root, depth + 1)) return true;
    } else if (e.isFile() && isPlayableAudio(e.name)) {
      // An organization convenience only — a folder of recordings/voice
      // notes is not a music collection, so mirror the scan's path filter
      // here and never seed an entry the scan would leave empty.
      if (!isNonMusic(path.relative(root, abs).replace(/\\/g, "/"), e.name)) return true;
    }
  }
  return false;
}

/**
 * Immediate subfolders of root that contain music anywhere inside. Importing
 * a parent pins one entry per music-bearing child, and keeps its own entry
 * for what none of them holds (songs loose in it); Local Music shows the
 * parent only when it holds such songs (folderCollections). A music folder
 * that appears in the parent later gets its entry at the next scan
 * (addNewSubfolders). Deeper structure stays inside those collections: the
 * scan is always recursive, so nothing is ever flattened and no empty
 * subfolder entries are created.
 */
function musicSubfolders(root: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    if (e.name.startsWith(".") || !e.isDirectory()) continue;
    const abs = path.join(root, e.name);
    if (containsAudio(abs, abs, 0)) out.push(abs);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

/**
 * Import folders for the Local library. A picked parent expands into its
 * immediate music-bearing subfolders, each its own collection, plus its own
 * entry for whatever they don't hold, so one import can represent a whole
 * organized tree. Selecting the same folder twice is a no-op; a parent and
 * its child may BOTH be imported: the scan deduplicates the physical files,
 * and each file shows in the deepest folder that holds it.
 */
export function addLibraryFolders(paths: unknown): Promise<AddFoldersResult> {
  return mutateLibrary(() => addLibraryFoldersExclusive(paths));
}

async function addLibraryFoldersExclusive(paths: unknown): Promise<AddFoldersResult> {
  const lib = readLocalLibrary();
  const existing = new Set(lib.folders.map((f) => folderKey(f.path)));
  const added: LocalFolderEntry[] = [];
  const skipped: string[] = [];
  const list = Array.isArray(paths) ? paths.slice(0, MAX_FOLDERS) : [];

  const store = (norm: string): void => {
    const key = folderKey(norm);
    if (existing.has(key) || lib.folders.length >= MAX_FOLDERS) {
      skipped.push(norm);
      return;
    }
    const entry = newFolderEntry(norm);
    lib.folders.push(entry);
    existing.add(key);
    added.push(entry);
  };

  for (const raw of list) {
    const norm = normalizeFolderPath(typeof raw === "string" ? raw : "");
    if (!norm || !isDirectory(norm)) {
      if (norm) skipped.push(norm);
      continue;
    }
    const before = added.length;
    store(norm);
    if (added.length > before || existing.has(folderKey(norm))) {
      // Fresh root (or already present): recognize its music-bearing
      // subfolders as their own collections too.
      for (const sub of musicSubfolders(norm)) store(sub);
    }
  }

  if (added.length > 0) await saveLocalLibrary(lib);
  return { lib, added, skipped };
}

/**
 * Music folders that appeared inside a picked parent since its import become
 * folders of their own, as they would have at the import. A parent is a
 * folder with others imported inside it, or with subfolders removed from it;
 * those removed stay out, and a folder imported on its own keeps everything
 * in it as one collection.
 */
async function addNewSubfolders(): Promise<void> {
  const lib = readLocalLibrary();
  const known = new Set(lib.folders.map((f) => folderKey(f.path)));
  let added = false;
  for (const parent of [...lib.folders]) {
    const isParent = (parent.skip?.length ?? 0) > 0 || lib.folders.some((g) => g !== parent && isUnderPath(g.path, parent.path));
    if (!isParent) continue;
    for (const sub of musicSubfolders(parent.path)) {
      if (known.has(folderKey(sub)) || !folderHolds(parent, sub) || lib.folders.length >= MAX_FOLDERS) continue;
      lib.folders.push(newFolderEntry(sub));
      known.add(folderKey(sub));
      added = true;
    }
  }
  if (added) await saveLocalLibrary(lib);
}

/**
 * Set a ByTune-only display name for an imported folder. Empty/blank clears
 * the custom name (back to the folder's own). Never touches the filesystem.
 */
export function renameLibraryFolder(p: string, displayName: unknown): Promise<LocalLibrary> {
  return mutateLibrary(() => renameLibraryFolderExclusive(p, displayName));
}

async function renameLibraryFolderExclusive(p: string, displayName: unknown): Promise<LocalLibrary> {
  const lib = readLocalLibrary();
  const norm = normalizeFolderPath(p);
  const entry = norm ? lib.folders.find((f) => folderKey(f.path) === folderKey(norm)) : undefined;
  if (entry) {
    const name = typeof displayName === "string" ? displayName.trim().slice(0, 80) : "";
    if (name) entry.displayName = name;
    else delete entry.displayName;
    await saveLocalLibrary(lib);
  }
  return lib;
}

/**
 * Drop a folder from the library: the entry goes and its tracks with it. A
 * folder imported inside another (a picked parent's subfolder) is left out of
 * that one too, so its songs go and a rescan doesn't bring them back through
 * the parent; a parent left holding nothing goes as well. The disk folder and
 * its files are never touched.
 */
export function removeLibraryFolder(p: string): Promise<LocalLibrary> {
  return mutateLibrary(() => removeLibraryFolderExclusive(p));
}

async function removeLibraryFolderExclusive(p: string): Promise<LocalLibrary> {
  const lib = readLocalLibrary();
  const norm = normalizeFolderPath(p);
  if (!norm) return lib;
  const key = folderKey(norm);
  if (!lib.folders.some((f) => folderKey(f.path) === key)) return lib;
  lib.folders = lib.folders.filter((f) => folderKey(f.path) !== key);
  const parents = lib.folders.filter((f) => isUnderPath(norm, f.path));
  for (const f of parents) f.skip = [...(f.skip ?? []).filter((s) => folderKey(s) !== key), norm];
  lib.tracks = lib.tracks.filter((t) => lib.folders.some((f) => folderHolds(f, t.path)));
  // Innermost first, so a parent emptied by its emptied child goes too.
  for (const f of parents.sort((a, b) => b.path.length - a.path.length)) {
    const holdsFolders = lib.folders.some((g) => g !== f && isUnderPath(g.path, f.path));
    if (!holdsFolders && !lib.tracks.some((t) => folderHolds(f, t.path))) lib.folders = lib.folders.filter((g) => g !== f);
  }
  await saveLocalLibrary(lib);
  return lib;
}

/**
 * Existence of each imported folder's directory — the renderer marks moved/
 * deleted/unmounted roots instead of crashing on them.
 */
export function folderStatuses(): FolderStatus[] {
  return readLocalLibrary().folders.map((f) => ({ path: f.path, exists: isDirectory(f.path) }));
}

/** Legacy replace-all shape (pre-multi-folder callers). Entries are reused so a re-set never wipes display names. */
export function setLibraryFolders(folders: string[]): Promise<LocalLibrary> {
  return mutateLibrary(() => setLibraryFoldersExclusive(folders));
}

async function setLibraryFoldersExclusive(folders: string[]): Promise<LocalLibrary> {
  const lib = readLocalLibrary();
  const byKey = new Map(lib.folders.map((f) => [folderKey(f.path), f]));
  const next: LocalFolderEntry[] = [];
  for (const f of Array.isArray(folders) ? folders : []) {
    const norm = normalizeFolderPath(typeof f === "string" ? f : "");
    if (!norm || !isDirectory(norm)) continue;
    const key = folderKey(norm);
    if (next.some((e) => folderKey(e.path) === key)) continue;
    next.push(byKey.get(key) ?? newFolderEntry(norm));
  }
  lib.folders = next;
  lib.tracks = lib.tracks.filter((t) => next.some((e) => folderHolds(e, t.path)));
  await saveLocalLibrary(lib);
  return lib;
}

/* ------------------------------ cover art ------------------------------ */
// Covers are kept once per distinct picture, scaled down: the hash of a picture's bytes names its file
// in userData/local-art, so all the songs of an album share one. (They used to keep a full-size copy
// per song, named by the song's path: 1.8 GB for 4,500 songs in issue #37.)

/** A cover's longest side here: as sharp as full-screen Now Playing shows it. */
const ART_SIDE = 1000;
const ART_QUALITY = 82;
/** A JPEG this small, and no bigger than ART_SIDE, is kept as it came rather than encoded again. */
const KEEP_AS_IS_BYTES = 300 * 1024;
/** Covers a tag can carry are capped: a crafted APIC frame can be hundreds of MB. */
const MAX_ART_BYTES = 8 * 1024 * 1024;
/** A cover file this new may belong to a scan still in flight: tidying leaves it for next time. */
const PRUNE_GRACE_MS = 10 * 60 * 1000;
const ART_NAME = /^[a-f0-9]{16}\.(jpg|png)$/;

const artDir = (): string => path.join(app.getPath("userData"), "local-art");
const isJpeg = (b: Buffer): boolean => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const isPng = (b: Buffer): boolean => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;

/** A picture kept as a cover: its localart:// URL, or undefined when it isn't one this keeps. */
function storeArt(data: Buffer): string | undefined {
  const hash = crypto.createHash("sha1").update(data).digest("hex").slice(0, 16);
  const dir = artDir();
  for (const ext of ["jpg", "png"]) {
    if (fs.existsSync(path.join(dir, `${hash}.${ext}`))) return `localart://${hash}.${ext}`;
  }
  let out: Buffer | null = null;
  let ext = "jpg";
  const img = nativeImage?.createFromBuffer(data);
  if (img && !img.isEmpty()) {
    const { width, height } = img.getSize();
    const side = Math.max(width, height);
    if (isJpeg(data) && side <= ART_SIDE && data.length <= KEEP_AS_IS_BYTES) {
      out = data;
    } else {
      const k = Math.min(1, ART_SIDE / side);
      const sized = k < 1 ? img.resize({ width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)), quality: "best" }) : img;
      out = Buffer.from(sized.toJPEG(ART_QUALITY));
    }
  } else if (data.length <= KEEP_AS_IS_BYTES && (isJpeg(data) || isPng(data))) {
    // One the host decoder can't read here: a small JPEG or PNG still shows as it came.
    out = data;
    ext = isPng(data) ? "png" : "jpg";
  }
  if (!out?.length) return undefined;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${hash}.${ext}`), out);
  return `localart://${hash}.${ext}`;
}

/** A song's cover from its tags. */
function extractArt(picture: { data: Uint8Array; format: string } | undefined): string | undefined {
  if (!picture?.data?.length || picture.data.length > MAX_ART_BYTES) return undefined;
  try {
    return storeArt(Buffer.from(picture.data));
  } catch {
    return undefined;
  }
}

/** A cover cached the old way (a full-size copy for this one song, named by its path): its file name. */
function oldArtName(t: LocalTrack): string | null {
  const m = /^localart:\/\/([a-f0-9]{16})\.(jpg|png)$/.exec(t.art ?? "");
  return m && m[1] === hashPath(t.path) ? `${m[1]}.${m[2]}` : null;
}

/** An old-way cover kept the new way; undefined when its file is gone or isn't a picture. */
function upgradeOldArt(name: string): string | undefined {
  try {
    const data = fs.readFileSync(path.join(artDir(), name));
    return data.length <= MAX_ART_BYTES ? storeArt(data) : undefined;
  } catch {
    return undefined;
  }
}

/** Removes cached covers no song points at any more: old-way copies, songs gone, covers changed. */
function pruneArt(): void {
  const keep = new Set<string>();
  for (const t of [...readLocalLibrary().tracks, ...openedFiles()]) {
    const name = (t.art ?? "").replace(/^localart:\/\//, "");
    if (ART_NAME.test(name)) keep.add(name);
  }
  let names: string[];
  try {
    names = fs.readdirSync(artDir());
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    if (keep.has(name) || !ART_NAME.test(name)) continue;
    const file = path.join(artDir(), name);
    try {
      if (now - fs.statSync(file).mtimeMs >= PRUNE_GRACE_MS) fs.unlinkSync(file);
    } catch {
      /* gone already, or in use */
    }
  }
}

/** Scans, opened files and the cache upgrade write and tidy covers: one at a time. */
let artChain: Promise<unknown> = Promise.resolve();
function withArt<T>(work: () => Promise<T>): Promise<T> {
  const run = artChain.catch(() => undefined).then(work);
  artChain = run;
  return run;
}

/**
 * Once, at start: covers cached the old way go to the new cache (one small file per distinct cover),
 * the songs point at those, and what no song uses any more is removed. Quick when there's nothing to do.
 */
export function upgradeArtCache(): Promise<void> {
  return withArt(async () => {
    const moved = new Map<string, string | undefined>();
    for (const t of [...readLocalLibrary().tracks, ...openedFiles()]) {
      const old = oldArtName(t);
      if (!old || moved.has(t.art as string)) continue;
      moved.set(t.art as string, upgradeOldArt(old));
      // One cover at a time, so the main process stays free for everything else.
      await new Promise((r) => setImmediate(r));
    }
    if (moved.size > 0) {
      const repoint = (t: LocalTrack): LocalTrack => (t.art && moved.has(t.art) ? { ...t, art: moved.get(t.art) } : t);
      await mutateLibrary(async () => {
        const current = readLocalLibrary();
        await saveLocalLibrary({ ...current, tracks: current.tracks.map(repoint) });
      });
      await saveOpened(openedFiles().map(repoint));
    }
    pruneArt();
  });
}

/**
 * Tag duration in whole seconds. `music-metadata` reports NaN (not
 * undefined) for files with damaged or absent headers, and `?? 0` does not
 * catch NaN — a NaN duration serializes to JSON `null`, which made the whole
 * cloud library row unreadable and broke every sync and restore.
 */
const parsedDuration = (value: number | undefined): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 0;

/**
 * One file's track record: its tags, cover, format and ReplayGain when they
 * read, else what its file name says. `stillCurrent` throws when a reset ran
 * meanwhile, so a late result never extracts a cover.
 */
async function readTrackFile(abs: string, stat: fs.Stats, stillCurrent: () => void = () => undefined): Promise<LocalTrack> {
  const nameParts = titleFromFile(path.basename(abs));
  const track: LocalTrack = {
    id: `local:${hashPath(abs)}`,
    path: abs,
    title: nameParts.title || path.basename(abs),
    artist: nameParts.artist ?? "Unknown artist",
    album: "Unknown album",
    duration: 0,
    size: stat.size,
    mtime: Math.floor(stat.mtimeMs),
  };
  try {
    const { parseFile } = await import("music-metadata");
    const meta = await parseFile(abs, { duration: true, skipCovers: false });
    stillCurrent();
    const c = meta.common;
    // Tag text is untrusted (crafted ID3 frames can be multi-MB); bound every
    // string that lands in the persisted store.
    const bounded = (value: string | undefined): string | undefined =>
      typeof value === "string" ? value.slice(0, 200) : undefined;
    return {
      ...track,
      title: bounded(c.title?.trim()) || track.title,
      artist: bounded(c.artist?.trim()) || bounded(c.albumartist?.trim()) || track.artist,
      album: bounded(c.album?.trim()) || track.album,
      genre: bounded(c.genre?.[0]),
      duration: parsedDuration(meta.format.duration),
      codec: bounded(meta.format.codec)?.toLowerCase(),
      gainDb: Number.isFinite(c.replaygain_track_gain?.dB) ? c.replaygain_track_gain?.dB : undefined,
      // A changed cover is a new picture with its own file; the old one goes at the next tidy.
      art: extractArt(c.picture?.[0]),
    };
  } catch {
    stillCurrent();
    return track; // untagged or unreadable — the file name stands
  }
}

/** Scans the folders, then tidies the cover cache; one at a time with the other cover work. */
export function scanLibrary(filterNonMusic: boolean, onProgress?: (done: number, total: number) => void): Promise<LocalLibrary> {
  return withArt(async () => {
    const saved = await scanLibraryNow(filterNonMusic, onProgress);
    pruneArt();
    return saved;
  });
}

async function scanLibraryNow(
  filterNonMusic: boolean,
  onProgress?: (done: number, total: number) => void
): Promise<LocalLibrary> {
  const generation = libraryGeneration;
  await mutateLibrary(addNewSubfolders);
  const existing = readLocalLibrary();
  const folders = existing.folders;
  const files: { abs: string; rel: string }[] = [];
  const seen = new Set<string>();
  for (const folder of folders) {
    // Subfolders removed from ByTune on their own stay out of their parent's scan.
    const removed = new Set((folder.skip ?? []).map(folderKey));
    const walk = (dir: string, depth: number): void => {
      if (depth > MAX_WALK_DEPTH) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!removed.has(folderKey(abs))) walk(abs, depth + 1);
        } else if (e.isFile() && isKnownAudio(e.name)) {
          // One physical file reachable through two imported roots (a parent
          // and its child both added) is indexed once.
          const key = caseKey(abs);
          if (seen.has(key)) continue;
          seen.add(key);
          files.push({ abs, rel: path.relative(folder.path, abs) });
        }
      }
    };
    try {
      walk(folder.path, 0);
    } catch {
      /* unreadable folder → skip */
    }
  }

  const tracks: LocalTrack[] = [];
  const prevByPath = new Map(existing.tracks.map((t) => [t.path, t]));
  // Files whose format can't play here are left out and counted, so Local Music can say why.
  const unplayable = new Map<string, number>();
  const leaveOut = (format: string): void => void unplayable.set(format, (unplayable.get(format) ?? 0) + 1);
  let done = 0;
  for (const f of files) {
    checkGeneration(generation);
    done++;
    if (onProgress && done % 10 === 0) onProgress(done, files.length);
    const prev = prevByPath.get(f.abs);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(f.abs);
    } catch {
      continue;
    }
    // Unchanged since the last scan — carry the previous record forward, unless
    // it predates the format fields (codec, ReplayGain …): those read once more.
    if (prev && prev.mtime === Math.floor(stat.mtimeMs) && prev.codec !== undefined) {
      const format = unplayableFormat(prev.path, prev.codec);
      if (format) {
        leaveOut(format);
        continue;
      }
      // A cover cached the old way goes to the new cache; one whose file is gone is read from the song again below.
      const old = oldArtName(prev);
      const art = old ? upgradeOldArt(old) : prev.art;
      if (!old || art) {
        tracks.push(old ? { ...prev, art } : prev);
        continue;
      }
    }
    // WMA and AIFF show by their extension; ALAC needs its tags read (it shares .m4a with AAC).
    const byExtension = unplayableFormat(f.abs);
    if (byExtension) {
      leaveOut(byExtension);
      continue;
    }
    const track = await readTrackFile(f.abs, stat, () => checkGeneration(generation));
    const byCodec = unplayableFormat(f.abs, track.codec);
    if (byCodec) {
      leaveOut(byCodec);
      continue;
    }
    // Mobile parity: sub-30s clips are ineligible, and a track whose duration
    // couldn't be read at all is excluded rather than guessed about.
    if (track.duration < MIN_DURATION_SEC) continue;
    if (filterNonMusic && isNonMusic(f.rel.replace(/\\/g, "/"), path.basename(f.abs))) continue;
    tracks.push(track);
  }

  checkGeneration(generation);
  const lib: LocalLibrary = {
    folders,
    scannedAt: Date.now(),
    tracks,
    unplayable: [...unplayable].map(([format, count]) => ({ format, count })),
  };
  // The scan is long-lived; a rename/add/remove that ran while files were
  // being parsed must survive the scan's save. Serialized with the other
  // mutations, and the folder list is re-read at commit time — the scan
  // contributes its tracks (those the folders still hold), never a stale
  // folder snapshot.
  let saved = lib;
  await mutateLibrary(async () => {
    const current = readLocalLibrary().folders;
    saved = { ...lib, folders: current, tracks: tracks.filter((t) => current.some((f) => folderHolds(f, t.path))) };
    await saveLocalLibrary(saved, generation);
  });
  checkGeneration(generation);
  onProgress?.(files.length, files.length);
  return saved;
}

/** Read one extracted cover off disk for the localart:// protocol. */
export function readArtFile(name: string): { data: Buffer; mime: string } | null {
  if (!/^[a-f0-9]{16}\.(jpg|png)$/.test(name)) return null;
  try {
    const file = path.join(app.getPath("userData"), "local-art", name);
    return { data: fs.readFileSync(file), mime: name.endsWith(".png") ? "image/png" : "image/jpeg" };
  } catch {
    return null;
  }
}

/**
 * Cover bytes for a localart:// thumb URL (palette extraction IPC). The name
 * is strictly validated: only the app's own extracted-cover cache is
 * addressable, never arbitrary files.
 */
export function readLocalArtThumb(thumb: string): { data: Buffer; mime: string } | null {
  const m = /^localart:\/\/([a-f0-9]{16}\.(jpg|png))$/i.exec(String(thumb ?? "").trim());
  if (!m) return null;
  return readArtFile(m[1].toLowerCase());
}

export function localTrackById(id: string): LocalTrack | null {
  return readLocalLibrary().tracks.find((t) => t.id === id) ?? openedFiles().find((t) => t.id === id) ?? null;
}
registerLocalTrackLookup((id) => localTrackById(id) ?? undefined);

/* ------------------------- files opened with ByTune ------------------------- */

const OPENED_STORE = "opened-files";
const MAX_OPENED = 200;
let openedCache: LocalTrack[] | null = null;

/**
 * Files opened with ByTune (Open with, a double-click, a drop on the window),
 * newest first. They live apart from the imported folders, so a rescan never
 * drops them and the scan's 30-second minimum doesn't apply; the list holds
 * only files the user handed over, which is what makes them playable by id.
 */
export function openedFiles(): LocalTrack[] {
  if (!openedCache) {
    const raw = persist.readData(OPENED_STORE);
    openedCache = Array.isArray(raw) ? (raw as LocalTrack[]).filter((t) => typeof t?.id === "string" && typeof t.path === "string") : [];
  }
  return openedCache;
}

async function saveOpened(list: LocalTrack[]): Promise<void> {
  openedCache = list;
  await persist.writeData(OPENED_STORE, list);
}

/** Read these files and add them to the opened list. Folders, other files and what can't play are skipped;
 *  `unplayable` names the formats of the audio files left out ("WMA", "ALAC"). */
/** Files opened with ByTune: read, their covers kept (one at a time with the other cover work). */
export function openFiles(paths: string[]): Promise<{ tracks: LocalTrack[]; unplayable: string[] }> {
  return withArt(() => openFilesNow(paths));
}

async function openFilesNow(paths: string[]): Promise<{ tracks: LocalTrack[]; unplayable: string[] }> {
  const tracks: LocalTrack[] = [];
  const unplayable: string[] = [];
  for (const p of paths) {
    const abs = path.resolve(p);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    if (!stat.isFile() || !isKnownAudio(abs)) continue;
    const byExtension = unplayableFormat(abs);
    if (byExtension) {
      unplayable.push(byExtension);
      continue;
    }
    const track = await readTrackFile(abs, stat);
    const byCodec = unplayableFormat(abs, track.codec);
    if (byCodec) unplayable.push(byCodec);
    else if (!tracks.some((t) => t.id === track.id)) tracks.push(track);
  }
  if (tracks.length) {
    const ids = new Set(tracks.map((t) => t.id));
    await saveOpened([...tracks, ...openedFiles().filter((t) => !ids.has(t.id))].slice(0, MAX_OPENED));
  }
  return { tracks, unplayable };
}

/** Take a file off the opened list (the file itself stays where it is). */
export async function forgetOpenedFile(id: string): Promise<LocalTrack[]> {
  await saveOpened(openedFiles().filter((t) => t.id !== id));
  return openedFiles();
}

export function localStreamPath(id: string): string | null {
  const t = localTrackById(id);
  if (!t) return null;
  try {
    fs.accessSync(t.path);
    return t.path;
  } catch {
    return null;
  }
}
