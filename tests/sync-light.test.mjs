import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
const require = createRequire(import.meta.url);

// Sync must stay light on the cloud: every request costs log volume and every
// upload rewrites a whole row, so listening data goes up in batches, nothing
// goes up when nothing the cloud keeps has changed, and a sync downloads only
// the stores that changed in the cloud.

const MINUTE = 60_000;
const QUICK_MS = 10_000;

/** The real sync module over an in-memory disk, a recording cloud and timers the test runs by hand. */
async function fixture({ local = {}, cloud = [], meta = null } = {}) {
  const disk = new Map(Object.entries(local));
  if (meta) disk.set("sync-meta", meta);
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../backend/services/sync.ts", import.meta.url))], bundle: true,
    platform: "node", format: "cjs", write: false, external: ["../host"],
    plugins: [{ name: "isolated-cloud-boundary", setup(b) {
      b.onResolve({ filter: /^\.\/(persist|supabase|data-transition)$/ }, a => ({ path: a.path, namespace: "fixture" }));
      b.onLoad({ filter: /.*/, namespace: "fixture" }, a => ({ contents: a.path === "./persist"
        ? `const copy = (v) => v == null ? null : JSON.parse(JSON.stringify(v));
           export const readData = (n) => copy(globalThis.disk.get(n));
           export const writeData = async (n, d) => { globalThis.disk.set(n, copy(d)); };
           export const writeDataSync = (n, d) => { globalThis.disk.set(n, copy(d)); };`
        : a.path === "./supabase" ? 'export const sessionInfo = () => ({ mode: "account", userId: "u1" }); export const readProfile = () => null; export const authenticatedUserId = () => "u1";'
        : 'export const serializeData = (fn) => Promise.resolve().then(fn);', loader: "js" }));
    }}],
  });
  const timers = new Map();
  let nextId = 1;
  const rows = new Map(cloud.map(r => [r.store_name, r]));
  const calls = [];
  let gate = null; // while set, uploads wait on it: an upload "on its way"
  const client = {
    from: () => ({
      select: (cols) => {
        const call = { op: "select", cols, stores: null };
        calls.push(call);
        const keep = cols.split(",");
        const result = () => ({
          data: [...rows.values()]
            .filter(r => !call.stores || call.stores.includes(r.store_name))
            .map(r => Object.fromEntries(keep.filter(k => k in r).map(k => [k, r[k]]))),
          error: null,
        });
        const chain = {
          eq: () => chain,
          in: (_column, names) => { call.stores = [...names]; return chain; },
          then: (ok, fail) => Promise.resolve(result()).then(ok, fail),
        };
        return chain;
      },
      upsert: async (value) => {
        if (gate) await gate;
        const list = Array.isArray(value) ? value : [value];
        calls.push({ op: "upsert", stores: list.map(r => r.store_name) });
        for (const row of list) rows.set(row.store_name, { store_name: row.store_name, payload: row.payload, updated_at: row.updated_at });
        return { error: null };
      },
    }),
  };
  const module = { exports: {} };
  // Pre-merge backups land in a throwaway folder (the test runner deletes its temp dir).
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "bytune-sync-light-"));
  vm.runInNewContext(outputFiles[0].text, {
    module, exports: module.exports, disk, Buffer, console,
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { id, fn, ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    require: n => n === "../host" ? { hostApp: { getPath: () => userData } } : require(n),
  });
  module.exports.bindClient(() => client);
  const settle = () => new Promise(r => setImmediate(r));
  return {
    api: module.exports, disk, calls,
    /** Upload timers waiting to run. */
    pending: () => [...timers.values()],
    /** Run every waiting timer now and let the uploads finish. */
    fire: async () => {
      for (const t of [...timers.values()]) { timers.delete(t.id); t.fn(); }
      for (let i = 0; i < 5; i++) await settle();
    },
    uploads: () => calls.filter(c => c.op === "upsert").flatMap(c => c.stores),
    /** Upload requests, each with the stores it carried. */
    requests: () => calls.filter(c => c.op === "upsert").map(c => [...c.stores].sort()),
    /** Hold uploads in flight until the returned function lets them land. */
    holdUploads: () => { let open; gate = new Promise(r => { open = r; }); return () => { gate = null; open(); }; },
    cloudRow: (name) => rows.get(name),
  };
}

const track = (id) => ({ id, title: "Song", artist: "Artist", thumb: "", duration: 180 });
const library = (state = {}) => ({ state: { liked: [], playlists: [], folders: [], history: [], downloads: {}, ...state }, version: 1 });
const signals = (n) => ({ state: { skips: { a: { count: n, updatedAt: n } } }, version: 1 });

/** A signed-in device whose stores already match the cloud. */
async function syncedDevice(extra = {}) {
  const h = await fixture({ local: { library: library(), ...extra } });
  await h.api.syncNow();
  h.calls.length = 0;
  // Edits come after the sync, never in the same millisecond as it.
  await new Promise(r => setTimeout(r, 5));
  return h;
}

test("listening changes wait for one batched upload instead of 10 seconds after each song", async () => {
  const h = await syncedDevice({ "listening-signals": signals(1) });
  h.disk.set("listening-signals", signals(2));
  h.api.noteLocalWrite("listening-signals");
  const first = h.pending();
  h.disk.set("listening-signals", signals(3));
  h.api.noteLocalWrite("listening-signals");
  assert.equal(h.pending().length, 1, "one upload waits");
  assert.ok(h.pending()[0].ms >= 10 * MINUTE, `waited only ${h.pending()[0].ms} ms`);
  assert.equal(h.pending()[0].id, first[0].id, "a later song must not push the batch further out");
});

test("listening changes across stores go up together in one request", async () => {
  const replay = (ms) => ({ state: { buckets: [{ month: "2026-11", tracks: { t: { title: "T", artist: "A", thumb: "", ms, plays: 1, lastAt: 1 } }, artists: {}, albums: {}, hours: new Array(24).fill(0), days: {} }] }, version: 1 });
  const h = await syncedDevice({ "listening-signals": signals(1), "listening-history": replay(1000) });
  h.disk.set("listening-signals", signals(2));
  h.api.noteLocalWrite("listening-signals");
  h.disk.set("listening-history", replay(2000));
  h.api.noteLocalWrite("listening-history");
  h.disk.set("library", library({ history: [track("a")] }));
  h.api.noteLocalWrite("library");
  assert.equal(h.pending().length, 1, "one batch waits for all of them");
  await h.fire();
  assert.deepEqual(h.requests(), [["library", "listening-history", "listening-signals"]]);
});

test("a waiting listening batch does not show as pending changes", async () => {
  const h = await syncedDevice({ "listening-signals": signals(1) });
  h.disk.set("listening-signals", signals(2));
  h.api.noteLocalWrite("listening-signals");
  assert.notEqual(h.api.syncStatus().state, "pending", "Settings would say \"Pending changes\" all the time while listening");
  h.disk.set("library", library({ liked: [track("a")] }));
  h.api.noteLocalWrite("library");
  assert.equal(h.api.syncStatus().state, "pending", "a like waiting to go up still shows");
});

test("a song played (only recently played changed) waits for the listening batch", async () => {
  const h = await syncedDevice();
  h.disk.set("library", library({ history: [track("a")] }));
  h.api.noteLocalWrite("library");
  assert.ok(h.pending()[0].ms >= 10 * MINUTE, `waited only ${h.pending()[0].ms} ms`);
});

test("liking a song still uploads within seconds", async () => {
  const h = await syncedDevice();
  h.disk.set("library", library({ liked: [track("a")] }));
  h.api.noteLocalWrite("library");
  assert.deepEqual(h.pending().map(t => t.ms), [QUICK_MS]);
});

test("a like after a waiting listening batch brings the upload forward", async () => {
  const h = await syncedDevice();
  h.disk.set("library", library({ history: [track("a")] }));
  h.api.noteLocalWrite("library");
  h.disk.set("library", library({ history: [track("a")], liked: [track("b")] }));
  h.api.noteLocalWrite("library");
  assert.deepEqual(h.pending().map(t => t.ms), [QUICK_MS]);
});

test("an upload with nothing new for the cloud is not sent, and the store counts as synced", async () => {
  const h = await syncedDevice();
  // The download registry never leaves this computer.
  h.disk.set("library", library({ downloads: { a: { status: "done" } } }));
  h.api.noteLocalWrite("library");
  await h.fire();
  assert.deepEqual(h.uploads(), []);
  await h.api.syncNow();
  assert.deepEqual(h.uploads(), [], "the next sync must not upload it either");
});

test("a sync downloads only the stores that changed in the cloud", async () => {
  const at = Date.parse("2026-11-01T00:00:00Z");
  const iso = (ms) => new Date(ms).toISOString();
  const h = await fixture({
    local: { library: library(), settings: { state: { autoplay: true }, version: 1 } },
    meta: { stores: { library: { syncedAt: at, changedAt: at }, settings: { syncedAt: at, changedAt: at } }, lastUserId: "u1" },
    cloud: [
      { store_name: "library", payload: library(), updated_at: iso(at - 1000) },
      { store_name: "settings", payload: { state: { autoplay: false }, version: 1 }, updated_at: iso(at + 1000) },
    ],
  });
  await h.api.syncNow();
  const selects = h.calls.filter(c => c.op === "select");
  assert.equal(selects[0].cols, "store_name,updated_at", "first only the timestamps");
  assert.equal(selects.length, 2);
  assert.deepEqual(selects[1].stores, ["settings"], "then only the changed store's data");
  assert.equal(h.disk.get("settings").state.autoplay, false, "the newer cloud copy still lands");
});

test("a sync with nothing new in the cloud downloads no store data", async () => {
  const at = Date.parse("2026-11-01T00:00:00Z");
  const h = await fixture({
    local: { library: library() },
    meta: { stores: { library: { syncedAt: at, changedAt: at } }, lastUserId: "u1" },
    cloud: [{ store_name: "library", payload: library(), updated_at: new Date(at - 1000).toISOString() }],
  });
  await h.api.syncNow();
  assert.deepEqual(h.calls.map(c => c.cols ?? c.op), ["store_name,updated_at"]);
});

test("a new device still downloads every store", async () => {
  const h = await fixture({
    cloud: [
      { store_name: "library", payload: library({ liked: [track("a")] }), updated_at: "2026-11-01T00:00:00Z" },
      { store_name: "settings", payload: { state: { autoplay: false }, version: 1 }, updated_at: "2026-11-01T00:00:00Z" },
    ],
  });
  const result = await h.api.syncNow();
  assert.deepEqual([...result.pulled].sort(), ["library", "settings"]);
  assert.equal(h.disk.get("library").state.liked[0].id, "a");
});

test("the artist photo cache stays on this computer", async () => {
  const h = await syncedDevice({ "artist-meta-cache": { state: { byName: { x: { id: "UC1", thumb: null, resolvedAt: 1 } } }, version: 0 } });
  h.api.noteLocalWrite("artist-meta-cache");
  assert.deepEqual(h.pending(), [], "no upload is scheduled");
  await h.api.syncNow();
  assert.ok(!h.uploads().includes("artist-meta-cache"));
});

test("an edit made while an upload is on its way stays unsent and goes up next", async () => {
  const h = await syncedDevice();
  h.disk.set("library", library({ liked: [track("a")] }));
  h.api.noteLocalWrite("library");
  const land = h.holdUploads();
  await h.fire(); // the first like is now on its way
  await new Promise(r => setTimeout(r, 5));
  h.disk.set("library", library({ liked: [track("a"), track("b")] }));
  h.api.noteLocalWrite("library"); // a second like lands mid-upload
  land();
  for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
  const meta = h.disk.get("sync-meta").stores.library;
  assert.ok(meta.changedAt > meta.syncedAt, "the second like wasn't in that upload, so it must still count as unsent");
  await h.api.flushPending(); // quitting
  // The payload comes from the module's own realm: compare as plain JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(h.cloudRow("library").payload.state.liked.map(t => t.id))), ["a", "b"]);
});

test("a waiting listening batch is recorded as unsent at once and goes up on quit", async () => {
  const h = await syncedDevice({ "listening-signals": signals(1) });
  h.disk.set("listening-signals", signals(2));
  h.api.noteLocalWrite("listening-signals");
  const meta = h.disk.get("sync-meta").stores["listening-signals"];
  assert.ok(meta.changedAt > meta.syncedAt, "a crash before the batch must still leave the change marked unsent");
  await h.api.flushPending();
  assert.ok(h.uploads().includes("listening-signals"));
});
