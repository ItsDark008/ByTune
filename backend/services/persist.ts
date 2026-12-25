/** JSON file persistence for renderer stores (userData/data/<name>.json). */
import { ensureDefaultRuntime } from "#runtime-default";
import { hostApp as app } from "../host";
import { pathJoin } from "../runtime/iso";

const rfs = () => ensureDefaultRuntime().fs;

function dataDir(): string {
  const dir = pathJoin(app.getPath("userData"), "data");
  rfs().mkdirSync(dir, true);
  sweepTmpFiles(dir);
  return dir;
}

/**
 * Stale `*.tmp` files from interrupted atomic writes (kill mid-rename, AV
 * races) never get reaped by the writer — sweep them occasionally so the
 * data folder doesn't fill with garbage.
 */
let lastSweep = 0;
function sweepTmpFiles(dir: string): void {
  const now = Date.now();
  if (now - lastSweep < 5 * 60 * 1000) return;
  lastSweep = now;
  try {
    for (const f of rfs().readdirSync(dir)) {
      if (f.endsWith(".tmp") && !activeTemps.has(pathJoin(dir, f))) {
        try {
          rfs().unlinkSync(pathJoin(dir, f));
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

function safeName(name: string): string {
  const clean = name.replace(/[^a-zA-Z0-9_-]/g, "");
  return clean || "store";
}

/** Critical auth stores keep a `.bak` copy so a mid-write crash/update kill never wipes logins. */
const BACKED_UP_STORES = new Set(["google-auth", "rooms-auth", "auth", "spotify", "apple-music", "profile"]);

function tryReadJson(file: string): { ok: true; value: unknown } | { ok: false } {
  try {
    if (!rfs().existsSync(file)) return { ok: false };
    const raw = rfs().readTextSync(file);
    if (!raw.trim()) return { ok: false };
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

export function readData(name: string): unknown {
  const clean = safeName(name);
  const file = pathJoin(dataDir(), `${clean}.json`);
  const primary = tryReadJson(file);
  if (primary.ok) return primary.value;
  if (BACKED_UP_STORES.has(clean)) {
    const bak = `${file}.bak`;
    const backup = tryReadJson(bak);
    if (backup.ok) {
      // Self-heal the primary file from the last known good backup.
      try {
        rfs().copyFileSync(bak, file);
      } catch {
        /* ignore */
      }
      return backup.value;
    }
  }
  return null;
}

function updateAuthBackup(file: string, json: string, keepBackup: boolean): void {
  if (!keepBackup) return;
  const bak = `${file}.bak`;
  // Explicit clear (e.g. signOut writing `null`) must also remove the backup so sign-out sticks.
  if (json === "null") {
    try {
      rfs().unlinkSync(bak);
    } catch {
      /* absent */
    }
    return;
  }
  // Preserve the previous valid primary file as `.bak` before replacing it.
  if (tryReadJson(file).ok) {
    try {
      rfs().copyFileSync(file, bak);
    } catch {
      /* best effort */
    }
  }
}

/**
 * Rename can lose a race with file-system filters (antivirus) on Windows —
 * retry briefly, then fall back to an in-place write so data is never lost.
 */
async function writeAtomic(file: string, json: string, current: () => boolean, keepBackup = false): Promise<void> {
  if (!current()) return;
  const tmp = `${file}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  activeTemps.add(tmp);
  try {
    await rfs().writeFile(tmp, json);
    updateAuthBackup(file, json, keepBackup);
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!current()) return;
      try {
        // No asynchronous OS commit may outlive this generation check and
        // overwrite a newer synchronous shutdown write (or a reset).
        rfs().renameSync(tmp, file);
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
      }
    }
    if (current()) rfs().copyFileSync(tmp, file);
  } finally {
    try { await rfs().unlink(tmp); } catch { /* absent after rename */ }
    activeTemps.delete(tmp);
  }
}

const pendingWrites = new Map<string, Promise<void>>();
const activeTemps = new Set<string>();
const syncVersions = new Map<string, number>();
let resetGeneration = 0;
let resetting = false;
let resetTask: Promise<void> | null = null;

/** Drain writes already accepted; callers must stop producers first. */
export async function drainWrites(): Promise<void> {
  while (pendingWrites.size) await Promise.allSettled([...pendingWrites.values()]);
}

export async function writeData(name: string, data: unknown): Promise<void> {
  if (resetting) throw new Error("App data reset in progress");
  const clean = safeName(name);
  const dir = dataDir();
  const file = pathJoin(dir, `${clean}.json`);
  const keepBackup = BACKED_UP_STORES.has(clean);
  // Capture mutable callers (notably sync-meta) before waiting for disk.
  const json = JSON.stringify(data);
  const previous = pendingWrites.get(file) ?? Promise.resolve();
  const generation = resetGeneration;
  const syncVersion = syncVersions.get(file) ?? 0;
  const current = (): boolean => !resetting && generation === resetGeneration && syncVersion === (syncVersions.get(file) ?? 0);
  const write = previous.catch(() => undefined).then(() => writeAtomic(file, json, current, keepBackup));
  pendingWrites.set(file, write);
  try {
    await write;
  } finally {
    if (pendingWrites.get(file) === write) pendingWrites.delete(file);
  }
}

/**
 * Synchronous twin of writeData for shutdown paths: `before-quit` cannot
 * await async work, and whatever it persists must be on disk before the
 * process exits. Same atomic temp+rename as the async path, with a copy and
 * finally an in-place write as fallbacks so the value always lands.
 */
export function writeDataSync(name: string, data: unknown): void {
  if (resetting) throw new Error("App data reset in progress");
  const clean = safeName(name);
  const dir = dataDir();
  const file = pathJoin(dir, `${clean}.json`);
  const json = JSON.stringify(data);
  // Invalidate older queued/in-flight snapshots. Async writes only prepare
  // temp files off-thread; their generation check + commit is synchronous.
  syncVersions.set(file, (syncVersions.get(file) ?? 0) + 1);
  const tmp = `${file}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    rfs().writeFileSync(tmp, json);
    updateAuthBackup(file, json, BACKED_UP_STORES.has(clean));
    try {
      rfs().renameSync(tmp, file);
    } catch {
      try {
        rfs().copyFileSync(tmp, file);
      } catch {
        rfs().writeFileSync(file, json);
      }
    }
  } finally {
    try { rfs().unlinkSync(tmp); } catch { /* absent after rename */ }
  }
}

/**
 * Erase every app-data store: renderer JSON stores, listening-history
 * buckets and extracted local covers (derived caches — rescans rebuild
 * them). Downloaded audio files are the user's files and are never touched.
 *
 * Safe against in-flight writes: first stop producers (`resetting` makes
 * writeData refuse and makes queued atomic commits no-op), then wait for
 * writes already accepted to drain, then delete. Main must call the other
 * modules' own reset/cancel primitives BEFORE this so no new writes are
 * produced during the drain. After the first reset completes, the flag
 * clears and new writes are accepted again (post-reset defaults).
 */
export async function resetAppData(): Promise<void> {
  if (resetTask) return resetTask;
  resetting = true;
  resetGeneration += 1;
  resetTask = Promise.resolve().then(async () => {
    try {
      await drainWrites();
      const dir = dataDir();
      const names = new Set([
        "player",
        "library",
        "settings",
        "panel-layout",
        "recent-searches",
        "listening-signals",
        "listening-history",
        "artist-meta-cache",
        "account",
        "profile",
        "auth",
        "google-auth",
        "rooms-auth",
        "sync-meta",
        "approved-dirs",
        "local-library",
        "opened-files",
        "spotify",
        "track-matches",
        "room-stash",
        "data-owner",
        "lyrics-nudges",
        "recent-items",
        "listen-journal",
        "home-engagement",
      ]);
      // Enumerate after draining so every ownership archive is accounted for.
      for (const f of rfs().readdirSync(dir)) {
        if (f.startsWith("owner-") && f.endsWith(".json")) names.add(f.slice(0, -5));
      }
      for (const name of names) {
        for (const ext of [".json", ".json.bak"]) {
          try {
            await rfs().unlink(pathJoin(dir, `${name}${ext}`));
          } catch (err) {
            if ((err as { code?: string }).code !== "ENOENT") throw err;
          }
        }
      }
      // Do not report success for an incomplete reset (e.g. a locked file).
      await rfs().rm(pathJoin(dir, "stats"), { recursive: true, force: true });
      // Pre-merge cloud snapshots hold account-owned payloads; a reset must
      // not leave them recoverable on disk.
      await rfs().rm(pathJoin(dir, "backups"), { recursive: true, force: true });
      await rfs().rm(pathJoin(app.getPath("userData"), "local-art"), { recursive: true, force: true });
    } finally {
      // Invalidate every async write captured before the reset. They must
      // not resurrect pre-reset content; new writes are accepted again.
      resetGeneration += 1;
      pendingWrites.clear();
      resetting = false;
      resetTask = null;
    }
  });
  return resetTask;
}

/**
 * One-time migration: carry the user's library/settings from a previous
 * install's userData location on first boot.
 */
export function migrateLegacyData(): void {
  if (!ensureDefaultRuntime().capabilities.supportsSidecar) return;
  try {
    const current = dataDir();
    const legacyRoot = app.getPath("appData");
    for (const legacyName of ["EDITH Music"]) {
      const legacyDir = pathJoin(legacyRoot, legacyName, "data");
      if (legacyDir === current) continue;
      if (!rfs().existsSync(legacyDir)) continue;
      const existing = rfs().readdirSync(current).filter((f) => f.endsWith(".json"));
      if (existing.length > 0) return; // already has data — never overwrite
      for (const f of rfs().readdirSync(legacyDir)) {
        if (!f.endsWith(".json")) continue;
        const src = pathJoin(legacyDir, f);
        try {
          rfs().copyFileSync(src, pathJoin(current, f));
        } catch {
          /* skip unreadable file */
        }
      }
      return;
    }
  } catch (err) {
    console.warn("[bytune] legacy data migration failed:", err);
  }
}
