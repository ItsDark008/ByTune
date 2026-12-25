/**
 * Sharing playlists without an account: copy a YouTube Music link, or export
 * a playlist as .m3u8 / .json / .csv and import one back. Exports never carry local
 * file paths; imports always create a new playlist (useLibrary.importPlaylist) or
 * route unresolved songs through MatchedPlaylistView so nothing is silently lost.
 */
import { openImportedPlaylist, parseSongList } from "./importSongs";
import { useLibrary, type MissingSong } from "../stores/library";
import { useUI } from "../stores/ui";
import type { ImportSong, Track } from "../types";

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;
/** YouTube's own playlist maximum: anything past it is skipped. */
const MAX_IMPORT = 5000;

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
}

/** Parses generic or third-party JSON exports (Spotify GDPR `Playlist1.json`, Soundiiz JSON, plain track arrays). */
function parseGenericJson(doc: unknown, fallbackName: string): ParsedPlaylistFile {
  const tracks: Track[] = [];
  const unmatched: ImportSong[] = [];
  let skipped = 0;
  const str = (v: unknown): string => (typeof v === "string" ? v.trim().slice(0, 300) : "");

  // Spotify GDPR export: { playlists: [{ name, items: [{ track: { trackName, artistName, albumName, trackUri } }] }] }
  let name = fallbackName;
  let rows: unknown[] = [];
  if (Array.isArray(doc)) {
    rows = doc;
  } else if (doc && typeof doc === "object") {
    const obj = doc as Record<string, unknown>;
    if (Array.isArray(obj.playlists) && obj.playlists[0] && typeof obj.playlists[0] === "object") {
      const first = obj.playlists[0] as Record<string, unknown>;
      name = str(first.name) || str(first.title) || fallbackName;
      rows = Array.isArray(first.items) ? first.items : Array.isArray(first.tracks) ? first.tracks : [];
    } else {
      name = str(obj.name) || str(obj.title) || fallbackName;
      rows = Array.isArray(obj.tracks) ? obj.tracks : Array.isArray(obj.songs) ? obj.songs : Array.isArray(obj.items) ? obj.items : [];
    }
  }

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

    if (YT_ID.test(id) && tracks.length < MAX_IMPORT) {
      tracks.push(trackFrom(id, title, artist, cleanDuration, album || undefined, { thumb: str(r.thumb) }));
    } else if (title && tracks.length + unmatched.length < MAX_IMPORT) {
      unmatched.push({
        title,
        artist,
        ...(album ? { album } : {}),
        duration: cleanDuration,
        ...(spotifyId ? { spotifyId } : {}),
      });
      skipped++;
    } else {
      skipped++;
    }
  }
  return { name: name.slice(0, 200) || fallbackName, tracks, skipped, missing: [], unmatched };
}

/**
 * A playlist file → name + songs. Reads ByTune JSON, generic/Spotify JSON, and M3U/M3U8.
 * Entries with a YouTube id populate `tracks`; entries without one increment `skipped` and,
 * when carrying title metadata (e.g. `#EXTINF` or generic JSON), also populate `unmatched`
 * so the importer can resolve them on YouTube Music instead of losing them.
 */
export function parsePlaylistFile(text: string, fallbackName: string): ParsedPlaylistFile {
  const body = text.replace(/^\uFEFF/, "");
  const tracks: Track[] = [];
  const missing: MissingSong[] = [];
  const unmatched: ImportSong[] = [];
  let skipped = 0;
  const trimmed = body.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let doc: unknown;
    try {
      doc = JSON.parse(body);
    } catch {
      return { name: fallbackName, tracks, skipped, missing, unmatched };
    }
    if (doc && typeof doc === "object" && !Array.isArray(doc) && (doc as Record<string, unknown>).format === "bytune-playlist") {
      const b = doc as { name?: unknown; tracks?: unknown; missing?: unknown };
      const rows = Array.isArray(b.tracks) ? b.tracks : [];
      const str = (v: unknown): string => (typeof v === "string" ? v.slice(0, 300) : "");
      for (const r of rows as Record<string, unknown>[]) {
        const id = str(r?.id);
        if (!YT_ID.test(id) || tracks.length >= MAX_IMPORT) {
          skipped++;
          continue;
        }
        tracks.push(
          trackFrom(id, str(r.title), str(r.artist), Number(r.duration) || 0, str(r.album) || undefined, {
            thumb: str(r.thumb) || undefined,
            explicit: r.explicit === true,
            artistId: str(r.artistId) || undefined,
            albumId: str(r.albumId) || undefined,
          }),
        );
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
      return { name, tracks, skipped, missing, unmatched };
    }
    return parseGenericJson(doc, fallbackName);
  }
  let name = fallbackName;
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
      if (id && tracks.length < MAX_IMPORT) {
        tracks.push(trackFrom(id, pending?.title ?? "", pending?.artist ?? "", pending?.duration ?? 0));
      } else {
        skipped++;
        if (pending?.title && tracks.length + unmatched.length < MAX_IMPORT) {
          const spId = spotifyTrackIdOf(line);
          unmatched.push({
            title: pending.title,
            artist: pending.artist,
            duration: pending.duration,
            ...(spId ? { spotifyId: spId } : {}),
          });
        }
      }
      pending = null;
    }
  }
  return { name, tracks, skipped, missing, unmatched };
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

/** Pick an .m3u8 / .m3u / .json / .csv / .txt file and import it completely (matching any unresolved songs). */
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
    const { name, tracks, skipped, missing, unmatched } = parsePlaylistFile(file.text, file.name);
    if (!tracks.length && !unmatched.length && !missing.length) {
      ui.toast("No songs found in that file", "error");
      return;
    }
    // If the file has non-YouTube tracks (e.g. VLC/iTunes M3U8 or generic/Spotify JSON), open the
    // import matcher with any already-resolved YouTube tracks pre-matched so nothing is lost.
    if (unmatched.length) {
      const songs: ImportSong[] = [
        ...tracks.map((t): ImportSong => ({
          title: t.title,
          artist: t.artist,
          ...(t.album ? { album: t.album } : {}),
          duration: t.duration,
          ...(t.thumb ? { thumb: t.thumb } : {}),
          ...(t.explicit ? { explicit: true } : {}),
          matchedTrack: t,
        })),
        ...unmatched,
      ];
      openImportedPlaylist({ name, songs, total: songs.length }, "list");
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
  } catch (err) {
    ui.toast(`Couldn't import: ${err instanceof Error ? err.message : "unknown error"}`, "error");
  }
}
