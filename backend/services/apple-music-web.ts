/**
 * Reading Apple Music's public web pages. Pure, so it is unit-tested against captured pages
 * (tests/fixtures/apple-music). None of it is an official API: a shared playlist's page carries
 * its first 300 songs, and longer playlists continue through the catalog requests Apple's own web
 * player makes, with the public token in that player's script. Any of it can change without
 * notice; a shape this doesn't recognise is an AppleMusicFormatError.
 */
import { base64UrlToUtf8 } from "../runtime/iso";
import type { ImportedPlaylist, ImportSong } from "../../src/types";

export class AppleMusicFormatError extends Error {}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const at = (v: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((o, k) => obj(o)?.[k], v);

export const NOT_A_PLAYLIST =
  "That isn't a link to a shared Apple Music playlist. In Apple Music, choose Share Playlist and copy its link.";
export const PLAYLIST_NOT_FOUND = "Apple Music couldn't find that playlist. It may not be shared, or it was deleted.";

/** The storefront and id in a shared playlist link ("music.apple.com/us/playlist/name/pl.u-…"), or null. */
export function applePlaylistLink(input: string): { storefront: string; id: string } | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || !/^(?:embed\.)?music\.apple\.com$/i.test(url.hostname)) return null;
  const parts = url.pathname.split("/").filter(Boolean);
  // The storefront comes first (none means the US); the id is last: "pl.…" from Apple, "pl.u-…" from a listener.
  const storefront = /^[a-z]{2}$/i.test(parts[0] ?? "") ? parts[0].toLowerCase() : "us";
  const id = parts.at(-1) ?? "";
  return parts.includes("playlist") && /^pl\.(?:u-)?[A-Za-z0-9]{8,64}$/.test(id) ? { storefront, id } : null;
}

/** An artwork address at a size: the page writes "{w}x{h}{c}.{f}", the catalog "{w}x{h}bb.jpg". */
function artwork(template: unknown, px: number): string | undefined {
  const url = str(template);
  if (!url?.startsWith("https://")) return undefined;
  return url.replace("{w}", String(px)).replace("{h}", String(px)).replace("{c}", "bb").replace("{f}", "jpg");
}

const seconds = (ms: unknown): number => {
  const n = num(ms);
  return n && n > 0 && n < 86_400_000 ? Math.round(n / 1000) : 0;
};

/** One song row of a playlist page. Its artists are links, so several read "A, B" like a Spotify import. */
function pageSong(row: unknown): ImportSong[] {
  const title = str(at(row, "title"));
  if (!title) return [];
  const artists = arr(at(row, "subtitleLinks")).map((l) => str(at(l, "title"))).filter(Boolean);
  const album = str(at(arr(at(row, "tertiaryLinks"))[0], "title"));
  const thumb = artwork(at(row, "artwork", "dictionary", "url"), 300);
  return [
    {
      title,
      artist: artists.length ? artists.join(", ") : str(at(row, "artistName")) ?? "",
      ...(album ? { album } : {}),
      duration: seconds(at(row, "duration")),
      ...(thumb ? { thumb } : {}),
      ...(at(row, "showExplicitBadge") === true ? { explicit: true } : {}),
    },
  ];
}

/** A shared playlist's page: its name, who made it, its cover, its first songs (up to 300), and where the rest are. */
export function parsePlaylistPage(html: string): ImportedPlaylist & { next: string | null } {
  const data = /<script type="application\/json" id="serialized-server-data">([\s\S]*?)<\/script>/.exec(html)?.[1];
  if (!data) throw new AppleMusicFormatError("The Apple Music page had no playlist data");
  let root: unknown;
  try {
    root = JSON.parse(data);
  } catch {
    throw new AppleMusicFormatError("The Apple Music page's playlist data didn't read");
  }
  const page = at(arr(at(root, "data"))[0], "data");
  const sections = arr(at(page, "sections"));
  const section = (kind: string) => sections.find((s) => at(s, "itemKind") === kind);
  const header = arr(at(section("containerDetailHeaderLockup"), "items"))[0];
  if (!header) throw new AppleMusicFormatError("The Apple Music page showed no playlist");
  // An empty playlist has no song list at all.
  const songs = arr(at(section("trackLockup"), "items")).flatMap(pageSong);
  const owner = str(at(arr(at(header, "subtitleLinks"))[0], "title"));
  const thumb = artwork(at(header, "artwork", "dictionary", "url"), 600);
  return {
    name: str(at(header, "title")) ?? "Apple Music playlist",
    ...(owner ? { owner } : {}),
    ...(thumb ? { thumb } : {}),
    songs,
    total: songs.length,
    next: str(at(page, "nextIntent", "url")) ?? null,
  };
}

/** One page of songs from the catalog (what the web player asks for past the first 300), and the next one's path. */
export function parseTracksPage(json: unknown): { songs: ImportSong[]; next: string | null } {
  if (!Array.isArray(at(json, "data"))) throw new AppleMusicFormatError("Apple Music's song list didn't read");
  const songs = arr(at(json, "data")).flatMap((song): ImportSong[] => {
    const a = at(song, "attributes");
    const title = str(at(a, "name"));
    if (!title) return [];
    const album = str(at(a, "albumName"));
    const thumb = artwork(at(a, "artwork", "url"), 300);
    return [
      {
        title,
        artist: str(at(a, "artistName")) ?? "",
        ...(album ? { album } : {}),
        duration: seconds(at(a, "durationInMillis")),
        ...(thumb ? { thumb } : {}),
        ...(at(a, "contentRating") === "explicit" ? { explicit: true } : {}),
      },
    ];
  });
  return { songs, next: str(at(json, "next")) ?? null };
}

/** One page of a connected account's library playlists (folders skipped), and the next one's path. */
export function parseLibraryPlaylists(json: unknown): { playlists: Array<{ id: string; name: string; thumb?: string }>; next: string | null } {
  if (!Array.isArray(at(json, "data"))) throw new AppleMusicFormatError("Apple Music's playlist list didn't read");
  const playlists = arr(at(json, "data")).flatMap((p) => {
    const id = str(at(p, "id"));
    const name = str(at(p, "attributes", "name"));
    if (at(p, "type") !== "library-playlists" || !id || !/^p\.[A-Za-z0-9]{1,64}$/.test(id) || !name) return [];
    const thumb = artwork(at(p, "attributes", "artwork", "url"), 300);
    return [{ id, name, ...(thumb ? { thumb } : {}) }];
  });
  return { playlists, next: str(at(json, "next")) ?? null };
}

/** The connected account's storefront ("in", "us"…), which its catalog requests go to. */
export function parseStorefront(json: unknown): string {
  const id = str(at(arr(at(json, "data"))[0], "id"));
  if (!id || !/^[a-z]{2}$/.test(id)) throw new AppleMusicFormatError("Apple Music named no storefront");
  return id;
}

/** The web player's script, named on every page: its public token is in there. */
export function webPlayerScriptUrl(html: string): string | null {
  const src = /<script[^>]+src="(\/assets\/index[^"]*\.js)"/.exec(html)?.[1];
  return src ? `https://music.apple.com${src}` : null;
}

/** The token Apple issued its web player (iss "AMPWebPlay"), among the others in its script, with when it runs out. */
export function webPlayerToken(script: string): { token: string; expiresAt: number } | null {
  for (const [token, payload] of script.matchAll(/eyJ[\w-]+\.([\w-]+)\.[\w-]+/g)) {
    try {
      const claims = JSON.parse(base64UrlToUtf8(payload)) as { iss?: unknown; exp?: unknown };
      if (claims.iss === "AMPWebPlay") return { token, expiresAt: typeof claims.exp === "number" ? claims.exp * 1000 : 0 };
    } catch {
      /* not a token after all */
    }
  }
  return null;
}
