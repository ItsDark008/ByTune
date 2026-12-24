import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyViewport } from "../.test-build/viewport.mjs";
import { CONTENT_MIN_WIDTH, PANEL_DIVIDER_WIDTH, fitPanelWidths } from "../.test-build/panel-layout.mjs";

describe("classifyViewport", () => {
  it("maps iPhone and iPad Slide Over widths to compact", () => {
    for (const [w, h] of [
      [320, 1180], // iPad Slide Over
      [507, 1180], // iPad Air 11" Split View 1/3
      [678, 1032], // iPad Pro 13" Split View 1/2
      [375, 667],  // iPhone SE
      [393, 852],  // iPhone 16 Pro
      [440, 956],  // iPhone 16 Pro Max
      [699, 900],  // upper compact boundary
    ]) {
      const vp = classifyViewport(w, h, false);
      assert.equal(vp.viewportClass, "compact", `expected compact for ${w}x${h}`);
      assert.equal(vp.isCompact, true);
      assert.equal(vp.isMedium, false);
      assert.equal(vp.isExpanded, false);
    }
  });

  it("keeps iPhones in compact mode even in landscape", () => {
    for (const [w, h] of [
      [667, 375], // iPhone SE Landscape
      [852, 393], // iPhone 16 Pro Landscape
      [956, 440], // iPhone 16 Pro Max Landscape
    ]) {
      const vpPhone = classifyViewport(w, h, false, true);
      assert.equal(vpPhone.viewportClass, "compact", `expected compact (phone=true) for ${w}x${h}`);
      assert.equal(vpPhone.orientation, "landscape");
      assert.equal(vpPhone.isCompactLandscape, true);

      // Short-edge guard covers PC preview without phone=true flag
      const vpPreview = classifyViewport(w, h, false, false);
      assert.equal(vpPreview.viewportClass, "compact", `expected compact (short edge) for ${w}x${h}`);
      assert.equal(vpPreview.orientation, "landscape");
      assert.equal(vpPreview.isCompactLandscape, true);
    }
  });

  it("maps iPad Portrait and Split View 1/2 to medium", () => {
    for (const [w, h] of [
      [700, 1024],
      [744, 1133],  // iPad Mini Portrait
      [820, 1180],  // iPad Air 11" Portrait
      [1032, 1376], // iPad Pro 13" Portrait
    ]) {
      const vp = classifyViewport(w, h, false);
      assert.equal(vp.viewportClass, "medium", `expected medium for ${w}x${h}`);
      assert.equal(vp.isMedium, true);
      assert.equal(vp.orientation, "portrait");
      assert.equal(vp.isCompactLandscape, false);
    }
  });

  it("maps iPad Landscape to expanded", () => {
    for (const [w, h] of [
      [1133, 744],  // iPad Mini Landscape
      [1180, 820],  // iPad Air 11" Landscape
      [1376, 1032], // iPad Pro 13" Landscape
    ]) {
      const vp = classifyViewport(w, h, false);
      assert.equal(vp.viewportClass, "expanded", `expected expanded for ${w}x${h}`);
      assert.equal(vp.isExpanded, true);
      assert.equal(vp.orientation, "landscape");
      assert.equal(vp.isCompactLandscape, false);
    }
  });

  it("keeps Desktop Windows >= 1000px always expanded", () => {
    const minWin = classifyViewport(1000, 640, true);
    assert.equal(minWin.viewportClass, "expanded");
    assert.equal(minWin.isExpanded, true);
    assert.equal(minWin.isCompactLandscape, false);

    const defWin = classifyViewport(1280, 820, true);
    assert.equal(defWin.viewportClass, "expanded");
    assert.equal(defWin.isExpanded, true);
    assert.equal(defWin.isCompactLandscape, false);
  });
});

describe("fitPanelWidths at expanded breakpoints", () => {
  it("fits three panes cleanly on iPad Landscape (1180px) and Desktop min (1000px)", () => {
    for (const total of [1180, 1000]) {
      const container = total - 16; // mx-2 outer margins
      const fit = fitPanelWidths({ library: 328, nowPlaying: 328 }, container, false);
      assert.equal(fit.rail, false);
      assert.ok(
        fit.library + fit.nowPlaying + 2 * PANEL_DIVIDER_WIDTH + CONTENT_MIN_WIDTH <= container,
        `expected 3-pane fit within ${container}px (got lib=${fit.library}, np=${fit.nowPlaying})`
      );
    }
  });
});
