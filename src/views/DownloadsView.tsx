/**
 * Downloads: a wall of the covers of the songs saved for offline; how many and how long, what's still
 * on the way and what failed; Play, Shuffle and the folder they're saved in. A song's cover stays grey
 * until it's saved, filling with its colour from the bottom as it downloads; each row is lit by its own
 * cover as the pointer passes, and a saved song plays on click.
 */
import type { CSSProperties } from "react";
import { AlertCircle, Check, Clock3, Download, FolderOpen, Play, RotateCcw, Shuffle, X } from "lucide-react";
import { downloadMenuItems } from "../lib/trackActions";
import { useDrag } from "../lib/dnd";
import { useLibrary, type DownloadItem } from "../stores/library";
import { usePlayer } from "../stores/player";
import { useSettings } from "../stores/settings";
import { tintHoverHandlers, useUI } from "../stores/ui";
import { cancelDownload, startDownload } from "../lib/downloads";
import { collectionFacts } from "../lib/collection";
import { fmtTime, shortTitle } from "../lib/format";
import { upgradeArtwork } from "../lib/artwork";
import { Artwork, EmptyState, IconBtn, TrackRow } from "../components/primitives";
import { CollectionHero, HERO_PLAY } from "../components/CollectionHero";
import { HERO_ROUND } from "../components/PlaylistHero";
import { useRowLight } from "../components/RowLight";
import type { Track } from "../types";

/** The cover: grey until the song is saved, filling with its colour from the bottom as it comes in. */
function DownloadCover({ item }: { item: DownloadItem }) {
  const pct = Math.round(item.progress * 100);
  return (
    <span className={`dl-cover ${item.status}`} style={{ "--fill": `${item.status === "downloading" ? pct : 0}%` } as CSSProperties}>
      <Artwork src={item.track.thumb} className="w-[52px] h-[52px] rounded-lg" iconClassName="w-4 h-4" alt="" />
      {item.status === "downloading" && (
        <>
          {item.track.thumb && (
            <span aria-hidden className="dl-fill" style={{ backgroundImage: `url(${JSON.stringify(upgradeArtwork(item.track.thumb))})` }} />
          )}
          <span className="dl-pct">{pct}%</span>
        </>
      )}
      {item.status === "done" && (
        <span aria-hidden className="dl-badge ok">
          <Check className="w-3 h-3" strokeWidth={3} />
        </span>
      )}
      {item.status === "failed" && (
        <span aria-hidden className="dl-badge fail">
          <AlertCircle className="w-3 h-3" strokeWidth={3} />
        </span>
      )}
      {item.status === "queued" && (
        <span aria-hidden className="dl-badge wait">
          <Clock3 className="w-3 h-3" strokeWidth={3} />
        </span>
      )}
    </span>
  );
}

function StatusText({ item }: { item: DownloadItem }) {
  if (item.status === "downloading") return <span className="text-accent">Downloading · {Math.round(item.progress * 100)}%</span>;
  if (item.status === "queued") return <span className="text-ink-dim">Waiting to download</span>;
  if (item.status === "failed") return <span className="text-red-400">Couldn't download</span>;
  return <span className="text-ink-faint">Saved</span>;
}

/** One download: a drag source like every other list row; a saved one plays on click. */
function DownloadRow({
  item,
  onPlay,
  onOpenMenu,
  onRemove,
  onHover,
}: {
  item: DownloadItem;
  onPlay?: () => void;
  onOpenMenu: (x: number, y: number) => void;
  onRemove: (id: string) => void;
  onHover: (row: HTMLElement, thumb: string) => void;
}) {
  const drag = useDrag({ track: item.track });
  const tint = tintHoverHandlers(item.track.thumb);
  const isCurrent = usePlayer((s) => s.queue[s.index]?.id === item.track.id);
  const playing = usePlayer((s) => s.playing);
  const busy = item.status === "downloading" || item.status === "queued";
  return (
    <TrackRow
      track={item.track}
      isCurrent={isCurrent}
      isPlaying={playing}
      lit
      showLike={false}
      showDownload={false}
      alwaysShowMore={busy}
      leadingSlot={<DownloadCover item={item} />}
      statusSlot={
        <div className="dl-status-col w-44 shrink-0 text-[13px] tabular-nums truncate">
          <StatusText item={item} />
        </div>
      }
      extraActions={
        <div onClick={(e) => e.stopPropagation()} className="flex items-center justify-end gap-0.5">
          {item.status === "failed" && (
            <IconBtn icon={RotateCcw} title="Retry download" onClick={() => void startDownload(item.track)} size="sm" />
          )}
          {busy && <IconBtn icon={X} title="Cancel download" danger onClick={() => cancelDownload(item.track.id)} size="sm" />}
          {item.status === "done" && item.path && (
            <IconBtn icon={FolderOpen} title="Show in folder" onClick={() => window.bytune?.revealPath(item.path!)} size="sm" />
          )}
          {!busy && <IconBtn icon={X} title="Remove from list" danger onClick={() => onRemove(item.track.id)} size="sm" />}
        </div>
      }
      onPlay={onPlay}
      onMenu={onOpenMenu}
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

export function DownloadsView() {
  const downloads = useLibrary((s) => s.downloads);
  const removeDownload = useLibrary((s) => s.removeDownload);
  const downloadDir = useSettings((s) => s.downloadDir);
  const openContextMenu = useUI((s) => s.openContextMenu);
  const toast = useUI((s) => s.toast);
  const rowLight = useRowLight();

  const items = Object.values(downloads).sort((a, b) => a.track.title.localeCompare(b.track.title));
  /** what's saved, in the page's order: what Play plays */
  const saved: Track[] = items.filter((i) => i.status === "done").map((i) => i.track);
  const failedCount = items.filter((i) => i.status === "failed").length;
  const activeCount = items.filter((i) => i.status === "downloading" || i.status === "queued").length;
  const facts = collectionFacts(saved);

  const play = (index: number, shuffle = false): void => {
    if (!saved.length) return;
    if (shuffle) usePlayer.setState({ shuffle: true });
    usePlayer.getState().playQueue(saved, index, "__downloads__");
  };

  const openFolder = (): void => {
    const b = window.bytune;
    if (!b) return;
    if (downloadDir) {
      void b.openPath(downloadDir);
    } else {
      void b
        .defaultDownloadDir()
        .then((dir) => b.openPath(dir))
        .catch(() => toast("Couldn't open the downloads folder", "error"));
    }
  };

  return (
    <div className="pb-14">
      <CollectionHero
        icon={Download}
        kind="Saved for offline"
        title="Downloads"
        covers={items.map((i) => i.track.thumb)}
        facts={
          <>
            {saved.length ? [facts.songs, facts.length].filter(Boolean).join(" · ") : "Nothing saved yet"}
            {activeCount > 0 && <span className="text-white"> · {activeCount} on the way</span>}
            {failedCount > 0 && <span className="text-red-300"> · {failedCount} couldn't download</span>}
          </>
        }
      >
        <button type="button" className={HERO_PLAY} aria-label="Play Downloads" disabled={!saved.length} onClick={() => play(0)}>
          <Play className="w-5 h-5 fill-current" />
          Play
        </button>
        <button
          type="button"
          className={HERO_ROUND}
          aria-label="Shuffle"
          title="Shuffle"
          disabled={!saved.length}
          onClick={() => play(Math.floor(Math.random() * saved.length), true)}
        >
          <Shuffle className="w-5 h-5" />
        </button>
        <button type="button" className={HERO_ROUND} aria-label="Open the downloads folder" title="Open folder" onClick={openFolder}>
          <FolderOpen className="w-5 h-5" />
        </button>
      </CollectionHero>

      {items.length === 0 ? (
        <div className="mt-6">
          <EmptyState
            icon={Download}
            title="No downloads yet"
            body='Right-click any song and choose "Download", or use the download arrow on a song row. Its cover joins the wall above once it starts.'
          />
        </div>
      ) : (
        <div className="relative mt-6" onMouseLeave={rowLight.leave}>
          {rowLight.light}
          {items.map((item) => (
            <DownloadRow
              key={item.track.id}
              item={item}
              onPlay={item.status === "done" ? () => play(saved.findIndex((t) => t.id === item.track.id)) : undefined}
              onOpenMenu={(x, y) => openContextMenu(x, y, downloadMenuItems(item.track, item.path))}
              onRemove={removeDownload}
              onHover={rowLight.hover}
            />
          ))}
        </div>
      )}
    </div>
  );
}
