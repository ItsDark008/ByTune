/**
 * A remote (YouTube) playlist page — the detail screen for a
 * playlist browse: full-bleed cover hero with the curator/views credit line
 * and the "PLAYLIST • N TRACKS" metadata line, shuffle + play controls, then
 * the playlist's own numbered track rows.
 */
import { useEffect, useState } from "react";
import { FileDown, MoreHorizontal, Play, Plus, Shuffle } from "lucide-react";
import { ErrorState, HeroSkeleton, ListSkeleton, TrackRow } from "../components/primitives";
import { HERO_PILL, HERO_ROUND, PlaylistHero } from "../components/PlaylistHero";
import { trackMenuItems } from "../lib/trackActions";
import { downloadAll } from "../lib/downloads";
import { copyLink, exportPlaylist, youtubePlaylistLink } from "../lib/playlistShare";
import { useDrag } from "../lib/dnd";
import { pageColors, useArtworkPalette } from "../lib/palette";
import { useLibrary } from "../stores/library";
import { usePlayer, useTrackPlayback } from "../stores/player";
import { useUI } from "../stores/ui";
import type { RemotePlaylistPage, Track } from "../types";

function PlaylistTrackRow({
  song,
  index,
  numbered,
  queue,
}: {
  song: Track;
  index: number;
  numbered: boolean;
  queue: Track[];
}) {
  const playQueue = usePlayer((s) => s.playQueue);
  const openContextMenu = useUI((s) => s.openContextMenu);
  const currentId = usePlayer((s) => s.queue[s.index]?.id ?? null);
  const drag = useDrag({ track: song });
  const state = useTrackPlayback(song.id);
  return (
    <TrackRow
      track={song}
      index={numbered ? index : undefined}
      isCurrent={currentId === song.id}
      isPlaying={state === "playing"}
      showLike={false}
      showDownload={false}
      alwaysShowMore
      onPlay={() => playQueue(queue, index)}
      onMenu={(x, y) => openContextMenu(x, y, trackMenuItems(song))}
      rowProps={{
        ...drag.props,
        className: drag.dragging ? "opacity-40" : undefined,
      }}
    />
  );
}

export function RemotePlaylistView({ playlistId }: { playlistId: string }) {
  const [page, setPage] = useState<RemotePlaylistPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const playQueue = usePlayer((s) => s.playQueue);
  const toast = useUI((s) => s.toast);

  const pagePalette = useArtworkPalette(page?.thumb ?? null);

  useEffect(() => {
    let cancelled = false;
    setPage(null);
    setError(null);
    window.bytune
      ?.getPlaylistPage(playlistId)
      .then((res) => {
        if (!cancelled) setPage(res as RemotePlaylistPage);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [playlistId, nonce]);

  if (error) {
    return (
      <ErrorState
        title="Couldn't load this playlist"
        body="This is usually a connection hiccup. Give it another try."
        onRetry={() => setNonce((n) => n + 1)}
        className="pt-10"
      />
    );
  }
  if (!page) {
    return (
      <div className="pt-4">
        <HeroSkeleton />
        <ListSkeleton rows={7} />
      </div>
    );
  }

  const tracks = page.tracks;
  const play = (shuffle: boolean): void => {
    if (!tracks.length) return;
    if (shuffle) {
      usePlayer.setState({ shuffle: true });
      playQueue(tracks, Math.floor(Math.random() * tracks.length));
    } else {
      playQueue(tracks, 0);
    }
  };

  return (
    <div className="page-tint -mt-5" style={pageColors(pagePalette)}>
      <PlaylistHero thumb={page.thumb} shade={pagePalette.background} title={page.title} credit={page.credit} meta={page.meta}>
        <button onClick={() => play(true)} disabled={!tracks.length} title="Shuffle" aria-label="Shuffle" className={HERO_ROUND}>
          <Shuffle className="w-[18px] h-[18px]" />
        </button>
        <button onClick={() => play(false)} disabled={!tracks.length} className={HERO_PILL}>
          <Play className="w-[18px] h-[18px] fill-current" />
          Play
        </button>
        <button
          onClick={(e) =>
            useUI.getState().openContextMenu(e.clientX, e.clientY, [
              {
                label: "Add all to queue",
                action: () => {
                  usePlayer.getState().addToQueue(tracks);
                  toast("Playlist added to queue");
                },
              },
              {
                label: "Save to library",
                icon: Plus,
                disabled: !tracks.length,
                action: () => {
                  const saved = useLibrary.getState().importPlaylist(page.title, tracks);
                  toast(`Saved “${saved.name}” to your library`, "success");
                  useUI.getState().navigate({ name: "playlist", param: saved.id });
                },
              },
              { label: "Export playlist", icon: FileDown, disabled: !tracks.length, action: () => void exportPlaylist(page.title, tracks) },
              { label: "Download all", action: () => downloadAll(tracks, "this playlist") },
              { label: "Copy link", action: () => copyLink(youtubePlaylistLink(playlistId)) },
            ])
          }
          title="More options"
          aria-label="More options"
          className={HERO_ROUND}
        >
          <MoreHorizontal className="w-[18px] h-[18px]" />
        </button>
      </PlaylistHero>

      <div className="pb-12 pt-2">
        {tracks.length ? (
          <div>
            {tracks.map((song, i) => (
              <div key={`${song.id}-${i}`}>
                <PlaylistTrackRow song={song} index={i} numbered queue={tracks} />
                {i < tracks.length - 1 && <div className="h-px bg-ink-hi/[0.05] ml-[112px] mr-3" />}
              </div>
            ))}
          </div>
        ) : (
          <div className="text-[13px] text-ink-dim py-10 text-center">This playlist is empty.</div>
        )}
      </div>
    </div>
  );
}
