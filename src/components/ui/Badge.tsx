import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

export type StatusDotTone = "live" | "warn" | "danger" | "info" | "discord" | "neutral";

const DOT_COLORS: Record<StatusDotTone, string> = {
  live: "bg-status-live",
  warn: "bg-status-warn",
  danger: "bg-status-danger",
  info: "bg-status-info",
  discord: "bg-status-discord",
  neutral: "bg-ink-hi/45",
};

export interface BadgeProps {
  children: ReactNode;
  icon?: LucideIcon;
  /** Optional 6px semantic micro-dot (monochrome-first design rule). */
  dot?: StatusDotTone;
  /** Subtle pulsing dot (respects data-visual-active / reduce-motion). */
  pulseDot?: boolean;
  size?: "xs" | "sm";
  /** Solid monochrome accent highlight (white pill / black ink). */
  solid?: boolean;
  className?: string;
}

/**
 * Monochrome-first status pill / badge with optional 6px semantic micro-dot.
 * Keeps surfaces aligned with ByTune's monochrome shell while still signaling
 * Live, Locked, Warning, Error, or Discord state at a glance.
 */
export function Badge({
  children,
  icon: Icon,
  dot,
  pulseDot = false,
  size = "xs",
  solid = false,
  className = "",
}: BadgeProps) {
  const sizing = size === "xs" ? "h-5 px-2 text-[10.5px] gap-1.5" : "h-6 px-2.5 text-[11.5px] gap-1.5";
  const surface = solid
    ? "bg-primary text-on-primary border border-transparent"
    : "bg-ink-hi/[0.06] text-ink-hi/85 border border-[var(--border-subtle)]";

  return (
    <span
      className={`inline-flex items-center rounded-full font-semibold leading-none shrink-0 select-none ${sizing} ${surface} ${className}`}
    >
      {dot && (
        <span
          aria-hidden
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT_COLORS[dot]} ${pulseDot ? "animate-pulse" : ""}`}
        />
      )}
      {Icon && <Icon className={size === "xs" ? "w-2.5 h-2.5 shrink-0 opacity-80" : "w-3 h-3 shrink-0 opacity-80"} />}
      <span className="truncate">{children}</span>
    </span>
  );
}

export { Badge as StatusPill };
