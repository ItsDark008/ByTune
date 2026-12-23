import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

export interface SegmentedOption<K extends string> {
  key: K;
  label: string;
  icon?: LucideIcon;
  badge?: number | string;
  disabled?: boolean;
}

export interface SegmentedControlProps<K extends string> {
  options: ReadonlyArray<SegmentedOption<K>>;
  value: K;
  onChange: (key: K) => void;
  /** "pill": solid white active pill (Replay, Room, NowPlaying). "subtle": translucent pill (Settings). */
  variant?: "pill" | "subtle";
  size?: "sm" | "md";
  /** Stretch options to equal width. */
  fullWidth?: boolean;
  /** Render ARIA radiogroup/radio semantics with arrow-key navigation (used by Settings Choice). */
  asRadioGroup?: boolean;
  ariaLabel?: string;
  className?: string;
}

/**
 * Unified segmented tab / choice control with a smooth sliding indicator.
 * Replaces PeriodSwitch, Settings Choice, NowPlaying FsModeSwitch, and Room feed tabs.
 */
export function SegmentedControl<K extends string>({
  options,
  value,
  onChange,
  variant = "pill",
  size = "md",
  fullWidth = false,
  asRadioGroup = false,
  ariaLabel,
  className = "",
}: SegmentedControlProps<K>) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [thumb, setThumb] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  const measure = () => {
    const track = trackRef.current;
    const activeEl = itemRefs.current[value];
    if (!track || !activeEl) return;
    setThumb({
      left: activeEl.offsetLeft,
      width: activeEl.offsetWidth,
      ready: true,
    });
  };

  useLayoutEffect(measure, [value, options.length, size, fullWidth]);

  useEffect(() => {
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(track);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, options.length]);

  const heightCls = size === "sm" ? "h-7 px-2.5 text-[12px]" : "h-8 px-3.5 text-[13px]";
  const radiusCls = variant === "pill" ? "rounded-full" : "rounded-[10px]";
  const trackRadiusCls = variant === "pill" ? "rounded-full" : "rounded-[12px]";

  const activeIdx = Math.max(0, options.findIndex((o) => o.key === value));
  const moveRadio = (nextIdx: number): void => {
    const to = (nextIdx + options.length) % options.length;
    const opt = options[to];
    if (!opt || opt.disabled) return;
    onChange(opt.key);
    itemRefs.current[opt.key]?.focus();
  };

  return (
    <div
      ref={trackRef}
      role={asRadioGroup ? "radiogroup" : "tablist"}
      aria-label={ariaLabel}
      className={`relative inline-flex items-center p-[3px] bg-ink-hi/[0.06] border border-[var(--border-subtle)] select-none ${trackRadiusCls} ${
        fullWidth ? "w-full" : ""
      } ${className}`}
    >
      {thumb.ready && (
        <span
          aria-hidden
          className={`pointer-events-none absolute top-[3px] bottom-[3px] left-0 transition-transform duration-200 ease-out ${radiusCls} ${
            variant === "pill" ? "bg-primary shadow-elev" : "bg-ink-hi/[0.15]"
          }`}
          style={{
            width: `${thumb.width}px`,
            transform: `translate3d(${thumb.left}px, 0, 0)`,
          }}
        />
      )}

      {options.map((opt, idx) => {
        const active = opt.key === value;
        const Icon = opt.icon;
        const showBadge = opt.badge !== undefined && opt.badge !== 0 && opt.badge !== "";
        return (
          <button
            key={opt.key}
            ref={(el) => {
              itemRefs.current[opt.key] = el;
            }}
            type="button"
            role={asRadioGroup ? "radio" : "tab"}
            aria-checked={asRadioGroup ? active : undefined}
            aria-selected={asRadioGroup ? undefined : active}
            tabIndex={asRadioGroup ? (idx === activeIdx ? 0 : -1) : undefined}
            disabled={opt.disabled}
            onClick={() => {
              if (!opt.disabled && opt.key !== value) onChange(opt.key);
            }}
            onKeyDown={
              asRadioGroup
                ? (e) => {
                    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                      e.preventDefault();
                      moveRadio(idx + 1);
                    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                      e.preventDefault();
                      moveRadio(idx - 1);
                    }
                  }
                : undefined
            }
            className={`relative z-10 inline-flex items-center justify-center gap-1.5 font-medium whitespace-nowrap transition-colors duration-150 disabled:opacity-40 disabled:pointer-events-none ${heightCls} ${radiusCls} ${
              fullWidth ? "flex-1 min-w-0" : ""
            } ${
              active
                ? variant === "pill"
                  ? "text-on-primary font-semibold"
                  : "text-ink-hi font-semibold"
                : "text-ink-dim hover:text-ink-hi"
            }`}
          >
            {Icon && <Icon className={size === "sm" ? "w-3.5 h-3.5 shrink-0" : "w-4 h-4 shrink-0"} />}
            <span className="truncate">{opt.label}</span>
            {showBadge && (
              <span
                className={`inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full text-[10px] font-bold tabular-nums leading-none ${
                  active && variant === "pill"
                    ? "bg-on-primary/15 text-on-primary"
                    : "bg-ink-hi/[0.14] text-ink-hi"
                }`}
              >
                {opt.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
