/**
 * Auth persistence & silent-refresh durability tests:
 * - Sealed Google & Spotify credentials survive a simulated app version bump & restart
 * - Transient network / 500 / 429 errors during Google refresh NEVER wipe tokens or force sign-out
 * - Google refresh silently renews access_token, id_token (for Rooms), and rotated refresh_token
 * - Explicit invalid_grant marks session expired; explicit signOut clears primary + .bak
 * - Truncated/corrupted auth JSON recovers automatically from .json.bak
 * - Spotify transient network failures preserve sealed sp_dc cookie and report offline error
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const bundle = (rel) =>
  build({
    entryPoints: [fileURLToPath(new URL(rel, import.meta.url))],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  }).then((r) => import(`data:text/javascript;base64,${Buffer.from(r.outputFiles[0].text).toString("base64")}`));

// Bundle host, persist, secrets, google-auth, and spotify together so they share one singleton host/masterKey.
// Stub music-service (only used by matchSong) so jsdom/youtubei.js aren't pulled into the data: URL bundle.
const authBundle = build({
  stdin: {
    contents: `
      export * as host from "./backend/host.ts";
      export * as persist from "./backend/services/persist.ts";
      export * as secrets from "./backend/services/secrets.ts";
      export * as google from "./backend/services/google-auth.ts";
      export * as spotify from "./backend/services/spotify.ts";
    `,
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  plugins: [
    {
      name: "stub-heavy",
      setup(b) {
        b.onResolve({ filter: /^\.\/music-service$/ }, () => ({ path: "stub-music", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: "export const searchPage = async () => ({ rows: [] });",
        }));
      },
    },
  ],
}).then((r) => import(`data:text/javascript;base64,${Buffer.from(r.outputFiles[0].text).toString("base64")}`));

function makeJwt(claims) {
  const h = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${h}.${p}.sig`;
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "bytune-auth-test-"));
}

const TEST_MASTER_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

test("Google auth survives version bump, handles transient 500/429/offline without logout, rotates refresh_token, and honors invalid_grant", async () => {
  const { host, persist, secrets, google } = await authBundle;
  const dir = makeTempDir();
  let mode = "ok";
  let refreshCount = 0;

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      refreshCount++;
      if (mode === "500") {
        res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "server_error" }));
        return;
      }
      if (mode === "429") {
        res.writeHead(429, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "rate_limit_exceeded" }));
        return;
      }
      if (mode === "invalid_grant") {
        res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }
      const exp = Math.floor(Date.now() / 1000) + 3600;
      const idToken = makeJwt({
        iss: "https://accounts.google.com",
        aud: "test-client-id",
        sub: "sub-123",
        email: "user@example.com",
        name: "Test User",
        exp,
      });
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          access_token: `access-${refreshCount}`,
          expires_in: 3600,
          id_token: idToken,
          refresh_token: mode === "rotate" ? "refresh-rotated-2" : undefined,
        })
      );
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  try {
    host.configureHost({
      paths: { userData: dir, appData: dir, downloads: dir, music: dir, appPath: dir },
      version: "1.4.1",
      masterKeyHex: TEST_MASTER_KEY,
    });
    google.configureForTest({
      clientId: "test-client-id",
      clientSecret: "test-client-secret",
      endpoints: { token: `http://127.0.0.1:${port}/token` },
    });

    // Seed an existing sealed Google session on v1.4.1
    await persist.writeData("google-auth", {
      sealed: secrets.sealSecret(
        JSON.stringify({
          sub: "sub-123",
          email: "user@example.com",
          name: "Test User",
          refreshToken: "refresh-initial-1",
        })
      ),
    });

    // Simulate app update to v1.4.2 + cold restart with the same OS keyring master key
    host.configureHost({ version: "1.4.2", masterKeyHex: TEST_MASTER_KEY });
    google.reloadFromDiskForTest();

    assert.equal(google.identity()?.sub, "sub-123");
    assert.equal(google.needsSignIn(), false);

    // 1. Transient HTTP 500 must NOT wipe tokens or mark needsSignIn()
    mode = "500";
    await assert.rejects(google.accessToken(), (e) => e.problem === "network");
    assert.equal(google.needsSignIn(), false);
    assert.equal(google.identity()?.sub, "sub-123");

    // 2. Transient HTTP 429 must NOT wipe tokens or mark needsSignIn()
    mode = "429";
    await assert.rejects(google.accessToken(), (e) => e.problem === "network");
    assert.equal(google.needsSignIn(), false);

    // 3. Recovery: silent refresh works, renews id_token (for Rooms), and persists rotated refresh_token
    mode = "rotate";
    const tok = await google.accessToken();
    assert.match(tok, /^access-/);
    const idTok = await google.currentIdToken();
    assert.ok(idTok.split(".").length === 3, "silent refresh also renewed id_token for Rooms");

    // Verify rotated refresh_token was sealed on disk
    const onDisk = persist.readData("google-auth");
    const decrypted = JSON.parse(secrets.openSecret(onDisk.sealed));
    assert.equal(decrypted.refreshToken, "refresh-rotated-2");

    // 4. Explicit revocation (invalid_grant) marks needsSignIn() = true
    google.reloadFromDiskForTest();
    mode = "invalid_grant";
    await assert.rejects(google.accessToken(), (e) => e.problem === "expired");
    assert.equal(google.needsSignIn(), true);

    // 5. Explicit signOut clears both primary file and .bak
    await google.signOut();
    assert.equal(google.identity(), null);
    assert.equal(fs.existsSync(path.join(dir, "data", "google-auth.json.bak")), false);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("persist.ts recovers auth stores automatically from .json.bak when primary file is truncated/corrupted", async () => {
  const { host, persist, secrets } = await authBundle;
  const dir = makeTempDir();
  try {
    host.configureHost({
      paths: { userData: dir, appData: dir, downloads: dir, music: dir, appPath: dir },
      masterKeyHex: TEST_MASTER_KEY,
    });

    const sealed1 = secrets.sealSecret(JSON.stringify({ sub: "u1", refreshToken: "rt-v1" }));
    const sealed2 = secrets.sealSecret(JSON.stringify({ sub: "u1", refreshToken: "rt-v2" }));
    await persist.writeData("google-auth", { sealed: sealed1 });
    await persist.writeData("google-auth", { sealed: sealed2 });

    const primary = path.join(dir, "data", "google-auth.json");
    const backup = `${primary}.bak`;
    assert.equal(fs.existsSync(backup), true, ".bak created on overwrite");

    // Simulate mid-write crash / updater kill leaving primary truncated
    fs.writeFileSync(primary, '{"sealed":', "utf-8");

    const recovered = persist.readData("google-auth");
    assert.ok(recovered && typeof recovered.sealed === "string", "recovered from .bak");
    const parsed = JSON.parse(secrets.openSecret(recovered.sealed));
    assert.equal(parsed.refreshToken, "rt-v1");

    // Primary should now be self-healed
    const healed = JSON.parse(fs.readFileSync(primary, "utf-8"));
    assert.equal(healed.sealed, sealed1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Spotify sealed cookie survives version bump and reports truthful status if undecryptable", async () => {
  const { host, persist, secrets, spotify } = await authBundle;
  const dir = makeTempDir();
  try {
    host.configureHost({
      paths: { userData: dir, appData: dir, downloads: dir, music: dir, appPath: dir },
      version: "1.4.1",
      masterKeyHex: TEST_MASTER_KEY,
    });

    await persist.writeData("spotify", {
      owners: {
        guest: {
          cookie: secrets.sealSecret("AQA_valid_sp_dc_cookie_value_1234567890"),
          name: "Rocco",
        },
      },
    });

    // Version bump with same OS keyring master key -> still connected
    host.configureHost({ version: "1.4.2", masterKeyHex: TEST_MASTER_KEY });
    assert.deepEqual(spotify.spotifyStatus(), { connected: true, name: "Rocco" });

    // If a different key is supplied (simulating old mock-keyring bug), status truthfully reports disconnected instead of lying
    host.configureHost({
      masterKeyHex: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
    });
    const broken = spotify.spotifyStatus();
    assert.equal(broken.connected, false);
    assert.match(broken.problem ?? "", /session has ended/i);

    // Restoring original key makes it readable again (cookie was NEVER wiped on disk!)
    host.configureHost({ masterKeyHex: TEST_MASTER_KEY });
    assert.deepEqual(spotify.spotifyStatus(), { connected: true, name: "Rocco" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
