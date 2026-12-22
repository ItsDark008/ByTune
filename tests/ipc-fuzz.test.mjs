import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { transform } from "esbuild";
import { srcModule } from "./helpers/src-module.mjs";

const require = createRequire(import.meta.url);

/**
 * Phase 10 IPC fuzz: every registered sidecar RPC channel in `backend/entry.ts`
 * receives the hostile-input matrix (wrong types, huge values, prototype keys,
 * deep nesting, path tricks, reserved names). Contract: a handler may reject
 * with a controlled Error, but a hostile argument must never throw a non-Error,
 * never hang, and never leak a raw TypeError.
 */
const root = fileURLToPath(new URL("../backend/", import.meta.url));

async function loadRpcChannels() {
  const source = fs.readFileSync(path.join(root, "entry.ts"), "utf8");
  const channels = [...source.matchAll(/case\s+"([^"]+)":/g)]
    .map((m) => m[1])
    .filter((c) => c !== "init" && c !== "smoke:check" && c !== "app:shutdown");
  const { code } = await transform(source, { loader: "ts", format: "cjs" });
  const downloads = { enqueued: [], failures: [] };
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, console, URL, Buffer, __dirname: root,
    process: { env: { BYTUNE_SIDECAR_TEST: "1" }, on() {}, platform: "win32", version: process.version, pid: process.pid, stderr: process.stderr, stdout: process.stdout, stdin: process.stdin },
    require(name) {
      if (name === "./host") return {
        getHostPath: () => path.join(root, "userdata"),
        callHost: async () => undefined,
        emitEvent: () => undefined,
        configureHost: () => undefined,
      };
      if (name === "./services/downloads") return {
        addDownloadListener() {},
        defaultDownloadDir: async () => path.join(root, "downloads"),
        exportDownloadDir: () => path.join(root, "exports"),
        enqueueDownload: async (track) => { downloads.enqueued.push(track); return "q1"; },
        cancelDownload: () => "ok",
        queueSnapshot: () => [],
        resetDownloads: async () => {},
        abandonDownloads() {},
      };
      if (name === "./services/sync") return {
        noteLocalWrite() {}, resetSyncState() {}, bindClient() {}, bindDriveCloud() {}, bindRestoredNotifier() {},
        flushPending() {}, flushMetaSync() {}, syncNow: async () => ({}), syncNowExclusive: async () => ({}),
        backupNow: async () => ({}), restoreNow: async () => ({}), syncStatus: () => ({}),
        noteRead() {}, settleWrite: (_name, data) => data, checkSoon() {},
      };
      if (name === "./services/local-library") return {
        readLocalLibrary: () => ({ folders: [], tracks: [] }),
        scanLibrary: async () => ({}),
        setLibraryFolders: async () => ({}),
        addLibraryFolders: async () => ({ added: [], lib: { folders: [] } }),
        renameLibraryFolder: async () => ({}), removeLibraryFolder: async () => ({}),
        folderStatuses: () => [], localStreamPath: () => null,
        readLocalArtThumb: () => null, readArtFile: () => null, resetLocalLibrary: async () => {},
        openedFiles: () => [], forgetOpenedFile: () => [], openFiles: async () => ({ tracks: [], unplayable: [] }),
      };
      if (name === "./services/canvas") return { canvasFor: async () => null, artistArtworkFor: async () => null };
      if (name === "./services/stats") return {
        initStats() {}, flushSync() {}, resetStats() {}, reloadStore() {},
        noteTrackStart() {}, recordListening() {}, summary: () => ({}),
        onStoreWrite() {}, HISTORY_STORE: "listening-history",
      };
      if (name === "./services/downloaded-files") return { noteLibrary() {}, noteDownloaded() {}, downloadedFilePath: () => null };
      if (name === "./services/spotify") return {
        LIKED_ID: "liked", spotifyStatus: () => ({ connected: false }), adoptSpotifyCookie: async () => ({ connected: false }),
        forgetSpotify: async () => {}, disconnectSpotify: async () => {}, moveGuestSpotify: async () => {},
        spotifyPlaylists: async () => [], spotifyPlaylist: async () => ({ name: "", songs: [], total: 0 }),
        publicPlaylist: async () => ({ name: "", songs: [], total: 0 }), matchSong: async () => null,
      };
      if (name === "./services/apple-music") return {
        appleStatus: () => ({ connected: false }), adoptAppleToken: async () => ({ connected: false }), disconnectAppleMusic: async () => {},
        forgetAppleMusic: async () => {}, moveAppleMusic: async () => {}, applePlaylists: async () => [],
        applePlaylist: async () => ({ name: "", songs: [], total: 0 }), publicPlaylist: async () => ({ name: "", songs: [], total: 0 }),
      };
      if (name === "./services/rooms") return {
        onRoomChange() {}, onRoomEphemeral() {}, forgetAccount() {}, bindRoomsAccount() {}, roomView: () => ({ state: null, me: null, offsetMs: 0 }), createRoom: async () => ({}), joinRoom: async () => ({}),
        leaveRoom: async () => ({}), updateRoom: async () => ({}), setHostOnly: async () => ({}),
        updateRoomSettings: async () => ({}), setMemberPerms: async () => ({}), voteSkip: async () => ({}), broadcastEphemeral: async () => ({}),
        makeHost: async () => ({}),
        removeMember: async () => ({}), stash: async () => {}, unstash: async () => null, resync: async () => ({}), recover: async () => {},
      };
      if (name === "./services/rooms-auth") return { signOut: async () => {}, roomsAccount: async () => { throw new Error("no account"); }, currentRoomsAccount: async () => null };
      if (name === "./services/google-auth") return { signOut: async () => {}, needsSignIn: () => false, identity: () => null, cancelSignIn() {}, signIn: async () => { throw new Error("cancelled"); } };
      if (name === "./services/supabase") return {
        getClient: () => null, initInstallMarker() {}, initAuth: async () => {},
        sessionInfo: () => ({ mode: null, userId: null, username: null, freshInstall: false }),
        readProfile: () => null, handleOAuthCallback: async () => {}, signOut: async () => ({}),
        signUp: async () => ({}), signIn: async () => ({}), signInGoogle: async () => ({}),
        continueAsGuest: async () => ({}), clearGuestProfile: async () => {},
        validateUsername: () => null, usernameAvailableToUser: async () => true,
        setUsername: async () => ({}), skipUsernameClaim: async () => ({}),
        setDisplayName: async () => ({}), syncDisplayName: async () => false,
      };
      if (name === "./services/backup") return { backupExport: async () => ({}), backupImport: async () => ({}) };
      if (name === "./services/remote-art") return { remoteArtBytes: async () => null };
      if (name === "./services/music-service") return {
        resolveStream: async () => ({ url: "https://x" }), retryStream() {},
        searchAll: async () => ({}), searchPage: async () => ({}), searchMore: async () => ({}),
        getSuggestions: async () => ({ items: [] }), getAlbum: async () => ({}), getArtistPage: async () => ({}),
        getPlaylist: async () => ({}), getPlaylistPage: async () => ({}), getHome: async () => ({}),
        getRadio: async () => ({}), getCharts: async () => ({}), getMoods: async () => ({}),
        getMoodCovers: async () => [], getMoodPage: async () => ({}), currentMarket: () => ({}),
        getLyrics: async () => null, getPodcast: async () => ({}), getPodcasts: async () => [],
        enrichDurations: async () => ({}), localGainDb: () => null,
      };
      if (name === "./services/data-transition") return {
        serializeData: (fn) => Promise.resolve().then(fn),
        documentScope: () => "scope", readForDocument: () => null, writeForDocument: async () => true, isCurrentDocument: () => true,
        initializeOwner() {}, invalidateResetDocuments() {}, currentOwner: () => "guest",
        changeOwner: async () => {}, drainData: async () => {},
      };
      if (name === "./services/persist") return {
        readData: () => null, writeData: async () => {}, writeDataSync() {},
        drainWrites: async () => {}, resetAppData: async () => {}, migrateLegacyData() {},
      };
      if (name.startsWith("../src/")) return srcModule(name);
      if (name.startsWith("./")) return {};
      return require(name);
    },
  });
  return { channels, dispatch: module.exports.dispatch, downloads };
}

// Hostile argument matrix (JSON.parse for realistic prototype-key payloads).
const HOSTILE = [
  undefined, null, 42, -1, 0, NaN, true, "",
  {}, [], [null], [undefined],
  JSON.parse('{"__proto__":{"polluted":1}}'),
  JSON.parse('{"constructor":{"prototype":{"polluted":1}}}'),
  { id: JSON.parse('{"__proto__":{}}'), title: "<img src=x onerror=alert(1)>", artist: "../../etc" },
  { id: "x", title: "CON", artist: "AUX" },
  { id: "x", title: "..", artist: "..", thumb: "javascript:alert(1)" },
  "A".repeat(1_000_000),
  Array(100_000).fill("x"),
  (() => { let d = {}; let c = d; for (let i = 0; i < 2000; i++) { c.a = {}; c = c.a; } return d; })(),
  "../../../windows/system32", "C:\\Windows\\System32\\cmd.exe", "\\\\server\\share\\x", "COM1", "NUL",
  "\u202Eexe.mp3", { toString: null }, new Date("invalid"),
];

test("every sidecar RPC handler survives the hostile-input matrix without non-Error throws", async () => {
  const { channels, dispatch, downloads } = await loadRpcChannels();
  assert.ok(channels.length >= 60, `expected the full sidecar RPC surface, got ${channels.length}`);
  let checked = 0;
  for (const channel of channels) {
    for (const value of HOSTILE) {
      checked++;
      try {
        await Promise.race([
          Promise.resolve().then(() => dispatch(channel, [value, value, value])),
          new Promise((_, reject) => setTimeout(() => reject(new RangeError("TIMEOUT")), 2000)),
        ]);
      } catch (err) {
        assert.ok(err && typeof err.message === "string" && typeof err.name === "string",
          `${channel} threw non-Error ${String(err)}`);
        assert.notEqual(err.message, "TIMEOUT", `${channel} hung on ${abbrev(value)}`);
        assert.ok(
          !/Cannot read propert|is not a function|undefined is not|null is not|Cannot convert/.test(err.message),
          `${channel} leaked a raw TypeError/RangeError for ${abbrev(value)}: ${err.message}`
        );
      }
      if (channel === "download:start" && downloads.enqueued.length > 0) {
        const track = downloads.enqueued.at(-1);
        assert.equal(typeof track.id, "string", "only string-id tracks may enqueue");
      }
    }
  }
  assert.equal(({}).polluted, undefined, "Object.prototype must survive the whole matrix");
  assert.equal(String(new Object().constructor), "function Object() { [native code] }");
  console.log(`[ipc-fuzz] ${checked} hostile calls across ${channels.length} sidecar RPC channels`);
});

function abbrev(value) {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  return (s ?? String(value)).slice(0, 40);
}
