/**
 * Rooms for Drive accounts (electron/rooms-auth.ts): the Rooms server is signed in with the Google
 * sign-in (signInWithIdToken), once, kept sealed for that Google account, and forgotten on sign-out.
 * Google is the stand-in (fixtures/fake-google.mjs); the Supabase SDK is a small stand-in.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { startFakeGoogle } from "./fixtures/fake-google.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));

async function fixture() {
  const google = await startFakeGoogle();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bytune-rooms-auth-"));
  const signIns = [];
  let reject = false;
  const sdk = () => {
    let listener = null;
    return {
      auth: {
        onAuthStateChange(fn) { listener = fn; },
        async signInWithIdToken({ provider, token }) {
          signIns.push({ provider, token });
          if (reject) return { data: { session: null }, error: reject };
          const sub = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub;
          const session = { access_token: `a-${sub}`, refresh_token: `r-${sub}`, expires_at: 4_000_000_000, user: { id: `rooms-${sub}` } };
          listener?.("SIGNED_IN", session);
          return { data: { session, user: session.user }, error: null };
        },
        async setSession({ access_token, refresh_token }) {
          const session = { access_token, refresh_token, expires_at: 4_000_000_000, user: { id: access_token.replace(/^a-/, "rooms-") } };
          listener?.("TOKEN_REFRESHED", session);
          return { data: { session }, error: null };
        },
        async signOut() { listener?.("SIGNED_OUT", null); return { error: null }; },
      },
    };
  };
  const load = (() => {
    const modules = new Map();
    const electron = { app: { getPath: () => dir }, shell: { openExternal: (url) => google.approve(url) }, safeStorage: { isEncryptionAvailable: () => false } };
    return function load(file) {
      if (modules.has(file)) return modules.get(file).exports;
      const module = { exports: {} };
      modules.set(file, module);
      const { code } = transformSync(fs.readFileSync(file, "utf8"), { loader: "ts", format: "cjs" });
      vm.runInNewContext(code, {
        module, exports: module.exports, console, Buffer, URL, URLSearchParams, setTimeout, clearTimeout, fetch, AbortSignal,
        crypto: globalThis.crypto, TextEncoder, TextDecoder,
        process: { env: { BYTUNE_SUPABASE_URL: "https://bytune-test.invalid", BYTUNE_SUPABASE_KEY: "sb_publishable_test" } },
        require(n) {
          if (n === "../host") { const __e = electron; return { hostApp: __e.app, hostSafeStorage: __e.safeStorage, hostShell: __e.shell, hostDialog: __e.dialog, hostNativeImage: __e.nativeImage, hostSession: __e.session }; }
          if (n === "#runtime-default") return load(path.join(root, "backend", "runtime", "node-runtime.ts"));
          if (n === "#runtime-oauth") return load(path.join(root, "backend", "runtime", "node-oauth.ts"));
          if (n === "@supabase/supabase-js") return { createClient: sdk };
          if (n.startsWith(".")) return load(path.resolve(path.dirname(file), `${n}.ts`));
          return require(n);
        },
      }, { filename: file });
      return module.exports;
    };
  })();
  const gauth = load(path.join(root, "backend", "services", "google-auth.ts"));
  const rooms = load(path.join(root, "backend", "services", "rooms-auth.ts"));
  const persist = load(path.join(root, "backend", "services", "persist.ts"));
  gauth.configureForTest({ endpoints: { auth: `${google.base}/o/oauth2/v2/auth`, token: `${google.base}/token` }, clientId: google.clientId, clientSecret: google.clientSecret });
  await gauth.signIn();
  return {
    google, gauth, rooms, persist, signIns,
    reject(on) { reject = on; },
    async close() { gauth.forgetLocal(); await persist.drainWrites(); await google.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test("Rooms signs a Drive account in with its Google sign-in, once", async () => {
  const h = await fixture();
  try {
    const first = await h.rooms.roomsAccount("google:1001");
    assert.equal(first.userId, "rooms-1001");
    assert.equal(h.signIns.length, 1);
    assert.equal(h.signIns[0].provider, "google");
    const again = await h.rooms.roomsAccount("google:1001");
    assert.equal(again.userId, "rooms-1001");
    assert.equal(h.signIns.length, 1, "the session is reused, no second sign-in");
    assert.match(JSON.stringify(h.persist.readData("rooms-auth")), /plain:|enc:/, "kept sealed");
    assert.equal((await h.rooms.currentRoomsAccount("google:1001")).userId, "rooms-1001");
    assert.equal(await h.rooms.currentRoomsAccount("google:2002"), null, "not for another Google account");
  } finally { await h.close(); }
});

test("another Google account on this computer signs in afresh; sign-out forgets it", async () => {
  const h = await fixture();
  try {
    await h.rooms.roomsAccount("google:1001");
    await h.rooms.roomsAccount("google:9999");
    assert.equal(h.signIns.length, 2, "a session made for one Google account isn't used for another");
    await h.rooms.signOut();
    assert.equal(h.persist.readData("rooms-auth"), null);
    assert.equal(await h.rooms.currentRoomsAccount("google:9999"), null);
  } finally { await h.close(); }
});

test("when ByTune's server refuses the Google sign-in, Rooms says so plainly", async () => {
  const h = await fixture();
  try {
    for (const [error, told] of [
      [{ message: "Unacceptable audience in id_token" }, /Rooms aren't set up for this app's Google sign-in/],
      [{ message: "fetch failed", name: "AuthRetryableFetchError" }, /Check your connection/],
      [{ message: "Database error saving new user" }, /Rooms couldn't sign in with your Google account/],
    ]) {
      h.reject(error);
      await assert.rejects(h.rooms.roomsAccount("google:1001"), told);
    }
    assert.equal(h.persist.readData("rooms-auth"), null);
  } finally { await h.close(); }
});
