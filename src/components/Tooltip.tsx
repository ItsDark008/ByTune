/**
 * Lightweight, zero-dependency portal tooltip for ByTune:
 * - Renders into document.body only while open (never clipped by RightRail, popovers, or overflow-hidden).
 * - Wraps children in a span so disabled buttons still trigger hover tooltips on WebView2.
 * - Shows after a short hover delay (~280 ms) or on keyboard :focus-visible; closes on pointerdown/scroll/Escape.
 * - Dynamically flips & clamps within the viewport; compositor-only opacity + transform animation.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FocusEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { visibleActivity } from "../lib/visualActivity";

export type TooltipSide = "top" | "bottom" | "left" | "right";

export interface TooltipProps {
  /** Short explanatory copy (2–8 words). When empty/nullish, renders children directly with no tooltip. */
  label: string | null | undefined;
  side?: TooltipSide;
  delayMs?: number;
  /** Wrapper layout class (defaults to "inline-flex"). Pass "w-full" or "flex-1" when wrapping full-width buttons. */
  className?: string;
  children: ReactNode;
}

const GAP = 7;
const EDGE = 8;

export function Tooltip({
  label,
  side = "top",
  delayMs = 280,
  className = "inline-flex",
  children,
}: TooltipProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; ready: boolean }>({
    left: 0,
    top: 0,
    ready: false,
  });
  const anchorRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const id = useId();

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const close = useCallback(() => {
    clearTimer();
    setOpen(false);
  }, [clearTimer]);

  const scheduleOpen = useCallback(() => {
    if (!label || !visibleActivity.getSnapshot()) return;
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (visibleActivity.getSnapshot()) setOpen(true);
    }, delayMs);
  }, [label, delayMs, clearTimer]);

  const handleFocus = useCallback(
    (e: FocusEvent<HTMLSpanElement>) => {
      if (!label || !visibleActivity.getSnapshot()) return;
      let keyboardFocus = false;
      try {
        keyboardFocus = e.target instanceof Element && e.target.matches(":focus-visible");
      } catch {
        keyboardFocus = false;
      }
      if (!keyboardFocus) return;
      clearTimer();
      setOpen(true);
    },
    [label, clearTimer]
  );

  // Clean up any pending timer on unmount or if label disappears.
  useEffect(() => {
    if (!label) close();
    return clearTimer;
  }, [label, close, clearTimer]);

  // Dismiss cleanly on scroll, resize, Escape, or window blur while open.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  useLayoutEffect(() => {
    if (!open) {
      setPos((p) => (p.ready ? { ...p, ready: false } : p));
      return;
    }
    const anchor = anchorRef.current;
    const tip = tipRef.current;
    if (!anchor || !tip) return;

    const a = anchor.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let chosen: TooltipSide = side;
    if (side === "top" && a.top - GAP - t.height < EDGE && a.bottom + GAP + t.height <= vh - EDGE) {
      chosen = "bottom";
    } else if (side === "bottom" && a.bottom + GAP + t.height > vh - EDGE && a.top - GAP - t.height >= EDGE) {
      chosen = "top";
    } else if (side === "left" && a.left - GAP - t.width < EDGE && a.right + GAP + t.width <= vw - EDGE) {
      chosen = "right";
    } else if (side === "right" && a.right + GAP + t.width > vw - EDGE && a.left - GAP - t.width >= EDGE) {
      chosen = "left";
    }

    let left = 0;
    let top = 0;
    if (chosen === "top") {
      left = a.left + a.width / 2 - t.width / 2;
      top = a.top - GAP - t.height;
    } else if (chosen === "bottom") {
      left = a.left + a.width / 2 - t.width / 2;
      top = a.bottom + GAP;
    } else if (chosen === "left") {
      left = a.left - GAP - t.width;
      top = a.top + a.height / 2 - t.height / 2;
    } else {
      left = a.right + GAP;
      top = a.top + a.height / 2 - t.height / 2;
    }

    left = Math.min(Math.max(EDGE, left), Math.max(EDGE, vw - t.width - EDGE));
    top = Math.min(Math.max(EDGE, top), Math.max(EDGE, vh - t.height - EDGE));
    setPos({ left: Math.round(left), top: Math.round(top), ready: true });
  }, [open, side, label]);

  if (!label) return <>{children}</>;

  return (
    <>
      <span
        ref={anchorRef}
        className={className}
        aria-describedby={open ? id : undefined}
        onMouseEnter={scheduleOpen}
        onMouseLeave={close}
        onFocusCapture={handleFocus}
        onBlurCapture={close}
        onPointerDown={close}
      >
        {children}
      </span>
      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={tipRef}
            id={id}
            role="tooltip"
            style={{
              left: pos.left,
              top: pos.top,
              visibility: pos.ready ? "visible" : "hidden",
            }}
            className="by-tooltip fixed z-tooltip pointer-events-none select-none max-w-[232px] px-2.5 py-1 rounded-lg text-[11.5px] font-medium leading-snug text-ink-hi"
          >
            {label}
          </div>,
          document.body
        )}
    </>
  );
}
