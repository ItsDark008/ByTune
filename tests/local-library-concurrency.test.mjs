import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/**
 * Local-library Windows-path and concurrency regressions, and how a picked
 * parent's subfolders come in and go out, run against the REAL
 * module (bundled with esbuild) in this process. Only "./persist" is replaced
 * — with the real atomic-write semantics on a scratch directory — and the
 * "music-metadata" dynamic import is intercepted. No Electron runtime needed:
 * the module only uses app.getPath().
 */
const require = createRequire(import.meta.url);

async function loadLocalLibrary({ parseFile, countReads = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bytune-lib-"));
  const store = new Map();
  let reads = 0;
  const persistMock = {
    readData: (n) => {
      if (countReads) reads++;
      return store.has(n) ? JSON.parse(JSON.stringify(store.get(n))) : null;
    },
    writeData: async (n, v) => { store.set(n, JSON.parse(JSON.stringify(v))); },
    writeDataSync: (n, v) => { store.set(n, JSON.parse(JSON.stringify(v))); },
  };
  const electronStub = { app: { getPath: () => path.join(dir, "userdata") } };
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../backend/services/local-library.ts", import.meta.url))],
    bundle: true, platform: "node", format: "cjs", write: false,
    plugins: [{
      name: "stub-electron-persist",
      setup(b) {
        b.onResolve({ filter: /^\.\.\/host$|^\.\/persist$|^music-metadata$/ }, (a) => ({ path: a.path, namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, (a) => ({
          contents: a.path === "../host"
            ? "const __e = globalThis.__electronStub; module.exports = { hostApp: __e.app, hostSafeStorage: __e.safeStorage, hostShell: __e.shell, hostDialog: __e.dialog, hostNativeImage: __e.nativeImage, hostSession: __e.session };"
            : a.path === "./persist"
              ? "module.exports = globalThis.__persistStub;"
              : "module.exports = globalThis.__parseStub;",
          loader: "js",
        }));
      },
    }],
  });
  globalThis.__electronStub = electronStub;
  globalThis.__persistStub = persistMock;
  globalThis.__parseStub = { parseFile: parseFile ?? (async () => ({ common: {}, format: { duration: 120 } })) };
  const outfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bytune-lib-bundle-")), "local-library.cjs");
  fs.writeFileSync(outfile, outputFiles[0].text);
  const api = require(outfile);
  return {
    api, store, dir, reads: () => reads,
    cleanup: () => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(path.dirname(outfile), { recursive: true, force: true });
    },
  };
}

const mkMusicDir = (dir, name = "music", n = 3) => {
  const music = path.join(dir, name);
  fs.mkdirSync(music, { recursive: true });
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(music, `song${i}.mp3`), "audio");
  return music;
};

test("drive roots normalize to C:\\ — never a drive-relative C:", async () => {
  const h = await loadLocalLibrary();
  try {
    const driveRoot = path.parse(h.dir).root;
    await h.api.setLibraryFolders([driveRoot]);
    const saved = h.api.readLocalLibrary();
    assert.equal(saved.folders.length, 1);
    assert.equal(saved.folders[0].path, driveRoot, "a drive root must keep its trailing separator");
  } finally { h.cleanup(); }
});

test("a rename that lands during a scan is not clobbered by the scan save", async () => {
  const h = await loadLocalLibrary();
  try {
    const music = mkMusicDir(h.dir);
    await h.api.addLibraryFolders([music]);
    // The scan parses real files; the rename is queued behind the same
    // serialization, then the scan's commit must re-read the folders.
    const scan = h.api.scanLibrary(false);
    await h.api.renameLibraryFolder(music, "My songs");
    await scan;
    const saved = h.api.readLocalLibrary();
    assert.equal(saved.folders[0].displayName, "My songs", "the scan must not resurrect the pre-rename folder snapshot");
    assert.equal(saved.tracks.length, 3);
  } finally { h.cleanup(); }
});

test("a remove that lands during a scan is not resurrected by the scan save", async () => {
  const h = await loadLocalLibrary();
  try {
    const a = mkMusicDir(h.dir, "music-a", 3);
    const b = mkMusicDir(h.dir, "music-b", 2);
    await h.api.setLibraryFolders([a, b]);
    const scan = h.api.scanLibrary(false);
    await h.api.removeLibraryFolder(b);
    await scan;
    const saved = h.api.readLocalLibrary();
    assert.equal(saved.folders.length, 1, "the scan must not resurrect the removed folder entry");
    assert.equal(path.basename(saved.folders[0].path), "music-a");
  } finally { h.cleanup(); }
});

test("the parsed store is cached across reads and invalidated by reset", async () => {
  const h = await loadLocalLibrary({ countReads: true });
  try {
    const music = mkMusicDir(h.dir, "music", 2);
    await h.api.addLibraryFolders([music]);
    await h.api.scanLibrary(false);
    const readsAfterSetup = h.reads();
    // Hot path: every local-media range request resolves through the store —
    // repeated reads must not re-parse the file from disk.
    for (let i = 0; i < 50; i++) h.api.localTrackById(h.api.readLocalLibrary().tracks[0].id);
    assert.equal(h.reads(), readsAfterSetup, "repeated reads must be served from the cache");
    // A save updates the cache in place (no re-parse), and a reset invalidates.
    await h.api.renameLibraryFolder(music, "Renamed");
    assert.equal(h.reads(), readsAfterSetup, "a save must refresh the cache without a disk re-read");
    assert.equal(h.api.readLocalLibrary().folders[0].displayName, "Renamed");
    await h.api.resetLocalLibrary();
    h.api.readLocalLibrary();
    assert.ok(h.reads() > readsAfterSetup, "a reset must invalidate the cache");
  } finally { h.cleanup(); }
});

test("mutating saves commit in call order — the last mutation wins", async () => {
  const h = await loadLocalLibrary();
  try {
    const a = mkMusicDir(h.dir, "music-a", 3);
    const b = mkMusicDir(h.dir, "music-b", 2);
    await h.api.setLibraryFolders([a]);
    await h.api.renameLibraryFolder(a, "First");
    await h.api.setLibraryFolders([a, b]);
    const saved = h.api.readLocalLibrary();
    assert.equal(saved.folders.length, 2);
    assert.equal(saved.folders[0].displayName, "First");
  } finally { h.cleanup(); }
});

/* A picked parent: its music-bearing subfolders are imported as folders of their own. */
const mkTree = (dir) => {
  const music = path.join(dir, "Music");
  for (const [sub, n] of [["English", 3], ["Hindi", 2], ["Other", 1]]) mkMusicDir(music, sub, n);
  return music;
};

test("picking a parent imports its music-bearing subfolders along with it", async () => {
  const h = await loadLocalLibrary();
  try {
    const music = mkTree(h.dir);
    fs.mkdirSync(path.join(music, "Empty"));
    const res = await h.api.addLibraryFolders([music]);
    assert.deepEqual(res.added.map((f) => path.basename(f.path)), ["Music", "English", "Hindi", "Other"]);
    await h.api.scanLibrary(false);
    assert.equal(h.api.readLocalLibrary().tracks.length, 6);
  } finally { h.cleanup(); }
});

test("removing a picked parent's subfolder takes its songs out, and a rescan doesn't bring them back", async () => {
  const h = await loadLocalLibrary();
  try {
    const music = mkTree(h.dir);
    await h.api.addLibraryFolders([music]);
    await h.api.scanLibrary(false);
    const other = path.join(music, "Other");
    await h.api.removeLibraryFolder(other);
    const after = h.api.readLocalLibrary();
    assert.deepEqual(after.folders.map((f) => path.basename(f.path)), ["Music", "English", "Hindi"]);
    assert.equal(after.tracks.length, 5, "its song went with it, though the parent holds that folder on disk");
    assert.deepEqual(after.folders[0].skip, [other]);
    const rescanned = await h.api.scanLibrary(false);
    assert.equal(rescanned.tracks.length, 5, "the rescan leaves it out of the parent");
    assert.equal(h.api.readLocalLibrary().tracks.length, 5);
    // Picked again, it's back as a folder of its own.
    await h.api.addLibraryFolders([other]);
    await h.api.scanLibrary(false);
    assert.equal(h.api.readLocalLibrary().tracks.length, 6);
  } finally { h.cleanup(); }
});

test("removing the last subfolder of a parent that holds nothing else removes the parent too", async () => {
  const h = await loadLocalLibrary();
  try {
    const music = mkTree(h.dir);
    await h.api.addLibraryFolders([music]);
    await h.api.scanLibrary(false);
    for (const sub of ["English", "Hindi"]) await h.api.removeLibraryFolder(path.join(music, sub));
    assert.equal(h.api.readLocalLibrary().folders.length, 2, "the parent stays while a subfolder is left");
    await h.api.removeLibraryFolder(path.join(music, "Other"));
    assert.deepEqual(h.api.readLocalLibrary().folders, []);
    assert.deepEqual(h.api.readLocalLibrary().tracks, []);
  } finally { h.cleanup(); }
});

test("a parent with songs of its own stays when its subfolders go", async () => {
  const h = await loadLocalLibrary();
  try {
    const music = mkTree(h.dir);
    fs.writeFileSync(path.join(music, "loose.mp3"), "audio");
    await h.api.addLibraryFolders([music]);
    await h.api.scanLibrary(false);
    for (const sub of ["English", "Hindi", "Other"]) await h.api.removeLibraryFolder(path.join(music, sub));
    const after = h.api.readLocalLibrary();
    assert.deepEqual(after.folders.map((f) => path.basename(f.path)), ["Music"]);
    assert.deepEqual(after.tracks.map((t) => path.basename(t.path)), ["loose.mp3"]);
  } finally { h.cleanup(); }
});

test("a rescan adds a music folder that appeared inside a picked parent as a folder of its own", async () => {
  const h = await loadLocalLibrary();
  try {
    const music = mkTree(h.dir);
    await h.api.addLibraryFolders([music]);
    await h.api.scanLibrary(false);
    mkMusicDir(music, "Korean", 2);
    fs.mkdirSync(path.join(music, "Covers"));
    const lib = await h.api.scanLibrary(false);
    assert.deepEqual(lib.folders.map((f) => path.basename(f.path)), ["Music", "English", "Hindi", "Other", "Korean"],
      "a folder without music stays out");
    assert.equal(lib.tracks.length, 8);
    assert.deepEqual(h.api.readLocalLibrary().folders.map((f) => path.basename(f.path)), lib.folders.map((f) => path.basename(f.path)));
  } finally { h.cleanup(); }
});

test("a rescan never brings back a subfolder removed from its parent, and leaves a folder imported on its own whole", async () => {
  const h = await loadLocalLibrary();
  try {
    const music = mkTree(h.dir);
    await h.api.addLibraryFolders([music]);
    await h.api.scanLibrary(false);
    await h.api.removeLibraryFolder(path.join(music, "Other"));
    const own = mkMusicDir(h.dir, "Albums", 1);
    await h.api.addLibraryFolders([own]);
    mkMusicDir(own, "Live", 1);
    const lib = await h.api.scanLibrary(false);
    assert.deepEqual(lib.folders.map((f) => path.basename(f.path)), ["Music", "English", "Hindi", "Albums"]);
    assert.equal(lib.tracks.length, 7, "Albums keeps its new subfolder's song inside it");
  } finally { h.cleanup(); }
});
