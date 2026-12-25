/**
 * Importing a playlist from outside ByTune: a Spotify, Apple Music or YouTube Music link,
 * a CSV export (Exportify, TuneMyMusic, Soundiiz, ByTune CSV and the like, comma/semicolon/tab
 * delimited), or songs pasted one per line ("Artist - Title"). The songs open on the import
 * page, which matches each to YouTube Music (useSongMatches) before anything is saved.
 */
import { requireBridge } from "./bridge";
import { ipcMessage } from "./spotify";
import { useUI } from "../stores/ui";
import type { ImportedPlaylist, ImportSong, Track } from "../types";

const MAX_SONGS = 5000;
const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const SPOTIFY_TRACK_ID = /(?:spotify:track:|open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/)([A-Za-z0-9]{22})/i;
const YT_VIDEO_ID = /(?:[?&]v=|youtu\.be\/|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{11})/i;

/** Detects the CSV delimiter from the header line (handles US `,`, EU/Italian `;`, and TSV `\t`). */
function detectDelimiter(headerLine: string): string | null {
  let quoted = false;
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  for (let i = 0; i < headerLine.length; i++) {
    const c = headerLine[i];
    if (c === '"') quoted = !quoted;
    else if (!quoted && c in counts) counts[c]++;
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const sep of [",", ";", "\t"]) {
    if (counts[sep] > bestCount) {
      best = sep;
      bestCount = counts[sep];
    }
  }
  return best;
}

/** One CSV line's cells; quotes may wrap delimiters and doubled quotes. */
function csvCells(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === delimiter) {
      cells.push(cell.trim());
      cell = "";
    } else cell += c;
  }
  cells.push(cell.trim());
  return cells;
}

/** CSV rows, keeping line breaks that sit inside quotes. */
function csvRows(text: string, delimiter: string): string[][] {
  const rows: string[] = [];
  let row = "";
  for (const line of text.split(/\r?\n/)) {
    row = row ? `${row}\n${line}` : line;
    if ((row.match(/"/g)?.length ?? 0) % 2 === 0) {
      if (row.trim()) rows.push(row);
      row = "";
    }
  }
  if (row.trim()) rows.push(row);
  return rows.map((r) => csvCells(r, delimiter));
}

const column = (header: string[], ...names: RegExp[]): number => header.findIndex((h) => names.some((n) => n.test(h)));

function extractSpotifyTrackId(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const trimmed = v.trim();
  const m = SPOTIFY_TRACK_ID.exec(trimmed);
  return m ? m[1] : undefined;
}

function extractYoutubeId(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const trimmed = v.trim();
  if (YT_ID.test(trimmed)) return trimmed;
  const m = YT_VIDEO_ID.exec(trimmed);
  return m ? m[1] : undefined;
}

/**
 * A pasted list or a CSV/TSV file → songs. A CSV needs a header naming a title column (and ideally
 * artist, album, length, Spotify URI or YouTube ID/URL); any other text is read a line at a time:
 * "Artist - Title", tab-separated "Artist\tTitle", or just a title.
 */
export function parseSongList(text: string): ImportSong[] {
  const body = text.replace(/^\uFEFF/, "").trim();
  if (!body) return [];
  const firstLine = body.split(/\r?\n/, 1)[0];
  const delimiter = detectDelimiter(firstLine);
  const rows = delimiter ? csvRows(body, delimiter) : [];
  const header = rows[0]?.map((h) => h.toLowerCase().replace(/\s+/g, " ").trim()) ?? [];
  const title = column(
    header,
    /^(track|song|video)[ _]?(name|title)?$/,
    /^title$/,
    /^name$/,
    /^(titolo|brano|canzone|titel|titre|t[ií]tulo)$/,
  );
  const songs: ImportSong[] = [];
  if (title >= 0 && rows.length > 1) {
    const artist = column(
      header,
      /^artist[ _]?(name)?(\(s\))?s?$/,
      /^artists?$/,
      /^(performer|creator|channel|artista|artisti|k[üu]nstler|artiste)$/,
    );
    const album = column(header, /^album([ _]?(name|title))?$/, /^release$/);
    const ms = column(header, /^(track[ _]?)?duration[ _]?(\(ms\)|ms)$/, /^length[ _]?(\(ms\)|ms)$/);
    const sec = column(header, /^duration([ _]?\(s(ec)?\)|[ _]?sec)?$/, /^length$/, /^time$/, /^(durata|dauer|dur[ée]e)$/);
    const spCol = column(header, /^(track|spotify)[ _]?(uri|id|url)$/);
    const ytIdCol = column(header, /^(youtube|yt|video)[ _]?id$/);
    const ytUrlCol = column(header, /^(youtube|yt)[ _]?url$/, /^url$/, /^link$/);

    for (const r of rows.slice(1)) {
      const t = r[title]?.trim();
      if (!t) continue;
      let duration = 0;
      if (ms >= 0) {
        const rawMs = Number(r[ms]);
        if (Number.isFinite(rawMs) && rawMs > 0) duration = rawMs / 1000;
      } else if (sec >= 0) {
        const rawSec = r[sec]?.trim() ?? "";
        const numVal = Number(rawSec);
        // Some exports put milliseconds in a plain "Duration" column.
        if (Number.isFinite(numVal) && numVal > 10_000 && !rawSec.includes(":")) duration = numVal / 1000;
        else duration = clock(rawSec);
      }
      const cleanDuration = Number.isFinite(duration) && duration > 0 && duration < 86_400 ? Math.round(duration) : 0;
      const artistStr = (artist >= 0 ? r[artist] ?? "" : "").replace(/\s*;\s*/g, ", ").slice(0, 300);
      const albumStr = album >= 0 && r[album]?.trim() ? r[album].trim().slice(0, 300) : undefined;
      const spotifyId = spCol >= 0 ? extractSpotifyTrackId(r[spCol]) : undefined;
      const ytId =
        (ytIdCol >= 0 ? extractYoutubeId(r[ytIdCol]) : undefined) ??
        (ytUrlCol >= 0 ? extractYoutubeId(r[ytUrlCol]) : undefined);

      const matchedTrack: Track | undefined = ytId
        ? {
            id: ytId,
            title: t.slice(0, 300),
            artist: artistStr || "Unknown artist",
            duration: cleanDuration,
            thumb: `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`,
            ...(albumStr ? { album: albumStr } : {}),
          }
        : undefined;

      songs.push({
        title: t.slice(0, 300),
        // Exportify writes several artists with ";", TuneMyMusic with ","
        artist: artistStr,
        ...(albumStr ? { album: albumStr } : {}),
        duration: cleanDuration,
        ...(spotifyId ? { spotifyId } : {}),
        ...(matchedTrack ? { matchedTrack } : {}),
      });
    }
    return songs.slice(0, MAX_SONGS);
  }
  for (const raw of body.split(/\r?\n/)) {
    // "1. ", "12) " and bullet prefixes from copied lists
    const line = raw.replace(/^\s*(?:\d{1,4}[.)]\s+|[-*•]\s+)/, "").trim();
    if (!line || line.startsWith("#")) continue;
    // Extract optional trailing "(3:45)" or "[3:45]" duration from pasted tracklists.
    let working = line;
    let duration = 0;
    const durMatch = /\s+[([]((?:\d{1,2}:)?\d{1,2}:\d{2})[)\]]\s*$/.exec(working);
    if (durMatch) {
      const parsed = clock(durMatch[1]);
      if (parsed > 0 && parsed < 86_400) {
        duration = Math.round(parsed);
        working = working.slice(0, durMatch.index).trim();
      }
    }
    if (!working) continue;
    // Tab-separated "Artist\tTitle" (common when copying rows from spreadsheets/players)
    if (working.includes("\t")) {
      const parts = working.split("\t").map((p) => p.trim()).filter(Boolean);
      if (parts.length >= 2) {
        songs.push({ artist: parts[0].slice(0, 300), title: parts[1].slice(0, 300), duration });
        continue;
      }
    }
    const dash = /\s[-–—]\s/.exec(working);
    songs.push(
      dash
        ? { artist: working.slice(0, dash.index).trim().slice(0, 300), title: working.slice(dash.index + dash[0].length).trim().slice(0, 300), duration }
        : { artist: "", title: working.slice(0, 300), duration }
    );
  }
  return songs.filter((s) => s.title).slice(0, MAX_SONGS);
}

/** "3:45" or "225" → seconds. */
function clock(v: string | undefined): number {
  const parts = (v ?? "").trim().split(":").map(Number);
  return parts.some((n) => !Number.isFinite(n)) ? 0 : parts.reduce((acc, n) => acc * 60 + n, 0);
}

const SPOTIFY_LINK = /^(?:https?:\/\/(?:open\.spotify\.com|spotify\.link)\/\S+|spotify:(?:user:\S+:)?playlist:\S+)$/i;
export const isSpotifyLink = (text: string): boolean => SPOTIFY_LINK.test(text.trim());
const APPLE_MUSIC_LINK = /^https?:\/\/(?:embed\.)?music\.apple\.com\/\S+$/i;
export const isAppleMusicLink = (text: string): boolean => APPLE_MUSIC_LINK.test(text.trim());

/** Extracts a YouTube / YouTube Music playlist ID from a playlist URL, or null. */
export function youtubePlaylistId(input: string): string | null {
  const text = input.trim();
  if (/\s/.test(text)) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || !/^(?:(?:www|m|music)\.)?youtube\.com$/i.test(url.hostname)) return null;
  const list = url.searchParams.get("list")?.trim() ?? "";
  return /^[A-Za-z0-9_-]{10,100}$/.test(list) ? list : null;
}
export const isYoutubePlaylistLink = (text: string): boolean => youtubePlaylistId(text) !== null;

/** Where an import's songs came from: a Spotify or Apple Music playlist, or a list (pasted, or a file). */
export type ImportSource = "spotify" | "apple" | "list";
/** An import on its way into the library; `link` is the playlist link it was read from, if any. */
export type PendingImport = ImportedPlaylist & { source: ImportSource; link?: string };
/** Each import opens its own page (route param = its id), kept for the session so Back returns to it. */
const imports = new Map<string, PendingImport>();
let lastImport = 0;
export const pendingImport = (id: string): PendingImport | null => imports.get(id) ?? null;

export function openImportedPlaylist(playlist: ImportedPlaylist, source: ImportSource, link?: string): void {
  const id = String(++lastImport);
  imports.set(id, { ...playlist, source, ...(link ? { link } : {}) });
  // shortcut: the 10 newest imports stay reachable by Back; older pages say "Nothing to import".
  for (const old of [...imports.keys()].slice(0, -10)) imports.delete(old);
  useUI.getState().navigate({ name: "import", param: id });
}

/** What the import dialog was given: a Spotify, Apple Music or YouTube playlist link, or a list of songs. */
export async function importFromText(text: string, name = "Imported playlist"): Promise<void> {
  const ui = useUI.getState();
  const input = text.trim();
  if (!input) return;
  const ytListId = youtubePlaylistId(input);
  if (ytListId) {
    ui.toast("Reading the YouTube Music playlist…");
    try {
      const bridge = requireBridge();
      const page = await bridge.getPlaylistPage(ytListId);
      const tracks: Track[] = page?.tracks ?? [];
      if (!tracks.length) {
        ui.toast("That YouTube playlist has no playable songs.", "error");
        return;
      }
      const songs: ImportSong[] = tracks.slice(0, MAX_SONGS).map((t: Track) => ({
        title: t.title,
        artist: t.artist,
        ...(t.album ? { album: t.album } : {}),
        duration: t.duration,
        ...(t.thumb ? { thumb: t.thumb } : {}),
        ...(t.explicit ? { explicit: true } : {}),
        matchedTrack: t,
      }));
      openImportedPlaylist(
        { name: page.title || name, ...(page.thumb ? { thumb: page.thumb } : {}), songs, total: songs.length },
        "list",
        input,
      );
    } catch (err) {
      ui.toast(ipcMessage(err, "Couldn't read that YouTube playlist."), "error");
    }
    return;
  }
  const link = isSpotifyLink(input) ? "spotify" : isAppleMusicLink(input) ? "apple" : null;
  if (link) {
    ui.toast(`Reading the ${link === "spotify" ? "Spotify" : "Apple Music"} playlist…`);
    try {
      const bridge = requireBridge();
      openImportedPlaylist(await (link === "spotify" ? bridge.spotifyPublicPlaylist(input) : bridge.applePublicPlaylist(input)), link, input);
    } catch (err) {
      ui.toast(ipcMessage(err, "Couldn't read that playlist."), "error");
    }
    return;
  }
  const songs = parseSongList(input);
  if (!songs.length) {
    ui.toast("No songs found. Paste a Spotify, Apple Music or YouTube playlist link, or one song per line (Artist - Title).", "error");
    return;
  }
  openImportedPlaylist({ name, songs, total: songs.length }, "list");
}

export const APP_NAME = { spotify: "Spotify", apple: "Apple Music" } as const;
/** "a Spotify …", "an Apple Music …" */
export const aApp = (app: "spotify" | "apple"): string => `${app === "apple" ? "an" : "a"} ${APP_NAME[app]}`;

/**
 * My Space's Add playlist: a playlist link, read like any link and kept under its app once added. On an
 * app's own page it takes that app's links; on My Space itself, either app's.
 */
export function askForPlaylistLink(app?: "spotify" | "apple"): void {
  const ui = useUI.getState();
  const what = app ? aApp(app) : "a Spotify or Apple Music";
  ui.openDialog({
    title: app ? `Add ${aApp(app)} playlist` : "Add a playlist",
    body: `Paste ${what} playlist link. ByTune finds its songs on YouTube Music, then asks to add it to your library.`,
    initialValue: "",
    placeholder:
      app === "spotify"
        ? "https://open.spotify.com/playlist/…"
        : app === "apple"
          ? "https://music.apple.com/…/playlist/…"
          : "https://open.spotify.com/playlist/… or https://music.apple.com/…/playlist/…",
    confirmLabel: "Add",
    onConfirm: (value) => {
      const text = value.trim();
      const ok = app === "spotify" ? isSpotifyLink(text) : app === "apple" ? isAppleMusicLink(text) : isSpotifyLink(text) || isAppleMusicLink(text);
      if (!ok) {
        if (text) ui.toast(`That isn't ${what} playlist link.`, "error");
        return;
      }
      void importFromText(text);
    },
  });
}
