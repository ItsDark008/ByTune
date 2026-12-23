import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

export interface PageHeaderProps {
  title: string;
  subtitle?: string;
  icon?: LucideIcon;
  meta?: ReactNode;
  actions?: ReactNode;
  compact?: boolean;
  className?: string;
}

/**
 * Unified non-hero page header used across Explore, Podcasts, Replay,
 * Settings panes, and Room Lobby.
 */
export function PageHeader({
  title,
  subtitle,
  icon: Icon,
  meta,
  actions,
  compact = false,
  className = "",
}: PageHeaderProps) {
  return (
    <header className={`flex flex-wrap items-end justify-between gap-4 ${compact ? "pb-3" : "pt-2 pb-5"} ${className}`}>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-3 min-w-0">
          {Icon && (
            <Icon
              className={`shrink-0 text-ink-hi/80 ${compact ? "w-5 h-5" : "w-7 h-7"}`}
              aria-hidden
            />
          )}
          <h1
            className={`font-display font-extrabold text-ink-hi leading-tight truncate ${
              compact ? "text-[24px] tracking-[-0.025em]" : "text-[34px] tracking-[-0.03em]"
            }`}
          >
            {title}
          </h1>
          {meta && <div className="flex items-center gap-2 shrink-0">{meta}</div>}
        </div>
        {subtitle && (
          <p className={`text-ink-dim leading-relaxed ${compact ? "text-[12.5px] mt-1" : "text-[13.5px] mt-1.5"}`}>
            {subtitle}
          </p>
        )}
      </div>
      {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
    </header>
  );
}
