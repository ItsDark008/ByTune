/**
 * Unit tests for Milestone 5 iOS/iPadOS packaging artifacts:
 *   - `scripts/configure-ios-plist.mjs` (idempotency, iPad Split View, audio
 *     background mode, ATS local networking, Google OAuth scheme gating,
 *     dark `#0a0a0a` LaunchScreen.storyboard).
 *   - `.github/workflows/ios-build.yml` (pinned `macos-15`/`macos-14`, no
 *     `macos-latest`, `workflow_dispatch` inputs, unsigned `.ipa` packaging).
 *   - `src-tauri/tauri.ios.conf.json` (no Windows sidecar/exe leakage).
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  configureIosProject,
  flattenPngAlpha,
  hasPngAlpha,
  patchInfoPlistXml,
  patchProjectYml,
  sanitizeGoogleReversedScheme,
} from "../scripts/configure-ios-plist.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SAMPLE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleDisplayName</key>
\t<string>ByTune</string>
\t<key>CFBundleIdentifier</key>
\t<string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
\t<key>UIRequiresFullScreen</key>
\t<true/>
\t<key>CFBundleURLTypes</key>
\t<array>
\t\t<dict>
\t\t\t<key>CFBundleURLSchemes</key>
\t\t\t<array>
\t\t\t\t<string>old-placeholder</string>
\t\t\t</array>
\t\t</dict>
\t</array>
</dict>
</plist>
`;

test("sanitizeGoogleReversedScheme rejects empty values, whitespace, and Xcode placeholders", () => {
  assert.equal(sanitizeGoogleReversedScheme(undefined), null);
  assert.equal(sanitizeGoogleReversedScheme(""), null);
  assert.equal(sanitizeGoogleReversedScheme("   "), null);
  assert.equal(sanitizeGoogleReversedScheme("$(BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID)"), null);
  assert.equal(sanitizeGoogleReversedScheme("${BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID}"), null);
  assert.equal(sanitizeGoogleReversedScheme("invalid scheme"), null);
  assert.equal(
    sanitizeGoogleReversedScheme("  com.googleusercontent.apps.123456-abc  "),
    "com.googleusercontent.apps.123456-abc"
  );
});

test("patchInfoPlistXml applies required iOS/iPadOS keys and omits Google scheme when unset or placeholder", () => {
  const withoutGoogle = patchInfoPlistXml(SAMPLE_PLIST, { googleReversedClientId: "" });
  assert.match(withoutGoogle, /<key>UIBackgroundModes<\/key>\s*<array>\s*<string>audio<\/string>\s*<\/array>/);
  assert.match(withoutGoogle, /<key>UIRequiresFullScreen<\/key>\s*<false\/>/);
  assert.match(withoutGoogle, /<key>UISupportedInterfaceOrientations~ipad<\/key>/);
  assert.match(withoutGoogle, /<string>UIInterfaceOrientationPortraitUpsideDown<\/string>/);
  assert.match(withoutGoogle, /<key>UIUserInterfaceStyle<\/key>\s*<string>Dark<\/string>/);
  assert.match(withoutGoogle, /<key>UILaunchStoryboardName<\/key>\s*<string>LaunchScreen<\/string>/);
  assert.match(withoutGoogle, /<key>CFBundleIconName<\/key>\s*<string>AppIcon<\/string>/);
  assert.match(withoutGoogle, /<key>UIFileSharingEnabled<\/key>\s*<true\/>/);
  assert.match(withoutGoogle, /<key>LSSupportsOpeningDocumentsInPlace<\/key>\s*<true\/>/);
  assert.match(withoutGoogle, /<key>NSAllowsLocalNetworking<\/key>\s*<true\/>/);
  assert.match(withoutGoogle, /<key>NSLocalNetworkUsageDescription<\/key>/);
  assert.match(withoutGoogle, /<key>NSPhotoLibraryAddUsageDescription<\/key>/);
  assert.match(withoutGoogle, /<key>CFBundleDocumentTypes<\/key>/);
  assert.match(withoutGoogle, /<string>bytune<\/string>/);
  assert.ok(!withoutGoogle.includes("com.bytune.music.google-oauth"));
  assert.ok(!withoutGoogle.includes("<string></string>"));
  assert.ok(!withoutGoogle.includes("old-placeholder"));

  const withPlaceholder = patchInfoPlistXml(SAMPLE_PLIST, {
    googleReversedClientId: "$(BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID)",
  });
  assert.ok(!withPlaceholder.includes("com.bytune.music.google-oauth"));
  assert.ok(!withPlaceholder.includes("$(BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID)"));
});

test("patchInfoPlistXml adds Google reversed Client ID when provided and is strictly idempotent", () => {
  const scheme = "com.googleusercontent.apps.987654321-xyz";
  const once = patchInfoPlistXml(SAMPLE_PLIST, { googleReversedClientId: scheme });
  const twice = patchInfoPlistXml(once, { googleReversedClientId: scheme });

  assert.equal(twice, once, "running patchInfoPlistXml twice must produce identical XML");
  assert.equal((twice.match(/<key>UIBackgroundModes<\/key>/g) ?? []).length, 1);
  assert.equal((twice.match(/<key>CFBundleURLTypes<\/key>/g) ?? []).length, 1);
  assert.equal((twice.match(/<key>CFBundleDocumentTypes<\/key>/g) ?? []).length, 1);
  assert.equal((twice.match(/<key>UIRequiresFullScreen<\/key>/g) ?? []).length, 1);
  assert.ok(twice.includes(`<string>${scheme}</string>`));
  assert.ok(twice.includes("com.bytune.music.google-oauth"));
});

test("configureIosProject patches Info.plist and writes dark #0a0a0a LaunchScreen.storyboard", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bytune-ios-plist-"));
  try {
    const appDir = path.join(tmpDir, "ByTune_iOS");
    fs.mkdirSync(appDir, { recursive: true });
    const plistPath = path.join(appDir, "Info.plist");
    fs.writeFileSync(plistPath, SAMPLE_PLIST, "utf8");

    const res = configureIosProject({
      appleDir: tmpDir,
      googleReversedClientId: "com.googleusercontent.apps.demo",
    });
    assert.equal(res.plistPath, plistPath);
    assert.equal(res.googleSchemeConfigured, true);

    const storyboard = fs.readFileSync(res.storyboardPath, "utf8");
    assert.ok(storyboard.includes('red="0.039215686274509803"'), "LaunchScreen background should be #0a0a0a");
    assert.ok(storyboard.includes('text="ByTune"'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ios-build.yml workflow satisfies pinned runner, caching, and unsigned IPA requirements", () => {
  const yml = fs.readFileSync(path.join(root, ".github/workflows/ios-build.yml"), "utf8");
  assert.ok(!yml.includes("macos-latest"), "must NOT use macos-latest");
  assert.ok(!yml.includes("\t"), "YAML must not contain literal tab characters");
  assert.match(yml, /default:\s*"macos-15"/);
  assert.match(yml, /-\s*"macos-15"/);
  assert.match(yml, /-\s*"macos-26"/);
  assert.match(yml, /-\s*"xcode-27"/);
  assert.match(yml, /-\s*"macos-26-intel"/);
  assert.match(yml, /-\s*"macos-15-intel"/);
  assert.ok(!yml.includes("macos-14"), "should no longer list deprecated macos-14");
  assert.match(yml, /-\s*"unsigned"/);
  assert.match(yml, /-\s*"signed"/);
  assert.match(yml, /-\s*"testflight"/);
  assert.match(yml, /timeout-minutes:\s*45/);
  assert.match(yml, /tauri ios build --ci --no-sign --target aarch64/);
  assert.match(yml, /npx tauri icon src-tauri\/icons\/icon\.png --ios-color "#10101a"/);
  assert.match(yml, /Bundle icon check:/);
  assert.match(yml, /Bundle Info\.plist icon keys present:/);
  assert.match(yml, /hasGoogleIosClientId:/);
  assert.match(yml, /ByTune-iOS-unsigned\.ipa/);
  assert.match(yml, /scripts\/configure-ios-plist\.mjs/);
  assert.match(yml, /aarch64-apple-ios/);
  assert.match(yml, /APPLE_CERTIFICATE_BASE64/);
  assert.match(yml, /APPLE_PROVISIONING_PROFILE_BASE64/);
});

test("configureIosProject flattens RGBA AppIcons, writes aligned Contents.json, and patches project.yml", () => {
  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let j = 0; j < 8; j++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const t = Buffer.from(type, "ascii");
    const l = Buffer.alloc(4);
    l.writeUInt32BE(data.length, 0);
    const cr = Buffer.alloc(4);
    cr.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([l, t, data, cr]);
  }
  function makeRgbaPng(w, h) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 6; // RGBA
    const raw = Buffer.alloc(h * (1 + w * 4));
    for (let y = 0; y < h; y++) {
      const off = y * (1 + w * 4);
      raw[off] = 0;
      for (let x = 0; x < w; x++) {
        const p = off + 1 + x * 4;
        // Transparent corner at (0,0), opaque white at (1,1)
        if (x === 0 && y === 0) {
          raw[p] = 0; raw[p + 1] = 0; raw[p + 2] = 0; raw[p + 3] = 0;
        } else {
          raw[p] = 255; raw[p + 1] = 255; raw[p + 2] = 255; raw[p + 3] = 255;
        }
      }
    }
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", zlib.deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]);
  }

  const rgba = makeRgbaPng(2, 2);
  assert.equal(hasPngAlpha(rgba), true);
  const flat = flattenPngAlpha(rgba, [0x10, 0x10, 0x1a]);
  assert.equal(flat.flattened, true);
  assert.equal(flat.buffer[25], 2, "output colorType must be opaque RGB (2)");
  assert.equal(hasPngAlpha(flat.buffer), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bytune-ios-icon-"));
  try {
    const appDir = path.join(tmpDir, "ByTune_iOS");
    const iconDir = path.join(tmpDir, "Assets.xcassets", "AppIcon.appiconset");
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(iconDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, "Info.plist"), SAMPLE_PLIST, "utf8");
    fs.writeFileSync(path.join(iconDir, "AppIcon-512@2x.png"), rgba);
    fs.writeFileSync(path.join(iconDir, "AppIcon-60x60@3x.png"), rgba);
    fs.writeFileSync(
      path.join(tmpDir, "project.yml"),
      "targets:\n  ByTune_iOS:\n    sources:\n      - Sources\n    settings:\n      base:\n        PRODUCT_NAME: ByTune\n",
      "utf8"
    );

    const res = configureIosProject({ appleDir: tmpDir });
    assert.equal(res.iconCatalogConfigured, true);
    assert.equal(res.flattenedIcons, 2);
    assert.equal(res.iconImageCount, 2);
    assert.equal(res.projectYmlUpdated, true);

    const contents = JSON.parse(fs.readFileSync(path.join(iconDir, "Contents.json"), "utf8"));
    assert.equal(contents.images.length, 2);
    assert.ok(contents.images.some((i) => i.filename === "AppIcon-512@2x.png" && i.size === "1024x1024"));
    assert.ok(contents.images.some((i) => i.filename === "AppIcon-60x60@3x.png" && i.idiom === "iphone"));
    assert.equal(hasPngAlpha(fs.readFileSync(path.join(iconDir, "AppIcon-512@2x.png"))), false);

    const yml = fs.readFileSync(path.join(tmpDir, "project.yml"), "utf8");
    assert.ok(yml.includes("ASSETCATALOG_COMPILER_APPICON_NAME: AppIcon"));
    assert.ok(yml.includes("Assets.xcassets"));
    assert.equal(patchProjectYml(yml), yml, "patchProjectYml must be idempotent");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("tauri.ios.conf.json overrides Windows sidecar/resources and targets iOS 16.0+", () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(root, "src-tauri/tauri.ios.conf.json"), "utf8"));
  assert.deepEqual(cfg.bundle.externalBin, []);
  assert.deepEqual(cfg.bundle.resources, {});
  assert.equal(cfg.bundle.createUpdaterArtifacts, false);
  assert.equal(cfg.bundle.iOS.minimumSystemVersion, "16.0");
  assert.ok(cfg.bundle.iOS.frameworks.includes("AVFoundation"));
  assert.ok(cfg.bundle.iOS.frameworks.includes("AudioToolbox"));
  assert.ok(!cfg.bundle.iOS.frameworks.includes("Security"), "Security is added automatically by Tauri v2");
  assert.ok(!cfg.bundle.iOS.frameworks.includes("WebKit"), "WebKit is added automatically by Tauri v2");
});
