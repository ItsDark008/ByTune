import { useCallback, useRef, useSyncExternalStore } from "react";
import { clearCoverBitmapCache } from "./ditherGlow";
import { isAppleMobile } from "./platform";
import { trimShadowCache } from "./softShadow";
import { createVisualActivity } from "./visualActivityCore";
import { activityState, observeWindowActivity, type WindowActivity } from "./windowActivity";

const HIDDEN_CACHE_TRIM_MS = 15_000;

/** Decorative motion needs focus; functional presentation only needs visibility.
 * Each renderer owns these stores for its own native BrowserWindow. */
export const visualActivity = createVisualActivity();
export const visibleActivity = createVisualActivity();

export function useWindowVisible(): boolean {
  return useSyncExternalStore(visibleActivity.subscribe, visibleActivity.getSnapshot);
}

/** Hold a presentation snapshot while hidden; read the current source on
 * resume. The source keeps updating (in particular, the audio clock does). */
export function useVisualSnapshot<T>(subscribe: (notify: () => void) => () => void, read: () => T): T {
  const held = useRef(read());
  const getSnapshot = useCallback(() => {
    if (visibleActivity.getSnapshot()) held.current = read();
    return held.current;
  }, [read]);
  const watch = useCallback((notify: () => void) => {
    const offSource = subscribe(() => { if (visibleActivity.getSnapshot()) notify(); });
    const offActivity = visibleActivity.subscribe(notify);
    return () => { offSource(); offActivity(); };
  }, [subscribe]);
  return useSyncExternalStore(watch, getSnapshot);
}

/** Called before rendering either app. Native visibility/focus is authoritative
 * in the desktop shell. Page visibility still vetoes decoration, but Cocoa occlusion must
 * not freeze functional content in a natively visible window. */
export function initializeVisualActivity(): () => void {
  const bridge = window.bytune;
  let native: WindowActivity | null = null;
  let hiddenTrimTimer: number | null = null;
  const clearHiddenTrim = (): void => {
    if (hiddenTrimTimer !== null) {
      window.clearTimeout(hiddenTrimTimer);
      hiddenTrimTimer = null;
    }
  };
  const update = (): void => {
    const visible = document.visibilityState !== "hidden";
    const state = native?.state ?? (bridge ? "hidden" : activityState({ visible, minimized: false, focused: document.hasFocus() }));
    const windowVisible = isAppleMobile
      ? visible
      : native
        ? native.visible && !native.minimized
        : !bridge && visible;
    const active = windowVisible && visible && state === "focused";
    document.documentElement.dataset.windowActivity = state;
    document.documentElement.dataset.visualActive = String(active);
    document.documentElement.dataset.visualVisible = String(windowVisible);
    visualActivity.setActive(active);
    visibleActivity.setActive(windowVisible);
    if (windowVisible) {
      clearHiddenTrim();
    } else if (hiddenTrimTimer === null) {
      hiddenTrimTimer = window.setTimeout(() => {
        hiddenTrimTimer = null;
        if (!visibleActivity.getSnapshot()) {
          clearCoverBitmapCache();
          trimShadowCache();
        }
      }, HIDDEN_CACHE_TRIM_MS);
    }
  };
  update();
  const off = bridge ? observeWindowActivity(bridge, (state) => { native = state; update(); }) : () => {};
  document.addEventListener("visibilitychange", update);
  // On Linux Wayland/tiling compositors, if the page receives DOM focus while the
  // native snapshot still lags behind (e.g. before the post-map focus event arrives),
  // reconcile with the Rust host so the renderer never stays stuck hidden/unfocused.
  let linuxReconcileAt = 0;
  const onLinuxFocus = (): void => {
    if (!bridge || bridge.platform !== "linux") return;
    if (native && native.visible && native.focused && !native.minimized) return;
    const now = Date.now();
    if (now - linuxReconcileAt < 250) return;
    linuxReconcileAt = now;
    void bridge
      .getWindowActivity()
      .then((fresh) => {
        if (!native || fresh.revision >= native.revision) {
          native = fresh;
          update();
        }
      })
      .catch(() => undefined);
  };
  if (bridge?.platform === "linux") {
    window.addEventListener("focus", onLinuxFocus);
  }
  // Browser-only development has no native window lifecycle.
  if (!bridge) {
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
  }
  const dispose = (): void => {
    clearHiddenTrim();
    off();
    document.removeEventListener("visibilitychange", update);
    window.removeEventListener("focus", onLinuxFocus);
    window.removeEventListener("focus", update);
    window.removeEventListener("blur", update);
    window.removeEventListener("pagehide", dispose);
    visualActivity.setActive(false);
    visibleActivity.setActive(false);
  };
  window.addEventListener("pagehide", dispose, { once: true });
  return dispose;
}
