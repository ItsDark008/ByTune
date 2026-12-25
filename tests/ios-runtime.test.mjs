/**
 * Milestone 3 unit & integration tests for the isomorphic iOS/iPadOS backend runtime:
 *   - Pure JS/Web crypto (`iso-crypto.ts`) vs Node `node:crypto`
 *   - Pure JS AES-256-GCM (`iso-aes-gcm.ts`) cross-compatible byte-for-byte with Node (`node-runtime.ts`)
 *   - `PlatformRuntimeIos` (`ios-runtime.ts`) with mock Rust invoke transport
 *   - `pickAudio` with `mp4Only = true` (iOS default)
 *   - Pure JS Genius HTML lyrics extractor (`ios-genius-html.ts`, zero `jsdom`)
 *   - Strict zero-`node:*` bundle gate on `backend/runtime/ios-worker.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

import { sha1Hex, sha256Hex, sha256Base64Url, hmacSha1, hmacSha256, randomBytes, randomUuid } from "../.test-build/iso-crypto.mjs";
import { aesGcmOpen, aesGcmSeal } from "../.test-build/iso-aes-gcm.mjs";
import { createIosRuntime } from "../.test-build/ios-runtime.mjs";
import { createNodeRuntime } from "../.test-build/node-runtime.mjs";
import { pickAudio } from "../.test-build/audio-format.mjs";
import { extractGeniusLyricsHtml } from "../.test-build/ios-genius-html.mjs";

const toHex = (bytes) => Buffer.from(bytes).toString("hex");

test("iso-crypto matches node:crypto for SHA-1, SHA-256, HMAC-SHA1, and HMAC-SHA256", () => {
  const inputs = ["", "abc", "ByTune cross-platform audio 🎵", "x".repeat(1000)];
  for (const s of inputs) {
    assert.equal(sha1Hex(s), nodeCrypto.createHash("sha1").update(s).digest("hex"));
    assert.equal(sha256Hex(s), nodeCrypto.createHash("sha256").update(s).digest("hex"));
    assert.equal(
      sha256Base64Url(s),
      nodeCrypto.createHash("sha256").update(s).digest("base64url")
    );
  }

  const key = "secret-signing-key-2026";
  for (const s of inputs) {
    assert.equal(
      toHex(hmacSha1(key, s)),
      nodeCrypto.createHmac("sha1", key).update(s).digest("hex")
    );
    assert.equal(
      toHex(hmacSha256(key, s)),
      nodeCrypto.createHmac("sha256", key).update(s).digest("hex")
    );
  }

  const rb = randomBytes(32);
  assert.equal(rb.byteLength, 32);
  assert.match(randomUuid(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});

test("iso-aes-gcm is byte-for-byte cross-compatible with node-runtime AES-256-GCM", () => {
  const nodeRt = createNodeRuntime();
  const key = nodeCrypto.randomBytes(32);
  const plaintexts = [
    "",
    "hello-bytune-ios",
    JSON.stringify({ sub: "google-123", refreshToken: "1//0g_test_token_🎵" }),
    "A".repeat(4096),
  ];

  for (const msg of plaintexts) {
    // Node -> iOS pure JS
    const sealedByNode = nodeRt.crypto.aesGcmSeal(key, msg);
    assert.equal(sealedByNode[0], 1);
    assert.equal(aesGcmOpen(key, sealedByNode), msg);

    // iOS pure JS -> Node
    const sealedByIos = aesGcmSeal(key, msg);
    assert.equal(sealedByIos[0], 1);
    assert.equal(nodeRt.crypto.aesGcmOpen(key, sealedByIos), msg);
  }

  // Reject tampered tag/ciphertext/version
  const sealed = aesGcmSeal(key, "tamper-test");
  const badTag = new Uint8Array(sealed);
  badTag[15] ^= 0xff;
  assert.throws(() => aesGcmOpen(key, badTag));

  const badCt = new Uint8Array(sealed);
  badCt[badCt.length - 1] ^= 0x01;
  assert.throws(() => aesGcmOpen(key, badCt));

  const badVer = new Uint8Array(sealed);
  badVer[0] = 2;
  assert.throws(() => aesGcmOpen(key, badVer));
});

test("PlatformRuntimeIos bridges fetch, atomic store, gzip, and secrets with mock invoke", async () => {
  const invokes = [];
  const masterKeyHex = "ab".repeat(32);
  const rt = createIosRuntime({
    invoke: async (cmd, args) => {
      invokes.push({ cmd, args });
      if (cmd === "mobile_net_fetch") {
        const url = args.req.url;
        if (url.endsWith("/204")) {
          return { status: 204, statusText: "No Content", headers: {}, bodyBase64: "" };
        }
        return {
          status: 200,
          statusText: "OK",
          headers: { "content-type": "application/json" },
          bodyBase64: Buffer.from(JSON.stringify({ ok: true, method: args.req.method })).toString("base64"),
        };
      }
      return null;
    },
    paths: {
      userData: "/data",
      appData: "/data",
      downloads: "/data/downloads",
      music: "/data/music",
      appPath: "/app",
    },
    locale: "it-IT",
    countryCode: "IT",
    version: "1.5.0",
    isPackaged: true,
    masterKeyHex,
    initialFiles: {
      "settings.json": JSON.stringify({ state: { audioQuality: "high" } }),
    },
  });

  assert.equal(rt.capabilities.target, "ios");
  assert.equal(rt.capabilities.supportsSidecar, false);
  assert.equal(rt.capabilities.supportsDiscordRpc, false);
  assert.equal(rt.capabilities.preferMp4Audio, true);

  // Hydrated store read
  assert.equal(rt.fs.existsSync("/data/data/settings.json"), true);
  assert.deepEqual(JSON.parse(rt.fs.readTextSync("/data/data/settings.json")), {
    state: { audioQuality: "high" },
  });

  // Atomic store write triggers Rust mobile_store_write_atomic
  await rt.fs.writeFile("/data/data/library.json", JSON.stringify({ liked: ["a"] }));
  assert.ok(invokes.some((i) => i.cmd === "mobile_store_write_atomic" && i.args.name === "library"));

  // Fetch (200 JSON + 204 No Content)
  const r200 = await rt.fetch("https://example.test/api", { method: "POST", body: JSON.stringify({ x: 1 }) });
  assert.equal(r200.status, 200);
  assert.deepEqual(await r200.json(), { ok: true, method: "POST" });

  const r204 = await rt.fetch("https://example.test/204");
  assert.equal(r204.status, 204);

  // Compression roundtrip + bomb guard
  const sample = Buffer.from("ByTune cloud data ".repeat(100));
  const gz = rt.compression.gzipSync(sample);
  assert.ok(gz.byteLength < sample.byteLength);
  assert.deepEqual(Buffer.from(rt.compression.gunzipSync(gz, sample.byteLength + 16)), sample);
  assert.throws(() => rt.compression.gunzipSync(gz, 16));

  // Secrets seal/open
  assert.equal(rt.secrets.isAvailable(), true);
  const sealed = rt.secrets.encryptString("my-refresh-token");
  assert.equal(rt.secrets.decryptString(sealed), "my-refresh-token");
});

test("pickAudio with mp4Only=true selects MP4 AAC over Opus 251", async () => {
  const info = {
    streaming_data: {
      adaptive_formats: [
        {
          itag: 251,
          has_audio: true,
          has_video: false,
          mime_type: 'audio/webm; codecs="opus"',
          bitrate: 160000,
          url: "https://example.test/opus251",
          loudness_db: 0,
        },
        {
          itag: 140,
          has_audio: true,
          has_video: false,
          mime_type: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 128000,
          url: "https://example.test/aac140",
          loudness_db: -1,
        },
      ],
    },
  };

  const mp4 = await pickAudio(info, null, undefined, true);
  assert.equal(mp4.itag, 140);
  assert.match(mp4.mime, /mp4/);

  const desktop = await pickAudio(info, null, undefined, false);
  assert.equal(desktop.itag, 251);

  // Fallback when no MP4 exists
  const opusOnly = {
    streaming_data: { adaptive_formats: [info.streaming_data.adaptive_formats[0]] },
  };
  const fallback = await pickAudio(opusOnly, null, undefined, true);
  assert.equal(fallback.itag, 251);
});

test("ios-genius-html extracts lyrics without jsdom", async () => {
  const html = `
    <html><body>
      <div data-lyrics-container="true">
        <div class="LyricsHeader__Container">Header Noise</div>
        Hello &amp; welcome<br/>Line two<p>Chorus line</p>
        <script>alert(1)</script>
      </div>
    </body></html>
  `;
  const text = await extractGeniusLyricsHtml(html);
  assert.ok(text);
  assert.ok(text.includes("Hello & welcome"));
  assert.ok(text.includes("Line two"));
  assert.ok(text.includes("Chorus line"));
  assert.ok(!text.includes("Header Noise"));
  assert.ok(!text.includes("alert(1)"));
});

test("ios-worker and ios-backend browser bundles contain zero node:* imports or Node-only packages", async () => {
  for (const relPath of ["../backend/runtime/ios-worker.ts", "../backend/runtime/ios-backend.ts"]) {
    const result = await build({
      entryPoints: [fileURLToPath(new URL(relPath, import.meta.url))],
      bundle: true,
      platform: "browser",
      format: "esm",
      write: false,
      logLevel: "silent",
    });
    assert.ok(result.outputFiles.length > 0);
    const code = result.outputFiles[0].text;
    assert.ok(code.length > 100_000, `expected full bundle for ${relPath}`);

    const forbidden = [
      /["']node:[a-z]/,
      /from\s*["'](fs|path|crypto|zlib|http|https|net|os|stream|child_process|readline|util|url|vm|jsdom|undici|music-metadata)["']/,
      /require\(["'](fs|path|crypto|zlib|http|https|net|os|stream|child_process|readline|util|url|vm|jsdom|undici|music-metadata|node:)/,
      /import\(["'](fs|path|crypto|zlib|http|https|net|os|stream|child_process|readline|util|url|vm|jsdom|undici|music-metadata|node:)/,
    ];
    for (const re of forbidden) {
      assert.equal(re.test(code), false, `Forbidden Node dependency in ${relPath}: ${re}`);
    }
  }
});

test("createIosBackendHost handles guest login, Google config error, and selective fetch routing in-process", async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../backend/runtime/ios-backend.ts", import.meta.url))],
    bundle: true,
    platform: "browser",
    format: "esm",
    write: false,
    logLevel: "silent",
    define: {
      "process.env.BYTUNE_SUPABASE_URL": JSON.stringify(""),
      "process.env.BYTUNE_SUPABASE_KEY": JSON.stringify(""),
      "process.env.BYTUNE_GOOGLE_CLIENT_ID": JSON.stringify(""),
      "process.env.BYTUNE_GOOGLE_CLIENT_SECRET": JSON.stringify(""),
      "process.env.BYTUNE_GOOGLE_IOS_CLIENT_ID": JSON.stringify(""),
      "process.env.BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID": JSON.stringify(""),
      __BYTUNE_SUPABASE_URL__: JSON.stringify(""),
      __BYTUNE_SUPABASE_KEY__: JSON.stringify(""),
      __BYTUNE_GOOGLE_IOS_CLIENT_ID__: JSON.stringify(""),
      __BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID__: JSON.stringify(""),
    },
  });
  const modUrl = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`;
  const { createIosBackendHost, shouldProxyViaRust } = await import(modUrl);

  assert.equal(shouldProxyViaRust("https://example.com/api"), true);
  assert.equal(shouldProxyViaRust("https://www.youtube.com/youtubei/v1/player"), true);
  assert.equal(shouldProxyViaRust("http://127.0.0.1:4567/?id=abc&meta=1"), false);
  assert.equal(shouldProxyViaRust("http://localhost:5173/index.html"), false);
  assert.equal(shouldProxyViaRust("tauri://localhost/assets/index.js"), false);
  assert.equal(shouldProxyViaRust("localart://cover.png"), false);
  assert.equal(shouldProxyViaRust("http://ipc.localhost/mobile_net_fetch"), false);
  assert.equal(shouldProxyViaRust("/assets/chunk.js"), false);
  assert.equal(shouldProxyViaRust("blob:tauri://localhost/abc"), false);
  assert.equal(shouldProxyViaRust("data:image/png;base64,AAA"), false);

  const origFetch = globalThis.fetch;
  const nativeFetchCalls = [];
  globalThis.fetch = async (input) => {
    nativeFetchCalls.push(String(input));
    return new Response(JSON.stringify({ native: true }), { status: 200 });
  };

  try {
    const writes = [];
    const rustFetches = [];
    const events = [];
    let scanned = [];
    const forgotten = [];
    const host = createIosBackendHost({
      invoke: async (cmd, args) => {
        if (cmd === "mobile_runtime_init") {
          return {
            paths: { userData: "/data", appData: "/data", downloads: "/data/dl", music: "/data/music", appPath: "" },
            locale: "it-IT",
            countryCode: "IT",
            version: "1.5.0",
            isPackaged: true,
            masterKeyHex: "11".repeat(32),
          };
        }
        if (cmd === "mobile_store_snapshot") return {};
        if (cmd === "mobile_local_scan_tags") return scanned;
        if (cmd === "mobile_opened_forget") forgotten.push(...args.paths);
        if (cmd === "mobile_store_write_atomic") {
          writes.push(args);
          return true;
        }
        if (cmd === "mobile_net_fetch") {
          rustFetches.push(args.req.url);
          return { status: 200, statusText: "OK", headers: {}, bodyBase64: Buffer.from('{"rust":true}').toString("base64") };
        }
        return null;
      },
      emitEvent: (ev, payload) => events.push({ ev, payload }),
      target: "ios",
    });

    // Guest login works in-process and persists profile atomically to Rust
    const guest = await host.dispatch("auth:continueGuest", ["Rocco"]);
    assert.equal(guest.mode, "guest");
    assert.equal(guest.displayName, "Rocco");
    const sess = await host.dispatch("auth:getSession", []);
    assert.equal(sess.mode, "guest");
    assert.equal(sess.displayName, "Rocco");
    assert.ok(writes.some((w) => w.name === "profile"), "profile must be persisted via mobile_store_write_atomic");
    assert.ok(events.some((e) => e.ev === "auth:changed"), "auth:changed event must fire");

    // Files opened with ByTune: newest first, what can't play is named, copies go with the entry
    const song = "/data/opened/0123456789abcdef/a.mp3";
    const alac = "/data/opened/1123456789abcdef/b.m4a";
    const wma = "/data/opened/2123456789abcdef/c.wma";
    scanned = [{ id: "local:b", path: alac, codec: "alac" }, { id: "local:a", path: song, codec: "mp3" }];
    const opened = await host.dispatch("files:open", [[song, alac, wma]]);
    assert.deepEqual(opened.tracks.map((t) => t.id), ["local:a"]);
    assert.deepEqual(opened.unplayable, ["ALAC", "WMA"]);
    assert.deepEqual(forgotten, [alac, wma]);
    scanned = [{ id: "local:d", path: "/data/opened/3123456789abcdef/d.mp3" }];
    await host.dispatch("files:open", [[scanned[0].path]]);
    assert.deepEqual((await host.dispatch("library:opened", [])).map((t) => t.id), ["local:d", "local:a"]);
    assert.deepEqual((await host.dispatch("library:forgetOpened", ["local:a"])).map((t) => t.id), ["local:d"]);
    assert.deepEqual(forgotten, [alac, wma, song]);

    // Google Drive sign-in without Client ID returns clear GoogleAuthError message
    await assert.rejects(
      () => host.dispatch("auth:signInDrive", []),
      /Google sign-in isn't set up in this build of ByTune/
    );

    // Selective fetch routing: external -> Rust, loopback/tauri -> native
    const extRes = await globalThis.fetch("https://example.test/hello");
    assert.deepEqual(await extRes.json(), { rust: true });
    assert.deepEqual(rustFetches, ["https://example.test/hello"]);

    const loopRes = await globalThis.fetch("http://127.0.0.1:4567/?id=abc&meta=1");
    assert.deepEqual(await loopRes.json(), { native: true });
    assert.deepEqual(nativeFetchCalls, ["http://127.0.0.1:4567/?id=abc&meta=1"]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("PlatformRuntimeIos preserves Request method, headers, body, redirect and injects YouTube defaults", async () => {
  const captured = [];
  const rt = createIosRuntime({
    invoke: async (cmd, args) => {
      if (cmd === "mobile_net_fetch") {
        captured.push(args.req);
        return {
          status: 200,
          statusText: "OK",
          headers: {
            "content-type": "application/json",
            "content-encoding": "gzip",
            "content-length": "999",
            "transfer-encoding": "chunked",
          },
          bodyBase64: Buffer.from('{"ok":true}').toString("base64"),
        };
      }
      return null;
    },
    paths: { userData: "/data", appData: "/data", downloads: "/data/dl", music: "/data/music", appPath: "/app" },
    locale: "en-US",
    countryCode: "US",
    version: "1.5.0",
    isPackaged: true,
    masterKeyHex: "ab".repeat(32),
  });

  // Case 1: youtubei.js pattern: Request carries method: "POST" & headers; init carries body & override headers
  const ytReq = new Request("https://music.youtube.com/youtubei/v1/search?prettyPrint=false", {
    method: "POST",
    headers: { "X-Test": "1", "Accept-Encoding": "gzip, br" },
  });
  const ytRes = await rt.fetch(ytReq, {
    body: JSON.stringify({ query: "daft punk" }),
    headers: new Headers({ "Content-Type": "application/json", "Accept-Encoding": "gzip" }),
  });
  assert.equal(ytRes.status, 200);
  assert.equal(ytRes.headers.get("content-encoding"), null);
  assert.equal(ytRes.headers.get("content-length"), null);
  assert.equal(ytRes.headers.get("transfer-encoding"), null);
  assert.deepEqual(await ytRes.json(), { ok: true });

  const c1 = captured[0];
  assert.equal(c1.method, "POST");
  assert.equal(c1.headers["x-test"], "1");
  assert.equal(c1.headers["content-type"], "application/json");
  assert.equal(c1.headers.Origin, "https://music.youtube.com");
  assert.ok(typeof c1.headers["User-Agent"] === "string" && c1.headers["User-Agent"].length > 10);
  assert.ok(!Object.keys(c1.headers).some((k) => k.toLowerCase() === "accept-encoding"));
  assert.deepEqual(JSON.parse(Buffer.from(c1.bodyBase64, "base64").toString("utf8")), { query: "daft punk" });

  // Case 2: Request carries body & redirect directly, no init argument
  const directReq = new Request("https://example.test/post", {
    method: "POST",
    body: "hello-body",
    redirect: "manual",
  });
  await rt.fetch(directReq);
  const c2 = captured[1];
  assert.equal(c2.method, "POST");
  assert.equal(c2.redirect, "manual");
  assert.equal(Buffer.from(c2.bodyBase64, "base64").toString("utf8"), "hello-body");
  assert.equal(c2.headers.Origin, undefined, "non-YouTube hosts should not receive injected Origin");
});

test("config.ts and ios-backend readBuildEnv read __BYTUNE_*__ globals when process is undefined (WKWebView)", async () => {
  const defineMap = {
    __BYTUNE_SUPABASE_URL__: JSON.stringify("https://demo.supabase.co/"),
    __BYTUNE_SUPABASE_KEY__: JSON.stringify("demo-anon-key"),
    __BYTUNE_GOOGLE_IOS_CLIENT_ID__: JSON.stringify("12345.apps.googleusercontent.com"),
    __BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID__: JSON.stringify("com.googleusercontent.apps.12345"),
  };

  const cfgBuild = await build({
    entryPoints: [fileURLToPath(new URL("../src/lib/config.ts", import.meta.url))],
    bundle: true,
    platform: "browser",
    format: "cjs",
    write: false,
    logLevel: "silent",
    define: defineMap,
  });
  const cfgMod = { exports: {} };
  new Function("module", "exports", "process", cfgBuild.outputFiles[0].text)(cfgMod, cfgMod.exports, undefined);
  assert.equal(cfgMod.exports.SUPABASE_URL, "https://demo.supabase.co");
  assert.equal(cfgMod.exports.SUPABASE_ANON_KEY, "demo-anon-key");
  assert.equal(cfgMod.exports.GOOGLE_IOS_CLIENT_ID, "12345.apps.googleusercontent.com");
  assert.equal(cfgMod.exports.GOOGLE_IOS_REVERSED_CLIENT_ID, "com.googleusercontent.apps.12345");

  const backendBuild = await build({
    entryPoints: [fileURLToPath(new URL("../backend/runtime/ios-backend.ts", import.meta.url))],
    bundle: true,
    platform: "browser",
    format: "cjs",
    write: false,
    logLevel: "silent",
    define: defineMap,
  });
  const backendMod = { exports: {} };
  new Function("module", "exports", "process", backendBuild.outputFiles[0].text)(backendMod, backendMod.exports, undefined);
  const env = backendMod.exports.readBuildEnv();
  assert.equal(env.BYTUNE_SUPABASE_URL, "https://demo.supabase.co/");
  assert.equal(env.BYTUNE_SUPABASE_KEY, "demo-anon-key");
  assert.equal(env.BYTUNE_GOOGLE_IOS_CLIENT_ID, "12345.apps.googleusercontent.com");
  assert.equal(env.BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID, "com.googleusercontent.apps.12345");
});

test("oauth.cancel skips plugin IPC when no flow is active and fires only while in-flight", async () => {
  const calls = [];
  let releaseAuth;
  const rt = createIosRuntime({
    invoke: async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "plugin:bytune-auth|oauth_authorize") {
        return new Promise((resolve) => {
          releaseAuth = () => resolve({ error: "access_denied" });
        });
      }
      return null;
    },
    paths: { userData: "/data", appData: "/data", downloads: "/data/dl", music: "/data/music", appPath: "/app" },
    locale: "en-US",
    countryCode: "US",
    version: "1.5.0",
    isPackaged: true,
    env: {
      BYTUNE_GOOGLE_IOS_CLIENT_ID: "test.apps.googleusercontent.com",
      BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID: "com.googleusercontent.apps.test",
    },
  });

  // Before any authorize() call, cancel() must be a no-op (prevents racing a new authorize()).
  rt.oauth.cancel();
  assert.equal(calls.filter((c) => c.cmd === "plugin:bytune-auth|oauth_cancel").length, 0);

  // While authorize() is in flight, cancel() invokes the native plugin command.
  const authPromise = rt.oauth.authorize({
    authUrl: (r) => `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent(r)}`,
    state: "st1",
  });
  await new Promise((r) => setTimeout(r, 10));
  rt.oauth.cancel();
  assert.equal(calls.filter((c) => c.cmd === "plugin:bytune-auth|oauth_cancel").length, 1);
  releaseAuth();
  await assert.rejects(() => authPromise);

  // After settling, cancel() is a no-op again.
  rt.oauth.cancel();
  assert.equal(calls.filter((c) => c.cmd === "plugin:bytune-auth|oauth_cancel").length, 1);
});

test("mobile getStreamUrl awaits stream:resolve (and stream:retry on forceRotate) before music_stream", async () => {
  const events = [];
  const bridgeBuild = await build({
    entryPoints: [fileURLToPath(new URL("../src/lib/tauri-bridge.ts", import.meta.url))],
    bundle: true,
    platform: "browser",
    format: "esm",
    write: false,
    logLevel: "silent",
    define: {
      __BYTUNE_SUPABASE_URL__: JSON.stringify(""),
      __BYTUNE_SUPABASE_KEY__: JSON.stringify(""),
      __BYTUNE_GOOGLE_IOS_CLIENT_ID__: JSON.stringify(""),
      __BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID__: JSON.stringify(""),
    },
    plugins: [
      {
        name: "mock-tauri-core",
        setup(b) {
          b.onResolve({ filter: /^@tauri-apps\/api\// }, (args) => ({ path: args.path, namespace: "mock" }));
          b.onLoad({ filter: /.*/, namespace: "mock" }, (args) => {
            if (args.path === "@tauri-apps/api/core") {
              return {
                contents: `export const invoke = (...a) => globalThis.__MOCK_TAURI_INVOKE__(...a);`,
              };
            }
            if (args.path === "@tauri-apps/api/event") {
              return { contents: `export const listen = async () => () => {};` };
            }
            return { contents: `export const getCurrentWindow = () => ({});` };
          });
          b.onResolve({ filter: /ios-backend$/ }, () => ({ path: "ios-backend", namespace: "mock-backend" }));
          b.onLoad({ filter: /.*/, namespace: "mock-backend" }, () => ({
            contents: `
              export const createIosBackendHost = () => ({
                async dispatch(method, params) {
                  return globalThis.__MOCK_IOS_DISPATCH__(method, params);
                }
              });
            `,
          }));
        },
      },
    ],
  });

  const modUrl = `data:text/javascript;base64,${Buffer.from(bridgeBuild.outputFiles[0].text).toString("base64")}`;
  globalThis.__MOCK_TAURI_INVOKE__ = async (cmd, args) => {
    events.push({ kind: "invoke", cmd, args });
    if (cmd === "music_stream") return `http://127.0.0.1:9999/?id=${args.id}`;
    return null;
  };
  globalThis.__MOCK_IOS_DISPATCH__ = async (method, params) => {
    events.push({ kind: "sidecar", method, params });
    if (method === "stream:resolve") {
      if (params[0] === "FAIL0000000") throw new Error("No playable stream");
      return { url: "https://rr1.googlevideo.com/audio", mime: 'audio/mp4; codecs="mp4a.40.2"', lufs: -12 };
    }
    return true;
  };

  try {
    const { createTauriApi } = await import(modUrl);
    const api = createTauriApi({ platform: "ios", versions: { app: "1.5.0" } });

    const u1 = await api.getStreamUrl("dQw4w9WgXcQ", false, "low");
    assert.equal(u1, "http://127.0.0.1:9999/?id=dQw4w9WgXcQ");
    assert.deepEqual(
      events.map((e) => (e.kind === "sidecar" ? `sidecar:${e.method}` : `invoke:${e.cmd}`)),
      ["sidecar:stream:resolve", "invoke:music_stream"]
    );
    assert.deepEqual(events[0].params, ["dQw4w9WgXcQ", false, 64]);
    assert.equal(events[1].args.forceRotate, false);

    events.length = 0;
    const u2 = await api.getStreamUrl("dQw4w9WgXcQ", true, "high");
    assert.equal(u2, "http://127.0.0.1:9999/?id=dQw4w9WgXcQ");
    assert.deepEqual(
      events.map((e) => (e.kind === "sidecar" ? `sidecar:${e.method}` : `invoke:${e.cmd}`)),
      ["sidecar:stream:retry", "sidecar:stream:resolve", "invoke:music_stream"]
    );
    assert.deepEqual(events[1].params, ["dQw4w9WgXcQ", true, undefined]);
    assert.equal(events[2].args.forceRotate, false);

    events.length = 0;
    await assert.rejects(() => api.getStreamUrl("FAIL0000000", false), /No playable stream/);
    assert.equal(events.some((e) => e.cmd === "music_stream"), false, "must not call music_stream if resolve fails");
  } finally {
    delete globalThis.__MOCK_TAURI_INVOKE__;
    delete globalThis.__MOCK_IOS_DISPATCH__;
  }
});

test("PlatformRuntimeIos supports flushPendingWrites, AbortSignal, timeoutMs, and FormData", async () => {
  let releaseWrite;
  let writeFinished = false;
  const capturedReqs = [];
  const rt = createIosRuntime({
    invoke: async (cmd, args) => {
      if (cmd === "mobile_store_write_atomic") {
        await new Promise((resolve) => {
          releaseWrite = resolve;
        });
        writeFinished = true;
        return true;
      }
      if (cmd === "mobile_net_fetch") {
        capturedReqs.push(args.req);
        if (args.req.url.endsWith("/slow")) {
          // Never settles until after abort test completes
          return new Promise(() => {});
        }
        return {
          status: 200,
          statusText: "OK",
          headers: { "content-type": "application/json" },
          bodyBase64: Buffer.from('{"ok":true}').toString("base64"),
        };
      }
      return null;
    },
    paths: { userData: "/data", appData: "/data", downloads: "/data/dl", music: "/data/music", appPath: "/app" },
    locale: "en-US",
    countryCode: "US",
    version: "1.5.0",
    isPackaged: true,
    masterKeyHex: "ab".repeat(32),
  });

  // 1. flushPendingWrites waits for slow in-flight mobile_store_write_atomic
  rt.fs.writeFileSync("/data/data/profile.json", JSON.stringify({ mode: "guest" }));
  let flushed = false;
  const flushP = rt.flushPendingWrites().then(() => {
    flushed = true;
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(flushed, false, "flushPendingWrites must wait for in-flight store write");
  releaseWrite();
  await flushP;
  assert.equal(writeFinished, true);
  assert.equal(flushed, true);

  // 2. Pre-aborted signal rejects immediately without calling Rust
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => rt.fetch("https://example.test/never", { signal: preAborted.signal }),
    (err) => err?.name === "AbortError"
  );
  assert.equal(capturedReqs.length, 0);

  // 3. Mid-flight abort rejects immediately without unhandled rejection
  const midCtrl = new AbortController();
  const midPromise = rt.fetch("https://example.test/slow", { signal: midCtrl.signal });
  await new Promise((r) => setTimeout(r, 10));
  midCtrl.abort();
  await assert.rejects(
    () => midPromise,
    (err) => err?.name === "AbortError"
  );

  // 4. Google Drive URL auto-sets timeoutMs: 60000; explicit timeoutMs overrides
  await rt.fetch("https://www.googleapis.com/drive/v3/files");
  assert.equal(capturedReqs[capturedReqs.length - 1].timeoutMs, 60_000);

  await rt.fetch("https://example.test/custom-timeout", { timeoutMs: 4500 });
  assert.equal(capturedReqs[capturedReqs.length - 1].timeoutMs, 4500);

  // 5. FormData body serializes with multipart/form-data boundary Content-Type
  const fd = new FormData();
  fd.append("field", "hello-bytune");
  await rt.fetch("https://example.test/upload", { method: "POST", body: fd });
  const fdReq = capturedReqs[capturedReqs.length - 1];
  assert.match(fdReq.headers["Content-Type"], /^multipart\/form-data;\s*boundary=/i);
  const decoded = Buffer.from(fdReq.bodyBase64, "base64").toString("utf8");
  assert.ok(decoded.includes("hello-bytune"), "FormData body must contain field value");
});

test("auth:signInDrive avoids serializeData deadlock (ok and sync-fail) and reboot binds DriveCloud", async () => {
  const backendBuild = await build({
    entryPoints: [fileURLToPath(new URL("../backend/runtime/ios-backend.ts", import.meta.url))],
    bundle: true,
    platform: "browser",
    format: "esm",
    write: false,
    logLevel: "silent",
    define: {
      "process.env.BYTUNE_SUPABASE_URL": JSON.stringify(""),
      "process.env.BYTUNE_SUPABASE_KEY": JSON.stringify(""),
      "process.env.BYTUNE_GOOGLE_CLIENT_ID": JSON.stringify(""),
      "process.env.BYTUNE_GOOGLE_CLIENT_SECRET": JSON.stringify(""),
      "process.env.BYTUNE_GOOGLE_IOS_CLIENT_ID": JSON.stringify("ios-test-client.apps.googleusercontent.com"),
      "process.env.BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID": JSON.stringify("com.googleusercontent.apps.ios-test-client"),
      __BYTUNE_SUPABASE_URL__: JSON.stringify(""),
      __BYTUNE_SUPABASE_KEY__: JSON.stringify(""),
      __BYTUNE_GOOGLE_IOS_CLIENT_ID__: JSON.stringify("ios-test-client.apps.googleusercontent.com"),
      __BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID__: JSON.stringify("com.googleusercontent.apps.ios-test-client"),
    },
  });
  const modUrl = `data:text/javascript;base64,${Buffer.from(backendBuild.outputFiles[0].text).toString("base64")}`;
  const { createIosBackendHost } = await import(modUrl);

  const makeJwt = (payload) => {
    const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    return `${b64u({ alg: "none", typ: "JWT" })}.${b64u(payload)}.sig`;
  };

  async function runScenario(driveShouldFail) {
    const disk = new Map();
    const events = [];
    const driveUrls = [];
    const host = createIosBackendHost({
      invoke: async (cmd, args) => {
        if (cmd === "mobile_runtime_init") {
          return {
            paths: { userData: "/data", appData: "/data", downloads: "/data/dl", music: "/data/music", appPath: "" },
            locale: "it-IT",
            countryCode: "IT",
            version: "1.5.0",
            isPackaged: true,
            masterKeyHex: "22".repeat(32),
          };
        }
        if (cmd === "mobile_store_snapshot") return Object.fromEntries(disk);
        if (cmd === "mobile_store_write_atomic") {
          disk.set(`${args.name}.json`, args.json);
          return true;
        }
        if (cmd === "mobile_store_delete") {
          disk.delete(`${args.name}.json`);
          return true;
        }
        if (cmd === "plugin:bytune-auth|oauth_authorize") {
          return { code: "auth-code-123", redirect: "com.googleusercontent.apps.ios-test-client:/oauth2redirect" };
        }
        if (cmd === "mobile_net_fetch") {
          const url = args.req.url;
          if (url.startsWith("https://oauth2.googleapis.com/token")) {
            const idToken = makeJwt({
              iss: "https://accounts.google.com",
              aud: "ios-test-client.apps.googleusercontent.com",
              sub: "sub-test-42",
              email: "rocco@example.com",
              name: "Rocco",
              exp: Math.floor(Date.now() / 1000) + 3600,
            });
            return {
              status: 200,
              statusText: "OK",
              headers: { "content-type": "application/json" },
              bodyBase64: Buffer.from(
                JSON.stringify({
                  access_token: "ya29.test",
                  refresh_token: "1//refresh-test",
                  expires_in: 3600,
                  scope: "openid email profile https://www.googleapis.com/auth/drive.appdata",
                  id_token: idToken,
                })
              ).toString("base64"),
            };
          }
          if (url.includes("www.googleapis.com/drive/") || url.includes("www.googleapis.com/upload/drive/")) {
            driveUrls.push(url);
            if (driveShouldFail) {
              return {
                status: 403,
                statusText: "Forbidden",
                headers: { "content-type": "application/json" },
                bodyBase64: Buffer.from(JSON.stringify({ error: { message: "Forbidden" } })).toString("base64"),
              };
            }
            if (args.req.method === "GET" && url.includes("/files?")) {
              return {
                status: 200,
                statusText: "OK",
                headers: { "content-type": "application/json" },
                bodyBase64: Buffer.from(JSON.stringify({ files: [] })).toString("base64"),
              };
            }
            return {
              status: 200,
              statusText: "OK",
              headers: { "content-type": "application/json" },
              bodyBase64: Buffer.from(
                JSON.stringify({
                  id: "head-1",
                  name: "head.json",
                  version: "1",
                  createdTime: new Date().toISOString(),
                  modifiedTime: new Date().toISOString(),
                  appProperties: {},
                })
              ).toString("base64"),
            };
          }
          return { status: 404, statusText: "Not Found", headers: {}, bodyBase64: "" };
        }
        return null;
      },
      emitEvent: (ev, payload) => events.push({ ev, payload }),
      target: "ios",
    });

    const origFetch = globalThis.fetch;
    try {
      const session = await Promise.race([
        host.dispatch("auth:signInDrive", []),
        new Promise((_, reject) => setTimeout(() => reject(new Error("auth:signInDrive deadlocked")), 5000)),
      ]);
      assert.equal(session.mode, "account");
      assert.equal(session.kind, "drive");
      assert.equal(session.googleSignInNeeded, false);
      assert.ok(events.some((e) => e.ev === "host:reloadMain"), "host:reloadMain must fire after sign-in");
      assert.ok(disk.has("google-auth.json"), "google-auth.json must be flushed before reload");
      assert.ok(disk.has("profile.json"), "profile.json must be flushed before reload");
      await host.dispatch("auth:signOut", []);
      return { disk, driveUrls };
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // Case A: initial Drive sync succeeds
  await runScenario(false);
  // Case B: initial Drive sync fails with 403 — must STILL finish & emit host:reloadMain
  await runScenario(true);

  // Case C: simulated reboot with saved Drive session binds DriveCloud (state !== "error")
  const savedDisk = new Map();
  const makeHost = () =>
    createIosBackendHost({
      invoke: async (cmd, args) => {
        if (cmd === "mobile_runtime_init") {
          return {
            paths: { userData: "/data", appData: "/data", downloads: "/data/dl", music: "/data/music", appPath: "" },
            locale: "it-IT",
            countryCode: "IT",
            version: "1.5.0",
            isPackaged: true,
            masterKeyHex: "33".repeat(32),
          };
        }
        if (cmd === "mobile_store_snapshot") return Object.fromEntries(savedDisk);
        if (cmd === "mobile_store_write_atomic") {
          savedDisk.set(`${args.name}.json`, args.json);
          return true;
        }
        if (cmd === "mobile_store_delete") {
          savedDisk.delete(`${args.name}.json`);
          return true;
        }
        if (cmd === "plugin:bytune-auth|oauth_authorize") {
          return { code: "auth-code-reboot", redirect: "com.googleusercontent.apps.ios-test-client:/oauth2redirect" };
        }
        if (cmd === "mobile_net_fetch") {
          const url = args.req.url;
          if (url.startsWith("https://oauth2.googleapis.com/token")) {
            const idToken = makeJwt({
              iss: "https://accounts.google.com",
              aud: "ios-test-client.apps.googleusercontent.com",
              sub: "sub-reboot-1",
              email: "rocco@example.com",
              name: "Rocco",
              exp: Math.floor(Date.now() / 1000) + 3600,
            });
            return {
              status: 200,
              statusText: "OK",
              headers: { "content-type": "application/json" },
              bodyBase64: Buffer.from(
                JSON.stringify({
                  access_token: "ya29.reboot",
                  refresh_token: "1//refresh-reboot",
                  expires_in: 3600,
                  scope: "openid email profile https://www.googleapis.com/auth/drive.appdata",
                  id_token: idToken,
                })
              ).toString("base64"),
            };
          }
          if (url.includes("www.googleapis.com/drive/")) {
            return {
              status: 200,
              statusText: "OK",
              headers: { "content-type": "application/json" },
              bodyBase64: Buffer.from(JSON.stringify({ files: [] })).toString("base64"),
            };
          }
          return { status: 404, statusText: "Not Found", headers: {}, bodyBase64: "" };
        }
        return null;
      },
      emitEvent: () => {},
      target: "ios",
    });

  const origFetch = globalThis.fetch;
  try {
    const first = makeHost();
    await first.dispatch("auth:signInDrive", []);
    const second = makeHost();
    const sess = await second.dispatch("auth:getSession", []);
    assert.equal(sess.kind, "drive");
    assert.equal(sess.googleSignInNeeded, false);
    const status = await second.dispatch("sync:status", []);
    assert.notEqual(status.state, "error", `expected DriveCloud bound on reboot, got error: ${status.lastError}`);
    await second.dispatch("sync:now", []);
    await second.dispatch("auth:signOut", []);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Rooms Google sign-in persists rooms-auth, upserts display_names, cleans up on signOut/resetData, logs safe Supabase errors, and retries once on expired id_token", async () => {
  const SUPABASE_URL = "https://mock-proj.supabase.co";
  const SUPABASE_KEY = "sb_publishable_mock_key";
  const IOS_CLIENT = "ios-rooms-client.apps.googleusercontent.com";
  const IOS_REVERSED = "com.googleusercontent.apps.ios-rooms-client";

  // Verify CSP allows Supabase Realtime WebSockets (wss:)
  const html = readFileSync(fileURLToPath(new URL("../index.html", import.meta.url)), "utf8");
  const connectSrc = /connect-src\s+([^;"]+)/.exec(html)?.[1] ?? "";
  assert.ok(/\bwss:/.test(connectSrc), `index.html connect-src must include wss:, got: ${connectSrc}`);

  const backendBuild = await build({
    entryPoints: [fileURLToPath(new URL("../backend/runtime/ios-backend.ts", import.meta.url))],
    bundle: true,
    platform: "browser",
    format: "esm",
    write: false,
    logLevel: "silent",
    define: {
      "process.env.BYTUNE_SUPABASE_URL": JSON.stringify(SUPABASE_URL),
      "process.env.BYTUNE_SUPABASE_KEY": JSON.stringify(SUPABASE_KEY),
      "process.env.BYTUNE_GOOGLE_CLIENT_ID": JSON.stringify(""),
      "process.env.BYTUNE_GOOGLE_CLIENT_SECRET": JSON.stringify(""),
      "process.env.BYTUNE_GOOGLE_IOS_CLIENT_ID": JSON.stringify(IOS_CLIENT),
      "process.env.BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID": JSON.stringify(IOS_REVERSED),
      __BYTUNE_SUPABASE_URL__: JSON.stringify(SUPABASE_URL),
      __BYTUNE_SUPABASE_KEY__: JSON.stringify(SUPABASE_KEY),
      __BYTUNE_GOOGLE_IOS_CLIENT_ID__: JSON.stringify(IOS_CLIENT),
      __BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID__: JSON.stringify(IOS_REVERSED),
    },
  });
  const modUrl = `data:text/javascript;base64,${Buffer.from(backendBuild.outputFiles[0].text).toString("base64")}`;
  const { createIosBackendHost } = await import(modUrl);

  const makeJwt = (payload) => {
    const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    return `${b64u({ alg: "none", typ: "JWT" })}.${b64u(payload)}.sig`;
  };
  const makeSessionJson = (userId = "11111111-1111-4111-8111-111111111111") => {
    const accessToken = makeJwt({ sub: userId, role: "authenticated", exp: Math.floor(Date.now() / 1000) + 3600 });
    return {
      access_token: accessToken,
      refresh_token: "sb-refresh-token",
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      token_type: "bearer",
      user: { id: userId, aud: "authenticated", role: "authenticated", email: "rocco@example.com" },
    };
  };

  async function createHarness(mode) {
    const disk = new Map();
    const idTokenCalls = [];
    const displayNameCalls = [];
    let googleTokenCount = 0;
    const latestTokens = [];
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));

    const host = createIosBackendHost({
      invoke: async (cmd, args) => {
        if (cmd === "mobile_runtime_init") {
          return {
            paths: { userData: "/data", appData: "/data", downloads: "/data/dl", music: "/data/music", appPath: "" },
            locale: "it-IT",
            countryCode: "IT",
            version: "1.5.0",
            isPackaged: true,
            masterKeyHex: "44".repeat(32),
          };
        }
        if (cmd === "mobile_store_snapshot") return Object.fromEntries(disk);
        if (cmd === "mobile_store_write_atomic") {
          disk.set(`${args.name}.json`, args.json);
          return true;
        }
        if (cmd === "mobile_store_delete") {
          disk.delete(`${args.name}.json`);
          return true;
        }
        if (cmd === "mobile_store_reset") {
          disk.clear();
          return true;
        }
        if (cmd === "plugin:bytune-auth|oauth_authorize") {
          return { code: "auth-code-rooms", redirect: `${IOS_REVERSED}:/oauth2redirect` };
        }
        if (cmd === "mobile_net_fetch") {
          const { url, method, bodyBase64 } = args.req;
          const bodyStr = bodyBase64 ? Buffer.from(bodyBase64, "base64").toString("utf8") : "";
          if (url.startsWith("https://oauth2.googleapis.com/token")) {
            googleTokenCount++;
            const idToken = makeJwt({
              iss: "https://accounts.google.com",
              aud: IOS_CLIENT,
              sub: "sub-rooms-1",
              email: "rocco@example.com",
              name: "Rocco",
              jti: `tok-${googleTokenCount}`,
              exp: Math.floor(Date.now() / 1000) + 3600,
            });
            latestTokens.push(idToken);
            return {
              status: 200,
              statusText: "OK",
              headers: { "content-type": "application/json" },
              bodyBase64: Buffer.from(
                JSON.stringify({
                  access_token: `ya29.rooms-${googleTokenCount}`,
                  refresh_token: "1//refresh-rooms",
                  expires_in: 3600,
                  scope: "openid email profile https://www.googleapis.com/auth/drive.appdata",
                  id_token: idToken,
                })
              ).toString("base64"),
            };
          }
          if (url.includes("www.googleapis.com/drive/")) {
            return {
              status: 200,
              statusText: "OK",
              headers: { "content-type": "application/json" },
              bodyBase64: Buffer.from(JSON.stringify({ files: [] })).toString("base64"),
            };
          }
          if (url.startsWith(`${SUPABASE_URL}/auth/v1/token?grant_type=id_token`)) {
            const parsed = JSON.parse(bodyStr);
            idTokenCalls.push(parsed);
            if (mode === "bad-audience") {
              return {
                status: 400,
                statusText: "Bad Request",
                headers: { "content-type": "application/json" },
                bodyBase64: Buffer.from(
                  JSON.stringify({
                    error_code: "bad_jwt",
                    msg: `Unacceptable audience in id_token: ${parsed.id_token}`,
                  })
                ).toString("base64"),
              };
            }
            if (mode === "expired-once" && idTokenCalls.length === 1) {
              return {
                status: 401,
                statusText: "Unauthorized",
                headers: { "content-type": "application/json" },
                bodyBase64: Buffer.from(JSON.stringify({ error_code: "bad_jwt", msg: "Token is expired" })).toString("base64"),
              };
            }
            return {
              status: 200,
              statusText: "OK",
              headers: { "content-type": "application/json" },
              bodyBase64: Buffer.from(JSON.stringify(makeSessionJson())).toString("base64"),
            };
          }
          if (url.startsWith(`${SUPABASE_URL}/auth/v1/logout`)) {
            return { status: 204, statusText: "No Content", headers: {}, bodyBase64: "" };
          }
          if (url.startsWith(`${SUPABASE_URL}/rest/v1/display_names`)) {
            displayNameCalls.push({ method, body: bodyStr ? JSON.parse(bodyStr) : null });
            return { status: 201, statusText: "Created", headers: {}, bodyBase64: "" };
          }
          if (url.startsWith(`${SUPABASE_URL}/rest/v1/rpc/room_create`)) {
            return {
              status: 200,
              statusText: "OK",
              headers: { "content-type": "application/json" },
              bodyBase64: Buffer.from(JSON.stringify({ message: "stop after auth" })).toString("base64"),
            };
          }
          return { status: 404, statusText: "Not Found", headers: {}, bodyBase64: "" };
        }
        return null;
      },
      emitEvent: () => {},
      target: "ios",
    });

    return {
      host,
      disk,
      idTokenCalls,
      displayNameCalls,
      warnings,
      latestTokens,
      restoreWarn: () => {
        console.warn = origWarn;
      },
    };
  }

  const origFetch = globalThis.fetch;
  try {
    // Case 1: Successful sign-in persists rooms-auth.json, upserts display_names, and clears on signOut + resetData
    {
      const h = await createHarness("ok");
      try {
        await h.host.dispatch("auth:signInDrive", []);
        await h.host.dispatch("room:create", []).catch(() => undefined);
        assert.equal(h.idTokenCalls.length, 1);
        assert.equal(h.idTokenCalls[0].provider, "google");
        assert.ok(h.idTokenCalls[0].id_token);
        assert.ok(h.disk.has("rooms-auth.json"), "rooms-auth.json must be flushed to disk");
        assert.equal(h.displayNameCalls.length, 1, "display_names upsert must run when binding Rooms account");

        await h.host.dispatch("auth:signOut", []);
        assert.equal(JSON.parse(h.disk.get("rooms-auth.json") ?? "null"), null, "auth:signOut must clear rooms-auth.json");

        await h.host.dispatch("auth:signInDrive", []);
        await h.host.dispatch("room:create", []).catch(() => undefined);
        assert.ok(JSON.parse(h.disk.get("rooms-auth.json") ?? "null")?.sealed);
        await h.host.dispatch("app:resetData", []);
        assert.equal(JSON.parse(h.disk.get("rooms-auth.json") ?? "null"), null, "app:resetData must clear rooms-auth.json");
      } finally {
        h.restoreWarn();
      }
    }

    // Case 2: HTTP 400 bad audience logs safe status + message WITHOUT leaking raw JWT
    {
      const h = await createHarness("bad-audience");
      try {
        await h.host.dispatch("auth:signInDrive", []);
        await assert.rejects(
          () => h.host.dispatch("room:create", []),
          /Rooms aren't set up for this app's Google sign-in on ByTune's server yet\./
        );
        const signInWarn = h.warnings.find((w) => w.includes("[bytune] rooms sign-in failed:"));
        assert.ok(signInWarn, `expected safe rooms sign-in warning, got: ${JSON.stringify(h.warnings)}`);
        assert.match(signInWarn, /status=400/);
        assert.match(signInWarn, /Unacceptable audience/);
        assert.ok(!signInWarn.includes(h.latestTokens[0]), "warning must NEVER leak the raw Google id_token");
        assert.match(signInWarn, /\[JWT_REDACTED\]/);
      } finally {
        h.restoreWarn();
      }
    }

    // Case 3: HTTP 401 expired id_token refreshes Google token once and succeeds
    {
      const h = await createHarness("expired-once");
      try {
        await h.host.dispatch("auth:signInDrive", []);
        await h.host.dispatch("room:create", []).catch(() => undefined);
        assert.equal(h.idTokenCalls.length, 2, "must retry signInWithIdToken once on expired id_token");
        assert.notEqual(h.idTokenCalls[0].id_token, h.idTokenCalls[1].id_token, "retry must use a freshly refreshed id_token");
        assert.ok(h.disk.has("rooms-auth.json"), "retried Rooms sign-in must persist rooms-auth.json");
      } finally {
        h.restoreWarn();
      }
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});
