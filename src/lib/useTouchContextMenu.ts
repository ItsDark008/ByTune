/**
 * Document-level touch long-press recognizer that dispatches a synthetic
 * `contextmenu` event after holding still for 480ms on touch screens.
 *
 * All existing React `onContextMenu` handlers across all 22 views work
 * seamlessly on iPhone and iPad, opening the native Bottom ActionSheet in
 * `compact` mode or the floating menu in `medium`/`expanded`.
 */
import { useEffect } from "react";

const HOLD_MS = 480;
const SLOP_PX = 10;

const IGNORED_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [role="menu"], [role="dialog"]';

export function useTouchContextMenu(enabled: boolean): void {
  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;

    let timer: number | null = null;
    let startX = 0;
    let startY = 0;
    let target: EventTarget | null = null;
    let suppressNextClick = false;

    const clearTimer = (): void => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      target = null;
    };

    const onPointerDown = (e: PointerEvent): void => {
      if (e.pointerType !== "touch") return;
      suppressNextClick = false;
      const el = e.target instanceof Element ? e.target : null;
      if (!el || el.closest(IGNORED_SELECTOR)) return;

      clearTimer();
      startX = e.clientX;
      startY = e.clientY;
      target = e.target;

      timer = window.setTimeout(() => {
        const hit = target;
        timer = null;
        target = null;
        if (!(hit instanceof Element) || !hit.isConnected) return;

        const evt = new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: startX,
          clientY: startY,
          button: 2,
        });
        const allowed = hit.dispatchEvent(evt);
        if (!allowed) {
          suppressNextClick = true;
        }
      }, HOLD_MS);
    };

    const onPointerMove = (e: PointerEvent): void => {
      if (timer === null || e.pointerType !== "touch") return;
      if (Math.hypot(e.clientX - startX, e.clientY - startY) > SLOP_PX) {
        clearTimer();
      }
    };

    const onPointerEnd = (): void => {
      clearTimer();
    };

    const onScroll = (): void => {
      clearTimer();
    };

    const onClickCapture = (e: MouseEvent): void => {
      if (!suppressNextClick) return;
      suppressNextClick = false;
      e.preventDefault();
      e.stopPropagation();
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointermove", onPointerMove, true);
    document.addEventListener("pointerup", onPointerEnd, true);
    document.addEventListener("pointercancel", onPointerEnd, true);
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("click", onClickCapture, true);

    return () => {
      clearTimer();
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointermove", onPointerMove, true);
      document.removeEventListener("pointerup", onPointerEnd, true);
      document.removeEventListener("pointercancel", onPointerEnd, true);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("click", onClickCapture, true);
    };
  }, [enabled]);
}
