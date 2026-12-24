/**
 * The Drive cloud (electron/cloud-drive.ts over electron/drive.ts) against a stand-in Google: files in
 * the app folder, the head that says what changed, the one cheap read a device makes to notice
 * another's change, duplicates two devices made at once, and Google's "slow down" answers.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { gzipSync, gunzipSync } from "node:zlib";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { startFakeGoogle } from "./fixtures/fake-google.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const track = (id, addedAt = 1) => ({ id, title: id, artist: "Artist", thumb: "", duration: 60, addedAt });
const library = (...ids) => ({ state: { liked: ids.map((id) => track(id)), playlists: [], history: [] }, version: 1 });

/** One device: its own copy of the modules (and its own sign-in) against the shared stand-in Google. */
function device(google, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bytune-drive-${name}-`));
  const modules = new Map();
  const electron = {
    app: { getPath: () => dir },
    shell: { openExternal: (url) => google.approve(url) },
    safeStorage: { isEncryptionAvailable: () => false },
  };
  function load(file) {
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} };
    modules.set(file, module);
    const { code } = transformSync(fs.readFileSync(file, "utf8"), { loader: "ts", format: "cjs" });
    vm.runInNewContext(code, {
      module, exports: module.exports, console, Buffer, URL, URLSearchParams, setTimeout, clearTimeout, fetch, AbortSignal,
      crypto: globalThis.crypto, TextEncoder, TextDecoder,
      process: { env: {} },
      require(n) {
        if (n === "../host") { const __e = electron; return { hostApp: __e.app, hostSafeStorage: __e.safeStorage, hostShell: __e.shell, hostDialog: __e.dialog, hostNativeImage: __e.nativeImage, hostSession: __e.session }; }
        if (n === "#runtime-default") return load(path.join(root, "backend", "runtime", "node-runtime.ts"));
        if (n === "#runtime-oauth") return load(path.join(root, "backend", "runtime", "node-oauth.ts"));
        if (n.startsWith(".")) return load(path.resolve(path.dirname(file), `${n}.ts`));
        return require(n);
      },
    }, { filename: file });
    return module.exports;
  }
  const auth = load(path.join(root, "backend", "services", "google-auth.ts"));
  const drive = load(path.join(root, "backend", "services", "drive.ts"));
  const { DriveCloud } = load(path.join(root, "backend", "services", "cloud-drive.ts"));
  const persist = load(path.join(root, "backend", "services", "persist.ts"));
  auth.configureForTest({ endpoints: { auth: `${google.base}/o/oauth2/v2/auth`, token: `${google.base}/token` }, clientId: google.clientId, clientSecret: google.clientSecret });
  drive.configureForTest({ api: `${google.base}/drive/v3`, upload: `${google.base}/upload/drive/v3`, wait: async () => {} });
  const names = [];
  return {
    auth, drive, names,
    cloud: () => new DriveCloud("google:1001", (n) => names.push(n)),
    async close() { auth.forgetLocal(); await persist.drainWrites(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

async function setup() {
  const google = await startFakeGoogle();
  const a = device(google, "a");
  const b = device(google, "b");
  await a.auth.signIn();
  await b.auth.signIn();
  return { google, a, b, async close() { await a.close(); await b.close(); await google.close(); } };
}

const plain = (v) => JSON.parse(JSON.stringify(v));

test("stores go up gzipped, one file each, with their times on the head", async () => {
  const h = await setup();
  try {
    const cloud = h.a.cloud();
    await cloud.write([{ store_name: "library", payload: library("x") }, { store_name: "settings", payload: { state: { eqEnabled: true }, version: 0 } }], "2026-12-05T10:00:00.000Z");
    const files = h.google.driveFiles();
    assert.deepEqual(files.map((f) => f.name).sort(), ["head.json", "library.json.gz", "settings.json.gz"]);
    const lib = files.find((f) => f.name === "library.json.gz");
    assert.deepEqual(JSON.parse(gunzipSync(lib.content).toString()), library("x"));
    const head = files.find((f) => f.name === "head.json");
    assert.equal(head.appProperties["s.library"], String(Date.parse("2026-12-05T10:00:00.000Z")));
    assert.deepEqual(plain(await h.b.cloud().stamps()).sort((x, y) => (x.store_name < y.store_name ? -1 : 1)), [
      { store_name: "library", updated_at: "2026-12-05T10:00:00.000Z" },
      { store_name: "settings", updated_at: "2026-12-05T10:00:00.000Z" },
    ]);
    const rows = await h.b.cloud().read(["library"]);
    assert.deepEqual(plain(rows), [{ store_name: "library", payload: library("x"), updated_at: "2026-12-05T10:00:00.000Z" }]);
  } finally { await h.close(); }
});

test("noticing another device's change costs one small read of the head", async () => {
  const h = await setup();
  try {
    const a = h.a.cloud();
    const b = h.b.cloud();
    await a.write([{ store_name: "library", payload: library("x") }], new Date().toISOString());
    await b.stamps(); // B caught up
    assert.equal(await b.changed(), false);
    assert.equal(await a.changed(), false, "a device's own write isn't news to it");
    const before = h.google.calls.length;
    assert.equal(await b.changed(), false);
    const looks = h.google.calls.slice(before);
    assert.equal(looks.length, 1);
    assert.match(looks[0].path, /^\/drive\/v3\/files\/f\d+$/);
    assert.equal(looks[0].query.fields, "version", "a version read (5 quota units), not a listing or a download");
    await a.write([{ store_name: "library", payload: library("x", "y") }], new Date().toISOString());
    assert.equal(await b.changed(), true);
  } finally { await h.close(); }
});

test("two copies of a store made at once fold into one, keeping both devices' songs", async () => {
  const h = await setup();
  try {
    // Two devices that each made the library file (and a head) before seeing the other's.
    const pack = (v) => gzipSync(Buffer.from(JSON.stringify(v)));
    await h.a.drive.createFile("library.json.gz", pack(library("from-a")));
    await h.b.drive.createFile("library.json.gz", pack(library("from-b")));
    await h.a.drive.createFile("head.json", Buffer.alloc(0), { "s.library": "1000", n: "Old" });
    await h.b.drive.createFile("head.json", Buffer.alloc(0), { "s.library": "2000", n: "Alice" });
    const cloud = h.a.cloud();
    const stamps = await cloud.stamps();
    const files = h.google.driveFiles();
    assert.deepEqual(files.map((f) => f.name).sort(), ["head.json", "library.json.gz"], "one of each left");
    const liked = JSON.parse(gunzipSync(files.find((f) => f.name === "library.json.gz").content).toString()).state.liked.map((t) => t.id);
    assert.deepEqual(liked.sort(), ["from-a", "from-b"]);
    assert.ok(Date.parse(stamps.find((s) => s.store_name === "library").updated_at) > 2000, "everyone reads the folded copy again");
    assert.equal(await cloud.name(), "Alice", "the newer head's name");
  } finally { await h.close(); }
});

test("Google's 'slow down' and an expired token are retried, not reported", async () => {
  const h = await setup();
  try {
    const cloud = h.a.cloud();
    h.google.failOnce((method, p) => method === "GET" && p === "/drive/v3/files", 429, "rateLimitExceeded");
    h.google.failOnce((method, p) => method === "POST" && p === "/upload/drive/v3/files", 503);
    await cloud.write([{ store_name: "library", payload: library("x") }], new Date().toISOString());
    h.google.expireAccess();
    assert.equal((await h.b.cloud().read(["library"]))[0].payload.state.liked[0].id, "x");
  } finally { await h.close(); }
});

test("an unreadable file reads as nothing, so the next upload replaces it", async () => {
  const h = await setup();
  try {
    const cloud = h.a.cloud();
    await cloud.write([{ store_name: "library", payload: library("x") }], new Date().toISOString());
    h.google.driveFiles().find((f) => f.name === "library.json.gz").content = Buffer.from("not gzip");
    const rows = await h.b.cloud().read(["library"]);
    assert.equal(rows[0].payload, null);
  } finally { await h.close(); }
});

test("the display name travels on the head, and a new one reaches the other device", async () => {
  const h = await setup();
  try {
    const a = h.a.cloud();
    await a.setName("Alice ✨");
    const b = h.b.cloud();
    assert.equal(await b.name(), "Alice ✨");
    await b.stamps();
    assert.ok(h.b.names.includes("Alice ✨"));
  } finally { await h.close(); }
});

test("clear removes everything ByTune keeps in the Drive", async () => {
  const h = await setup();
  try {
    const cloud = h.a.cloud();
    await cloud.write([{ store_name: "library", payload: library("x") }], new Date().toISOString());
    await cloud.clear();
    assert.equal(h.google.driveFiles().length, 0);
    assert.equal(await h.b.cloud().hasData(), false);
  } finally { await h.close(); }
});
