/**
 * A playlist from outside ByTune, matched to YouTube Music, as a collection page: a wall of its songs'
 * covers (under Spotify's own mark and a light of its green when it comes from Spotify), its name, how
 * many songs and how the matching goes, Play, Shuffle, Save to library and its options; then its songs
 * as lit rows. Each row shows the song as its source lists it until a YouTube Music match is found, then
 * plays that; a song YouTube Music doesn't have stays listed, dimmed. Save keeps the matched songs as a
 * ByTune playlist. One of the connected account's playlists is named from the library at once and fills
 * in as Spotify answers; an import (a Spotify or Apple Music link, a CSV, a pasted list) is here already.
 */
import { useEffect, useState } from "react";
import { Download, ExternalLink, FileDown, ListMusic, ListPlus, Loader2, MoreHorizontal, Play, Plus, RotateCw, Shuffle } from "lucide-react";
import { Artwork, ErrorState, ListSkeleton, TrackRow } from "../components/primitives";
import { CollectionHero, HERO_PLAY } from "../components/CollectionHero";
import { HERO_PILL, HERO_ROUND } from "../components/PlaylistHero";
import { useRowLight } from "../components/RowLight";
import { SPOTIFY_GREEN, SpotifyIcon } from "../components/SpotifyIcon";
import { APPLE_MUSIC_RED, AppleMusicIcon } from "../components/AppleMusicIcon";
import { requireBridge } from "../lib/bridge";
import { useDrag } from "../lib/dnd";
import { downloadAll } from "../lib/downloads";
import { fmtTime, plural, shortTitle } from "../lib/format";
import { pendingImport, type ImportSource, type PendingImport } from "../lib/importSongs";
import { exportPlaylist } from "../lib/playlistShare";
import { ipcMessage, spotifyUrl, useSpotify } from "../lib/spotify";
import { appleMusicUrl, useAppleMusic } from "../lib/appleMusic";
import { trackMenuItems } from "../lib/trackActions";
import { rememberManualMatch, useSongMatches, type MatchState } from "../lib/useSongMatches";
import { useLibrary, type MissingSong, type PlaylistFrom } from "../stores/library";
import { toggleLikeSong } from "../lib/devicePlaylists";
import { usePlayer } from "../stores/player";
import { useSettings } from "../stores/settings";
import { useUI } from "../stores/ui";
import type { ImportedPlaylist, ImportSong, Track } from "../types";

const NO_TRACK: Track = { id: "", title: "", artist: "", duration: 0, thumb: "" };

const LANGUAGE_LABEL: Record<string, string> = {
  telugu: "Telugu", tamil: "Tamil", hindi: "Hindi", kannada: "Kannada", malayalam: "Malayalam", english: "English",
};

function MatchRow({
  song,
  state,
  index,
  findingManual,
  onPlay,
  onFind,
  onHover,
}: {
  song: ImportSong;
  state: MatchState | undefined;
  index: number;
  findingManual: boolean;
  onPlay: () => void;
  onFind: (x: number, y: number) => void;
  /** the pointer came onto this row: the list's light moves to it (none for a song that can't play) */
  onHover: (row: HTMLElement, thumb: string | null | undefined) => void;
}) {
  const track = state?.state === "matched" ? state.track : null;
  const currentId = usePlayer((s) => s.queue[s.index]?.id ?? null);
  const playing = usePlayer((s) => s.playing);
  // An unmatched row has nothing to drag: its props are never spread.
  const drag = useDrag({ track: track ?? NO_TRACK });
  const current = !!track && currentId === track.id;
  const thumb = song.thumb || track?.thumb || "";
  const openMenu = (x: number, y: number): void => {
    if (track) useUI.getState().openContextMenu(x, y, trackMenuItems(track));
  };
  const status =
    !state || state.state === "matching" ? "Finding…" : state.state === "missing" ? "Not on YouTube Music" : state.state === "failed" ? "Couldn't check" : null;
  const dim = state?.state === "missing" || state?.state === "failed";
  const displayTrack: Track = track
    ? { ...track, title: song.title, artist: song.artist || track.artist || "Unknown artist", thumb, explicit: song.explicit ?? track.explicit }
    : { id: `unmatched-${index}`, title: song.title, artist: song.artist || "Unknown artist", thumb, duration: 0, explicit: song.explicit };

  return (
    <TrackRow
      track={displayTrack}
      index={index}
      isCurrent={current}
      isPlaying={playing}
      lit
      dimmed={dim}
      showLike={!!track}
      showDownload={!!track}
      onPlay={track ? onPlay : undefined}
      onMenu={track ? openMenu : undefined}
      onHover={(row) => onHover(row, track ? thumb : null)}
      statusSlot={
        !track && status ? (
          <div className="shrink-0 flex items-center gap-2 pr-1">
            <span className="text-[13px] text-ink-faint">{status}</span>
            {dim && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onFind(e.clientX, e.clientY);
                }}
                disabled={findingManual}
                className="h-7 px-3 rounded-full inline-flex items-center gap-1 bg-ink-hi/[0.08] hover:bg-ink-hi/[0.15] text-[12px] font-semibold text-ink-hi transition-colors disabled:opacity-60"
              >
                {findingManual && <Loader2 className="w-3 h-3 animate-spin" />}
                Find
              </button>
            )}
          </div>
        ) : undefined
      }
      rowProps={{
        ...(track ? drag.props : {}),
        title:
          track && (track.title !== song.title || track.artist !== song.artist)
            ? `Plays “${track.title}” by ${track.artist}`
            : undefined,
        className: drag.dragging ? "opacity-40" : undefined,
      }}
    />
  );
}

/** Converts an unmatched ImportSong to MissingSong, keeping optional metadata when present. */
function toMissingSong(s: ImportSong): MissingSong {
  return {
    title: s.title,
    artist: s.artist,
    ...(s.album ? { album: s.album } : {}),
    ...(s.duration > 0 ? { duration: s.duration } : {}),
    ...(s.spotifyId ? { spotifyId: s.spotifyId } : {}),
  };
}

/**
 * Saves the matched songs as a library playlist and opens it; songs not found (or not checked) stay listed
 * on it, to find by hand. One from Spotify or Apple Music keeps where it came from, for My Space.
 */
function keepImport(playlist: ImportedPlaylist, states: MatchState[], name = playlist.name, from?: PlaylistFrom): void {
  const matched = playlist.songs.flatMap((_, i) => {
    const s = states[i];
    return s?.state === "matched" ? [s.track] : [];
  });
  const notFound = playlist.songs
    .filter((_, i) => states[i]?.state === "missing" || states[i]?.state === "failed")
    .map(toMissingSong);
  const p = useLibrary.getState().importPlaylist(name, matched, undefined, notFound, from);
  const left = p.missing?.length ?? 0;
  useUI.getState().toast(`Saved “${p.name}” to your library${left ? `. ${plural(left, "song", "songs")} to find by hand` : ""}`, "success");
  useUI.getState().navigate({ name: "playlist", param: p.id });
}

/** Imports already asked about this session: going Back to one doesn't ask again. */
const askedToKeep = new Set<string>();

/**
 * spotifyId / appleId: one of a connected account's playlists (Spotify's, or Apple Music's library);
 * otherwise importId names the import being shown.
 */
export function MatchedPlaylistView({
  spotifyId,
  appleId = null,
  importId = "",
}: {
  spotifyId: string | null;
  appleId?: string | null;
  importId?: string;
}) {
  const prefer = useSettings((s) => s.matchLanguage);
  const isImport = spotifyId === null && appleId === null;
  // What the app already knows of the account's playlist: its name and owner show at once.
  const knownSpotify = useSpotify((s) => (spotifyId === null ? undefined : s.playlists.find((p) => p.id === spotifyId)));
  const knownApple = useAppleMusic((s) => (appleId === null ? undefined : s.playlists.find((p) => p.id === appleId)));
  const known = knownSpotify ?? knownApple;
  const account = useSpotify((s) => s.status.name);
  const [playlist, setPlaylist] = useState<PendingImport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [overrides, setOverrides] = useState<Record<number, Track>>({});
  const [findingIndex, setFindingIndex] = useState<number | null>(null);
  const rowLight = useRowLight();

  useEffect(() => {
    let live = true;
    setError(null);
    setOverrides({});
    setAttempt(0);
    if (isImport) {
      setPlaylist(pendingImport(importId));
      return;
    }
    setPlaylist(null);
    const bridge = requireBridge();
    (appleId !== null ? bridge.applePlaylist(appleId) : bridge.spotifyPlaylist(spotifyId ?? "")).then(
      (p) => live && setPlaylist({ ...p, source: appleId !== null ? "apple" : "spotify" }),
      (err: unknown) => live && setError(ipcMessage(err, "Couldn't load this playlist."))
    );
    return () => {
      live = false;
    };
  }, [isImport, spotifyId, appleId, importId, reload]);

  const rawStates = useSongMatches(playlist?.songs ?? null, prefer, attempt);
  const states: MatchState[] = (playlist?.songs ?? []).map((_, i) =>
    overrides[i] ? { state: "matched", track: overrides[i] } : (rawStates[i] ?? { state: "matching" }),
  );

  // Where a saved copy came from, for My Space: the app, and the playlist's link where there is one.
  const link = playlist?.link ?? (spotifyId && spotifyId !== "liked" ? spotifyUrl(spotifyId) : undefined);
  const from: PlaylistFrom | undefined = !playlist || playlist.source === "list" ? undefined : { app: playlist.source, ...(link ? { link } : {}) };

  // An import isn't kept until it's saved, so once every song is checked it asks, once. The connected
  // accounts' own playlists don't ask: those are only being looked at.
  const checked = !!playlist && playlist.songs.every((_, i) => !!states[i] && states[i].state !== "matching");
  useEffect(() => {
    if (!isImport || !playlist || !checked || askedToKeep.has(importId)) return;
    const found = playlist.songs.filter((_, i) => states[i]?.state === "matched").length;
    if (!found) return;
    askedToKeep.add(importId);
    const rest = playlist.songs.length - found;
    useUI.getState().openDialog({
      title: "Add this playlist to your library?",
      body: `${found} of ${playlist.songs.length} songs were found on YouTube Music.${
        rest ? ` ${rest === 1 ? "The one that wasn't stays" : `The ${rest} that weren't stay`} listed on it, to find by hand.` : ""
      }`,
      initialValue: playlist.name,
      confirmLabel: "Add to library",
      cancelLabel: "Not now",
      onConfirm: (name) => keepImport(playlist, states, name.trim() || playlist.name, from),
    });
  }, [isImport, importId, playlist, checked, states, from]);

  if (error) {
    return <ErrorState title="Couldn't load this playlist" body={error} onRetry={() => setReload((n) => n + 1)} className="pt-10" />;
  }
  if (isImport && !playlist) {
    return (
      <ErrorState
        title="Nothing to import"
        body="Import a playlist from the + in Your Library: a Spotify or Apple Music link, a CSV file, or a list of songs."
        className="pt-10"
      />
    );
  }

  // Only the accounts' own playlists load here, so a page still loading is one of theirs.
  const loading = !playlist;
  const source: ImportSource = playlist ? playlist.source : appleId !== null ? "apple" : "spotify";
  const fromSpotify = source === "spotify";
  const fromApple = source === "apple";
  const songs = playlist?.songs ?? [];
  const name = playlist?.name ?? known?.name ?? (fromApple ? "Apple Music playlist" : spotifyId === "liked" ? "Liked Songs" : "Spotify playlist");
  const owner = playlist?.owner ?? known?.owner;
  const matched: Track[] = [];
  const position: number[] = [];
  let finding = 0;
  let missing = 0;
  let failed = 0;
  songs.forEach((_, i) => {
    const s = states[i];
    if (s?.state === "matched") {
      position[i] = matched.length;
      matched.push(s.track);
    } else if (!s || s.state === "matching") finding++;
    else if (s.state === "missing") missing++;
    else failed++;
  });
  const done = !loading && finding === 0;
  const play = (shuffle: boolean): void => {
    if (!matched.length) return;
    if (shuffle) usePlayer.setState({ shuffle: true });
    usePlayer.getState().playQueue(matched, shuffle ? Math.floor(Math.random() * matched.length) : 0);
  };
  const save = (): void => {
    if (playlist) keepImport(playlist, states, playlist.name, from);
  };
  const unmatchedForExport = (): MissingSong[] =>
    songs.filter((_, i) => states[i]?.state === "missing" || states[i]?.state === "failed").map(toMissingSong);

  const findManual = async (i: number, x: number, y: number): Promise<void> => {
    const song = songs[i];
    if (!song) return;
    const ui = useUI.getState();
    setFindingIndex(i);
    try {
      const bridge = requireBridge();
      const q = `${song.title} ${song.artist}`.trim();
      const found: Track[] = [...((await bridge.search(q))?.songs ?? [])];
      if (found.length < 5 && bridge.searchPage) {
        const vidPage = await bridge.searchPage(q, "videos").catch(() => null);
        const vids: Track[] = (vidPage?.rows ?? []).flatMap((r: { kind: string; song?: Track }) =>
          (r.kind === "track" || r.kind === "top") && r.song ? [r.song] : [],
        );
        const seen = new Set(found.map((t) => t.id));
        for (const v of vids) {
          if (!seen.has(v.id)) {
            seen.add(v.id);
            found.push(v);
          }
        }
      }
      const hits = found.slice(0, 6);
      if (!hits.length) {
        ui.toast(`YouTube Music has nothing for “${song.title}”`);
        return;
      }
      const pick = (track: Track): void => {
        ui.closeContextMenu();
        rememberManualMatch(song, prefer, track);
        setOverrides((prev) => ({ ...prev, [i]: track }));
        ui.toast(`Matched “${shortTitle(track.title)}”`, "success");
      };
      ui.openContextMenu(x, y, [
        {
          node: (
            <div className="max-w-[300px]">
              <div role="presentation" className="menu-caption truncate">
                {`Songs like “${song.title}”`}
              </div>
              {hits.map((track) => (
                <button key={track.id} type="button" role="menuitem" data-menu-row className="menu-row is-rich" onClick={() => pick(track)}>
                  <Artwork src={track.thumb} className="w-9 h-9 rounded-md shrink-0" iconClassName="w-3.5 h-3.5" alt="" />
                  <span className="menu-text">
                    <span className="menu-label">{shortTitle(track.title)}</span>
                    <span className="menu-note">{[track.artist, track.duration > 0 ? fmtTime(track.duration) : ""].filter(Boolean).join(" · ")}</span>
                  </span>
                </button>
              ))}
            </div>
          ),
        },
      ]);
    } catch {
      ui.toast("Search didn't go through. Give it another try.", "error");
    } finally {
      setFindingIndex(null);
    }
  };

  const openMenu = (x: number, y: number): void =>
    useUI.getState().openContextMenu(x, y, [
      {
        label: "Add all to queue",
        icon: ListPlus,
        disabled: !matched.length,
        action: () => {
          usePlayer.getState().addToQueue(matched);
          useUI.getState().toast("Added to queue");
        },
      },
      { label: "Download all", icon: Download, disabled: !matched.length, action: () => downloadAll(matched, "this playlist") },
      {
        label: "Export playlist",
        icon: FileDown,
        disabled: !matched.length && !missing && !failed,
        action: () => void exportPlaylist(name, matched, unmatchedForExport()),
      },
      ...(spotifyId || appleId || link
        ? [
            {
              label: fromApple ? "Open in Apple Music" : "Open in Spotify",
              icon: ExternalLink,
              separatorBefore: true,
              action: () =>
                void window.open(appleId ? appleMusicUrl(appleId) : spotifyId ? spotifyUrl(spotifyId) : (link ?? ""), "_blank", "noopener"),
            },
          ]
        : []),
    ]);

  const progress =
    loading || !songs.length
      ? null
      : !done
        ? `Finding ${songs.length - finding} of ${songs.length} songs on YouTube Music…`
        : `${matched.length} of ${songs.length} songs found on YouTube Music${missing ? `. ${missing === 1 ? "1 isn't" : `${missing} aren't`} there` : ""}${
            failed ? `. ${failed} couldn't be checked` : ""
          }.`;
  const cut = playlist && playlist.total > songs.length ? `The playlist has ${playlist.total} songs; ByTune could read the first ${songs.length}.` : null;
  // Songs from a pasted list have no covers of their own: theirs from YouTube Music join once all are found.
  const covers = [playlist?.thumb, ...songs.map((s) => s.thumb), ...(done ? matched.map((t) => t.thumb) : [])];

  return (
    <div className="pb-14">
      <CollectionHero
        icon={fromSpotify || fromApple ? undefined : ListMusic}
        mark={fromSpotify ? <SpotifyIcon className="w-6 h-6 shrink-0" /> : fromApple ? <AppleMusicIcon className="w-6 h-6 shrink-0" /> : undefined}
        light={fromSpotify ? SPOTIFY_GREEN : fromApple ? APPLE_MUSIC_RED : undefined}
        kind={fromApple ? "Apple Music playlist" : !fromSpotify ? "Imported list" : spotifyId === "liked" ? "Liked on Spotify" : "Spotify playlist"}
        title={name}
        covers={covers}
        facts={
          <>
            {loading
              ? `Reading the playlist from ${fromApple ? "Apple Music" : "Spotify"}`
              : [plural(songs.length, "song", "songs"), owner ? (fromSpotify && owner === account ? "By you" : `By ${owner}`) : null]
                  .filter(Boolean)
                  .join(" · ")}
            {(progress || cut) && (
              <span className="block mt-1.5 text-[13px] text-white/60" aria-live="polite">
                {[progress, cut].filter(Boolean).join(" ")}
                {done && (failed > 0 || missing > 0) && (
                  <button onClick={() => setAttempt((n) => n + 1)} className="ml-2 inline-flex items-center gap-1 text-white hover:underline">
                    <RotateCw className="w-3.5 h-3.5" /> {failed > 0 ? "Try again" : "Retry unmatched"}
                  </button>
                )}
              </span>
            )}
          </>
        }
      >
        <button type="button" className={HERO_PLAY} onClick={() => play(false)} disabled={!matched.length} aria-label={`Play ${name}`}>
          <Play className="w-5 h-5 fill-current" />
          Play
        </button>
        <button type="button" className={HERO_ROUND} onClick={() => play(true)} disabled={!matched.length} aria-label="Shuffle" title="Shuffle">
          <Shuffle className="w-5 h-5" />
        </button>
        <button
          type="button"
          className={HERO_PILL}
          onClick={save}
          disabled={!done || !matched.length}
          title={done ? "Save the matched songs as a playlist" : "Available once every song is checked"}
        >
          <Plus className="w-[18px] h-[18px]" />
          Save to library
        </button>
        <button type="button" className={HERO_ROUND} aria-label="More options" title="More options" onClick={(e) => openMenu(e.clientX, e.clientY)}>
          <MoreHorizontal className="w-5 h-5" />
        </button>
      </CollectionHero>

      <div className="pt-6">
        {loading ? (
          <ListSkeleton rows={7} />
        ) : songs.length ? (
          <div className="relative" onMouseLeave={rowLight.leave}>
            {rowLight.light}
            {songs.map((song, i) => (
              <div key={`${song.spotifyId ?? song.title}-${i}`}>
                <MatchRow
                  song={song}
                  state={states[i]}
                  index={i}
                  findingManual={findingIndex === i}
                  onPlay={() => usePlayer.getState().playQueue(matched, position[i])}
                  onFind={(x, y) => void findManual(i, x, y)}
                  onHover={rowLight.hover}
                />
                {i < songs.length - 1 && <div className="h-px bg-ink-hi/[0.05] ml-[112px] mr-3" />}
              </div>
            ))}
          </div>
        ) : (
          <p className="px-3 text-[14px] text-ink-dim">This playlist has no songs yet.</p>
        )}
        <p className="px-3 pt-6 text-[12px] text-ink-faint leading-relaxed max-w-2xl">
          {prefer ? `Prefers ${LANGUAGE_LABEL[prefer] ?? prefer} versions of a song where YouTube Music has several (Settings › Connected services). ` : ""}
          {fromSpotify ? "Read from Spotify's own pages. That isn't an official Spotify feature, so it may stop working." : ""}
          {source === "apple" ? "Read from Apple Music's public pages. That isn't an official Apple Music feature, so it may stop working." : ""}
        </p>
      </div>
    </div>
  );
}
