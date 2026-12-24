import { Fragment } from "react";
import { AlertCircle, Check, Loader2, Play } from "lucide-react";
import { useLibrary } from "../stores/library";
import { usePlayer } from "../stores/player";
import { tintHoverHandlers, useUI, type MenuItem } from "../stores/ui";
import { trackMenuItems } from "../lib/trackActions";
import { useDrag } from "../lib/dnd";
import { EmptyState } from "./primitives";
import { TrackRow } from "./ui/TrackRow";
import { useRowLight } from "./RowLight";
import type { Track } from "../types";

/** Download state glyph for a track row — spinner / green check / red fail. */
export function DownloadBadge({ id }: { id: string }) {
  const dl = useLibrary((s) => s.downloads[id]);
  if (!dl) return null;
  if (dl.status === "downloading") {
    return (
      <span className="p-1.5 rounded-md text-ink-hi" title="Downloading…">
        <Loader2 className="w-4 h-4 animate-spin" />
      </span>
    );
  }
  if (dl.status === "done") {
    return (
      <span className="p-1.5 rounded-md text-status-live" title="Downloaded">
        <Check className="w-4 h-4" />
      </span>
    );
  }
  return (
    <span className="p-1.5 rounded-md text-status-danger" title="Download failed">
      <AlertCircle className="w-4 h-4" />
    </span>
  );
}

interface TrackListRowProps {
  track: Track;
  index: number;
  isCurrent: boolean;
  isPlaying: boolean;
  onPlay: (index: number) => void;
  menuFor: (track: Track) => MenuItem[];
  showAlbum: boolean;
  /** the pointer came onto this row: the list's light moves to it */
  onHover: (row: HTMLElement, thumb: string) => void;
}

function TrackListRow({ track, index, isCurrent, isPlaying, onPlay, menuFor, showAlbum, onHover }: TrackListRowProps) {
  const openContextMenu = useUI((s) => s.openContextMenu);
  const drag = useDrag({ track });
  const tint = tintHoverHandlers(track.thumb);

  return (
    <TrackRow
      track={track}
      index={index}
      isCurrent={isCurrent}
      isPlaying={isPlaying}
      lit
      showAlbum={showAlbum}
      onPlay={() => onPlay(index)}
      onMenu={(x, y) => openContextMenu(x, y, menuFor(track))}
      onHover={onHover}
      rowProps={{
        ...drag.props,
        onMouseEnter: () => tint.onMouseEnter(),
        onMouseLeave: tint.onMouseLeave,
        className: drag.dragging ? "opacity-40" : undefined,
      }}
    />
  );
}

interface TrackListProps {
  tracks: Track[];
  onPlay?: (index: number) => void;
  /** The sidebar row these songs play from (the player's playingFrom). */
  from?: string;
  showAlbum?: boolean;
  showHeader?: boolean;
  menuFor?: (track: Track) => MenuItem[];
  emptyLabel?: string;
  emptyTitle?: string;
}

export function TrackList({
  tracks,
  onPlay,
  from,
  showAlbum = true,
  showHeader = true,
  menuFor = trackMenuItems,
  emptyLabel,
  emptyTitle = "Nothing here yet",
}: TrackListProps) {
  const currentId = usePlayer((s) => s.queue[s.index]?.id ?? null);
  const playing = usePlayer((s) => s.playing);
  const playQueue = usePlayer((s) => s.playQueue);
  const play = onPlay ?? ((i: number) => playQueue(tracks, i, from));
  const rowLight = useRowLight();

  if (!tracks.length) {
    return <EmptyState icon={Play} title={emptyTitle} body={emptyLabel ?? "Tracks will appear here."} />;
  }

  return (
    <div className="tl">
      {showHeader && (
        <div className="tl-header flex items-center gap-3 px-3 pb-2.5 mb-1 border-b border-ink-hi/[0.06] text-[10.5px] font-semibold uppercase tracking-[0.14em] text-ink-ghost">
          <div className="w-7 shrink-0">#</div>
          <div className="w-[52px] shrink-0" />
          <div className="flex-1 min-w-0">Title</div>
          {showAlbum && <div className="tl-album w-52 shrink-0">Album</div>}
          <div className="w-[88px] shrink-0" />
          <div className="w-11 shrink-0 text-right">Time</div>
        </div>
      )}
      <div className="relative" onMouseLeave={rowLight.leave}>
        {rowLight.light}
        {tracks.map((track, i) => (
          <Fragment key={`${track.id}-${i}`}>
            <TrackListRow
              track={track}
              index={i}
              isCurrent={track.id === currentId}
              isPlaying={playing}
              onPlay={play}
              menuFor={menuFor}
              showAlbum={showAlbum}
              onHover={rowLight.hover}
            />
            {i < tracks.length - 1 && <div className="h-px bg-ink-hi/[0.05] ml-[120px] mr-3" />}
          </Fragment>
        ))}
      </div>
    </div>
  );
}
