import { isAppleMobile } from "./platform";

const FAKE_MOUSE = ["mouseover", "mouseout", "mousemove"];

/**
 * Prevents accidental Safari/WKWebView pinch-zoom and gesture scaling on iOS / iPadOS
 * without interfering with single-finger scrolling, range sliders, or edge swipe-back.
 */
export function installTouchGuards(): () => void {
  if (!isAppleMobile || typeof document === "undefined") {
    return () => {};
  }
  const preventGesture = (e: Event): void => {
    e.preventDefault();
  };
  const preventPinch = (e: TouchEvent): void => {
    if (e.touches.length > 1) {
      e.preventDefault();
    }
  };
  // After a tap WebKit also plays out a mouse passing over (what React's onMouseEnter hears), which
  // left rows and cards lit. Taps still arrive as clicks and pointer events.
  const stopFakeMouse = (e: Event): void => e.stopImmediatePropagation();
  for (const type of FAKE_MOUSE) window.addEventListener(type, stopFakeMouse, true);
  const opts: AddEventListenerOptions = { passive: false };
  document.addEventListener("gesturestart", preventGesture, opts);
  document.addEventListener("gesturechange", preventGesture, opts);
  document.addEventListener("gestureend", preventGesture, opts);
  document.addEventListener("touchmove", preventPinch, opts);
  return () => {
    for (const type of FAKE_MOUSE) window.removeEventListener(type, stopFakeMouse, true);
    document.removeEventListener("gesturestart", preventGesture, opts);
    document.removeEventListener("gesturechange", preventGesture, opts);
    document.removeEventListener("gestureend", preventGesture, opts);
    document.removeEventListener("touchmove", preventPinch, opts);
  };
}
