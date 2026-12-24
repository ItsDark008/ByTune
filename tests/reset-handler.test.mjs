import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import path from "node:path";
import os from "node:os";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { transform } from "esbuild";
import { srcModule } from "./helpers/src-module.mjs";
const require = createRequire(import.meta.url);

test("actual sidecar reset RPC clears files and stops the real stats timer", async () => {
  const { DEVICE_SETTINGS_FIELDS } = await import("../.test-build/sync-merge.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bytune-reset-handler-"));
  const host = {
    hostApp: { getPath: () => dir },
    getHostPath: () => dir,
    callHost: async () => undefined,
    emitEvent: () => undefined,
    configureHost: () => undefined,
  };
  const loaded = {};
  async function load(relPath) {
    const source = fs.readFileSync(fileURLToPath(new URL(`../${relPath}`, import.meta.url)), "utf8");
    const { code } = await transform(source, { loader: "ts", format: "cjs" });
    const module = { exports: {} };
    vm.runInNewContext(code, {
      module, exports: module.exports, console, setTimeout, clearTimeout,
      process: { env: { BYTUNE_SIDECAR_TEST: "1" }, on() {}, version: process.version, pid: process.pid, stderr: process.stderr, stdout: process.stdout, stdin: process.stdin },
      require(name) {
        if (name === "../host" || name === "./host") return host;
        if (name === "#runtime-default") return loaded.nodeRuntime;
        if (name === "../runtime/iso" || name === "./iso") return loaded.iso;
        if (name === "../runtime/iso-crypto") return loaded.isoCrypto;
        if (name === "./types") return loaded.types;
        if (name === "../../src/lib/config" || name === "../src/lib/config") return { SYNCED_STORES: ["library", "settings", "recent-searches", "listening-signals"], accountsOpen: () => true };
        if (name === "../../src/lib/replayFormat") return { creditNames: (line) => [line] };
        if (name === "./persist" || name === "./services/persist") return loaded.persist;
        if (name === "./stats" || name === "./services/stats") return loaded.stats;
        if (name === "./data-transition" || name === "./services/data-transition") return loaded.transition;
        if (name === "./sync" || name === "./services/sync") return { resetSyncState() {}, syncNowExclusive: async () => ({}), noteLocalWrite() {}, noteRead() {}, settleWrite: (_name, data) => data, flushPending() {}, flushMetaSync() {}, bindClient() {}, bindDriveCloud() {}, bindRestoredNotifier() {}, syncNow: async () => ({}), checkSoon() {} };
        if (name === "./supabase" || name === "./services/supabase") return { readProfile: () => null, signIn: async (id) => ({ mode: "account", userId: id }), signOut: async () => ({ mode: null, userId: null }), syncDisplayName: async () => false, sessionInfo: () => ({ mode: null, userId: null }), getClient: () => null, initInstallMarker() {}, initAuth: async () => {} };
        if (name === "./downloads" || name === "./services/downloads") return { resetDownloads: async () => {}, addDownloadListener() {}, defaultDownloadDir: async () => path.join(dir, "downloads"), exportDownloadDir: () => path.join(dir, "exports"), abandonDownloads() {} };
        if (name === "./local-library" || name === "./services/local-library") return { resetLocalLibrary: async () => {}, readLocalLibrary: () => ({ folders: [], tracks: [] }), upgradeArtCache: async () => {} };
        if (name === "./sync-merge" || name === "./services/sync-merge") return { DEVICE_SETTINGS_FIELDS };
        if (name === "./downloaded-files" || name === "./services/downloaded-files") return { noteLibrary() {}, noteDownloaded() {}, downloadedFilePath: () => null };
        if (name === "./spotify" || name === "./services/spotify") return { forgetSpotify: async () => {}, moveGuestSpotify: async () => {} };
        if (name === "./apple-music" || name === "./services/apple-music") return { forgetAppleMusic: async () => {}, moveAppleMusic: async () => {} };
        if (name === "./rooms" || name === "./services/rooms") return { onRoomChange() {}, onRoomEphemeral() {}, forgetAccount() {}, leaveRoom: async () => ({}), roomView: () => ({ state: null }), bindRoomsAccount() {}, recover: async () => {} };
        if (name === "./google-auth" || name === "./services/google-auth") return { signOut: async () => {}, needsSignIn: () => false, identity: () => null };
        if (name === "./rooms-auth" || name === "./services/rooms-auth") return { signOut: async () => {} };
        if (name.startsWith("../../src/")) return srcModule(name.replace("../../src/", "../src/"));
        if (name.startsWith("../src/")) return srcModule(name);
        if (name.startsWith("./")) return {};
        return require(name);
      },
    });
    return module.exports;
  }
  try {
    loaded.types = await load("backend/runtime/types.ts");
    loaded.iso = await load("backend/runtime/iso.ts");
    loaded.isoCrypto = await load("backend/runtime/iso-crypto.ts");
    loaded.nodeRuntime = await load("backend/runtime/node-runtime.ts");
    loaded.persist = await load("backend/services/persist.ts");
    loaded.stats = await load("backend/services/stats.ts");
    loaded.transition = await load("backend/services/data-transition.ts");
    loaded.transition.initializeOwner();
    const entry = await load("backend/entry.ts");
    const invoke = (name, ...args) => entry.dispatch(name, args);
    await invoke("auth:signIn", "A", "test-password");
    const docA = await invoke("data:scope");
    await invoke("data:write", "library", { state: { liked: [{ id: "A" }] }, version: 1 }, docA);
    await invoke("auth:signOut");
    await invoke("auth:signIn", "B", "test-password");
    const docB = await invoke("data:scope");
    await invoke("data:write", "library", { state: { liked: [{ id: "A-late" }] }, version: 1 }, docA);
    assert.equal((await invoke("data:read", "library", docB)).state.liked?.length ?? 0, 0);
    await invoke("data:write", "library", { state: { liked: [{ id: "B" }] }, version: 1 }, docB);
    await invoke("auth:signOut");
    await invoke("auth:signIn", "A", "test-password");
    const returnedA = await invoke("data:scope");
    assert.equal((await invoke("data:read", "library", returnedA)).state.liked[0].id, "A-late");
    assert.equal((await invoke("data:read", "library", docB)).state.liked[0].id, "B");
    loaded.stats.initStats();
    loaded.stats.recordListening({ id: "old", title: "Old", artist: "Artist", duration: 60 }, 30_000);
    for (const name of ["listening-signals", "artist-meta-cache", "library"]) await loaded.persist.writeData(name, { old: true });
    const audio = path.join(dir, "downloaded.mp3");
    fs.writeFileSync(audio, "original audio");
    await invoke("app:resetData");
    await new Promise((resolve) => setTimeout(resolve, 5_150));
    for (const name of ["listening-signals", "artist-meta-cache", "library"]) assert.equal(loaded.persist.readData(name), null);
    assert.equal(loaded.stats.summary("month").totalMs, 0);
    assert.equal(fs.existsSync(path.join(dir, "data", "stats")), false);
    assert.equal(fs.readFileSync(audio, "utf8"), "original audio");
  } finally {
    loaded.stats?.resetStats();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
