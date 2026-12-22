import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/**
 * Local Music's cover cache (issue #37): one small file per distinct cover, shared by every song that
 * carries it; covers cached the old way (a full-size copy per song) moved over and removed. Runs the
 * REAL electron/local-library.ts (bundled with esbuild). Electron's image decoder is a stand-in that
 * reads a picture's size from a JSON note inside it, and "encodes" to text saying what it made.
 */
const require = createRequire(import.meta.url);

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPG = [0xff, 0xd8, 0xff, 0xe0];
const GIF = [0x47, 0x49, 0x46, 0x38];
/** A picture: real magic bytes, then {w, h, label} for the stand-in decoder, then padding to a size. */
const picture = (magic, w, h, label, bytes = 0) => {
  const head = Buffer.concat([Buffer.from(magic), Buffer.from(JSON.stringify({ w, h, label }))]);
  return Buffer.concat([head, Buffer.alloc(Math.max(0, bytes - head.length))]);
};
/** Bytes Electron can't read (no note inside). */
const unreadable = (magic, bytes) => Buffer.concat([Buffer.from(magic), Buffer.alloc(bytes)]);

function fakeImage(w, h, label) {
  return {
    isEmpty: () => false,
    getSize: () => ({ width: w, height: h }),
    resize: ({ width, height }) => fakeImage(width, height, label),
    toJPEG: (q) => Buffer.from(`jpeg ${w}x${h} q${q} ${label}`),
  };
}
const nativeImage = {
  createFromBuffer(buf) {
    const at = buf.indexOf("{");
    const end = buf.indexOf("}", at);
    if (at < 0 || end < 0) return { isEmpty: () => true };
    const { w, h, label } = JSON.parse(buf.subarray(at, end + 1).toString());
    return fakeImage(w, h, label);
  },
};

/** As local-library.ts names a song's path (lowercase where the file system ignores case). */
const hashPath = (p) => crypto.createHash("sha1").update(os.platform() === "linux" ? p : p.toLowerCase()).digest("hex").slice(0, 16);
const LONG_AGO = new Date(Date.now() - 24 * 3600 * 1000);

async function loadLocalLibrary(pictures) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bytune-art-"));
  const store = new Map();
  const persistMock = {
    readData: (n) => (store.has(n) ? JSON.parse(JSON.stringify(store.get(n))) : null),
    writeData: async (n, v) => { store.set(n, JSON.parse(JSON.stringify(v))); },
    writeDataSync: (n, v) => { store.set(n, JSON.parse(JSON.stringify(v))); },
  };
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
  globalThis.__electronStub = { app: { getPath: () => path.join(dir, "userdata") }, nativeImage };
  globalThis.__persistStub = persistMock;
  globalThis.__parseStub = {
    parseFile: async (file) => {
      const pic = pictures[path.basename(file)];
      return { common: { picture: pic ? [{ data: new Uint8Array(pic), format: "image/png" }] : undefined }, format: { duration: 120, codec: "MPEG 1 Layer 3" } };
    },
  };
  const outfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "bytune-art-bundle-")), "local-library.cjs");
  fs.writeFileSync(outfile, outputFiles[0].text);
  const api = require(outfile);
  const artDir = path.join(dir, "userdata", "local-art");
  const music = path.join(dir, "music");
  fs.mkdirSync(music, { recursive: true });
  return {
    api, store, dir, artDir, music,
    song(name) { const p = path.join(music, name); fs.writeFileSync(p, "audio"); return p; },
    files: () => (fs.existsSync(artDir) ? fs.readdirSync(artDir).sort() : []),
    read: (url) => fs.readFileSync(path.join(artDir, url.replace("localart://", ""))),
    cleanup: () => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(path.dirname(outfile), { recursive: true, force: true });
    },
  };
}

test("the songs of an album share one small cover", async () => {
  const album = picture(PNG, 2000, 2000, "album-a", 600 * 1024);
  const t = await loadLocalLibrary({ "1.mp3": album, "2.mp3": album, "3.mp3": album });
  try {
    for (const n of ["1.mp3", "2.mp3", "3.mp3"]) t.song(n);
    await t.api.addLibraryFolders([t.music]);
    const lib = await t.api.scanLibrary(false);
    const arts = new Set(lib.tracks.map((x) => x.art));
    assert.equal(lib.tracks.length, 3);
    assert.equal(arts.size, 1, "one cover for the three songs");
    assert.equal(t.files().length, 1);
    assert.match(t.files()[0], /^[a-f0-9]{16}\.jpg$/);
    assert.equal(t.read([...arts][0]).toString(), "jpeg 1000x1000 q82 album-a", "scaled down to 1000 px, as JPEG");
  } finally { t.cleanup(); }
});

test("a small JPEG cover is kept as it came, a big one is scaled down", async () => {
  const small = picture(JPG, 600, 600, "small", 40 * 1024);
  const big = picture(JPG, 3000, 2000, "big", 2 * 1024 * 1024);
  const t = await loadLocalLibrary({ "small.mp3": small, "big.mp3": big });
  try {
    t.song("small.mp3");
    t.song("big.mp3");
    await t.api.addLibraryFolders([t.music]);
    const lib = await t.api.scanLibrary(false);
    const art = (n) => lib.tracks.find((x) => x.path.endsWith(n)).art;
    assert.deepEqual(t.read(art("small.mp3")), small, "the same bytes");
    assert.equal(t.read(art("big.mp3")).toString(), "jpeg 1000x667 q82 big", "longest side 1000, shape kept");
  } finally { t.cleanup(); }
});

test("a cover Electron can't read: a small JPEG or PNG still shows, anything else is left out", async () => {
  const t = await loadLocalLibrary({
    "png.mp3": unreadable(PNG, 10 * 1024),
    "huge.mp3": unreadable(PNG, 900 * 1024),
    "gif.mp3": unreadable(GIF, 10 * 1024),
  });
  try {
    for (const n of ["png.mp3", "huge.mp3", "gif.mp3"]) t.song(n);
    await t.api.addLibraryFolders([t.music]);
    const lib = await t.api.scanLibrary(false);
    const art = (n) => lib.tracks.find((x) => x.path.endsWith(n)).art;
    assert.match(art("png.mp3"), /^localart:\/\/[a-f0-9]{16}\.png$/);
    assert.equal(art("huge.mp3"), undefined, "too big to keep as it came");
    assert.equal(art("gif.mp3"), undefined);
  } finally { t.cleanup(); }
});

test("covers cached the old way move to the new cache at start, and the old files go", async () => {
  const t = await loadLocalLibrary({});
  try {
    const a = t.song("a.mp3");
    const b = t.song("b.mp3");
    const album = picture(PNG, 1600, 1600, "album-old", 700 * 1024);
    fs.mkdirSync(t.artDir, { recursive: true });
    const old = (p) => `${hashPath(p)}.png`;
    for (const p of [a, b]) fs.writeFileSync(path.join(t.artDir, old(p)), album);
    fs.writeFileSync(path.join(t.artDir, "0123456789abcdef.png"), album); // a song that's gone
    for (const f of fs.readdirSync(t.artDir)) fs.utimesSync(path.join(t.artDir, f), LONG_AGO, LONG_AGO);
    const track = (p) => ({ id: `local:${hashPath(p)}`, path: p, title: path.basename(p), artist: "A", album: "B", duration: 120, size: 5, mtime: Math.floor(fs.statSync(p).mtimeMs), codec: "mp3", art: `localart://${old(p)}` });
    t.store.set("local-library", { folders: [{ path: t.music, name: "music", addedAt: 1 }], scannedAt: 1, tracks: [track(a), track(b)] });

    await t.api.upgradeArtCache();
    const tracks = t.store.get("local-library").tracks;
    assert.equal(new Set(tracks.map((x) => x.art)).size, 1, "both songs point at one new cover");
    assert.equal(t.files().length, 1, "the old copies and the orphan are gone");
    assert.equal(t.read(tracks[0].art).toString(), "jpeg 1000x1000 q82 album-old");
    await t.api.upgradeArtCache(); // nothing more to do
    assert.equal(t.files().length, 1);
  } finally { t.cleanup(); }
});

test("a rescan moves an unchanged song's old-way cover too", async () => {
  const t = await loadLocalLibrary({});
  try {
    const a = t.song("a.mp3");
    fs.mkdirSync(t.artDir, { recursive: true });
    const oldName = `${hashPath(a)}.png`;
    fs.writeFileSync(path.join(t.artDir, oldName), picture(PNG, 1200, 1200, "kept", 300 * 1024));
    fs.utimesSync(path.join(t.artDir, oldName), LONG_AGO, LONG_AGO);
    t.store.set("local-library", {
      folders: [{ path: t.music, name: "music", addedAt: 1 }], scannedAt: 1,
      tracks: [{ id: `local:${hashPath(a)}`, path: a, title: "a", artist: "A", album: "B", duration: 120, size: 5, mtime: Math.floor(fs.statSync(a).mtimeMs), codec: "mp3", art: `localart://${oldName}` }],
    });
    const lib = await t.api.scanLibrary(false);
    assert.equal(lib.tracks.length, 1);
    assert.notEqual(lib.tracks[0].art, `localart://${oldName}`);
    assert.equal(t.read(lib.tracks[0].art).toString(), "jpeg 1000x1000 q82 kept");
    assert.deepEqual(t.files(), [lib.tracks[0].art.replace("localart://", "")], "the old copy is gone");
  } finally { t.cleanup(); }
});

test("after a scan, covers no song uses are removed, but a fresh one is left for next time", async () => {
  const t = await loadLocalLibrary({ "a.mp3": picture(PNG, 500, 500, "a", 20 * 1024) });
  try {
    t.song("a.mp3");
    await t.api.addLibraryFolders([t.music]);
    await t.api.scanLibrary(false);
    fs.writeFileSync(path.join(t.artDir, "aaaaaaaaaaaaaaaa.jpg"), "stale");
    fs.utimesSync(path.join(t.artDir, "aaaaaaaaaaaaaaaa.jpg"), LONG_AGO, LONG_AGO);
    fs.writeFileSync(path.join(t.artDir, "bbbbbbbbbbbbbbbb.jpg"), "just written");
    fs.writeFileSync(path.join(t.artDir, "notes.txt"), "not a cover");
    const lib = await t.api.scanLibrary(false);
    const files = t.files();
    assert.ok(!files.includes("aaaaaaaaaaaaaaaa.jpg"));
    assert.ok(files.includes("bbbbbbbbbbbbbbbb.jpg"), "might be a scan's still in flight");
    assert.ok(files.includes("notes.txt"), "only cover files are touched");
    assert.ok(files.includes(lib.tracks[0].art.replace("localart://", "")));
  } finally { t.cleanup(); }
});
