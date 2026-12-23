import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useUI } from "../../stores/ui";
import { SHEET_SHADOW, SoftShadow } from "../SoftShadow";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

const SIZE_CLASSES = {
  sm: "w-[min(420px,calc(100vw-48px))]",
  md: "w-[min(520px,calc(100vw-48px))]",
  lg: "w-[min(640px,calc(100vw-48px))]",
  custom: "",
} as const;

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  subtitle?: string;
  ariaLabel?: string;
  size?: keyof typeof SIZE_CLASSES;
  /** Corner radius in px for SoftShadow alignment (default 20). */
  radius?: number;
  /** Show close X button in header when title is provided (default true). */
  showCloseButton?: boolean;
  /** Close when pressing Escape (default true). */
  closeOnEscape?: boolean;
  /** Close when pressing outside the sheet (default true). */
  closeOnBackdrop?: boolean;
  /** Render danger accent on title. */
  danger?: boolean;
  /** Optional footer slot rendered below body. */
  footer?: ReactNode;
  /** Extra classes on the sheet container. */
  className?: string;
  children: ReactNode;
}

/**
 * Unified ByTune Modal primitive.
 * - Always portals into document.body at z-modal (--z-modal: 120).
 * - Balanced Native Glass: opaque .surface-sheet + SoftShadow + flat scrim (no backdrop-blur).
 * - Registers with useUI.pushModal() so global shortcuts and fullscreen idle pause while open.
 * - Traps Tab focus inside the sheet and restores prior focus on close.
 * - Handles Escape in capture phase with stopPropagation() so underlying layers never close.
 */
export function Modal({
  open,
  onClose,
  title,
  subtitle,
  ariaLabel,
  size = "md",
  radius = 20,
  showCloseButton = true,
  closeOnEscape = true,
  closeOnBackdrop = true,
  danger = false,
  footer,
  className = "",
  children,
}: ModalProps) {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Register modal lock in useUI store.
  useEffect(() => {
    if (!open) return;
    return useUI.getState().pushModal();
  }, [open]);

  // Focus trap, focus restoration, and capture-phase Escape handling.
  useEffect(() => {
    if (!open) return;
    const activeEl = document.activeElement as HTMLElement | null;
    const previouslyFocused = activeEl && typeof activeEl.focus === "function" ? activeEl : null;

    const focusTimer = window.setTimeout(() => {
      const sheet = sheetRef.current;
      if (!sheet) return;
      if (sheet.contains(document.activeElement)) return;
      const first = sheet.querySelector<HTMLElement>("[data-autofocus]") ?? sheet.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      if (first) first.focus();
      else sheet.focus();
    }, 20);

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape" && closeOnEscape) {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === "Tab") {
        const sheet = sheetRef.current;
        if (!sheet) return;
        const focusables = Array.from(sheet.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
          (el) => el.offsetParent !== null || el === document.activeElement
        );
        if (focusables.length === 0) {
          e.preventDefault();
          sheet.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !sheet.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !sheet.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener("keydown", onKeyDown, true);
      if (previouslyFocused && previouslyFocused.isConnected) {
        previouslyFocused.focus();
      }
    };
  }, [open, closeOnEscape]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      className="fixed inset-0 z-modal grid place-items-center p-6 animate-fade-in"
      style={{ background: "var(--bg-scrim)" }}
      onMouseDown={(e) => {
        if (closeOnBackdrop && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel ?? title}
        tabIndex={-1}
        style={{ borderRadius: `${radius}px` }}
        className={`relative isolate surface-sheet p-6 max-h-[calc(100vh-48px)] flex flex-col animate-pop-in ${SIZE_CLASSES[size]} ${className}`}
      >
        <SoftShadow shadows={SHEET_SHADOW} radius={radius} />

        {(title || subtitle || (showCloseButton && title !== undefined)) && (
          <div className="flex items-start justify-between gap-3 mb-4 shrink-0">
            <div className="min-w-0">
              {title && (
                <h2
                  className={`font-display text-[18px] font-bold tracking-tight leading-snug ${
                    danger ? "text-red-300" : "text-ink-hi"
                  }`}
                >
                  {title}
                </h2>
              )}
              {subtitle && <p className="text-[13px] text-ink-dim mt-1 leading-relaxed">{subtitle}</p>}
            </div>
            {showCloseButton && (
              <button
                type="button"
                aria-label="Close"
                onClick={onClose}
                className="shrink-0 p-1.5 -mr-1 -mt-1 rounded-lg text-ink-faint hover:text-ink-hi hover:bg-ink-hi/[0.06] transition-colors active:scale-90"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        )}

        <div className="min-h-0 flex-1">{children}</div>

        {footer && <div className="mt-5 pt-1 flex items-center justify-end gap-2 shrink-0">{footer}</div>}
      </div>
    </div>,
    document.body
  );
}
