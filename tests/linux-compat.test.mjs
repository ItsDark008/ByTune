/**
 * Unit tests for Linux WebKitGTK / Wayland compatibility fixes:
 *  - `ditherGlowSupported()` disables WebGL2 OffscreenCanvas dithering on Linux
 *    while preserving it on Windows/macOS.
 *  - `buildFadeMask()` and `buildFallbackLayers()` faithfully render CSS fallbacks
 *    for CoverGlow, NowPlaying, CoverDrum, CollectionHero, and SoftShadow.
 *  - `resizeEdgeAt()` detects all 8 border resize directions for frameless Linux windows.
 *  - `isInDragRegion()` supports both `.app-drag` and `data-tauri-drag` / `data-tauri-no-drag`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `
      export { ditherGlowSupported, SURFACE } from "./src/lib/ditherGlow";
      export { buildFadeMask, buildFallbackLayers, LINUX_MAX_CSS_BLUR_PX } from "./src/components/DitherGlow";
      export { resizeEdgeAt, isInDragRegion, isInteractiveTarget, shouldStartLinuxDrag, LINUX_DRAG_THRESHOLD_PX } from "./src/lib/tauri-bridge";
      export { shouldShowDiscordJoinModal } from "./src/components/DiscordJoinModal";
    `,
    resolveDir: root,
    loader: "tsx",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  logLevel: "silent",
});
const url = `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`;
const {
  ditherGlowSupported,
  SURFACE,
  buildFadeMask,
  buildFallbackLayers,
  LINUX_MAX_CSS_BLUR_PX,
  resizeEdgeAt,
  isInDragRegion,
  isInteractiveTarget,
  shouldStartLinuxDrag,
  LINUX_DRAG_THRESHOLD_PX,
  shouldShowDiscordJoinModal,
} = await import(url);

test("ditherGlowSupported disables WebGL2 pipeline on Linux and keeps Windows/macOS enabled", () => {
  assert.equal(ditherGlowSupported("linux", true), false);
  assert.equal(ditherGlowSupported("linux", false), false);
  assert.equal(ditherGlowSupported("win32", true), true);
  assert.equal(ditherGlowSupported("darwin", true), true);
  assert.equal(ditherGlowSupported("win32", false), false);
});

test("buildFadeMask produces linear-gradient masks for fade stops and fadeBottom", () => {
  const stopsMask = buildFadeMask({
    fade: [
      [0, 1],
      [0.5, 0.5],
      [1, 0],
    ],
  });
  assert.ok(stopsMask?.includes("linear-gradient(180deg"));
  assert.ok(stopsMask?.includes("rgb(0 0 0 / 1) 0.00%"));
  assert.ok(stopsMask?.includes("rgb(0 0 0 / 0) 100.00%"));

  const bottomMask = buildFadeMask({ fadeBottom: 120 });
  assert.equal(bottomMask, "linear-gradient(180deg, #000 0%, #000 calc(100% - 120px), transparent 100%)");

  assert.equal(buildFadeMask({}), undefined);
});

test("buildFallbackLayers preserves base, under, over, and fade mask for CoverGlow and NowPlaying", () => {
  // CoverGlow: src + blur + fade + base: SURFACE (single outer element with blur + mask)
  const coverGlow = buildFallbackLayers({
    src: "https://example.com/cover.jpg",
    blur: 90,
    saturate: 1.6,
    brightness: 0.9,
    fit: "fill",
    fade: [
      [0, 1],
      [1, 0],
    ],
    opacity: 0.9,
    base: SURFACE,
  });
  assert.ok(coverGlow.outer.backgroundImage?.includes("cover.jpg"));
  assert.ok(coverGlow.outer.filter?.includes("blur(90px)"));
  assert.ok(coverGlow.outer.maskImage?.includes("linear-gradient(180deg"));
  assert.ok(coverGlow.outer.WebkitMaskImage?.includes("linear-gradient(180deg"));
  assert.equal(coverGlow.srcLayer, undefined);

  // NowPlaying FsBackdropLayer: src + base + under + over
  const nowPlaying = buildFallbackLayers({
    src: "https://example.com/art.jpg",
    blur: 140,
    fit: "cover",
    opacity: 0.48,
    base: [0, 0, 0],
    under: [
      {
        kind: "linear",
        angle: 180,
        stops: [
          { at: 0, color: [40, 20, 60], alpha: 1 },
          { at: 1, color: [10, 10, 13], alpha: 1 },
        ],
      },
    ],
    over: [
      {
        kind: "linear",
        angle: 180,
        stops: [
          { at: 0, color: [0, 0, 0], alpha: 0.1 },
          { at: 1, color: [0, 0, 0], alpha: 0.25 },
        ],
      },
    ],
  });
  assert.equal(nowPlaying.outer.backgroundColor, "rgb(0 0 0 / 1)");
  assert.ok(nowPlaying.outer.backgroundImage?.includes("linear-gradient(180deg"));
  assert.ok(nowPlaying.srcLayer?.backgroundSize === "cover");
  assert.ok(nowPlaying.overLayer?.backgroundImage?.includes("rgb(0 0 0 / 0.25)"));

  // CollectionHero light + fadeBottom
  const heroLight = buildFallbackLayers({
    blur: 0,
    light: { color: [30, 215, 96], alpha: 0.34, cx: 0.1, cy: 0.82, rx: 0.55, ry: 0.8, end: 0.72 },
    fadeBottom: 120,
  });
  assert.ok(heroLight.outer.backgroundImage?.includes("radial-gradient("));
  assert.ok(heroLight.outer.maskImage?.includes("calc(100% - 120px)"));

  // SoftShadow keeps native CSS box-shadow (returns empty outer)
  const shadow = buildFallbackLayers({
    blur: 0,
    shadows: [{ x: 0, y: 10, blur: 28, alpha: 0.45 }],
  });
  assert.deepEqual(shadow, { outer: {} });
});

test("resizeEdgeAt identifies all 8 border directions and ignores interior/invalid boxes", () => {
  assert.equal(resizeEdgeAt(2, 2, 1000, 700), "NorthWest");
  assert.equal(resizeEdgeAt(998, 2, 1000, 700), "NorthEast");
  assert.equal(resizeEdgeAt(2, 698, 1000, 700), "SouthWest");
  assert.equal(resizeEdgeAt(998, 698, 1000, 700), "SouthEast");
  assert.equal(resizeEdgeAt(500, 3, 1000, 700), "North");
  assert.equal(resizeEdgeAt(500, 697, 1000, 700), "South");
  assert.equal(resizeEdgeAt(3, 350, 1000, 700), "West");
  assert.equal(resizeEdgeAt(997, 350, 1000, 700), "East");
  assert.equal(resizeEdgeAt(500, 350, 1000, 700), null);
  assert.equal(resizeEdgeAt(2, 2, 0, 700), null);
});

test("isInDragRegion handles data-tauri-drag and data-tauri-no-drag for Linux PiP", () => {
  class MockElement {
    constructor(attrs = {}, parent = null) {
      this.attrs = attrs;
      this.parent = parent;
    }
    matches(selector) {
      return selector.split(",").some((part) => {
        const s = part.trim();
        if (s.startsWith(".")) return (this.attrs.class || "").split(/\s+/).includes(s.slice(1));
        if (s.startsWith("[") && s.endsWith("]")) return Object.prototype.hasOwnProperty.call(this.attrs, s.slice(1, -1));
        return (this.attrs.tag || "") === s;
      });
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parent;
      }
      return null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parent;
      }
      return false;
    }
  }
  const origElement = globalThis.Element;
  globalThis.Element = MockElement;
  try {
    const zone = new MockElement({ "data-tauri-drag": "" });
    const cover = new MockElement({ tag: "div" }, zone);
    const seek = new MockElement({ "data-tauri-no-drag": "" }, zone);
    const slider = new MockElement({ tag: "input" }, seek);
    const outside = new MockElement({ tag: "div" });

    assert.equal(isInDragRegion(cover), true);
    assert.equal(isInDragRegion(zone), true);
    assert.equal(isInDragRegion(seek), false);
    assert.equal(isInDragRegion(slider), false);
    assert.equal(isInDragRegion(outside), false);
    assert.equal(isInteractiveTarget(slider), true);
    assert.equal(isInteractiveTarget(seek), true);
    assert.equal(isInteractiveTarget(cover), false);
  } finally {
    globalThis.Element = origElement;
  }
});

test("shouldStartLinuxDrag enforces primary button and >= 5px threshold before Wayland drag/resize", () => {
  assert.equal(LINUX_DRAG_THRESHOLD_PX, 5);
  // Plain click or micro-jitter (< 5px) must never start a Wayland pointer grab.
  assert.equal(shouldStartLinuxDrag(100, 100, 100, 100, 1), false);
  assert.equal(shouldStartLinuxDrag(100, 100, 103, 103, 1), false);
  // Released button (buttons === 0) must never start a drag even if far away.
  assert.equal(shouldStartLinuxDrag(100, 100, 130, 130, 0), false);
  // Dragging >= 5px while primary button held starts move/resize cleanly.
  assert.equal(shouldStartLinuxDrag(100, 100, 105, 100, 1), true);
  assert.equal(shouldStartLinuxDrag(100, 100, 103, 104, 1), true);
});

test("buildFallbackLayers caps extreme CSS blur on Linux while preserving defaults", () => {
  const capped = buildFallbackLayers(
    { src: "https://example.com/cover.jpg", blur: 140, fit: "cover", opacity: 0.48 },
    { maxBlur: LINUX_MAX_CSS_BLUR_PX }
  );
  assert.ok(capped.outer.filter?.includes(`blur(${LINUX_MAX_CSS_BLUR_PX}px)`));
  assert.ok(!capped.outer.filter?.includes("blur(140px)"));

  const small = buildFallbackLayers(
    { src: "https://example.com/cover.jpg", blur: 12, fit: "cover", opacity: 0.9 },
    { maxBlur: LINUX_MAX_CSS_BLUR_PX }
  );
  assert.ok(small.outer.filter?.includes("blur(12px)"));
});

test("shouldShowDiscordJoinModal yields to Settings while signing in and hides when expired", () => {
  assert.equal(shouldShowDiscordJoinModal("sign_in", "settings"), false);
  assert.equal(shouldShowDiscordJoinModal("sign_in", "home"), true);
  assert.equal(shouldShowDiscordJoinModal("join_idle", "settings"), true);
  assert.equal(shouldShowDiscordJoinModal("switch_room", "room"), true);
  assert.equal(shouldShowDiscordJoinModal("expired", "home"), false);
});

test("the stylesheets disable live backdrop-filter on Linux and avoids universal hidden selector", () => {
  const css = ["index.css", "styles/surfaces.css"]
    .map((f) => fs.readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8"))
    .join("\n");
  assert.match(css, /html\.platform-linux:not\(\.noglass\)\s+\.glass-pill/);
  assert.match(css, /html\.platform-linux[\s\S]*backdrop-filter:\s*none\s*!important/);
  assert.doesNotMatch(css, /html\[data-visual-visible="false"\]\s*\*/);
});
