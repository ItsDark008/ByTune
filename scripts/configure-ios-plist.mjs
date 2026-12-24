#!/usr/bin/env node
/**
 * Idempotent iOS / iPadOS `Info.plist` & dark `LaunchScreen.storyboard`
 * configurator for ByTune's generated Tauri v2 Xcode project (`src-tauri/gen/apple`).
 *
 * Zero external dependencies so it runs identically on macOS CI and Windows tests.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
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
    ["CFBundleIconName", `<string>AppIcon</string>`],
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

const DEFAULT_ICON_BG_RGB = [0x10, 0x10, 0x1a];

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function parsePngChunks(buf) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(sig)) {
    throw new Error("Invalid PNG signature");
  }
  const chunks = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) break;
    chunks.push({ type, data: buf.subarray(dataStart, dataEnd) });
    off = dataEnd + 4;
    if (type === "IEND") break;
  }
  return chunks;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function hasPngAlpha(pngBuffer) {
  const chunks = parsePngChunks(pngBuffer);
  const ihdr = chunks.find((c) => c.type === "IHDR");
  if (!ihdr || ihdr.data.length < 13) return false;
  const colorType = ihdr.data[9];
  if (colorType === 4 || colorType === 6) return true;
  return chunks.some((c) => c.type === "tRNS");
}

/**
 * Flattens an 8-bit RGBA (colorType 6) or Grayscale+Alpha (colorType 4) PNG onto
 * a solid opaque RGB background (`#10101a` by default) so iOS AppIcons never
 * render white or black corners from alpha channels.
 */
export function flattenPngAlpha(pngBuffer, bgRgb = DEFAULT_ICON_BG_RGB) {
  const chunks = parsePngChunks(pngBuffer);
  const ihdr = chunks.find((c) => c.type === "IHDR");
  if (!ihdr || ihdr.data.length < 13) {
    return { buffer: pngBuffer, flattened: false };
  }
  const width = ihdr.data.readUInt32BE(0);
  const height = ihdr.data.readUInt32BE(4);
  const bitDepth = ihdr.data[8];
  const colorType = ihdr.data[9];
  const interlace = ihdr.data[12];
  const hasTrns = chunks.some((c) => c.type === "tRNS");

  if (colorType === 2 && !hasTrns) {
    return { buffer: pngBuffer, flattened: false };
  }
  if ((colorType !== 6 && colorType !== 4) || bitDepth !== 8 || interlace !== 0) {
    return { buffer: pngBuffer, flattened: false };
  }

  const bpp = colorType === 6 ? 4 : 2;
  const srcStride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(chunks.filter((c) => c.type === "IDAT").map((c) => c.data)));
  const expected = height * (srcStride + 1);
  if (raw.length < expected) {
    throw new Error("Truncated PNG scanline data");
  }

  const prev = Buffer.alloc(srcStride);
  const cur = Buffer.alloc(srcStride);
  const dstStride = width * 3;
  const outRaw = Buffer.alloc(height * (dstStride + 1));
  const [bgR, bgG, bgB] = bgRgb;

  for (let y = 0; y < height; y++) {
    const rowOff = y * (srcStride + 1);
    const filter = raw[rowOff];
    for (let i = 0; i < srcStride; i++) {
      const x = raw[rowOff + 1 + i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let val = x;
      if (filter === 1) val = x + a;
      else if (filter === 2) val = x + b;
      else if (filter === 3) val = x + ((a + b) >> 1);
      else if (filter === 4) val = x + paethPredictor(a, b, c);
      cur[i] = val & 0xff;
    }

    const outRowOff = y * (dstStride + 1);
    outRaw[outRowOff] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      const si = x * bpp;
      const r = colorType === 6 ? cur[si] : cur[si];
      const g = colorType === 6 ? cur[si + 1] : cur[si];
      const b = colorType === 6 ? cur[si + 2] : cur[si];
      const alpha = colorType === 6 ? cur[si + 3] : cur[si + 1];
      const inv = 255 - alpha;
      const di = outRowOff + 1 + x * 3;
      outRaw[di] = Math.round((r * alpha + bgR * inv) / 255);
      outRaw[di + 1] = Math.round((g * alpha + bgG * inv) / 255);
      outRaw[di + 2] = Math.round((b * alpha + bgB * inv) / 255);
    }
    cur.copy(prev);
  }

  const newIhdr = Buffer.alloc(13);
  newIhdr.writeUInt32BE(width, 0);
  newIhdr.writeUInt32BE(height, 4);
  newIhdr[8] = 8; // bit depth
  newIhdr[9] = 2; // RGB (opaque, no alpha)
  newIhdr[10] = 0; // compression
  newIhdr[11] = 0; // filter
  newIhdr[12] = 0; // interlace

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const compressed = zlib.deflateSync(outRaw, { level: 9 });
  const encoded = Buffer.concat([
    sig,
    makePngChunk("IHDR", newIhdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
  return { buffer: encoded, flattened: true };
}

const IOS_APPICON_SLOTS = [
  { idiom: "iphone", size: "20x20", scale: "2x", filename: "AppIcon-20x20@2x-1.png" },
  { idiom: "iphone", size: "20x20", scale: "3x", filename: "AppIcon-20x20@3x.png" },
  { idiom: "iphone", size: "29x29", scale: "2x", filename: "AppIcon-29x29@2x-1.png" },
  { idiom: "iphone", size: "29x29", scale: "3x", filename: "AppIcon-29x29@3x.png" },
  { idiom: "iphone", size: "40x40", scale: "2x", filename: "AppIcon-40x40@2x-1.png" },
  { idiom: "iphone", size: "40x40", scale: "3x", filename: "AppIcon-40x40@3x.png" },
  { idiom: "iphone", size: "60x60", scale: "2x", filename: "AppIcon-60x60@2x.png" },
  { idiom: "iphone", size: "60x60", scale: "3x", filename: "AppIcon-60x60@3x.png" },
  { idiom: "ipad", size: "20x20", scale: "1x", filename: "AppIcon-20x20@1x.png" },
  { idiom: "ipad", size: "20x20", scale: "2x", filename: "AppIcon-20x20@2x.png" },
  { idiom: "ipad", size: "29x29", scale: "1x", filename: "AppIcon-29x29@1x.png" },
  { idiom: "ipad", size: "29x29", scale: "2x", filename: "AppIcon-29x29@2x.png" },
  { idiom: "ipad", size: "40x40", scale: "1x", filename: "AppIcon-40x40@1x.png" },
  { idiom: "ipad", size: "40x40", scale: "2x", filename: "AppIcon-40x40@2x.png" },
  { idiom: "ipad", size: "76x76", scale: "1x", filename: "AppIcon-76x76@1x.png" },
  { idiom: "ipad", size: "76x76", scale: "2x", filename: "AppIcon-76x76@2x.png" },
  { idiom: "ipad", size: "83.5x83.5", scale: "2x", filename: "AppIcon-83.5x83.5@2x.png" },
  { idiom: "ios-marketing", size: "1024x1024", scale: "1x", filename: "AppIcon-512@2x.png" },
];

function findDirRecursive(rootDir, predicate, maxDepth = 4) {
  if (!fs.existsSync(rootDir) || maxDepth < 0) return null;
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const full = path.join(rootDir, e.name);
    if (predicate(full, e.name)) return full;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name === "build" || e.name === "DerivedData" || e.name.endsWith(".xcodeproj")) {
      continue;
    }
    const found = findDirRecursive(path.join(rootDir, e.name), predicate, maxDepth - 1);
    if (found) return found;
  }
  return null;
}

/**
 * Ensures `Assets.xcassets/AppIcon.appiconset` contains only opaque PNGs (flattened onto `#10101a`
 * if an alpha channel exists) and a valid `Contents.json` aligned with the PNGs present on disk.
 */
export function syncAppIconCatalog(appleDir, opts = {}) {
  const bgRgb = opts.bgRgb ?? DEFAULT_ICON_BG_RGB;
  const appIconDir =
    opts.appIconDir ??
    (fs.existsSync(path.join(appleDir, "Assets.xcassets", "AppIcon.appiconset"))
      ? path.join(appleDir, "Assets.xcassets", "AppIcon.appiconset")
      : findDirRecursive(appleDir, (_full, name) => name === "AppIcon.appiconset"));

  if (!appIconDir || !fs.existsSync(appIconDir)) {
    return { configured: false, appIconDir: null, flattenedIcons: 0, imageCount: 0 };
  }

  const assetsDir = path.dirname(appIconDir);
  const rootContentsPath = path.join(assetsDir, "Contents.json");
  if (!fs.existsSync(rootContentsPath)) {
    fs.writeFileSync(
      rootContentsPath,
      JSON.stringify({ info: { author: "xcode", version: 1 } }, null, 2) + "\n",
      "utf8"
    );
  }

  const pngFiles = new Set(
    fs.readdirSync(appIconDir).filter((f) => f.toLowerCase().endsWith(".png"))
  );
  let flattenedIcons = 0;
  for (const file of pngFiles) {
    const full = path.join(appIconDir, file);
    const data = fs.readFileSync(full);
    const res = flattenPngAlpha(data, bgRgb);
    if (res.flattened) {
      fs.writeFileSync(full, res.buffer);
      flattenedIcons += 1;
    }
  }

  const images = IOS_APPICON_SLOTS.filter((slot) => pngFiles.has(slot.filename)).map((slot) => ({
    filename: slot.filename,
    idiom: slot.idiom,
    scale: slot.scale,
    size: slot.size,
  }));

  if (images.length > 0) {
    const contentsPath = path.join(appIconDir, "Contents.json");
    fs.writeFileSync(
      contentsPath,
      JSON.stringify({ images, info: { author: "xcode", version: 1 } }, null, 2) + "\n",
      "utf8"
    );
  }

  return {
    configured: images.length > 0,
    appIconDir,
    flattenedIcons,
    imageCount: images.length,
  };
}

export function patchProjectYml(yml) {
  let out = yml.replace(/\r\n/g, "\n");
  out = out.replace(
    new RegExp(`(${escapeRegex("UIRequiresFullScreen")}\\s*:\\s*)true`, "g"),
    "$1false"
  );

  // Ensure ASSETCATALOG_COMPILER_APPICON_NAME: AppIcon is set.
  if (/ASSETCATALOG_COMPILER_APPICON_NAME\s*:/.test(out)) {
    out = out.replace(
      /(ASSETCATALOG_COMPILER_APPICON_NAME\s*:\s*).*/g,
      "$1AppIcon"
    );
  } else if (/^([ \t]*)settings\s*:\s*\n([ \t]*)base\s*:\s*$/m.test(out)) {
    out = out.replace(
      /^([ \t]*)settings\s*:\s*\n([ \t]*)base\s*:\s*$/m,
      "$1settings:\n$2base:\n$2  ASSETCATALOG_COMPILER_APPICON_NAME: AppIcon"
    );
  } else if (/^([ \t]*)settings\s*:\s*$/m.test(out)) {
    out = out.replace(
      /^([ \t]*)settings\s*:\s*$/m,
      "$1settings:\n$1  ASSETCATALOG_COMPILER_APPICON_NAME: AppIcon"
    );
  } else {
    const sep = out.endsWith("\n") ? "" : "\n";
    out = `${out}${sep}settings:\n  base:\n    ASSETCATALOG_COMPILER_APPICON_NAME: AppIcon\n`;
  }

  // Ensure Assets.xcassets is listed under sources: if sources exists and omits it.
  if (/^([ \t]*)sources\s*:\s*$/m.test(out) && !out.includes("Assets.xcassets")) {
    out = out.replace(
      /^([ \t]*)sources\s*:\s*\n([ \t]*)-\s*/m,
      "$1sources:\n$2- path: Assets.xcassets\n$2- "
    );
  }

  return out;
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

  // Also ensure generated project.yml (if present from tauri ios init) does not pin full screen,
  // sets ASSETCATALOG_COMPILER_APPICON_NAME: AppIcon, and includes Assets.xcassets.
  const projectYmlPath = path.join(appleDir, "project.yml");
  let projectYmlUpdated = false;
  if (fs.existsSync(projectYmlPath)) {
    const yml = fs.readFileSync(projectYmlPath, "utf8");
    const updatedYml = patchProjectYml(yml);
    if (updatedYml !== yml) {
      fs.writeFileSync(projectYmlPath, updatedYml, "utf8");
      projectYmlUpdated = true;
    }
  }

  const iconCatalog = syncAppIconCatalog(appleDir, { bgRgb: opts.iconBgRgb });

  return {
    plistPath,
    storyboardPath,
    googleSchemeConfigured: Boolean(googleScheme),
    projectYmlUpdated,
    iconCatalogConfigured: iconCatalog.configured,
    flattenedIcons: iconCatalog.flattenedIcons,
    iconImageCount: iconCatalog.imageCount,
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
    `[configure-ios-plist] AppIcon catalog: ${result.iconCatalogConfigured ? `configured (${result.iconImageCount} images, flattened=${result.flattenedIcons})` : "not found"}`
  );
  console.log(`[configure-ios-plist] project.yml updated: ${result.projectYmlUpdated}`);
  console.log(
    `[configure-ios-plist] Google OAuth URL scheme: ${result.googleSchemeConfigured ? "configured" : "skipped (env unset)"}`
  );
}
