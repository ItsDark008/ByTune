/**
 * Google Drive accounts end to end: the real main-process IPC handlers, accounts, data ownership,
 * sync engine, Google sign-in, Drive client and Rooms sign-in, for one or two computers at once.
 * Google is a stand-in on 127.0.0.1 (fixtures/fake-google.mjs) and Ritmo's server is an in-memory
 * stand-in for the Supabase SDK. Only Electron and main-process services unrelated to accounts are
 * replaced.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { transformSync } from "esbuild";
import { startFakeGoogle } from "./fixtures/fake-google.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const plain = (v) => JSON.parse(JSON.stringify(v));
const track = (id) => ({ id, title: id, artist: "Test", thumb: "", duration: 60 });
const library = (...ids) => ({ state: { liked: ids.map(track), playlists: [], downloads: {} }, version: 1 });
const likedIds = (lib) => plain((lib?.state?.liked ?? []).map((t) => t.id)).sort();
/** An upload made after everything else in a test (a fixed date would fall into the past one day). */
const later = () => new Date(Date.now() + 60_000).toISOString();
const REAL = ["./services/persist", "./services/supabase", "./services/sync", "./services/data-transition", "./services/google-auth", "./services/drive", "./services/cloud-drive", "./services/rooms-auth"];

/** Ritmo's server, in memory: user_data rows and display names, with its row-level rules. */
function serverStandIn() {
  const db = {
    rows: [], names: new Map(), deletePolicy: true,
    users: new Map([["alice@users.ritmo.local", "legacy-alice"]]),
    /** Google accounts that have a Ritmo account (sub → user id); others get a new one. */
    google: new Map(),
    created: [],
    /** The server out of reach (sign-ins and calls fail). */
    down: false,
    /** Sign-ins with a Google ID token, made or landed. */
    idTokenSignIns: 0,
  };
  let n = 0;
  function client() {
    let session = null;
    let listener = null;
    const sign = (userId, email = "") => {
      session = { access_token: `t-${userId}`, refresh_token: `r-${userId}`, expires_at: 4_000_000_000, user: { id: userId, email } };
      listener?.("SIGNED_IN", session);
      return { data: { session, user: session.user }, error: null };
    };
    const query = (table) => {
      const filters = [];
      let op = "select";
      let value = null;
      let limit = Infinity;
      const me = () => session?.user?.id;
      const run = () => {
        if (table === "display_names") {
          if (op === "upsert") { db.names.set(value.user_id, value.name); return { data: null, error: null }; }
          const hit = [...db.names].map(([user_id, name]) => ({ user_id, name })).filter((r) => filters.every((f) => f(r)));
          return { data: hit[0] ?? null, error: null };
        }
        if (table === "profiles") return { data: null, error: null };
        // user_data: an account sees and writes only its own rows.
        const visible = (r) => r.user_id === me();
        if (op === "upsert") {
          for (const v of [value].flat()) {
            if (v.user_id !== me()) return { data: null, error: { message: "row-level security" } };
            db.rows = db.rows.filter((r) => !(r.user_id === v.user_id && r.store_name === v.store_name));
            db.rows.push(plain(v));
          }
          return { data: null, error: null };
        }
        const hits = db.rows.filter((r) => visible(r) && filters.every((f) => f(r)));
        if (op === "delete") {
          if (db.deletePolicy) db.rows = db.rows.filter((r) => !hits.includes(r));
          return { data: null, error: null };
        }
        return { data: plain(hits.slice(0, limit)), error: null };
      };
      const b = {
        select() { return b; },
        eq(col, v) { filters.push((r) => r[col] === v); return b; },
        in(col, list) { filters.push((r) => list.includes(r[col])); return b; },
        limit(k) { limit = k; return b; },
        maybeSingle: () => Promise.resolve(run()),
        upsert(v) { op = "upsert"; value = v; return Promise.resolve(run()); },
        insert() { return Promise.resolve({ error: null }); },
        delete() { op = "delete"; return b; },
        then(ok, fail) { return Promise.resolve(run()).then(ok, fail); },
      };
      return b;
    };
    return {
      auth: {
        onAuthStateChange(fn) { listener = fn; },
        async signInWithPassword({ email, password }) {
          if (password === "wrong" || !db.users.has(email)) return { data: { user: null, session: null }, error: { message: "Invalid login credentials" } };
          return sign(db.users.get(email), email);
        },
        async signInWithIdToken({ token }) {
          if (db.down) return { data: { session: null, user: null }, error: { message: "Failed to fetch" } };
          db.idTokenSignIns++;
          const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
          let id = db.google.get(claims.sub);
          if (!id) { id = `new-${++n}`; db.google.set(claims.sub, id); db.created.push(id); }
          return sign(id, claims.email);
        },
        async setSession({ access_token }) { const id = access_token.replace(/^t-/, ""); return sign(id); },
        async signOut() { session = null; listener?.("SIGNED_OUT", null); return { error: null }; },
      },
      from: query,
      async rpc(name, args) {
        if (db.down) return { data: null, error: { message: "Failed to fetch" } };
        // supabase/migrations/0007, asked before any sign-in.
        if (name === "google_account_has_library") {
          const id = db.google.get(args.p_sub);
          return { data: !!id && db.rows.some((r) => r.user_id === id), error: null };
        }
        return { data: null, error: null };
      },
    };
  }
  return { db, client };
}

/** The computer's credential store, sealing with `key` (32 bytes). */
const keyring = (key) => ({
  isEncryptionAvailable: () => true,
  encryptString(text) {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, iv);
    return Buffer.concat([iv, c.update(text, "utf8"), c.final(), c.getAuthTag()]);
  },
  decryptString(bytes) {
    const b = Buffer.from(bytes);
    const d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(-16));
    return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString("utf8");
  },
});

/** One computer running Ritmo's main process; `from` starts it on a copy of another one's data folder. */
function computer(google, server, label, { key, from } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ritmo-drive-sync-${label}-`));
  if (from) fs.cpSync(from, dir, { recursive: true });
  const handlers = new Map(), modules = new Map(), events = [], spotify = [];
  let account = "alice";
  const host = {
    hostApp: { getPath: () => dir, isPackaged: true },
    hostSafeStorage: key ? keyring(key) : { isEncryptionAvailable: () => false },
    hostShell: { openExternal: (url) => google.approve(url, { account }) },
    getHostPath: () => dir,
    callHost: async () => undefined,
    emitEvent: () => undefined,
    configureHost: () => undefined,
  };
  function load(file) {
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} };
    modules.set(file, module);
    const isMain = file === path.join(root, "backend", "entry.ts");
    const source = fs.readFileSync(file, "utf8") + (isMain ? "\nexport { currentDrive, catchUpWithServer };\n" : "");
    const { code } = transformSync(source, { loader: "ts", format: "cjs" });
    vm.runInNewContext(code, {
      module, exports: module.exports, console, Buffer, URL, URLSearchParams, setTimeout, clearTimeout, fetch, AbortSignal,
      crypto: globalThis.crypto, TextEncoder, TextDecoder,
      process: { env: { RITMO_SUPABASE_URL: "https://ritmo-test.invalid", RITMO_SUPABASE_KEY: "sb_publishable_test", RITMO_SIDECAR_TEST: "1" }, on() {}, version: process.version, pid: process.pid, stderr: process.stderr, stdout: process.stdout, stdin: process.stdin },
      require(name) {
        if (name === "../host" || name === "./host") return host;
        if (name === "#runtime-default") return load(path.join(root, "backend", "runtime", "node-runtime.ts"));
        if (name === "#runtime-oauth") return load(path.join(root, "backend", "runtime", "node-oauth.ts"));
        if (name === "@supabase/supabase-js") return { createClient: () => server.client() };
        if (isMain && name.startsWith("./services/") && !REAL.includes(name)) {
          if (name === "./services/downloads") return { addDownloadListener() {}, resetDownloads: async () => {}, defaultDownloadDir: async () => path.join(dir, "downloads"), exportDownloadDir: () => path.join(dir, "exports"), abandonDownloads() {} };
          if (name === "./services/local-library") return { resetLocalLibrary: async () => {}, readLocalLibrary: () => ({ folders: [] }), upgradeArtCache: async () => {} };
          if (name === "./services/stats") return { resetStats() {}, initStats() {}, flushSync() {}, reloadStore() {}, recordListening() {}, summary: () => ({ totalMs: 0 }), HISTORY_STORE: "listening-history", onStoreWrite() {} };
          if (name === "./services/downloaded-files") return { noteLibrary() {}, noteDownloaded() {}, downloadedFilePath: () => null };
          if (name === "./services/spotify") return {
            forgetSpotify: async () => {},
            moveGuestSpotify: async (owner) => { spotify.push(`guest→${owner}`); },
            moveSpotify: async (from, to) => { spotify.push(`${from}→${to}`); },
          };
          if (name === "./services/apple-music") return { forgetAppleMusic: async () => {}, moveAppleMusic: async () => {} };
          if (name === "./services/rooms") return { onRoomChange() {}, onRoomEphemeral() {}, forgetAccount() {}, bindRoomsAccount() {}, leaveRoom: async () => ({}), roomView: () => ({ state: null }), recover: async () => {} };
          return {};
        }
        if (name.startsWith(".")) return load(path.resolve(path.dirname(file), `${name}.ts`));
        return require(name);
      },
    }, { filename: file });
    return module.exports;
  }
  const disk = load(path.join(root, "backend", "services", "persist.ts"));
  const auth = load(path.join(root, "backend", "services", "supabase.ts"));
  const transition = load(path.join(root, "backend", "services", "data-transition.ts"));
  const sync = load(path.join(root, "backend", "services", "sync.ts"));
  const gauth = load(path.join(root, "backend", "services", "google-auth.ts"));
  const drive = load(path.join(root, "backend", "services", "drive.ts"));
  const roomsAuth = load(path.join(root, "backend", "services", "rooms-auth.ts"));
  gauth.configureForTest({ endpoints: { auth: `${google.base}/o/oauth2/v2/auth`, token: `${google.base}/token` }, clientId: google.clientId, clientSecret: google.clientSecret });
  drive.configureForTest({ api: `${google.base}/drive/v3`, upload: `${google.base}/upload/drive/v3`, wait: async () => {} });
  transition.initializeOwner();
  const main = load(path.join(root, "backend", "entry.ts"));
  // What entry.ts binds at start: the server client, and the signed-in Drive account's cloud.
  sync.bindClient(auth.getClient);
  sync.bindDriveCloud(main.currentDrive);
  sync.bindRestoredNotifier((stores) => events.push([...stores]));
  const invoke = (name, ...args) => main.dispatch(name, args);
  return {
    dir, disk, auth, sync, transition, gauth, roomsAuth, main, events, spotify, invoke,
    as(next) { account = next; },
    async write(store, value) { await invoke("data:write", store, value, await invoke("data:scope")); },
    async read(store) { return invoke("data:read", store, await invoke("data:scope")); },
    async close() { sync.resetSyncState(); gauth.forgetLocal(); await disk.drainWrites(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

async function world() {
  const google = await startFakeGoogle();
  const server = serverStandIn();
  const opened = [];
  return {
    google, server,
    computer(label, opts) { const c = computer(google, server, label, opts); opened.push(c); return c; },
    driveLibrary() {
      const f = google.driveFiles().find((x) => x.name === "library.json.gz");
      return f ? JSON.parse(gunzipSync(f.content).toString()) : null;
    },
    async close() { for (const c of opened) await c.close(); await google.close(); },
  };
}

test("a new Google account: the guest's library becomes its own, in its Drive", async () => {
  const w = await world();
  try {
    const pc = w.computer("pc");
    await pc.invoke("auth:continueGuest", "Al");
    await pc.write("library", library("guest-song"));
    const info = await pc.invoke("auth:signInDrive");
    assert.equal(info.kind, "drive");
    assert.equal(info.userId, "google:1001");
    assert.equal(info.email, "alice@example.com");
    assert.equal(info.displayName, "Al", "the guest's own name, not Google's");
    assert.equal(pc.transition.currentOwner(), "google:1001");
    assert.deepEqual(likedIds(w.driveLibrary()), ["guest-song"]);
    assert.deepEqual(pc.spotify, ["guest→google:1001"]);
    const head = w.google.driveFiles().find((f) => f.name === "head.json");
    assert.equal(head.appProperties.n, "Al", "the name is kept with the library");
    assert.deepEqual(w.server.db.created, [], "nobody new on Ritmo's server without opening Rooms");
    assert.equal(w.server.db.idTokenSignIns, 0, "no sign-in there at all");
    assert.equal(pc.auth.readProfile().lookForOld, undefined, "asked once, not again");
    assert.equal(pc.auth.readProfile().legacyUserId, undefined, "nothing to catch up with at launch");
  } finally { await w.close(); }
});

test("two computers on one Drive see each other's likes", async () => {
  const w = await world();
  try {
    const a = w.computer("a");
    await a.invoke("auth:signInDrive");
    await a.write("library", library("one"));
    await a.sync.flushPending();
    const b = w.computer("b");
    await b.invoke("auth:signInDrive");
    assert.deepEqual(likedIds(b.disk.readData("library")), ["one"], "the second computer starts with the library");
    await b.write("library", library("one", "two"));
    await b.sync.flushPending();
    const status = await a.invoke("sync:now");
    assert.ok(plain(status.pulled).includes("library"));
    assert.deepEqual(likedIds(a.disk.readData("library")), ["one", "two"]);
    assert.ok(a.events.some((stores) => stores.includes("library")), "the page reloads the library in place");
  } finally { await w.close(); }
});

test("a returning Drive account on another computer brings its library, not the guest's", async () => {
  const w = await world();
  try {
    const a = w.computer("a");
    await a.invoke("auth:signInDrive");
    await a.write("library", library("mine"));
    await a.sync.flushPending();
    const b = w.computer("b");
    await b.invoke("auth:continueGuest");
    await b.write("library", library("guest-here"));
    await b.invoke("auth:signInDrive");
    assert.deepEqual(likedIds(b.disk.readData("library")), ["mine"]);
    assert.deepEqual(likedIds(w.driveLibrary()), ["mine"], "the guest's songs didn't go into the account");
  } finally { await w.close(); }
});

test("moving a Ritmo account: the library goes to Drive, then the server copy goes", async () => {
  const w = await world();
  try {
    const pc = w.computer("pc");
    w.server.db.rows.push({ user_id: "legacy-alice", store_name: "library", payload: library("old", "older"), updated_at: "2026-11-01T00:00:00Z" });
    await pc.invoke("auth:signIn", "alice", "pw");
    assert.equal(pc.auth.sessionInfo().kind, "supabase");
    assert.ok(pc.auth.sessionInfo().moveBy, "an open account says until when it can move");
    await pc.write("library", library("old", "older", "new-here"));
    const ownerBefore = pc.transition.currentOwner();
    const info = await pc.invoke("auth:moveToDrive");
    assert.equal(info.kind, "drive");
    assert.equal(pc.auth.readProfile().legacyUserId, "legacy-alice");
    assert.equal(pc.transition.currentOwner(), "google:1001");
    assert.deepEqual(pc.spotify, [`${ownerBefore}→google:1001`]);
    assert.deepEqual(likedIds(pc.disk.readData("library")), ["new-here", "old", "older"], "nothing on this computer changed");
    assert.deepEqual(likedIds(w.driveLibrary()), ["new-here", "old", "older"]);
    assert.equal(w.server.db.rows.filter((r) => r.user_id === "legacy-alice").length, 0, "the server copy is deleted once Drive has it");
    assert.ok(!fs.readdirSync(path.join(pc.dir, "data")).some((f) => f.startsWith("owner-") && f.endsWith("-library.json") && JSON.parse(fs.readFileSync(path.join(pc.dir, "data", f), "utf8"))), "nothing was archived away");
  } finally { await w.close(); }
});

test("without the server's delete rule the move still completes and the copy stays", async () => {
  const w = await world();
  try {
    w.server.db.deletePolicy = false;
    const pc = w.computer("pc");
    w.server.db.rows.push({ user_id: "legacy-alice", store_name: "library", payload: library("old"), updated_at: "2026-11-01T00:00:00Z" });
    await pc.invoke("auth:signIn", "alice", "pw");
    await pc.invoke("auth:moveToDrive");
    assert.deepEqual(likedIds(w.driveLibrary()), ["old"]);
    assert.ok(w.server.db.rows.some((r) => r.user_id === "legacy-alice" && r.store_name === "library"), "kept until accounts close");
  } finally { await w.close(); }
});

test("after a move, what an older Ritmo uploads to the server still comes in, once", async () => {
  const w = await world();
  try {
    const pc = w.computer("pc");
    w.server.db.rows.push({ user_id: "legacy-alice", store_name: "library", payload: library("old"), updated_at: "2026-11-01T00:00:00Z" });
    await pc.invoke("auth:signIn", "alice", "pw");
    await pc.invoke("auth:moveToDrive");
    // Another computer, still on an older Ritmo, uploads a like to the server.
    w.server.db.rows.push({ user_id: "legacy-alice", store_name: "library", payload: library("old", "from-old-pc"), updated_at: later() });
    const legacy = pc.auth.legacyAccount();
    assert.equal(legacy.userId, "legacy-alice");
    const brought = await pc.transition.serializeData(() => pc.sync.importLegacyExclusive(legacy.client, legacy.userId));
    assert.deepEqual(plain(brought), ["library"]);
    await pc.transition.serializeData(() => pc.sync.syncNowExclusive());
    await pc.sync.dropLegacyCopy(legacy.client, legacy.userId);
    assert.deepEqual(likedIds(w.driveLibrary()), ["from-old-pc", "old"]);
    assert.equal(w.server.db.rows.length, 0);
    const again = await pc.transition.serializeData(() => pc.sync.importLegacyExclusive(legacy.client, legacy.userId));
    assert.deepEqual(plain(again), [], "nothing is brought in twice");
  } finally { await w.close(); }
});

test("signed out of a Ritmo account: the old sign-in brings it back, then it moves", async () => {
  const w = await world();
  try {
    // A reinstall: nothing on this computer, the library only on Ritmo's server.
    w.server.db.rows.push({ user_id: "legacy-alice", store_name: "library", payload: library("from-server"), updated_at: "2026-11-01T00:00:00Z" });
    const pc = w.computer("pc");
    await pc.invoke("auth:signIn", "alice", "pw");
    assert.deepEqual(likedIds(pc.disk.readData("library")), ["from-server"]);
    await pc.invoke("auth:moveToDrive");
    assert.deepEqual(likedIds(w.driveLibrary()), ["from-server"]);
    assert.equal(w.server.db.rows.length, 0);
    assert.deepEqual(w.server.db.created, [], "no new account on Ritmo's server");
  } finally { await w.close(); }
});

test("signing in with Google brings an old Google account's library from the server, then it goes there", async () => {
  const w = await world();
  try {
    // Alice's Google account had a Ritmo account (the old "Continue with Google"); a new computer.
    w.server.db.google.set("1001", "old-google");
    w.server.db.rows.push({ user_id: "old-google", store_name: "library", payload: library("from-server"), updated_at: "2026-11-01T00:00:00Z" });
    const pc = w.computer("pc");
    const info = await pc.invoke("auth:signInDrive");
    assert.equal(info.kind, "drive");
    assert.deepEqual(likedIds(pc.disk.readData("library")), ["from-server"]);
    assert.deepEqual(likedIds(w.driveLibrary()), ["from-server"], "it's in Drive");
    assert.equal(w.server.db.rows.length, 0, "then the server copy is deleted");
    assert.equal(pc.auth.readProfile().legacyUserId, "old-google", "later uploads from older computers still come in");
    assert.equal(pc.auth.readProfile().lookForOld, undefined);
    assert.deepEqual(w.server.db.created, [], "it landed in the old account: nothing new on the server");
  } finally { await w.close(); }
});

test("a Google sign-in merges an old account's server copy with what's already in Drive", async () => {
  const w = await world();
  try {
    w.server.db.google.set("1001", "old-google");
    const a = w.computer("a");
    await a.invoke("auth:signInDrive");
    await a.write("library", library("in-drive"));
    await a.sync.flushPending();
    // An older Ritmo, signed in with the same Google account, uploads to the server.
    w.server.db.rows.push({ user_id: "old-google", store_name: "library", payload: library("from-old-pc"), updated_at: later() });
    const b = w.computer("b");
    await b.invoke("auth:signInDrive");
    assert.deepEqual(likedIds(b.disk.readData("library")), ["from-old-pc", "in-drive"]);
    assert.deepEqual(likedIds(w.driveLibrary()), ["from-old-pc", "in-drive"]);
    assert.equal(w.server.db.rows.length, 0);
  } finally { await w.close(); }
});

test("later uploads to an old Google account come in at launch, through the Google sign-in", async () => {
  const w = await world();
  try {
    w.server.db.google.set("1001", "old-google");
    w.server.db.rows.push({ user_id: "old-google", store_name: "library", payload: library("first"), updated_at: "2026-11-01T00:00:00Z" });
    const pc = w.computer("pc");
    await pc.invoke("auth:signInDrive");
    // Another computer, still on an older Ritmo with the same Google account, uploads a like.
    w.server.db.rows.push({ user_id: "old-google", store_name: "library", payload: library("first", "late"), updated_at: later() });
    await pc.main.catchUpWithServer();
    assert.deepEqual(likedIds(w.driveLibrary()), ["first", "late"]);
    assert.equal(w.server.db.rows.length, 0);
  } finally { await w.close(); }
});

test("an old Google account with nothing left on the server isn't signed in to", async () => {
  const w = await world();
  try {
    w.server.db.google.set("1001", "old-google");
    const pc = w.computer("pc");
    await pc.invoke("auth:signInDrive");
    assert.equal(w.server.db.idTokenSignIns, 0);
    assert.equal(pc.auth.readProfile().legacyUserId, undefined);
    assert.equal(pc.auth.readProfile().lookForOld, undefined);
  } finally { await w.close(); }
});

test("a Google sign-in that couldn't reach Ritmo's server looks again at the next launch", async () => {
  const w = await world();
  try {
    w.server.db.google.set("1001", "old-google");
    w.server.db.rows.push({ user_id: "old-google", store_name: "library", payload: library("from-server"), updated_at: "2026-11-01T00:00:00Z" });
    w.server.db.down = true;
    const pc = w.computer("pc");
    const info = await pc.invoke("auth:signInDrive");
    assert.equal(info.kind, "drive", "the sign-in itself goes through");
    assert.deepEqual(likedIds(pc.disk.readData("library")), []);
    assert.equal(pc.auth.readProfile().lookForOld, true);
    assert.equal(w.server.db.rows.length, 1, "nothing was deleted");
    w.server.db.down = false;
    await pc.main.catchUpWithServer();
    assert.deepEqual(likedIds(w.driveLibrary()), ["from-server"]);
    assert.equal(w.server.db.rows.length, 0);
    assert.equal(pc.auth.readProfile().lookForOld, undefined);
  } finally { await w.close(); }
});

test("a page write made before it read back a pull is merged with it, not written over it", async () => {
  const w = await world();
  try {
    const a = w.computer("a");
    const b = w.computer("b");
    await a.invoke("auth:signInDrive");
    await b.invoke("auth:signInDrive");
    await b.write("library", library("b-old"));
    await b.sync.flushPending();
    await a.invoke("sync:now");
    await a.write("library", library("b-old", "a-like"));
    await a.sync.flushPending();
    await b.invoke("sync:now"); // pulls a-like; B's page hasn't read it back yet
    await b.write("library", library("b-old", "b-new")); // made from the page's older state
    assert.deepEqual(likedIds(b.disk.readData("library")), ["a-like", "b-new", "b-old"]);
    await b.read("library"); // the page caught up
    await b.write("library", library("b-old", "b-new"));
    assert.deepEqual(likedIds(b.disk.readData("library")), ["b-new", "b-old"], "a write after the read stands as written");
  } finally { await w.close(); }
});

test("Google wanting a fresh sign-in pauses sync and says so, without retrying in a loop", async () => {
  const w = await world();
  try {
    const pc = w.computer("pc");
    await pc.invoke("auth:signInDrive");
    w.google.revokeAll();
    pc.gauth.forgetAccessToken();
    await pc.write("library", library("x"));
    await assert.rejects(pc.invoke("sync:now"), /expired/);
    const session = await pc.invoke("auth:getSession");
    assert.equal(session.googleSignInNeeded, true);
    const status = await pc.invoke("sync:status");
    assert.equal(status.state, "error");
  } finally { await w.close(); }
});

test("signing out of a Drive account forgets the Google and Rooms sign-ins here", async () => {
  const w = await world();
  try {
    const pc = w.computer("pc");
    await pc.invoke("auth:signInDrive");
    await pc.invoke("auth:signOut");
    assert.equal(pc.disk.readData("google-auth"), null);
    assert.equal(pc.disk.readData("rooms-auth"), null);
    assert.equal(pc.auth.sessionInfo().mode, null);
    assert.equal(pc.transition.currentOwner(), "guest");
  } finally { await w.close(); }
});

const KEY_A = Buffer.alloc(32, 1), KEY_B = Buffer.alloc(32, 2);
const stored = (pc, name) => fs.readFileSync(path.join(pc.dir, "data", `${name}.json`));

test("a Drive account's data folder sealed with another key: starts, keeps the library, asks for Google", async () => {
  const w = await world();
  try {
    const old = w.computer("old", { key: KEY_A });
    await old.invoke("auth:signInDrive");
    await old.roomsAuth.roomsAccount("google:1001");
    await old.write("library", library("mine"));
    await old.write("settings", { state: { volume: 0.4 }, version: 1 });
    await old.sync.flushPending();
    await old.disk.drainWrites();
    for (const name of ["google-auth", "rooms-auth"]) assert.match(stored(old, name).toString(), /enc:/, `${name} is sealed`);

    const pc = w.computer("new", { key: KEY_B, from: old.dir });
    await pc.auth.initAuth();
    assert.equal((await pc.invoke("auth:getSession")).googleSignInNeeded, true);
    assert.equal((await pc.invoke("sync:status")).state, "error");
    await assert.rejects(pc.roomsAuth.roomsAccount("google:1001"), "Rooms can't open without a sign-in");
    for (const name of ["library", "settings"]) assert.deepEqual(stored(pc, name), stored(old, name), `${name} is untouched`);

    await pc.invoke("auth:signInDrive");
    await pc.roomsAuth.roomsAccount("google:1001");
    await pc.disk.drainWrites();
    assert.deepEqual(likedIds(pc.disk.readData("library")), ["mine"]);
    const again = w.computer("again", { key: KEY_B, from: pc.dir });
    assert.equal((await again.invoke("auth:getSession")).googleSignInNeeded, false, "the new sign-in is saved and readable");
  } finally { await w.close(); }
});

test("a username account's data folder sealed with another key: says sync is paused, and can still move", async () => {
  const w = await world();
  try {
    const old = w.computer("old", { key: KEY_A });
    await old.invoke("auth:signIn", "alice", "pw");
    await old.write("library", library("mine"));
    await old.disk.drainWrites();
    assert.equal(old.auth.sessionInfo().signInNeeded, undefined, "nothing to ask while signed in");

    const same = w.computer("same", { key: KEY_A, from: old.dir });
    assert.equal(same.auth.sessionInfo().signInNeeded, undefined, "a saved sign-in that can be read (still starting, or offline)");

    const pc = w.computer("new", { key: KEY_B, from: old.dir });
    await pc.auth.initAuth();
    assert.equal((await pc.invoke("auth:getSession")).signInNeeded, true);
    assert.deepEqual(stored(pc, "library"), stored(old, "library"));
    const info = await pc.invoke("auth:moveToDrive");
    assert.equal(info.kind, "drive");
    assert.deepEqual(likedIds(w.driveLibrary()), ["mine"]);
  } finally { await w.close(); }
});
