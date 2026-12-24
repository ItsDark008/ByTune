/**
 * Google sign-in for Drive accounts (electron/google-auth.ts) against a stand-in Google
 * (fixtures/fake-google.mjs): the browser round trip on a one-time local address, PKCE, the state
 * check, the Drive permission, token refresh, and what's kept on disk.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { startFakeGoogle } from "./fixtures/fake-google.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));

async function fixture() {
  const google = await startFakeGoogle();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bytune-gauth-"));
  const modules = new Map();
  let browser = async (url) => google.approve(url);
  const opened = [];
  const electron = {
    app: { getPath: () => dir },
    shell: { openExternal: async (url) => { opened.push(url); await browser(url); } },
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
      require(name) {
        if (name === "../host") { const __e = electron; return { hostApp: __e.app, hostSafeStorage: __e.safeStorage, hostShell: __e.shell, hostDialog: __e.dialog, hostNativeImage: __e.nativeImage, hostSession: __e.session }; }
        if (name === "#runtime-default") return load(path.join(root, "backend", "runtime", "node-runtime.ts"));
        if (name === "#runtime-oauth") return load(path.join(root, "backend", "runtime", "node-oauth.ts"));
        if (name.startsWith(".")) return load(path.resolve(path.dirname(file), `${name}.ts`));
        return require(name);
      },
    }, { filename: file });
    return module.exports;
  }
  const auth = load(path.join(root, "backend", "services", "google-auth.ts"));
  const persist = load(path.join(root, "backend", "services", "persist.ts"));
  auth.configureForTest({ endpoints: { auth: `${google.base}/o/oauth2/v2/auth`, token: `${google.base}/token` }, clientId: google.clientId, clientSecret: google.clientSecret });
  return {
    google, auth, persist, opened,
    browser(fn) { browser = fn; },
    stored: () => persist.readData("google-auth"),
    async close() { auth.forgetLocal(); await persist.drainWrites(); await google.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test("PKCE: the challenge is the verifier's SHA-256, base64url", async () => {
  const h = await fixture();
  try {
    const { verifier, challenge } = h.auth.pkcePair();
    assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(challenge, createHash("sha256").update(verifier).digest("base64url"));
  } finally { await h.close(); }
});

test("signs in through the browser and keeps only the refresh token, sealed", async () => {
  const h = await fixture();
  try {
    const { identity, idToken } = await h.auth.signIn();
    assert.deepEqual({ ...identity }, { sub: "1001", email: "alice@example.com", name: "Alice Example" });
    assert.ok(idToken);
    const url = new URL(h.opened[0]);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.match(url.searchParams.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(url.searchParams.get("access_type"), "offline");
    assert.ok(url.searchParams.get("scope").split(" ").includes("https://www.googleapis.com/auth/drive.appdata"));
    const saved = JSON.stringify(h.stored());
    assert.match(saved, /plain:|enc:/, "sealed through secrets.ts");
    assert.ok(!saved.includes("at-"), "no access token on disk");
    assert.equal(await h.auth.accessToken() !== "", true);
    assert.deepEqual({ ...h.auth.identity() }, { sub: "1001", email: "alice@example.com", name: "Alice Example" });
  } finally { await h.close(); }
});

test("an answer with another state is turned away; the real one still signs in", async () => {
  const h = await fixture();
  try {
    h.browser(async (url) => {
      const redirect = new URL(url).searchParams.get("redirect_uri");
      const stray = await fetch(`${redirect}/?state=not-ours&code=stolen`);
      assert.equal(stray.status, 400);
      await h.google.approve(url);
    });
    const { identity } = await h.auth.signIn();
    assert.equal(identity.sub, "1001");
  } finally { await h.close(); }
});

test("an unticked Drive box stops the sign-in and nothing is kept", async () => {
  const h = await fixture();
  try {
    h.google.options.grantDrive = false;
    await assert.rejects(h.auth.signIn(), (err) => err.problem === "scope" && /Google Drive/.test(err.message));
    assert.equal(h.stored(), null);
    assert.equal(h.auth.identity(), null);
  } finally { await h.close(); }
});

test("cancelled in the browser, or in ByTune", async () => {
  const h = await fixture();
  try {
    h.browser((url) => h.google.approve(url, { deny: true }));
    await assert.rejects(h.auth.signIn(), (err) => err.problem === "denied");
    h.browser(async () => setTimeout(() => h.auth.cancelSignIn(), 20));
    await assert.rejects(h.auth.signIn(), (err) => err.problem === "cancelled");
    assert.equal(h.stored(), null);
  } finally { await h.close(); }
});

test("tokens refresh before they lapse, and concurrent callers share one refresh", async () => {
  const h = await fixture();
  try {
    await h.auth.signIn();
    const first = await h.auth.accessToken();
    h.auth.forgetAccessToken();
    const before = h.google.calls.filter((c) => c.path === "/token").length;
    const [a, b, c] = await Promise.all([h.auth.accessToken(), h.auth.accessToken(), h.auth.accessToken()]);
    assert.equal(h.google.calls.filter((c) => c.path === "/token").length, before + 1, "one refresh for three callers");
    assert.ok(a === b && b === c && a !== first);
    assert.ok(await h.auth.currentIdToken());
  } finally { await h.close(); }
});

test("Google refusing the saved sign-in asks for a new one, and signing in again clears it", async () => {
  const h = await fixture();
  try {
    await h.auth.signIn();
    h.google.revokeAll();
    h.auth.forgetAccessToken();
    await assert.rejects(h.auth.accessToken(), (err) => err.problem === "expired");
    assert.equal(h.auth.needsSignIn(), true);
    await h.auth.signIn();
    assert.equal(h.auth.needsSignIn(), false);
    assert.ok(await h.auth.accessToken());
  } finally { await h.close(); }
});

test("an ID token made for another app is refused", async () => {
  const h = await fixture();
  try {
    const other = `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: "someone-else", sub: "1", exp: Date.now() / 1000 + 600 })).toString("base64url")}.x`;
    assert.throws(() => h.auth.readIdToken(other), /different app/);
    const stranger = `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ iss: "https://evil.example", aud: h.google.clientId, sub: "1", exp: Date.now() / 1000 + 600 })).toString("base64url")}.x`;
    assert.throws(() => h.auth.readIdToken(stranger), /different app/);
  } finally { await h.close(); }
});

test("sign-out forgets the tokens here without revoking them at Google", async () => {
  const h = await fixture();
  try {
    await h.auth.signIn();
    await h.auth.signOut();
    assert.equal(h.stored(), null);
    assert.equal(h.auth.identity(), null);
    assert.equal(h.google.calls.some((c) => c.path.includes("revoke")), false, "other computers stay signed in");
  } finally { await h.close(); }
});
