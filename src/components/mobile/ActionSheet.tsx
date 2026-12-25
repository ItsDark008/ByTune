/**
 * Native iOS-style Bottom Action Sheet used by `ContextMenu` on `compact`
 * viewports. Supports subject header, nested submenu drill-down, swipe-down
 * to dismiss, Escape to close, and safe-area bottom inset.
 */
import { Fragment, useEffect, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight } from "lucide-react";
import { Artwork } from "../primitives";
import { attachEdgeSwipeBack, triggerLightHaptic } from "../../lib/edgeSwipeBack";
import type { ContextMenuState, MenuItem } from "../../stores/ui";

interface StackFrame {
  title?: string;
  items: MenuItem[];
}

export function ActionSheet({
  menu,
  onClose,
}: {
  menu: ContextMenuState;
  onClose: () => void;
}) {
  const [stack, setStack] = useState<StackFrame[]>([]);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const dragStartY = useRef<number | null>(null);
  const [dragOffset, setDragOffset] = useState(0);

  useEffect(() => {
    setStack([]);
    setDragOffset(0);
  }, [menu]);

  useEffect(() => triggerLightHaptic(), []);

  // Allow left-edge swipe-back to pop nested ActionSheet submenus.
  useEffect(() => {
    const el = sheetRef.current;
    if (!el || stack.length === 0) return;
    return attachEdgeSwipeBack({
      surfaceEl: el,
      getAction: () => (stack.length > 0 ? "nav-back" : "none"),
      onCommit: () => setStack((prev) => prev.slice(0, -1)),
    });
  }, [stack.length]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (stack.length > 0) setStack((prev) => prev.slice(0, -1));
        else onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stack.length, onClose]);

  const current = stack[stack.length - 1];
  const visibleItems = current ? current.items : menu.items;
  const subject = !current ? menu.items.find((i) => i.subject)?.subject : undefined;

  const onGrabberDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    dragStartY.current = e.clientY;
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onGrabberMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (dragStartY.current === null) return;
    const dy = e.clientY - dragStartY.current;
    setDragOffset(dy > 0 ? dy : 0);
  };
  const onGrabberEnd = (): void => {
    if (dragOffset > 64) {
      onClose();
    } else {
      setDragOffset(0);
    }
    dragStartY.current = null;
  };

  return (
    <div
      className="fixed inset-0 z-context flex flex-col justify-end"
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* Dimmed scrim */}
      <button
        type="button"
        aria-label="Close menu"
        onClick={onClose}
        className="absolute inset-0 bg-black/60 backdrop-blur-[2px] animate-fade-in"
      />

      {/* Bottom sheet */}
      <div
        ref={sheetRef}
        role="menu"
        aria-label={current?.title || subject?.title || "Actions"}
        className="relative z-10 w-full rounded-t-[24px] bg-[#18181b] border-t border-white/10 max-h-[82vh] flex flex-col shadow-float animate-rise-in"
        style={{
          transform: dragOffset > 0 ? `translateY(${dragOffset}px)` : undefined,
          transition: dragStartY.current === null ? "transform 180ms ease" : "none",
          paddingBottom: "calc(12px + var(--safe-bottom))",
          paddingLeft: "var(--safe-left)",
          paddingRight: "var(--safe-right)",
        }}
      >
        {/* Drag grabber */}
        <div
          className="shrink-0 pt-2.5 pb-1.5 flex justify-center touch-none cursor-grab"
          onPointerDown={onGrabberDown}
          onPointerMove={onGrabberMove}
          onPointerUp={onGrabberEnd}
          onPointerCancel={onGrabberEnd}
        >
          <span className="w-10 h-1 rounded-full bg-white/25" />
        </div>

        {/* Submenu back header */}
        {current && (
          <div className="shrink-0 flex items-center gap-2 px-3 pb-2 border-b border-white/[0.08]">
            <button
              type="button"
              onClick={() => setStack((prev) => prev.slice(0, -1))}
              className="flex items-center gap-1 min-h-[40px] px-2 -ml-1 rounded-xl text-[14px] font-medium text-ink-hi/85 active:bg-white/10"
            >
              <ChevronLeft className="w-4 h-4" />
              <span>Back</span>
            </button>
            {current.title && (
              <span className="text-[14px] font-semibold text-ink-hi truncate">
                {current.title}
              </span>
            )}
          </div>
        )}

        {/* Subject header */}
        {subject && (
          <div className="shrink-0 flex items-center gap-3 px-4 pt-1 pb-3 border-b border-white/[0.08]">
            <Artwork
              src={subject.thumb ?? ""}
              rounded={subject.round ? "rounded-full" : "rounded-lg"}
              className="w-11 h-11 shrink-0"
              iconClassName="w-4 h-4"
              alt=""
            />
            <div className="min-w-0 flex-1">
              <div className="text-[15px] font-bold text-ink-hi truncate">{subject.title}</div>
              {subject.subtitle && (
                <div className="text-[12.5px] text-ink-dim truncate mt-0.5">{subject.subtitle}</div>
              )}
            </div>
          </div>
        )}

        {/* Action rows */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-2 py-2">
          {visibleItems.map((item, i) => {
            if (item.subject) return null;
            const sep = item.separatorBefore && i > 0 ? (
              <div key={`sep-${i}`} role="separator" className="h-px my-1.5 mx-2 bg-white/[0.08]" />
            ) : null;

            if (item.node) {
              return (
                <Fragment key={`node-${i}`}>
                  {sep}
                  <div className="px-2 py-1">{item.node}</div>
                </Fragment>
              );
            }
            if (item.header) {
              return (
                <Fragment key={`hdr-${i}`}>
                  {sep}
                  <div className="px-3 pt-2.5 pb-1 text-[12px] font-semibold text-ink-dim">
                    {item.label}
                  </div>
                </Fragment>
              );
            }

            const Icon = item.icon;
            const hasChildren = !!item.children?.length;
            const isChoice = item.checked !== undefined;

            return (
              <Fragment key={`${item.label ?? "item"}-${i}`}>
                {sep}
                <button
                  type="button"
                  role={isChoice ? (item.toggle ? "menuitemcheckbox" : "menuitemradio") : "menuitem"}
                  aria-checked={isChoice ? item.checked : undefined}
                  disabled={item.disabled}
                  onClick={() => {
                    if (hasChildren) {
                      setStack((prev) => [...prev, { title: item.label, items: item.children! }]);
                      return;
                    }
                    item.action?.();
                    onClose();
                  }}
                  className={`w-full min-h-[48px] px-3.5 py-2 rounded-xl flex items-center gap-3 text-left transition-colors active:bg-white/10 disabled:opacity-40 ${
                    item.danger ? "text-[#ff8589]" : "text-ink-hi"
                  }`}
                >
                  {Icon && (
                    <Icon
                      className={`w-5 h-5 shrink-0 ${item.danger ? "opacity-90" : "opacity-75"} ${item.iconClassName ?? ""}`}
                    />
                  )}
                  <span className="min-w-0 flex-1 flex flex-col">
                    <span className="text-[15px] font-medium truncate">{item.label}</span>
                    {item.note && (
                      <span className="text-[12px] text-ink-dim truncate mt-0.5">{item.note}</span>
                    )}
                  </span>
                  {item.checked && <Check className="w-5 h-5 shrink-0 text-ink-hi" strokeWidth={2.5} />}
                  {hasChildren && <ChevronRight className="w-4 h-4 shrink-0 opacity-50" />}
                </button>
              </Fragment>
            );
          })}
        </div>

        {/* Cancel button */}
        <div className="shrink-0 px-3 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="w-full h-12 rounded-2xl bg-white/[0.08] text-[15px] font-semibold text-ink-hi active:bg-white/[0.14] transition-colors"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
