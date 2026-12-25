/**
 * A collection as a small stack of its covers (a folder's playlists, Local Music's folders, an
 * album): up to three sleeves, the first on top and the others peeking out behind it. Hovering fans
 * them out and lights the stack from below with its top cover. Motion lives in index.css (.stack-*).
 */
import { useState, type HTMLAttributes } from "react";
import { AlertTriangle, MoreHorizontal, Music2, Play, type LucideIcon } from "lucide-react";
import { DitherGlow } from "./DitherGlow";
import { SoftShadow } from "./SoftShadow";
import { FitText } from "./FitText";
import { PlayOverlay } from "./primitives";
import { upgradeArtwork } from "../lib/artwork";
import { useSmoothCovers } from "../lib/smoothCovers";
import { useViewport } from "../lib/viewport";

/** At the same size as everywhere else a cover shows, so it downloads once. */
const bg = (src: string): string => `url(${JSON.stringify(upgradeArtwork(src))})`;
/** A sleeve's shadow (index.css .stack-sleeve), drawn without rings. */
const SLEEVE_SHADOW = [{ x: 0, y: 14, blur: 34, alpha: 0.5 }];

export function CoverStack({
  covers,
  title,
  subtitle,
  onOpen,
  onPlay,
  onMenu,
  lit,
  warn,
  fallback: Fallback = Music2,
  rootProps,
}: {
  covers: ReadonlyArray<string | null | undefined>;
  title: string;
  subtitle: string;
  onOpen: () => void;
  onPlay?: () => void;
  /** its options, from a round … button on the stack */
  onMenu?: (x: number, y: number) => void;
  /** something is being dragged over it that it would take */
  lit?: boolean;
  /** it needs attention (a local folder that can't be reached): an amber mark, the subtitle in amber */
  warn?: boolean;
  /** drawn on the sleeve when there's no cover */
  fallback?: LucideIcon;
  /** the root's drag source / drop target / context-menu handlers */
  rootProps?: HTMLAttributes<HTMLDivElement>;
}) {
  useSmoothCovers((s) => s.version); // ByTune's own sleeves, once smooth (upgradeArtwork)
  const { isCompact, isMedium } = useViewport();
  const shown = [...new Set(covers.filter((c): c is string => !!c))].slice(0, 3);
  // The light under the stack is drawn the first time it's wanted (hover, focus, a drag over it), not
  // for every card on the page up front.
  const [woken, setWoken] = useState(false);

  if (isCompact || isMedium) {
    return (
      <div
        {...rootProps}
        className={`group flex items-center gap-3 p-2 pr-2 rounded-xl border transition-colors min-w-0 select-none ${
          lit
            ? "border-accent/60 bg-ink-hi/[0.11] ring-2 ring-accent/40"
            : "border-white/[0.06] bg-ink-hi/[0.04] hover:bg-ink-hi/[0.08] active:bg-ink-hi/[0.11]"
        }`}
      >
        <button
          type="button"
          onClick={onOpen}
          aria-label={`Open ${title}`}
          className="flex items-center gap-3 min-w-0 flex-1 text-left focus:outline-none"
        >
          <span className="relative w-[52px] h-[52px] shrink-0 rounded-lg overflow-hidden bg-ink-hi/[0.06] art-hairline grid place-items-center">
            {shown[0] ? (
              <img
                src={upgradeArtwork(shown[0])}
                alt=""
                className="w-full h-full object-cover"
              />
            ) : (
              <Fallback className="w-5 h-5 text-ink-hi/35" />
            )}
            {warn && (
              <span
                className="absolute bottom-1 right-1 w-5 h-5 rounded-full bg-black/75 text-amber-400 grid place-items-center"
                aria-hidden
              >
                <AlertTriangle className="w-3 h-3" />
              </span>
            )}
          </span>
          <span className="min-w-0 flex-1">
            <FitText text={title} className="text-[14.5px] font-semibold text-ink-hi leading-snug" />
            <span className={`block text-[12.5px] truncate mt-0.5 ${warn ? "text-amber-400/90" : "text-ink-dim"}`}>
              {subtitle}
            </span>
          </span>
        </button>

        {(onPlay || onMenu) && (
          <div className="shrink-0 flex items-center gap-1">
            {onPlay && (
              <button
                type="button"
                aria-label={`Play ${title}`}
                title={`Play ${title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onPlay();
                }}
                className="w-9 h-9 grid place-items-center rounded-full bg-ink-hi/[0.08] text-ink-hi hover:bg-ink-hi/[0.16] active:scale-90 transition-all"
              >
                <Play className="w-4 h-4 fill-current translate-x-[0.5px]" />
              </button>
            )}
            {onMenu && (
              <button
                type="button"
                aria-label={`Options for ${title}`}
                title="More options"
                onClick={(e) => {
                  e.stopPropagation();
                  onMenu(e.clientX, e.clientY);
                }}
                className="w-9 h-9 grid place-items-center rounded-full text-ink-dim hover:text-ink-hi hover:bg-ink-hi/[0.08] active:scale-90 transition-all"
              >
                <MoreHorizontal className="w-4 h-4" />
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      {...rootProps}
      className={`stack-card group ${lit ? "is-lit" : ""}`}
      onPointerEnter={(e) => {
        setWoken(true);
        rootProps?.onPointerEnter?.(e);
      }}
      onFocus={(e) => {
        setWoken(true);
        rootProps?.onFocus?.(e);
      }}
    >
      <div className="stack-art">
        {shown[0] && (
          <DitherGlow
            className="stack-light"
            active={woken || !!lit}
            // Added light: blended see-through onto the panel it stepped one shade at a time (lib/ditherGlow).
            spec={{ src: upgradeArtwork(shown[0]), blur: 28, saturate: 1.6, fit: "fill", add: true, opacity: 0.6 }}
          />
        )}
        <button type="button" onClick={onOpen} aria-label={`Open ${title}`} className="stack-open">
          {shown.length ? (
            shown.map((src, i) => (
              <span key={src} className={`stack-sleeve s${i}`} style={{ backgroundImage: bg(src), zIndex: 3 - i }}>
                <SoftShadow shadows={SLEEVE_SHADOW} radius={12} />
              </span>
            ))
          ) : (
            <span className="stack-sleeve s0 grid place-items-center">
              <SoftShadow shadows={SLEEVE_SHADOW} radius={12} />
              <Fallback className="w-8 h-8 text-ink-hi/25" />
            </span>
          )}
        </button>
        {warn && (
          <span className="stack-warn" aria-hidden>
            <AlertTriangle className="w-3.5 h-3.5" />
          </span>
        )}
        {onMenu && (
          <button
            type="button"
            aria-label={`Options for ${title}`}
            title="More options"
            className="stack-menu"
            onClick={(e) => {
              e.stopPropagation();
              onMenu(e.clientX, e.clientY);
            }}
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>
        )}
        {onPlay && (
          <span className="stack-play">
            <PlayOverlay title={`Play ${title}`} onClick={onPlay} />
          </span>
        )}
      </div>
      <button type="button" tabIndex={-1} onClick={onOpen} className="block w-full min-w-0 text-left mt-3">
        <FitText text={title} className="text-[15px] font-semibold text-ink-hi" />
        <span className={`block text-[13px] mt-0.5 ${warn ? "text-amber-400/90" : "text-ink-dim"}`}>{subtitle}</span>
      </button>
    </div>
  );
}
