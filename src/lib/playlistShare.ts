/**
 * Sharing playlists without an account: copy a YouTube Music link, or export
 * a playlist as .m3u8 / .json / .csv and import one back. Exports never carry local
 * file paths; imports always create a new playlist (useLibrary.importPlaylist) or
 * route unresolved songs through MatchedPlaylistView in exact file order so nothing is lost.
 */
import { openImportedPlaylist, parseSongList } from "./importSongs";
import { useLibrary, type MissingSong } from "../stores/library";
import { useUI } from "../stores/ui";
import type { ImportSong, Track } from "../types";

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;
/** YouTube's own playlist maximum: anything past it is skipped. */
const MAX_IMPORT = 5000;
/** Cap on playlists imported from one multi-playlist archive (e.g. Spotify GDPR Playlist1.json). */
const MAX_MULTI_PLAYLISTS = 200;

/** The public YouTube Music page for a playlist ("VL" browse prefix dropped). */
export function youtubePlaylistLink(id: string): string {
  return `https://music.youtube.com/playlist?list=${encodeURIComponent(id.replace(/^VL/, ""))}`;
}

/** The public YouTube Music page for an album browse id. */
export function youtubeAlbumLink(browseId: string): string {
  return `https://music.youtube.com/browse/${encodeURIComponent(browseId)}`;
}

export function copyLink(url: string): void {
  void navigator.clipboard
    .writeText(url)
    .then(() => useUI.getState().toast("Link copied"))
    .catch(() => useUI.getState().toast("Couldn't copy link", "error"));
}

const shareable = (tracks: Track[]): Track[] => tracks.filter((t) => YT_ID.test(t.id));
const safeHttpsUrl = (url: unknown): string | undefined =>
  typeof url === "string" && /^https:\/\/\S+$/i.test(url.trim()) ? url.trim().slice(0, 500) : undefined;

function cleanMissing(missing?: readonly MissingSong[]): MissingSong[] {
  return (missing ?? [])
    .filter((m) => typeof m?.title === "string" && m.title.trim().length > 0)
    .map((m): MissingSong => ({
      title: m.title.trim().slice(0, 300),
      artist: (typeof m.artist === "string" ? m.artist.trim() : "").slice(0, 300),
      ...(typeof m.album === "string" && m.album.trim() ? { album: m.album.trim().slice(0, 300) } : {}),
      ...(typeof m.duration === "number" && Number.isFinite(m.duration) && m.duration > 0 && m.duration < 86_400 ? { duration: Math.round(m.duration) } : {}),
      ...(typeof m.spotifyId === "string" && SPOTIFY_ID.test(m.spotifyId) ? { spotifyId: m.spotifyId } : {}),
    }));
}

/** ByTune's own JSON playlist file (preserves full metadata and optional missing songs, never local paths). */
export function playlistToJson(name: string, tracks: Track[], missing?: readonly MissingSong[]): string {
  const unresolved = cleanMissing(missing);
  return JSON.stringify(
    {
      format: "bytune-playlist",
      version: 1,
      name,
      tracks: shareable(tracks).map((t) => ({
        id: t.id,
        title: t.title,
        artist: t.artist,
        ...(t.artistId ? { artistId: t.artistId } : {}),
        ...(t.album ? { album: t.album } : {}),
        ...(t.albumId ? { albumId: t.albumId } : {}),
        ...(t.duration ? { duration: Math.round(t.duration) } : {}),
        ...(t.explicit ? { explicit: true } : {}),
        ...(safeHttpsUrl(t.thumb) ? { thumb: safeHttpsUrl(t.thumb) } : {}),
      })),
      ...(unresolved.length ? { missing: unresolved } : {}),
    },
    null,
    2,
  );
}

/** Extended M3U: one YouTube Music link per song, readable by other players. */
export function playlistToM3u8(name: string, tracks: Track[]): string {
  const clean = (s: string): string => s.replace(/[\r\n]+/g, " ").trim();
  const lines = ["#EXTM3U", `#PLAYLIST:${clean(name)}`];
  for (const t of shareable(tracks)) {
    lines.push(`#EXTINF:${t.duration ? Math.round(t.duration) : -1},${clean(t.artist)} - ${clean(t.title)}`);
    lines.push(`https://music.youtube.com/watch?v=${t.id}`);
  }
  return `${lines.join("\n")}\n`;
}

function csvCell(value: string): string {
  const flat = value.replace(/\r?\n/g, " ");
  return /[",]/.test(flat) ? `"${flat.replace(/"/g, '""')}"` : flat;
}

/**
 * Standard CSV export (compatible with Exportify, TuneMyMusic, Soundiiz and ByTune's own CSV importer).
 * Includes YouTube ID & URL for lossless round-trip into ByTune, plus any unmatched songs so nothing is lost.
 */
export function playlistToCsv(_name: string, tracks: Track[], missing?: readonly MissingSong[]): string {
  const header = "Track Name,Artist Name(s),Album Name,Duration (ms),YouTube ID,YouTube URL,Status";
  const rows: string[] = [header];
  for (const t of shareable(tracks)) {
    const durMs = t.duration > 0 ? String(Math.round(t.duration) * 1000) : "";
    rows.push(
      [
        t.title,
        t.artist,
        t.album ?? "",
        durMs,
        t.id,
        `https://music.youtube.com/watch?v=${t.id}`,
        "matched",
      ].map(csvCell).join(","),
    );
  }
  for (const m of cleanMissing(missing)) {
    const durMs = m.duration && m.duration > 0 ? String(Math.round(m.duration) * 1000) : "";
    rows.push([m.title, m.artist, m.album ?? "", durMs, "", "", "unmatched"].map(csvCell).join(","));
  }
  return `${rows.join("\n")}\n`;
}

const trackFrom = (
  id: string,
  title: string,
  artist: string,
  duration = 0,
  album?: string,
  extra?: { thumb?: string; explicit?: boolean; artistId?: string; albumId?: string },
): Track => ({
  id,
  title: title.slice(0, 300) || "Unknown title",
  artist: artist.slice(0, 300) || "Unknown artist",
  duration: Number.isFinite(duration) && duration > 0 && duration < 86_400 ? Math.round(duration) : 0,
  thumb: safeHttpsUrl(extra?.thumb) ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
  ...(album ? { album: album.slice(0, 300) } : {}),
  ...(extra?.explicit ? { explicit: true } : {}),
  ...(extra?.artistId ? { artistId: extra.artistId.slice(0, 120) } : {}),
  ...(extra?.albumId ? { albumId: extra.albumId.slice(0, 120) } : {}),
});

const preMatchedSong = (t: Track): ImportSong => ({
  title: t.title,
  artist: t.artist,
  ...(t.album ? { album: t.album } : {}),
  duration: t.duration,
  ...(t.thumb ? { thumb: t.thumb } : {}),
  ...(t.explicit ? { explicit: true } : {}),
  matchedTrack: t,
});

/** A YouTube video id out of a watch / youtu.be / music.youtube.com / shorts / embed link. */
function videoIdOf(line: string): string | null {
  const m = /(?:[?&]v=|youtu\.be\/|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{11})/.exec(line);
  return m ? m[1] : null;
}

const spotifyTrackIdOf = (line: string): string | undefined =>
  /(?:spotify:track:|open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/)([A-Za-z0-9]{22})/i.exec(line)?.[1];

export interface ParsedPlaylistFile {
  name: string;
  tracks: Track[];
  skipped: number;
  /** Saved ByTune `missing` entries carried in a ByTune JSON export. */
  missing: MissingSong[];
  /** Non-YouTube entries (from M3U/M3U8 or generic/Spotify JSON) ready to be matched on YouTube Music. */
  unmatched: ImportSong[];
  /** All parsed songs in exact original file order (YouTube entries carry `matchedTrack`). */
  entries: ImportSong[];
}

function parseGenericRows(rows: unknown[], name: string): ParsedPlaylistFile {
  const tracks: Track[] = [];
  const unmatched: ImportSong[] = [];
  const entries: ImportSong[] = [];
  let skipped = 0;
  const str = (v: unknown): string => (typeof v === "string" ? v.trim().slice(0, 300) : "");

  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const outer = raw as Record<string, unknown>;
    const r = (outer.track && typeof outer.track === "object" ? outer.track : outer) as Record<string, unknown>;
    const id = str(r.id) || videoIdOf(str(r.url) || str(r.youtubeUrl)) || "";
    const title = str(r.title) || str(r.trackName) || str(r.name) || str(r.song);
    let artist = str(r.artist) || str(r.artistName);
    if (!artist && Array.isArray(r.artists)) {
      artist = r.artists
        .map((a) => (typeof a === "string" ? a : a && typeof a === "object" ? str((a as Record<string, unknown>).name) : ""))
        .filter(Boolean)
        .join(", ")
        .slice(0, 300);
    }
    const album = str(r.album) || str(r.albumName) || (r.album && typeof r.album === "object" ? str((r.album as Record<string, unknown>).name) : "");
    const rawMs = Number(r.duration_ms ?? r.durationMs);
    const rawSec = Number(r.duration);
    const duration = Number.isFinite(rawMs) && rawMs > 0
      ? Math.round(rawMs / 1000)
      : Number.isFinite(rawSec) && rawSec > 0
        ? Math.round(rawSec > 10_000 ? rawSec / 1000 : rawSec)
        : 0;
    const cleanDuration = duration > 0 && duration < 86_400 ? duration : 0;
    const spotifyId = spotifyTrackIdOf(str(r.trackUri) || str(r.uri) || str(r.spotifyId));

    if (YT_ID.test(id) && entries.length < MAX_IMPORT) {
      const track = trackFrom(id, title, artist, cleanDuration, album || undefined, { thumb: str(r.thumb) });
      tracks.push(track);
      entries.push(preMatchedSong(track));
    } else if (title && entries.length < MAX_IMPORT) {
      const song: ImportSong = {
        title,
        artist,
        ...(album ? { album } : {}),
        duration: cleanDuration,
        ...(spotifyId ? { spotifyId } : {}),
      };
      unmatched.push(song);
      entries.push(song);
      skipped++;
    } else {
      skipped++;
    }
  }
  return { name: name.slice(0, 200), tracks, skipped, missing: [], unmatched, entries };
}

/** Parses generic or third-party JSON exports (including multi-playlist Spotify GDPR `Playlist1.json`). */
function parseGenericJsonAll(doc: unknown, fallbackName: string): ParsedPlaylistFile[] {
  const str = (v: unknown): string => (typeof v === "string" ? v.trim().slice(0, 200) : "");
  if (Array.isArray(doc)) {
    return [parseGenericRows(doc, fallbackName)];
  }
  if (doc && typeof doc === "object") {
    const obj = doc as Record<string, unknown>;
    if (Array.isArray(obj.playlists)) {
      const list = obj.playlists
        .slice(0, MAX_MULTI_PLAYLISTS)
        .filter((p): p is Record<string, unknown> => !!p && typeof p === "object")
        .map((p, idx) => {
          const name = str(p.name) || str(p.title) || `${fallbackName} ${idx + 1}`;
          const rows = Array.isArray(p.items) ? p.items : Array.isArray(p.tracks) ? p.tracks : Array.isArray(p.songs) ? p.songs : [];
          return parseGenericRows(rows, name);
        })
        .filter((p) => p.entries.length > 0);
      if (list.length) return list;
      return [{ name: fallbackName, tracks: [], skipped: 0, missing: [], unmatched: [], entries: [] }];
    }
    const name = str(obj.name) || str(obj.title) || fallbackName;
    const rows = Array.isArray(obj.tracks) ? obj.tracks : Array.isArray(obj.songs) ? obj.songs : Array.isArray(obj.items) ? obj.items : [];
    return [parseGenericRows(rows, name)];
  }
  return [{ name: fallbackName, tracks: [], skipped: 0, missing: [], unmatched: [], entries: [] }];
}

/**
 * Parses a playlist file into one or more playlists (e.g. a Spotify GDPR `Playlist1.json` with
 * multiple playlists). Every playlist preserves exact original song order in `entries`.
 */
export function parsePlaylistFileAll(text: string, fallbackName: string): ParsedPlaylistFile[] {
  const body = text.replace(/^\uFEFF/, "");
  const trimmed = body.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let doc: unknown;
    try {
      doc = JSON.parse(body);
    } catch {
      return [{ name: fallbackName, tracks: [], skipped: 0, missing: [], unmatched: [], entries: [] }];
    }
    if (doc && typeof doc === "object" && !Array.isArray(doc) && (doc as Record<string, unknown>).format === "bytune-playlist") {
      const b = doc as { name?: unknown; tracks?: unknown; missing?: unknown };
      const rows = Array.isArray(b.tracks) ? b.tracks : [];
      const tracks: Track[] = [];
      const missing: MissingSong[] = [];
      const entries: ImportSong[] = [];
      let skipped = 0;
      const str = (v: unknown): string => (typeof v === "string" ? v.slice(0, 300) : "");
      for (const r of rows as Record<string, unknown>[]) {
        const id = str(r?.id);
        if (!YT_ID.test(id) || tracks.length >= MAX_IMPORT) {
          skipped++;
          continue;
        }
        const track = trackFrom(id, str(r.title), str(r.artist), Number(r.duration) || 0, str(r.album) || undefined, {
          thumb: str(r.thumb) || undefined,
          explicit: r.explicit === true,
          artistId: str(r.artistId) || undefined,
          albumId: str(r.albumId) || undefined,
        });
        tracks.push(track);
        entries.push(preMatchedSong(track));
      }
      if (Array.isArray(b.missing)) {
        for (const m of b.missing as Record<string, unknown>[]) {
          const title = str(m?.title).trim();
          if (!title) continue;
          const dur = Number(m?.duration);
          const spId = str(m?.spotifyId).trim();
          missing.push({
            title,
            artist: str(m?.artist).trim(),
            ...(str(m?.album).trim() ? { album: str(m?.album).trim() } : {}),
            ...(Number.isFinite(dur) && dur > 0 && dur < 86_400 ? { duration: Math.round(dur) } : {}),
            ...(SPOTIFY_ID.test(spId) ? { spotifyId: spId } : {}),
          });
        }
      }
      const name = typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 200) : fallbackName;
      return [{ name, tracks, skipped, missing, unmatched: [], entries }];
    }
    return parseGenericJsonAll(doc, fallbackName);
  }
  let name = fallbackName;
  const tracks: Track[] = [];
  const unmatched: ImportSong[] = [];
  const entries: ImportSong[] = [];
  let skipped = 0;
  let pending: { title: string; artist: string; duration: number } | null = null;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#PLAYLIST:")) {
      name = line.slice(10).trim().slice(0, 200) || name;
    } else if (line.startsWith("#EXTINF:")) {
      const m = /^#EXTINF:(-?\d+)[^,]*,(.*)$/.exec(line);
      const info = m?.[2] ?? "";
      const dash = info.indexOf(" - ");
      const rawDur = Number(m?.[1]) || 0;
      pending = {
        duration: rawDur > 0 && rawDur < 86_400 ? Math.round(rawDur) : 0,
        artist: dash > 0 ? info.slice(0, dash).trim().slice(0, 300) : "",
        title: (dash > 0 ? info.slice(dash + 3) : info).trim().slice(0, 300),
      };
    } else if (!line.startsWith("#")) {
      const id = videoIdOf(line);
      if (id && entries.length < MAX_IMPORT) {
        const track = trackFrom(id, pending?.title ?? "", pending?.artist ?? "", pending?.duration ?? 0);
        tracks.push(track);
        entries.push(preMatchedSong(track));
      } else {
        skipped++;
        if (pending?.title && entries.length < MAX_IMPORT) {
          const spId = spotifyTrackIdOf(line);
          const song: ImportSong = {
            title: pending.title,
            artist: pending.artist,
            duration: pending.duration,
            ...(spId ? { spotifyId: spId } : {}),
          };
          unmatched.push(song);
          entries.push(song);
        }
      }
      pending = null;
    }
  }
  return [{ name, tracks, skipped, missing: [], unmatched, entries }];
}

/**
 * A playlist file → name + songs (first playlist when the file holds several; see `parsePlaylistFileAll`).
 * Entries with a YouTube id populate `tracks`; entries without one increment `skipped` and populate
 * `unmatched`; `entries` preserves every song in exact file order.
 */
export function parsePlaylistFile(text: string, fallbackName: string): ParsedPlaylistFile {
  return parsePlaylistFileAll(text, fallbackName)[0];
}

/** Save a playlist to a file the listener picks (.m3u8, .json, or .csv). */
export async function exportPlaylist(name: string, tracks: Track[], missing?: readonly MissingSong[]): Promise<void> {
  const ui = useUI.getState();
  const shareableTracks = shareable(tracks);
  const unresolved = cleanMissing(missing);
  if (!shareableTracks.length && !unresolved.length) {
    ui.toast("Nothing to export — songs from your computer can't be shared", "info");
    return;
  }
  try {
    const res = await window.bytune?.playlistExport(
      name,
      playlistToM3u8(name, tracks),
      playlistToJson(name, tracks, unresolved),
      playlistToCsv(name, tracks, unresolved),
    );
    if (res?.path) {
      const localSkipped = tracks.length - shareableTracks.length;
      ui.toast(
        localSkipped > 0
          ? `Playlist exported (${localSkipped} local ${localSkipped === 1 ? "song" : "songs"} excluded)`
          : "Playlist exported",
        "success",
      );
    }
  } catch (err) {
    ui.toast(`Couldn't export: ${err instanceof Error ? err.message : "unknown error"}`, "error");
  }
}

/** Converts an unmatched ImportSong into a MissingSong with full metadata. */
function toMissing(s: ImportSong): MissingSong {
  return {
    title: s.title,
    artist: s.artist,
    ...(s.album ? { album: s.album } : {}),
    ...(s.duration > 0 ? { duration: s.duration } : {}),
    ...(s.spotifyId ? { spotifyId: s.spotifyId } : {}),
  };
}

/** Pick an .m3u8 / .m3u / .json / .csv / .txt file and import it completely in original song order. */
export async function importPlaylistFile(): Promise<void> {
  const ui = useUI.getState();
  try {
    const file = await window.bytune?.playlistImport();
    if (!file) return;
    if (file.ext === "csv" || file.ext === "txt") {
      const songs = parseSongList(file.text);
      if (!songs.length) {
        ui.toast("No songs found in that file", "error");
        return;
      }
      // A ByTune CSV where every row carries a valid YouTube ID imports instantly without re-searching.
      if (songs.every((s) => !!s.matchedTrack)) {
        const tracks = songs.map((s) => s.matchedTrack!);
        const playlist = useLibrary.getState().importPlaylist(file.name, tracks);
        ui.toast(`Imported ${tracks.length} songs`, "success");
        if (playlist) ui.navigate({ name: "playlist", param: playlist.id });
        return;
      }
      openImportedPlaylist({ name: file.name, songs, total: songs.length }, "list");
      return;
    }
    const parsedAll = parsePlaylistFileAll(file.text, file.name).filter((p) => p.tracks.length || p.unmatched.length || p.missing.length);
    if (!parsedAll.length) {
      ui.toast("No songs found in that file", "error");
      return;
    }

    // Single playlist file (the usual case)
    if (parsedAll.length === 1) {
      const { name, tracks, skipped, missing, unmatched, entries } = parsedAll[0];
      if (unmatched.length) {
        openImportedPlaylist({ name, songs: entries, total: entries.length }, "list");
        return;
      }
      const playlist = useLibrary.getState().importPlaylist(name, tracks, undefined, missing.length ? missing : undefined);
      const notes: string[] = [];
      if (missing.length) notes.push(`${missing.length} to find by hand`);
      if (skipped) notes.push(`${skipped} without a YouTube link skipped`);
      ui.toast(
        notes.length ? `Imported ${tracks.length} songs (${notes.join(", ")})` : `Imported ${tracks.length} songs`,
        "success",
      );
      if (playlist) ui.navigate({ name: "playlist", param: playlist.id });
      return;
    }

    // Multi-playlist file (e.g. Spotify GDPR Playlist1.json): import every playlist so none vanish.
    const lib = useLibrary.getState();
    const firstNeedingMatch = parsedAll.find((p) => p.unmatched.length > 0) ?? null;
    let addedDirect = 0;
    let addedWithMissing = 0;
    let lastDirectId: string | null = null;
    for (const p of parsedAll) {
      if (p === firstNeedingMatch) continue;
      const missingSongs = [...p.missing, ...p.unmatched.map(toMissing)];
      const created = lib.importPlaylist(p.name, p.tracks, undefined, missingSongs.length ? missingSongs : undefined);
      if (missingSongs.length) addedWithMissing++;
      else {
        addedDirect++;
        lastDirectId = created.id;
      }
    }
    if (firstNeedingMatch) {
      openImportedPlaylist({ name: firstNeedingMatch.name, songs: firstNeedingMatch.entries, total: firstNeedingMatch.entries.length }, "list");
      const others = parsedAll.length - 1;
      ui.toast(
        `Opened “${firstNeedingMatch.name}” to match; ${others} other ${others === 1 ? "playlist was" : "playlists were"} added to your library (open and click Retry all to match).`,
        "info",
        7000,
      );
      return;
    }
    ui.toast(`Imported ${addedDirect + addedWithMissing} playlists`, "success");
    if (lastDirectId) ui.navigate({ name: "playlist", param: lastDirectId });
  } catch (err) {
    ui.toast(`Couldn't import: ${err instanceof Error ? err.message : "unknown error"}`, "error");
  }
}
