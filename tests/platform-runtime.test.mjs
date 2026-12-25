import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { createNodeRuntime } from "../.test-build/node-runtime.mjs";
import { resolvePlatformInfo } from "../.test-build/platform.mjs";

describe("Node PlatformRuntime", () => {
  it("handles sync and async filesystem operations", async () => {
    const rt = createNodeRuntime();
    const dir = path.join(os.tmpdir(), `bytune-rt-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const fileA = path.join(dir, "a.json");
    const fileB = path.join(dir, "b.json");
    try {
      await rt.fs.mkdir(dir, true);
      await rt.fs.writeFile(fileA, '{"ok":true}');
      assert.equal(rt.fs.existsSync(fileA), true);
      assert.equal(await rt.fs.readText(fileA), '{"ok":true}');
      assert.equal(rt.fs.readTextSync(fileA), '{"ok":true}');

      const st = await rt.fs.stat(fileA);
      assert.equal(st.isFile, true);
      assert.equal(st.isDirectory, false);
      assert.ok(st.size > 0);

      await rt.fs.rename(fileA, fileB);
      assert.equal(rt.fs.existsSync(fileA), false);
      assert.equal(rt.fs.existsSync(fileB), true);
      assert.deepEqual(rt.fs.readdirSync(dir), ["b.json"]);

      await rt.fs.unlink(fileB);
      assert.equal(rt.fs.existsSync(fileB), false);
    } finally {
      await rt.fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("provides crypto primitives and AES-256-GCM seal/open with tamper rejection", () => {
    const rt = createNodeRuntime();
    const key = rt.crypto.randomBytes(32);
    assert.equal(key.length, 32);

    const sha1 = rt.crypto.sha1Hex("bytune");
    assert.equal(sha1.length, 40);
    assert.match(sha1, /^[0-9a-f]{40}$/);

    const pkce = rt.crypto.sha256Base64Url("verifier-test");
    assert.match(pkce, /^[A-Za-z0-9_-]+$/);

    const mac256 = rt.crypto.hmacSha256("secret", "payload");
    assert.equal(mac256.length, 32);
    const mac1 = rt.crypto.hmacSha1("secret", "payload");
    assert.equal(mac1.length, 20);

    const uuid = rt.crypto.randomUUID();
    assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

    const sealed = rt.crypto.aesGcmSeal(key, "sensitive-token-value");
    assert.equal(sealed[0], 1);
    assert.equal(rt.crypto.aesGcmOpen(key, sealed), "sensitive-token-value");

    // Tamper with ciphertext byte -> must throw
    const tampered = new Uint8Array(sealed);
    tampered[tampered.length - 1] ^= 0xff;
    assert.throws(() => rt.crypto.aesGcmOpen(key, tampered));

    // Wrong version byte -> must throw
    const badVer = new Uint8Array(sealed);
    badVer[0] = 2;
    assert.throws(() => rt.crypto.aesGcmOpen(key, badVer));

    // Invalid key length -> must throw
    assert.throws(() => rt.crypto.aesGcmSeal(new Uint8Array(16), "x"));
  });

  it("supports sync and async gzip/gunzip roundtrip with maxOutputLength guard", async () => {
    const rt = createNodeRuntime();
    const input = new TextEncoder().encode("ByTune cross-platform runtime test payload ".repeat(20));

    const gzSync = rt.compression.gzipSync(input);
    const outSync = rt.compression.gunzipSync(gzSync);
    assert.deepEqual(Buffer.from(outSync), Buffer.from(input));

    const gz = await rt.compression.gzip(input);
    const out = await rt.compression.gunzip(gz);
    assert.deepEqual(Buffer.from(out), Buffer.from(input));

    assert.throws(() => rt.compression.gunzipSync(gzSync, 32));
  });
});

describe("resolvePlatformInfo", () => {
  it("defaults to Windows desktop when no signal is provided", () => {
    const info = resolvePlatformInfo({});
    assert.equal(info.platform, "win32");
    assert.equal(info.isWindows, true);
    assert.equal(info.isMobile, false);
    assert.equal(info.isDesktop, true);
    assert.equal(info.capabilities.supportsWindowControls, true);
    assert.equal(info.capabilities.supportsDiscordRpc, true);
    assert.equal(info.capabilities.usesNativeRoutePicker, false);
  });

  it("detects iOS iPhone via query override or UA", () => {
    const qInfo = resolvePlatformInfo({ runtimePlatform: "win32", queryPlatform: "ios" });
    assert.equal(qInfo.platform, "ios");
    assert.equal(qInfo.isIOS, true);
    assert.equal(qInfo.isIPad, false);
    assert.equal(qInfo.isMobile, true);
    assert.equal(qInfo.isDesktop, false);
    assert.equal(qInfo.isTouch, true);
    assert.equal(qInfo.capabilities.supportsWindowControls, false);
    assert.equal(qInfo.capabilities.supportsPipWindow, false);
    assert.equal(qInfo.capabilities.supportsDiscordRpc, false);
    assert.equal(qInfo.capabilities.usesNativeRoutePicker, true);

    const uaInfo = resolvePlatformInfo({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
      maxTouchPoints: 5,
    });
    assert.equal(uaInfo.platform, "ios");
    assert.equal(uaInfo.isIOS, true);
  });

  it("detects Android from the native side or the UA, never as Linux or Windows", () => {
    const ua = "Mozilla/5.0 (Linux; Android 16; Pixel 9; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0 Mobile Safari/537.36";
    for (const info of [resolvePlatformInfo({ runtimePlatform: "android" }), resolvePlatformInfo({ userAgent: ua, maxTouchPoints: 5 })]) {
      assert.equal(info.platform, "android");
      assert.equal(info.isAndroid, true);
      assert.equal(info.isMobile, true);
      assert.equal(info.isDesktop, false);
      assert.equal(info.isLinux, false);
      assert.equal(info.isTouch, true);
      assert.equal(info.capabilities.supportsWindowControls, false);
      assert.equal(info.capabilities.supportsDiscordRpc, false);
      assert.equal(info.capabilities.usesNativeRoutePicker, true);
    }
  });

  it("tells an iPad from an iPhone when the native side says ios for both", () => {
    const ipad = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";
    assert.equal(resolvePlatformInfo({ runtimePlatform: "ios", userAgent: ipad, maxTouchPoints: 5 }).platform, "ipados");
    assert.equal(resolvePlatformInfo({ runtimePlatform: "ios", userAgent: iphone, maxTouchPoints: 5 }).platform, "ios");
  });

  it("detects iPadOS including Safari desktop-mode Macintosh UA", () => {
    const direct = resolvePlatformInfo({ queryPlatform: "ipados" });
    assert.equal(direct.platform, "ipados");
    assert.equal(direct.isIPad, true);
    assert.equal(direct.isMobile, true);
    assert.equal(direct.capabilities.supportsWindowControls, false);
    assert.equal(direct.capabilities.supportsDiscordRpc, false);
    assert.equal(direct.capabilities.usesNativeRoutePicker, true);

    const ipadDesktopUa = resolvePlatformInfo({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
      maxTouchPoints: 5,
    });
    assert.equal(ipadDesktopUa.platform, "ipados");
    assert.equal(ipadDesktopUa.isIPad, true);

    const macDesktopUa = resolvePlatformInfo({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15",
      maxTouchPoints: 0,
    });
    assert.equal(macDesktopUa.platform, "darwin");
    assert.equal(macDesktopUa.isMac, true);
    assert.equal(macDesktopUa.isDesktop, true);
  });
});
