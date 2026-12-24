import type { HTMLAttributes, ReactNode, Ref } from "react";
import { Heart, MoreHorizontal, Pause, Play, X } from "lucide-react";
import { useLibrary } from "../../stores/library";
import { usePlayer } from "../../stores/player";
import { useUI } from "../../stores/ui";
import { toggleLikeSong } from "../../lib/devicePlaylists";
import { fmtTime, shortTitle } from "../../lib/format";
import { Artwork, EqBars, ExplicitBadge } from "../primitives";
import { DownloadBadge } from "../TrackList";
import { PlayingLight } from "../RowLight";
import { FitText } from "../FitText";
import type { Track } from "../../types";

export type TrackRowDensity = "default" | "compact" | "room";

export interface TrackRowProps {
  track: Track;
  index?: number;
  density?: TrackRowDensity;
  showArtwork?: boolean;
  showAlbum?: boolean;
  /** Keep full untrimmed track title (e.g. SearchView). */
  fullTitle?: boolean;
  isCurrent?: boolean;
  isPlaying?: boolean;
  /** Enable RowLight (.tl-row) + PlayingLight glow. */
  lit?: boolean;
  /** Dim row (e.g. unmatched track in MatchedPlaylistView). */
  dimmed?: boolean;
  /** Hover-revealed Like button (default true). */
  showLike?: boolean;
  /** DownloadBadge glyph beside actions (default true). */
  showDownload?: boolean;
  /** Keep the MoreHorizontal button visible even when not hovered. */
  alwaysShowMore?: boolean;
  /** Show EqBars overlay on artwork when no index column is rendered. */
  artworkEqOverlay?: boolean;
  /** Optional click handler for the row. */
  onPlay?: () => void;
  /** Optional play/pause toggle handler when clicking the current row's play button. */
  onTogglePlay?: () => void;
  /** Context menu / MoreHorizontal trigger. */
  onMenu?: (x: number, y: number) => void;
  /** Optional quick-remove button (e.g. Room queue). */
  onRemove?: () => void;
  /** Optional RowLight hover callback. */
  onHover?: (row: HTMLElement, thumb: string) => void;
  /** Optional custom artwork slot (e.g. DownloadsView progress cover). */
  leadingSlot?: ReactNode;
  /** Optional attribution pill (e.g. Room "Added by" chip). */
  attribution?: ReactNode;
  /** Optional status column (e.g. DownloadsView / MatchedPlaylistView). */
  statusSlot?: ReactNode;
  /** Optional extra action buttons before MoreHorizontal. */
  extraActions?: ReactNode;
  /** Pass-through attributes for useDrag / useSortable (handlers, style, data-*). */
  rowProps?: HTMLAttributes<HTMLDivElement>;
  rowRef?: Ref<HTMLDivElement>;
  className?: string;
}

/**
 * Unified track row primitive shared across Library, Playlists, Album, Artist,
 * Search, Downloads, and Rooms. Supports default (60px) and compact/room (48px)
 * densities, consistent MoreHorizontal menus, non-overlapping EqBars/Play hover,
 * optional RowLight/PlayingLight, and full useDrag + useSortable pass-through.
 */
export function TrackRow({
  track,
  index,
  density = "default",
  showArtwork = true,
  showAlbum = false,
  fullTitle = false,
  isCurrent = false,
  isPlaying = false,
  lit = false,
  dimmed = false,
  showLike = true,
  showDownload = true,
  alwaysShowMore = false,
  artworkEqOverlay = false,
  onPlay,
  onTogglePlay,
  onMenu,
  onRemove,
  onHover,
  leadingSlot,
  attribution,
  statusSlot,
  extraActions,
  rowProps,
  rowRef,
  className = "",
}: TrackRowProps) {
  const liked = useLibrary((s) => (showLike ? s.liked.some((t) => t.id === track.id) : false));
  const navigate = useUI((s) => s.navigate);

  const isCompact = density === "compact" || density === "room";
  const heightCls = isCompact ? "h-[48px] px-2.5 gap-2.5" : "h-[60px] px-3 gap-3.5";
  const artCls = isCompact ? "w-9 h-9 rounded-md" : "w-[52px] h-[52px] rounded-lg";
  const titleCls = isCompact ? "text-[13.5px] font-semibold" : "text-[16px] font-semibold tracking-[-0.2px]";
  const artistCls = isCompact ? "text-[12px] text-ink-dim" : "text-[14px] text-ink-dim mt-0.5";

  const displayTitle = fullTitle ? track.title : shortTitle(track.title);

  const {
    onMouseEnter: propMouseEnter,
    onClick: propClick,
    onContextMenu: propContextMenu,
    className: propClassName,
    ...restRowProps
  } = rowProps ?? {};

  return (
    <div
      ref={rowRef}
      {...restRowProps}
      onMouseEnter={(e) => {
        propMouseEnter?.(e);
        if (onHover) onHover(e.currentTarget, track.thumb);
      }}
      onClick={(e) => {
        propClick?.(e);
        if (!e.defaultPrevented && onPlay) onPlay();
      }}
      onContextMenu={(e) => {
        propContextMenu?.(e);
        if (!e.defaultPrevented && onMenu) {
          e.preventDefault();
          e.stopPropagation();
          onMenu(e.clientX, e.clientY);
        }
      }}
      className={`${lit ? "tl-row " : ""}fit-host group flex items-center rounded-lg select-none transition-colors ${heightCls} ${
        onPlay ? "cursor-pointer" : ""
      } ${isCurrent ? "bg-ink-hi/[0.08]" : "hover:bg-ink-hi/[0.045]"} ${
        dimmed ? "opacity-45" : ""
      } ${propClassName ?? ""} ${className}`}
    >
      {lit && isCurrent && <PlayingLight thumb={track.thumb} />}

      {/* Index / EqBars / Hover Play-Pause (never overlapping) */}
      {typeof index === "number" && (
        <div
          data-ghost-hide
          className={`tl-index ${isCompact ? "w-5 text-[11.5px]" : "w-7 text-[13px]"} shrink-0 grid place-items-center text-ink-faint tabular-nums`}
        >
          {isCurrent && isPlaying ? (
            <>
              <span className="group-hover:hidden">
                <EqBars />
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (onTogglePlay) onTogglePlay();
                  else usePlayer.getState().toggle();
                }}
                className="hidden group-hover:block text-ink-hi transition-colors"
                title="Pause"
                aria-label={`Pause ${track.title}`}
              >
                <Pause className="w-3.5 h-3.5 fill-current" />
              </button>
            </>
          ) : (
            <>
              <span className={`${onPlay ? "group-hover:hidden " : ""}${isCurrent ? "text-ink-hi font-medium" : ""}`}>
                {index + 1}
              </span>
              {onPlay && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (isCurrent) {
                      if (onTogglePlay) onTogglePlay();
                      else usePlayer.getState().toggle();
                    } else {
                      onPlay();
                    }
                  }}
                  className="hidden group-hover:block text-ink-hi transition-colors"
                  title="Play"
                  aria-label={`Play ${track.title}`}
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                </button>
              )}
            </>
          )}
        </div>
      )}

      {/* Artwork or custom leading slot */}
      {leadingSlot ? (
        <span className="relative shrink-0">{leadingSlot}</span>
      ) : showArtwork ? (
        <span className="relative shrink-0">
          <Artwork src={track.thumb} className={artCls} iconClassName={isCompact ? "w-3.5 h-3.5" : "w-4 h-4"} alt="" />
          {artworkEqOverlay && isCurrent && isPlaying && (
            <span className={`absolute inset-0 grid place-items-center bg-black/50 ${isCompact ? "rounded-md" : "rounded-lg"}`}>
              <EqBars />
            </span>
          )}
        </span>
      ) : null}

      {/* Title + Artist */}
      <div className="flex-1 min-w-0">
        <div className={`flex items-center gap-1.5 text-ink-hi ${titleCls}`}>
          {track.explicit && <ExplicitBadge />}
          <FitText text={displayTitle} full={track.title} />
        </div>
        <FitText text={track.artist} className={artistCls} />
      </div>

      {/* Optional Attribution (Rooms) */}
      {attribution && <div className="shrink-0">{attribution}</div>}

      {/* Optional Album column */}
      {showAlbum && (
        <div className="tl-album w-52 min-w-0 text-xs text-ink-faint">
          {track.albumId ? (
            <button
              type="button"
              className="block max-w-full hover:text-ink hover:underline text-left transition-colors"
              onClick={(e) => {
                e.stopPropagation();
                navigate({ name: "album", param: track.albumId });
              }}
            >
              <FitText text={track.album ? shortTitle(track.album) : "Single"} full={track.album} />
            </button>
          ) : (
            <FitText text={track.album ? shortTitle(track.album) : ""} full={track.album} />
          )}
        </div>
      )}

      {/* Optional Status slot */}
      {statusSlot && <div className="tl-status shrink-0">{statusSlot}</div>}

      {/* Row Actions */}
      {(showLike || showDownload || extraActions || onRemove || onMenu) && (
        <div
          data-ghost-hide
          className={`tl-actions shrink-0 flex items-center justify-end gap-0.5 ${
            alwaysShowMore ? "" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity"
          }`}
        >
          {extraActions}
          {showLike && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleLikeSong(track);
              }}
              title={liked ? "Remove from Liked" : "Add to Liked"}
              aria-label={liked ? "Remove from Liked" : "Add to Liked"}
              className={`p-1.5 rounded-md text-ink-faint hover:text-ink-hi hover:bg-ink-hi/[0.07] transition-colors ${
                alwaysShowMore ? "opacity-0 group-hover:opacity-100 focus-within:opacity-100" : ""
              }`}
            >
              <Heart key={liked ? "liked" : "unliked"} className={`w-4 h-4 animate-icon-pop ${liked ? "fill-ink-hi text-ink-hi" : ""}`} />
            </button>
          )}
          {showDownload && (
            <span className="opacity-80">
              <DownloadBadge id={track.id} />
            </span>
          )}
          {onRemove && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRemove();
              }}
              title="Remove"
              aria-label={`Remove ${track.title}`}
              className="p-1.5 rounded-md text-ink-faint hover:text-status-danger hover:bg-ink-hi/[0.07] transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          {onMenu && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onMenu(e.clientX, e.clientY);
              }}
              title="More options"
              aria-label={`More options for ${track.title}`}
              className="tl-more p-1.5 rounded-md text-ink-faint hover:text-ink-hi hover:bg-ink-hi/[0.07] transition-colors"
            >
              <MoreHorizontal className="w-4 h-4" />
            </button>
          )}
        </div>
      )}

      {/* Duration */}
      <div className={`tl-duration ${isCompact ? "w-10 text-[11.5px]" : "w-11 text-xs"} shrink-0 text-right text-ink-faint tabular-nums`}>
        {track.duration > 0 ? fmtTime(track.duration) : "—"}
      </div>
    </div>
  );
}
