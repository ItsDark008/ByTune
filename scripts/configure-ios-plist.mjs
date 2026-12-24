#!/usr/bin/env node
/**
 * Idempotent iOS / iPadOS `Info.plist` & dark `LaunchScreen.storyboard`
 * configurator for ByTune's generated Tauri v2 Xcode project (`src-tauri/gen/apple`).
 *
 * Zero external dependencies so it runs identically on macOS CI and Windows tests.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_APPLE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src-tauri/gen/apple"
);

const AUDIO_UTIS = [
  "public.audio",
  "public.mp3",
  "public.mpeg-4-audio",
  "com.apple.coreaudio-format",
  "org.xiph.flac",
  "com.microsoft.waveform-audio",
  "org.xiph.ogg-vorbis",
  "org.xiph.opus",
];

/**
 * Validates and normalizes `BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID`.
 * Rejects empty values, whitespace, and raw Xcode placeholders (`$(...)`).
 */
export function sanitizeGoogleReversedScheme(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("$(") || trimmed.includes("${") || trimmed.includes("<") || /\s/.test(trimmed)) {
    return null;
  }
  if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(trimmed)) return null;
  return trimmed;
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildUrlTypesXml(googleScheme) {
  const entries = [
    `\t\t<dict>`,
    `\t\t\t<key>CFBundleTypeRole</key>`,
    `\t\t\t<string>Editor</string>`,
    `\t\t\t<key>CFBundleURLName</key>`,
    `\t\t\t<string>com.bytune.music.deeplink</string>`,
    `\t\t\t<key>CFBundleURLSchemes</key>`,
    `\t\t\t<array>`,
    `\t\t\t\t<string>bytune</string>`,
    `\t\t\t</array>`,
    `\t\t</dict>`,
  ];
  if (googleScheme) {
    entries.push(
      `\t\t<dict>`,
      `\t\t\t<key>CFBundleTypeRole</key>`,
      `\t\t\t<string>Editor</string>`,
      `\t\t\t<key>CFBundleURLName</key>`,
      `\t\t\t<string>com.bytune.music.google-oauth</string>`,
      `\t\t\t<key>CFBundleURLSchemes</key>`,
      `\t\t\t<array>`,
      `\t\t\t\t<string>${xmlEscape(googleScheme)}</string>`,
      `\t\t\t</array>`,
      `\t\t</dict>`
    );
  }
  return `<array>\n${entries.join("\n")}\n\t</array>`;
}

function buildDocumentTypesXml() {
  const types = AUDIO_UTIS.map((uti) => `\t\t\t\t<string>${xmlEscape(uti)}</string>`).join("\n");
  return `<array>
\t\t<dict>
\t\t\t<key>CFBundleTypeName</key>
\t\t\t<string>Audio File</string>
\t\t\t<key>CFBundleTypeRole</key>
\t\t\t<string>Viewer</string>
\t\t\t<key>LSHandlerRank</key>
\t\t\t<string>Alternate</string>
\t\t\t<key>LSItemContentTypes</key>
\t\t\t<array>
${types}
\t\t\t</array>
\t\t</dict>
\t</array>`;
}

/**
 * Finds the top-level `<dict>...</dict>` inside an Apple XML plist and replaces
 * (or inserts) the specified key/value XML snippet idempotently.
 */
function findTopLevelDictBounds(xml) {
  const dictOpen = xml.indexOf("<dict>");
  const dictClose = xml.lastIndexOf("</dict>");
  if (dictOpen === -1 || dictClose === -1 || dictClose <= dictOpen) {
    throw new Error("Invalid Info.plist XML: missing top-level <dict>...</dict>");
  }
  return { openEnd: dictOpen + "<dict>".length, closeStart: dictClose };
}

/**
 * Walks direct children inside the top-level `<dict>` so nested `<dict>`/`<array>`
 * keys with identical names are never accidentally matched or corrupted.
 */
function replaceTopLevelKey(xml, key, valueXml) {
  const { openEnd, closeStart } = findTopLevelDictBounds(xml);
  const body = xml.slice(openEnd, closeStart);

  // Match XML elements while tracking nesting depth.
  const tokenRe = /<(\/?)(key|dict|array|string|integer|real|data|date|true|false)\b([^>]*?)(\/?)>/g;
  let depth = 0;
  let match;
  let pendingKey = null;
  let removeStart = -1;
  let removeEnd = -1;

  while ((match = tokenRe.exec(body)) !== null) {
    const isClose = match[1] === "/";
    const tag = match[2];
    const selfClosing = match[4] === "/";

    if (depth === 0 && !isClose && tag === "key") {
      const closeKeyIdx = body.indexOf("</key>", tokenRe.lastIndex);
      if (closeKeyIdx === -1) break;
      const keyName = body.slice(tokenRe.lastIndex, closeKeyIdx).trim();
      tokenRe.lastIndex = closeKeyIdx + "</key>".length;
      if (keyName === key) {
        removeStart = match.index;
        pendingKey = keyName;
      } else {
        pendingKey = null;
      }
      continue;
    }

    if (pendingKey !== null && depth === 0 && !isClose) {
      if (selfClosing || tag === "true" || tag === "false") {
        removeEnd = tokenRe.lastIndex;
        break;
      }
      if (tag === "dict" || tag === "array") {
        depth = 1;
        continue;
      }
      // Scalar paired element (<string>...</string>, etc.)
      const closeTag = `</${tag}>`;
      const closeIdx = body.indexOf(closeTag, tokenRe.lastIndex);
      if (closeIdx !== -1) {
        removeEnd = closeIdx + closeTag.length;
        tokenRe.lastIndex = removeEnd;
      }
      break;
    }

    if (pendingKey !== null && depth > 0) {
      if (tag === "dict" || tag === "array") {
        if (isClose) {
          depth -= 1;
          if (depth === 0) {
            removeEnd = tokenRe.lastIndex;
            break;
          }
        } else if (!selfClosing) {
          depth += 1;
        }
      }
    } else if (pendingKey === null) {
      if (tag === "dict" || tag === "array") {
        if (isClose && depth > 0) depth -= 1;
        else if (!isClose && !selfClosing) depth += 1;
      }
    }
  }

  const entryXml = `\t<key>${xmlEscape(key)}</key>\n\t${valueXml}`;
  let nextBody;
  if (removeStart !== -1 && removeEnd !== -1) {
    // Trim leading horizontal whitespace before the replaced <key> so repeated runs stay identical.
    let lineStart = removeStart;
    while (lineStart > 0 && (body[lineStart - 1] === " " || body[lineStart - 1] === "\t")) {
      lineStart -= 1;
    }
    nextBody = `${body.slice(0, lineStart)}${entryXml}${body.slice(removeEnd)}`;
  } else {
    const needsLeadingNewline = body.length > 0 && !body.endsWith("\n");
    nextBody = `${body}${needsLeadingNewline ? "\n" : ""}${entryXml}\n`;
  }

  return `${xml.slice(0, openEnd)}${nextBody}${xml.slice(closeStart)}`;
}

/**
 * Applies all required ByTune iOS/iPadOS keys idempotently to an `Info.plist` XML string.
 */
export function patchInfoPlistXml(xml, opts = {}) {
  const googleScheme = sanitizeGoogleReversedScheme(
    opts.googleReversedClientId ?? process.env.BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID
  );

  const entries = [
    ["UIBackgroundModes", `<array>\n\t\t<string>audio</string>\n\t</array>`],
    ["UIRequiresFullScreen", `<false/>`],
    [
      "UISupportedInterfaceOrientations",
      `<array>\n\t\t<string>UIInterfaceOrientationPortrait</string>\n\t\t<string>UIInterfaceOrientationLandscapeLeft</string>\n\t\t<string>UIInterfaceOrientationLandscapeRight</string>\n\t</array>`,
    ],
    [
      "UISupportedInterfaceOrientations~ipad",
      `<array>\n\t\t<string>UIInterfaceOrientationPortrait</string>\n\t\t<string>UIInterfaceOrientationPortraitUpsideDown</string>\n\t\t<string>UIInterfaceOrientationLandscapeLeft</string>\n\t\t<string>UIInterfaceOrientationLandscapeRight</string>\n\t</array>`,
    ],
    ["UIUserInterfaceStyle", `<string>Dark</string>`],
    ["UIStatusBarStyle", `<string>UIStatusBarStyleLightContent</string>`],
    ["UIViewControllerBasedStatusBarAppearance", `<false/>`],
    ["UILaunchStoryboardName", `<string>LaunchScreen</string>`],
    ["UIFileSharingEnabled", `<true/>`],
    ["LSSupportsOpeningDocumentsInPlace", `<true/>`],
    [
      "NSAppTransportSecurity",
      `<dict>\n\t\t<key>NSAllowsLocalNetworking</key>\n\t\t<true/>\n\t</dict>`,
    ],
    [
      "NSLocalNetworkUsageDescription",
      `<string>ByTune uses local loopback networking for audio streaming, loudness analysis, and local library playback.</string>`,
    ],
    [
      "NSPhotoLibraryAddUsageDescription",
      `<string>ByTune saves your Replay summary cards to your Photo Library.</string>`,
    ],
    ["CFBundleURLTypes", buildUrlTypesXml(googleScheme)],
    ["CFBundleDocumentTypes", buildDocumentTypesXml()],
  ];

  let out = xml.replace(/\r\n/g, "\n");
  for (const [k, v] of entries) {
    out = replaceTopLevelKey(out, k, v);
  }
  // Remove any accidental blank-line spam across repeated runs.
  out = out.replace(/\n{3,}/g, "\n\n");
  return out;
}

/**
 * Generates a dark `#0a0a0a` LaunchScreen storyboard so iOS/iPadOS never flashes white on cold boot.
 */
export function buildDarkLaunchScreenStoryboard() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<document type="com.apple.InterfaceBuilder3.CocoaTouch.Storyboard.XIB" version="3.0" toolsVersion="22505" targetRuntime="iOS.CocoaTouch" propertyAccessControl="none" useAutolayout="YES" launchScreen="YES" useTraitCollections="YES" useSafeAreas="YES" colorMatched="YES" initialViewController="BYZ-38-t0r">
    <device id="retina6_12" orientation="portrait" appearance="dark"/>
    <dependencies>
        <deployment identifier="iOS"/>
        <plugIn identifier="com.apple.InterfaceBuilder.IBCocoaTouchPlugin" version="22504"/>
        <capability name="Safe area layout guides" minToolsVersion="9.0"/>
        <capability name="documents saved in the Xcode 8 format" minToolsVersion="8.0"/>
    </dependencies>
    <scenes>
        <scene sceneID="EHf-IW-A2E">
            <objects>
                <viewController id="BYZ-38-t0r" sceneMemberID="viewController">
                    <view key="view" contentMode="scaleToFill" id="Ze5-6b-2t3">
                        <rect key="frame" x="0.0" y="0.0" width="393" height="852"/>
                        <autoresizingMask key="autoresizingMask" widthSizable="YES" heightSizable="YES"/>
                        <subviews>
                            <label opaque="NO" userInteractionEnabled="NO" contentMode="left" horizontalHuggingPriority="251" verticalHuggingPriority="251" text="ByTune" textAlignment="center" lineBreakMode="tailTruncation" baselineAdjustment="alignBaselines" adjustsFontSizeToFit="NO" translatesAutoresizingMaskIntoConstraints="NO" id="ByT-Lb-001">
                                <rect key="frame" x="120" y="408" width="153" height="36"/>
                                <fontDescription key="fontDescription" type="system" weight="semibold" pointSize="30"/>
                                <color key="textColor" red="0.96078431372549022" green="0.96078431372549022" blue="0.96078431372549022" alpha="0.92000000000000004" colorSpace="custom" customColorSpace="sRGB"/>
                                <nil key="highlightedColor"/>
                            </label>
                        </subviews>
                        <viewLayoutGuide key="safeArea" id="6Tk-OE-BBY"/>
                        <color key="backgroundColor" red="0.039215686274509803" green="0.039215686274509803" blue="0.039215686274509803" alpha="1" colorSpace="custom" customColorSpace="sRGB"/>
                        <constraints>
                            <constraint firstItem="ByT-Lb-001" firstAttribute="centerX" secondItem="Ze5-6b-2t3" secondAttribute="centerX" id="ByT-Cx-001"/>
                            <constraint firstItem="ByT-Lb-001" firstAttribute="centerY" secondItem="Ze5-6b-2t3" secondAttribute="centerY" id="ByT-Cy-001"/>
                        </constraints>
                    </view>
                </viewController>
                <placeholder placeholderIdentifier="IBFirstResponder" id="iYj-Kq-Ea1" userLabel="First Responder" sceneMemberID="firstResponder"/>
            </objects>
            <point key="canvasLocation" x="53" y="375"/>
        </scene>
    </scenes>
</document>
`;
}

function findFileRecursive(rootDir, predicate, maxDepth = 4) {
  if (!fs.existsSync(rootDir) || maxDepth < 0) return null;
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(rootDir, e.name);
    if (e.isFile() && predicate(full, e.name)) return full;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name === "build" || e.name === "DerivedData" || e.name.endsWith(".xcodeproj")) {
      continue;
    }
    const found = findFileRecursive(path.join(rootDir, e.name), predicate, maxDepth - 1);
    if (found) return found;
  }
  return null;
}

/**
 * Configures a generated Tauri iOS project directory (`src-tauri/gen/apple`).
 */
export function configureIosProject(opts = {}) {
  const appleDir = opts.appleDir ?? DEFAULT_APPLE_DIR;
  const googleScheme = sanitizeGoogleReversedScheme(
    opts.googleReversedClientId ?? process.env.BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID
  );

  const plistPath =
    opts.plistPath ??
    findFileRecursive(
      appleDir,
      (full, name) => name === "Info.plist" && /_iOS[\\/]+Info\.plist$/i.test(full)
    ) ??
    findFileRecursive(appleDir, (_full, name) => name === "Info.plist");

  if (!plistPath || !fs.existsSync(plistPath)) {
    throw new Error(`Could not locate iOS Info.plist under ${appleDir}`);
  }

  const original = fs.readFileSync(plistPath, "utf8");
  const patched = patchInfoPlistXml(original, { googleReversedClientId: googleScheme ?? "" });
  fs.writeFileSync(plistPath, patched, "utf8");

  const existingStoryboard = findFileRecursive(
    appleDir,
    (_full, name) => name === "LaunchScreen.storyboard"
  );
  const storyboardPath = existingStoryboard ?? path.join(path.dirname(plistPath), "LaunchScreen.storyboard");
  fs.mkdirSync(path.dirname(storyboardPath), { recursive: true });
  fs.writeFileSync(storyboardPath, buildDarkLaunchScreenStoryboard(), "utf8");

  // Also ensure generated project.yml (if present from tauri ios init) does not pin full screen.
  const projectYmlPath = path.join(appleDir, "project.yml");
  if (fs.existsSync(projectYmlPath)) {
    const yml = fs.readFileSync(projectYmlPath, "utf8");
    const updatedYml = yml.replace(
      new RegExp(`(${escapeRegex("UIRequiresFullScreen")}\\s*:\\s*)true`, "g"),
      "$1false"
    );
    if (updatedYml !== yml) {
      fs.writeFileSync(projectYmlPath, updatedYml, "utf8");
    }
  }

  return {
    plistPath,
    storyboardPath,
    googleSchemeConfigured: Boolean(googleScheme),
  };
}

const isMain =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const result = configureIosProject();
  console.log(`[configure-ios-plist] Patched: ${result.plistPath}`);
  console.log(`[configure-ios-plist] LaunchScreen: ${result.storyboardPath}`);
  console.log(
    `[configure-ios-plist] Google OAuth URL scheme: ${result.googleSchemeConfigured ? "configured" : "skipped (env unset)"}`
  );
}
