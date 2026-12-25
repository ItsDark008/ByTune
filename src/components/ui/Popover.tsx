import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { POPOVER_SHADOW, SoftShadow } from "../SoftShadow";

export interface PopoverProps {
  open: boolean;
  onClose: () => void;
  /** Bounding rect to anchor against (takes priority if provided). */
  anchorRect?: DOMRect | null;
  /** Ref to anchor element (measured on open / resize). */
  anchorRef?: React.RefObject<HTMLElement | null>;
  align?: "start" | "end";
  /** Vertical gap between anchor and popover in px (default 8). */
  offset?: number;
  ariaLabel?: string;
  /** Corner radius in px for SoftShadow alignment (default 16). */
  radius?: number;
  className?: string;
  children: ReactNode;
}

const VIEWPORT_PAD = 12;

/**
 * Unified anchored Popover primitive.
 * - Portals into document.body at z-popover (--z-popover: 60).
 * - Clamps within the viewport and flips above the anchor when near the bottom.
 * - Uses opaque .surface-sheet + SoftShadow (no nested backdrop-filter).
 * - Closes on outside pointerdown and capture-phase Escape.
 */
export function Popover({
  open,
  onClose,
  anchorRect,
  anchorRef,
  align = "end",
  offset = 8,
  ariaLabel,
  radius = 16,
  className = "",
  children,
}: PopoverProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [pos, setPos] = useState<{ left: number; top: number; ready: boolean }>({
    left: 0,
    top: 0,
    ready: false,
  });

  useLayoutEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    const rect = anchorRect ?? anchorRef?.current?.getBoundingClientRect() ?? null;
    if (!panel || !rect) return;

    const place = (): void => {
      const pw = panel.offsetWidth || 260;
      const ph = panel.offsetHeight || 200;
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      let left = align === "end" ? rect.right - pw : rect.left;
      left = Math.max(VIEWPORT_PAD, Math.min(left, vw - pw - VIEWPORT_PAD));

      let top = rect.bottom + offset;
      if (top + ph > vh - VIEWPORT_PAD && rect.top - offset - ph >= VIEWPORT_PAD) {
        top = rect.top - offset - ph;
      } else {
        top = Math.max(VIEWPORT_PAD, Math.min(top, vh - ph - VIEWPORT_PAD));
      }

      setPos({ left: Math.round(left), top: Math.round(top), ready: true });
    };

    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, anchorRect, anchorRef, align, offset]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      onCloseRef.current();
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, anchorRef]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={ariaLabel}
      data-closes-on-back
      style={{
        left: `${pos.left}px`,
        top: `${pos.top}px`,
        borderRadius: `${radius}px`,
        visibility: pos.ready ? "visible" : "hidden",
      }}
      className={`fixed z-popover isolate surface-sheet p-2.5 animate-menu-in ${className}`}
    >
      <SoftShadow shadows={POPOVER_SHADOW} radius={radius} />
      {children}
    </div>,
    document.body
  );
}
