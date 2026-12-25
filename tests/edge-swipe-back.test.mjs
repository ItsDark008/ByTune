import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  EDGE_ZONE_PX,
  evaluateEdgeAxis,
  isInEdgeZone,
  resolveEdgeSwipeAction,
  shouldCommitEdgeSwipe,
  resolveBackAction,
} from "../.test-build/edge-swipe-back.mjs";

describe("edgeSwipeBack", () => {
  it("activates only inside the left edge zone including safe-area-inset-left", () => {
    assert.equal(isInEdgeZone(-1, 0), false);
    assert.equal(isInEdgeZone(0, 0), true);
    assert.equal(isInEdgeZone(EDGE_ZONE_PX, 0), true);
    assert.equal(isInEdgeZone(EDGE_ZONE_PX + 1, 0), false);

    // Landscape Dynamic Island left inset (59px) shifts the activation zone right.
    assert.equal(isInEdgeZone(59 + EDGE_ZONE_PX, 59), true);
    assert.equal(isInEdgeZone(59 + EDGE_ZONE_PX + 1, 59), false);
  });

  it("locks only on clearly horizontal rightward drags past slop", () => {
    assert.equal(evaluateEdgeAxis(4, 2), "pending");
    assert.equal(evaluateEdgeAxis(0, 6), "pending");
    assert.equal(evaluateEdgeAxis(18, 4), "lock");
    assert.equal(evaluateEdgeAxis(12, 12), "cancel");
    assert.equal(evaluateEdgeAxis(5, 18), "cancel");
    assert.equal(evaluateEdgeAxis(-18, 2), "cancel");
  });

  it("commits on 32% width threshold or fast flick >= 0.45 px/ms", () => {
    assert.equal(shouldCommitEdgeSwipe(100, 393, 0.1), false);
    assert.equal(shouldCommitEdgeSwipe(126, 393, 0.05), true); // ~32% of 393
    assert.equal(shouldCommitEdgeSwipe(40, 393, 0.5), true);   // fast rightward flick
    assert.equal(shouldCommitEdgeSwipe(20, 393, 0.8), false);  // too short even if fast
    assert.equal(shouldCommitEdgeSwipe(0, 393, 1.0), false);
  });

  it("respects overlay hierarchy and blocks root tabs without history", () => {
    assert.equal(
      resolveEdgeSwipeAction({ navPastLength: 0, lyricsCenter: false, nowPlayingOpen: false, hasBlockingOverlay: false }),
      "none"
    );
    assert.equal(
      resolveEdgeSwipeAction({ navPastLength: 2, lyricsCenter: false, nowPlayingOpen: false, hasBlockingOverlay: false }),
      "nav-back"
    );
    assert.equal(
      resolveEdgeSwipeAction({ navPastLength: 2, lyricsCenter: true, nowPlayingOpen: false, hasBlockingOverlay: false }),
      "lyrics-close"
    );
    assert.equal(
      resolveEdgeSwipeAction({ navPastLength: 2, lyricsCenter: true, nowPlayingOpen: true, hasBlockingOverlay: false }),
      "none"
    );
    assert.equal(
      resolveEdgeSwipeAction({ navPastLength: 2, lyricsCenter: false, nowPlayingOpen: false, hasBlockingOverlay: true }),
      "none"
    );
  });
});

describe("resolveBackAction (Android)", () => {
  it("closes what is on top first, and leaves the app only from the first page", () => {
    const state = { overlay: true, nowPlayingOpen: true, lyricsCenter: true, navPastLength: 2 };
    assert.equal(resolveBackAction(state), "overlay");
    assert.equal(resolveBackAction({ ...state, overlay: false }), "now-playing");
    assert.equal(resolveBackAction({ ...state, overlay: false, nowPlayingOpen: false }), "lyrics");
    const page = { overlay: false, nowPlayingOpen: false, lyricsCenter: false };
    assert.equal(resolveBackAction({ ...page, navPastLength: 2 }), "page");
    assert.equal(resolveBackAction({ ...page, navPastLength: 0 }), "background");
  });
});
