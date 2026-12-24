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
import { fileURLToPath } from "node:url";
import {
  configureIosProject,
  patchInfoPlistXml,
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
  assert.match(yml, /ByTune-iOS-unsigned\.ipa/);
  assert.match(yml, /scripts\/configure-ios-plist\.mjs/);
  assert.match(yml, /aarch64-apple-ios/);
  assert.match(yml, /APPLE_CERTIFICATE_BASE64/);
  assert.match(yml, /APPLE_PROVISIONING_PROFILE_BASE64/);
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
