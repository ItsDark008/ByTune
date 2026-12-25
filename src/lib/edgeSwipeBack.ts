/**
 * Native-feel iOS edge swipe-back gesture controller (`touchstart` -> `touchmove` -> `touchend`).
 *
 * Updates `transform: translate3d(dx, 0, 0)` directly on the DOM ref (zero React
 * re-renders per frame, zero `filter: blur()`). Respects Safe Area left inset,
 * horizontal scrollers, sliders/seekbars, overlays, and `prefers-reduced-motion`.
 */
import { invoke as rawInvoke } from "@tauri-apps/api/core";

export const EDGE_ZONE_PX = 28;
export const AXIS_SLOP_PX = 9;
export const HORIZONTAL_RATIO = 1.4;
export const COMMIT_WIDTH_RATIO = 0.32;
export const COMMIT_MIN_VELOCITY_DX = 36;
export const COMMIT_VELOCITY_PX_MS = 0.45;
export const SNAP_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
export const SNAP_MS = 240;

export type EdgeSwipeAction = "lyrics-close" | "nav-back" | "none";
export type EdgeAxisDecision = "pending" | "lock" | "cancel";

export interface EdgeSwipeNavState {
  navPastLength: number;
  lyricsCenter: boolean;
  nowPlayingOpen: boolean;
  hasBlockingOverlay: boolean;
}

export function isInEdgeZone(startX: number, safeLeft = 0): boolean {
  if (!Number.isFinite(startX) || startX < 0) return false;
  const inset = Number.isFinite(safeLeft) && safeLeft > 0 ? safeLeft : 0;
  return startX <= inset + EDGE_ZONE_PX;
}

export function evaluateEdgeAxis(dx: number, dy: number): EdgeAxisDecision {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return "cancel";
  if (Math.hypot(dx, dy) < AXIS_SLOP_PX) return "pending";
  if (dx > 0 && dx > Math.abs(dy) * HORIZONTAL_RATIO) return "lock";
  return "cancel";
}

export function shouldCommitEdgeSwipe(
  dx: number,
  viewportWidth: number,
  velocityPxPerMs: number
): boolean {
  if (!Number.isFinite(dx) || dx <= 0) return false;
  const width = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1;
  const vel = Number.isFinite(velocityPxPerMs) ? velocityPxPerMs : 0;
  return dx >= width * COMMIT_WIDTH_RATIO || (dx >= COMMIT_MIN_VELOCITY_DX && vel >= COMMIT_VELOCITY_PX_MS);
}

export function resolveEdgeSwipeAction(state: EdgeSwipeNavState): EdgeSwipeAction {
  if (state.hasBlockingOverlay || state.nowPlayingOpen) return "none";
  if (state.lyricsCenter) return "lyrics-close";
  if (state.navPastLength > 0) return "nav-back";
  return "none";
}

export function hasInteractiveSwipeConflict(
  target: EventTarget | null,
  boundaryEl?: HTMLElement | null
): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) return false;
  let el: Element | null = target;
  const stopAt = boundaryEl ?? (typeof document !== "undefined" ? document.body : null);
  while (el) {
    if (el.matches('input[type="range"], [role="slider"], [data-no-edge-swipe], .slider')) {
      return true;
    }
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const style = window.getComputedStyle(el);
      if (
        (style.overflowX === "auto" || style.overflowX === "scroll") &&
        el.scrollWidth > el.clientWidth + 2 &&
        el.scrollLeft > 1
      ) {
        return true;
      }
    }
    if (el === stopAt) break;
    el = el.parentElement;
  }
  return false;
}

export function readSafeLeftPx(): number {
  if (typeof document === "undefined" || typeof window === "undefined") return 0;
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:fixed;left:0;top:0;width:var(--safe-left, 0px);height:0;visibility:hidden;pointer-events:none;";
  document.body.appendChild(probe);
  const px = probe.getBoundingClientRect().width || 0;
  probe.remove();
  return px;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  if (document.documentElement.classList.contains("reduce-motion")) return true;
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

let lastHaptic = 0;

/** A light tap of the Taptic Engine; at most one every 80 ms, and never a reason for anything to fail. */
export function triggerLightHaptic(): void {
  if (performance.now() - lastHaptic < 80) return;
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  const plat = window.bytune?.platform || window.__BYTUNE_RUNTIME__?.platform || "";
  if (plat !== "ios" && plat !== "ipados" && plat !== "android") return;
  lastHaptic = performance.now();
  void rawInvoke("plugin:bytune-files|trigger_haptic", { style: "light" }).catch(() => undefined);
}

export interface AttachEdgeSwipeBackOptions {
  surfaceEl: HTMLElement;
  shadowEl?: HTMLElement | null;
  getAction: () => EdgeSwipeAction;
  onCommit: (action: "lyrics-close" | "nav-back") => void;
  readSafeLeft?: () => number;
}

export function attachEdgeSwipeBack(opts: AttachEdgeSwipeBackOptions): () => void {
  // Android has its own back gesture on that edge (lib/androidBack.ts).
  if (typeof document !== "undefined" && document.documentElement?.classList?.contains("platform-android")) return () => undefined;
  const { surfaceEl, shadowEl, getAction, onCommit, readSafeLeft = readSafeLeftPx } = opts;

  let active = false;
  let locked = false;
  let action: EdgeSwipeAction = "none";
  let touchId: number | null = null;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastTime = 0;
  let velocity = 0;
  let settleTimer: number | null = null;

  const clearSettleTimer = (): void => {
    if (settleTimer !== null) {
      window.clearTimeout(settleTimer);
      settleTimer = null;
    }
  };

  const resetVisuals = (): void => {
    clearSettleTimer();
    surfaceEl.style.transition = "";
    surfaceEl.style.transform = "";
    surfaceEl.style.willChange = "";
    if (shadowEl) {
      shadowEl.style.transition = "";
      shadowEl.style.opacity = "0";
      shadowEl.style.transform = "";
    }
  };

  const applyDrag = (dx: number): void => {
    const w = Math.max(1, window.innerWidth);
    const clamped = Math.max(0, Math.min(dx, w));
    surfaceEl.style.transition = "none";
    surfaceEl.style.willChange = "transform";
    surfaceEl.style.transform = `translate3d(${clamped}px, 0, 0)`;
    if (shadowEl) {
      const progress = Math.min(1, clamped / w);
      shadowEl.style.transition = "none";
      shadowEl.style.opacity = String((1 - progress * 0.65) * Math.min(1, clamped / 24));
      shadowEl.style.transform = `translate3d(${clamped}px, 0, 0)`;
    }
  };

  const findTouch = (list: TouchList): Touch | null => {
    if (touchId === null) return null;
    for (let i = 0; i < list.length; i++) {
      if (list[i].identifier === touchId) return list[i];
    }
    return null;
  };

  const cancelGesture = (): void => {
    active = false;
    locked = false;
    touchId = null;
    action = "none";
  };

  const onTouchStart = (e: TouchEvent): void => {
    if (e.touches.length !== 1) return;
    const nextAction = getAction();
    if (nextAction === "none") return;
    const touch = e.touches[0];
    if (!isInEdgeZone(touch.clientX, readSafeLeft())) return;
    if (hasInteractiveSwipeConflict(e.target, surfaceEl)) return;

    clearSettleTimer();
    active = true;
    locked = false;
    action = nextAction;
    touchId = touch.identifier;
    startX = touch.clientX;
    startY = touch.clientY;
    lastX = touch.clientX;
    lastTime = e.timeStamp || performance.now();
    velocity = 0;
  };

  const onTouchMove = (e: TouchEvent): void => {
    if (!active) return;
    const touch = findTouch(e.touches);
    if (!touch) return;
    const dx = touch.clientX - startX;
    const dy = touch.clientY - startY;

    if (!locked) {
      const decision = evaluateEdgeAxis(dx, dy);
      if (decision === "pending") return;
      if (decision === "cancel") {
        cancelGesture();
        return;
      }
      locked = true;
    }

    if (e.cancelable) e.preventDefault();
    const now = e.timeStamp || performance.now();
    const dt = now - lastTime;
    if (dt > 0) {
      const instVel = (touch.clientX - lastX) / dt;
      velocity = velocity === 0 ? instVel : velocity * 0.4 + instVel * 0.6;
      lastX = touch.clientX;
      lastTime = now;
    }
    applyDrag(dx);
  };

  const finishGesture = (e: TouchEvent, cancelled: boolean): void => {
    if (!active) return;
    const touch = findTouch(e.changedTouches);
    const wasLocked = locked;
    const curAction = action;
    const dx = touch ? Math.max(0, touch.clientX - startX) : Math.max(0, lastX - startX);
    const vel = velocity;
    cancelGesture();

    if (!wasLocked || curAction === "none") return;

    const w = Math.max(1, window.innerWidth);
    const commit = !cancelled && shouldCommitEdgeSwipe(dx, w, vel);
    const reduced = prefersReducedMotion();

    if (commit) {
      triggerLightHaptic();
      if (reduced) {
        resetVisuals();
        onCommit(curAction);
        return;
      }
      surfaceEl.style.transition = `transform ${SNAP_MS}ms ${SNAP_EASE}`;
      surfaceEl.style.transform = `translate3d(${w}px, 0, 0)`;
      if (shadowEl) {
        shadowEl.style.transition = `transform ${SNAP_MS}ms ${SNAP_EASE}, opacity ${SNAP_MS}ms ${SNAP_EASE}`;
        shadowEl.style.transform = `translate3d(${w}px, 0, 0)`;
        shadowEl.style.opacity = "0";
      }
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        resetVisuals();
        onCommit(curAction);
      }, 150);
    } else {
      if (reduced) {
        resetVisuals();
        return;
      }
      surfaceEl.style.transition = `transform ${SNAP_MS}ms ${SNAP_EASE}`;
      surfaceEl.style.transform = "translate3d(0, 0, 0)";
      if (shadowEl) {
        shadowEl.style.transition = `transform ${SNAP_MS}ms ${SNAP_EASE}, opacity ${SNAP_MS}ms ${SNAP_EASE}`;
        shadowEl.style.transform = "translate3d(0, 0, 0)";
        shadowEl.style.opacity = "0";
      }
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        resetVisuals();
      }, SNAP_MS + 16);
    }
  };

  const onTouchEnd = (e: TouchEvent): void => finishGesture(e, false);
  const onTouchCancel = (e: TouchEvent): void => finishGesture(e, true);

  window.addEventListener("touchstart", onTouchStart, { passive: true });
  window.addEventListener("touchmove", onTouchMove, { passive: false });
  window.addEventListener("touchend", onTouchEnd, { passive: true });
  window.addEventListener("touchcancel", onTouchCancel, { passive: true });

  return () => {
    cancelGesture();
    resetVisuals();
    window.removeEventListener("touchstart", onTouchStart);
    window.removeEventListener("touchmove", onTouchMove);
    window.removeEventListener("touchend", onTouchEnd);
    window.removeEventListener("touchcancel", onTouchCancel);
  };
}

/** What Android's back button closes or leaves, from the top down (see androidBack.ts). */
export type BackAction = "overlay" | "now-playing" | "lyrics" | "page" | "background";

export function resolveBackAction(state: {
  overlay: boolean;
  nowPlayingOpen: boolean;
  lyricsCenter: boolean;
  navPastLength: number;
}): BackAction {
  if (state.overlay) return "overlay";
  if (state.nowPlayingOpen) return "now-playing";
  if (state.lyricsCenter) return "lyrics";
  return state.navPastLength > 0 ? "page" : "background";
}
