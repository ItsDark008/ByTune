/**
 * Spotify, all in main. Two things, both unofficial (Spotify's own pages and web player, not
 * an API), so either may change or stop working:
 *  - a public playlist link, read without signing in: the embed page, then the web player's
 *    playlist query with the anonymous token that page hands out (for songs past its 100);
 *  - Connect Spotify: the listener signs in to Spotify in a locked-down window, and their own
 *    session reads their playlists and Liked Songs.
 * The session cookie is sealed (secrets.ts) in a main-only store, one per ByTune owner (an account,
 * or the guest): signing out and back in finds it again, another account never sees it, and a guest
 * who creates an account brings it along. It never reaches the renderer, sync or backups.
 * Disconnecting wipes this owner's, a data reset everyone's, with the sign-in window's storage, the
 * tokens and the remembered matches.
 *
 * Matching a song to YouTube Music lives here too: matchSong searches, track-match.ts judges,
 * and the answer is remembered in a main-only store keyed by Spotify id (or the song's text).
 */
import { hostSession as session } from "../host";
import { currentOwner } from "./data-transition";
import * as music from "./music-service";
import * as persist from "./persist";
import { openSecret, sealSecret } from "./secrets";
import * as web from "./spotify-web";
import { MATCH_LANGUAGES, bestMatch, extendedSearchQueries, matchScore, searchQueries } from "../../src/shared/track-match";
import type { ImportedPlaylist, ImportSong, SpotifyPlaylistInfo, SpotifyStatus, Track } from "../../src/types";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const WEB = "https://open.spotify.com";
const PATHFINDER = "https://api-partner.spotify.com/pathfinder/v2/query";
const PARTITION = "persist:spotify";
const STORE = "spotify";
const MATCHES = "track-matches";
const TIMEOUT_MS = 15_000;
/** YouTube's own playlist maximum; anything past it isn't read. */
const MAX_SONGS = 5000;
const MAX_PLAYLISTS = 1000;
export const LIKED_ID = "liked";

/** The last query hashes known to work (the web player, 2026-11-03); its live script wins. */
const KNOWN_HASHES = {
  fetchPlaylist: "21ea11a6ac75a5f3e01fd365d29c18e0a4a8b7dc09f89bbb5d73910190c6acaf",
  libraryV3: "390c78e5b951029bad359785e69b07b536a509c581cbcd0aded5e5067f187455",
  fetchLibraryTracks: "087278b20b743578a6262c2b0b4bcd20d879c503cc359a2285baf083ef944240",
  profileAttributes: "08ffb4730af3746e04a8301396f20875dbbce10c75243803091a9274eacc8ac0",
  searchTracks: "bc1ca2fcd0ba1013a0fc88e6cc4f190af501851e3dafd3e1ef85840297694428",
  canvas: "575138ab27cd5c1b3e54da54d0a7cc8d85485402de26340c2145f0f6bb5e7a9f",
};
type Operation = keyof typeof KNOWN_HASHES;

interface Player {
  secret: { version: number; secret: string } | null;
  hashes: Partial<Record<Operation, string>>;
}
/** One ByTune owner's Spotify. */
interface Account {
  /** sealed sp_dc */
  cookie?: string;
  name?: string;
  /** the playlists as last read, shown at once (and while Spotify can't be reached) */
  playlists?: SpotifyPlaylistInfo[];
}
interface Saved {
  /** by ByTune owner: an account's id, or "guest" */
  owners?: Record<string, Account>;
  player?: Player;
}

export class SpotifySessionError extends Error {}
export class SpotifyNetworkError extends Error {}
const CHANGED = "Spotify changed something, so ByTune couldn't read it. Try again later, or reconnect Spotify.";
const OFFLINE = "Couldn't reach Spotify. Check your connection and try again.";
const EXPIRED = "Your Spotify session has ended. Connect Spotify again.";

const saved = (): Saved => (persist.readData(STORE) as Saved | null) ?? {};
const save = (patch: Partial<Saved>): Promise<void> => persist.writeData(STORE, { ...saved(), ...patch });
const account = (owner = currentOwner()): Account => saved().owners?.[owner] ?? {};
/** Updates one owner's record (null removes it). */
function saveAccount(patch: Partial<Account> | null, owner = currentOwner()): Promise<void> {
  const owners = { ...saved().owners };
  if (patch) owners[owner] = { ...owners[owner], ...patch };
  else delete owners[owner];
  return save({ owners });
}

async function get(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, { ...init, headers: { "User-Agent": UA, ...(init.headers as Record<string, string>) }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new SpotifyNetworkError(OFFLINE);
  }
}

/** In-session state of the current owner's connection: its token, and why it last failed. */
const live: { owner: string; access: { token: string; expiresAt: number } | null; problem: string | null } = { owner: "", access: null, problem: null };
function here(): typeof live {
  // Another ByTune owner now: nothing minted for the last one carries over.
  if (live.owner !== currentOwner()) Object.assign(live, { owner: currentOwner(), access: null, problem: null });
  return live;
}

/* ---------------- the web player's script ---------------- */

let player: Player | null = null;
let reading: Promise<Player> | null = null;

/** Its token secret and query hashes, read from its 4 MB script (once, then when they stop working). */
function readPlayer(): Promise<Player> {
  reading ??= (async () => {
    const page = await (await get(`${WEB}/`)).text();
    const url = web.playerScriptUrl(page);
    if (!url) throw new web.SpotifyFormatError("No web player script on Spotify's page");
    const script = await (await get(url)).text();
    const hashes: Partial<Record<Operation, string>> = {};
    for (const op of Object.keys(KNOWN_HASHES) as Operation[]) {
      const hash = web.queryHash(script, op);
      if (hash) hashes[op] = hash;
    }
    player = { secret: web.playerSecret(script), hashes };
    await save({ player }).catch(() => undefined);
    return player;
  })().finally(() => (reading = null));
  return reading;
}
const known = (): Player | null => player ?? saved().player ?? null;
const hashOf = (op: Operation): string => known()?.hashes[op] ?? KNOWN_HASHES[op];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** One web player query. A retired hash rereads the script once; 429/5xx retry briefly; 401 is the session's to handle. */
async function query(op: Operation, variables: Record<string, unknown>, token: string, retried = false, attempt = 0): Promise<unknown> {
  const res = await get(PATHFINDER, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json;charset=UTF-8", "App-Platform": "WebPlayer" },
    body: JSON.stringify({ variables, operationName: op, extensions: { persistedQuery: { version: 1, sha256Hash: hashOf(op) } } }),
  });
  if (res.status === 401) throw new SpotifySessionError(EXPIRED);
  if (res.status === 408 || res.status === 429 || res.status >= 500) {
    if (attempt < 2) {
      const retryAfter = Number(res.headers.get("retry-after"));
      const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 5000) : 500 * (attempt + 1);
      await sleep(delay);
      return query(op, variables, token, retried, attempt + 1);
    }
    throw new SpotifyNetworkError(OFFLINE);
  }
  const body = (await res.json().catch(() => null)) as { errors?: { message?: string }[]; data?: unknown } | null;
  if (!retried && body?.errors?.some((e) => /PersistedQueryNotFound/i.test(e?.message ?? ""))) {
    await readPlayer();
    return query(op, variables, token, true, attempt);
  }
  if (!res.ok || !body?.data) throw new web.SpotifyFormatError(`Spotify's ${op} answered ${res.status}`);
  return body;
}

/** Every page of a playlist (or Liked Songs), 100 at a time, up to YouTube's playlist maximum. */
async function allSongs(read: (offset: number) => Promise<ImportedPlaylist & { read?: number }>): Promise<ImportedPlaylist> {
  const first = await read(0);
  const songs = [...first.songs];
  const target = Math.min(first.total, MAX_SONGS);
  let offset = first.read ?? first.songs.length;
  while (offset > 0 && offset < target && songs.length < MAX_SONGS) {
    const page = await read(offset);
    const step = page.read ?? page.songs.length;
    if (!step) break;
    songs.push(...page.songs);
    offset += step;
  }
  const { read: _read, ...rest } = first;
  return { ...rest, songs: songs.slice(0, MAX_SONGS) };
}

const readPlaylist = (id: string, token: string) =>
  allSongs(async (offset) =>
    web.parsePlaylistPage(await query("fetchPlaylist", { uri: `spotify:playlist:${id}`, offset, limit: 100, enableWatchFeedEntrypoint: false }, token))
  );

/* ---------------- a public playlist link, no sign-in ---------------- */

/** A spotify.link share link leads (by redirect, or a page naming it) to the playlist. */
async function followShortLink(link: string): Promise<string | null> {
  const res = await get(link, { redirect: "manual" });
  const target = res.headers.get("location") ?? (await res.text()).match(/https:\/\/open\.spotify\.com\/[^"'\s<>]+/)?.[0] ?? "";
  return web.spotifyPlaylistId(target);
}

export async function publicPlaylist(link: string): Promise<ImportedPlaylist> {
  const id = web.spotifyPlaylistId(link) ?? (web.isSpotifyShortLink(link) ? await followShortLink(link) : null);
  if (!id) throw new Error("That isn't a link to a Spotify playlist.");
  const res = await get(`${WEB}/embed/playlist/${id}`);
  if (res.status === 404) throw new Error(web.PLAYLIST_NOT_FOUND);
  if (!res.ok) throw new Error(`Spotify didn't answer (HTTP ${res.status}). Try again in a moment.`);
  const { token, ...embed } = web.parseEmbedPage(await res.text());
  // The embed lists only the first 100 songs, without albums or covers; the web player's
  // query, with the token the embed hands out (or the listener's own connected session as
  // fallback), has all of them.
  if (token) {
    try {
      const full = await readPlaylist(id, token);
      if (full.songs.length >= embed.songs.length) {
        return { ...embed, songs: full.songs, total: full.total };
      }
    } catch (err) {
      console.warn("[bytune] spotify: anonymous full-playlist read failed:", err instanceof Error ? err.message : err);
    }
  }
  if (account().cookie) {
    try {
      const full = await signedIn((userTok) => readPlaylist(id, userTok));
      if (full.songs.length >= embed.songs.length) {
        return { ...embed, songs: full.songs, total: full.total };
      }
    } catch (err) {
      console.warn("[bytune] spotify: signed-in full-playlist fallback failed, keeping the embed's songs:", err instanceof Error ? err.message : err);
    }
  }
  return embed;
}

/* ---------------- Connect Spotify ---------------- */

/** A cookie value as RFC 6265 allows one (no spaces, quotes, commas, semicolons or backslashes): safe in a header. */
const COOKIE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{20,4096}$/;

/** A web player token for the signed-in listener. A retired secret rereads the script once. */
async function mint(cookie: string, fresh = false): Promise<{ token: string; expiresAt: number }> {
  const p = fresh || !known()?.secret ? await readPlayer() : known()!;
  if (!p.secret) throw new web.SpotifyFormatError("No token secret in the web player's script");
  const code = web.playerTotp(p.secret.secret, Date.now());
  const params = new URLSearchParams({ reason: "init", productType: "web-player", totp: code, totpServer: code, totpVer: String(p.secret.version) });
  const res = await get(`${WEB}/api/token?${params}`, { headers: { Cookie: `sp_dc=${cookie}` } });
  const body = (await res.json().catch(() => ({}))) as { accessToken?: unknown; accessTokenExpirationTimestampMs?: unknown; isAnonymous?: unknown; totpVerExpired?: unknown };
  if (res.status === 401 || body.isAnonymous === true) throw new SpotifySessionError(EXPIRED);
  if (res.status === 408 || res.status === 429 || res.status >= 500) throw new SpotifyNetworkError(OFFLINE);
  if (!fresh && (res.status === 400 || body.totpVerExpired)) return mint(cookie, true);
  if (typeof body.accessToken !== "string") throw new web.SpotifyFormatError(`Spotify's token answered ${res.status}`);
  const expiresAt = typeof body.accessTokenExpirationTimestampMs === "number" ? body.accessTokenExpirationTimestampMs : Date.now() + 3_600_000;
  return { token: body.accessToken, expiresAt };
}

async function userToken(): Promise<string> {
  const s = here();
  if (s.access && Date.now() < s.access.expiresAt - 30_000) return s.access.token;
  const cookie = openSecret(account().cookie);
  if (!cookie) throw new SpotifySessionError("Connect Spotify first.");
  s.access = await mint(cookie);
  return s.access.token;
}

/** Runs a signed-in read; an expired token is renewed once, and a failure is remembered for Settings. */
async function signedIn<T>(read: (token: string) => Promise<T>): Promise<T> {
  const s = here();
  try {
    let result: T;
    try {
      result = await read(await userToken());
    } catch (err) {
      if (!(err instanceof SpotifySessionError) || !s.access) throw err;
      s.access = null;
      result = await read(await userToken());
    }
    s.problem = null;
    return result;
  } catch (err) {
    s.problem = err instanceof SpotifySessionError || err instanceof SpotifyNetworkError ? err.message : CHANGED;
    console.warn("[bytune] spotify:", err instanceof Error ? err.message : err);
    throw new Error(s.problem);
  }
}

/* ---------------- Canvas, for canvas.ts (adapted from GPL-3.0 code, see NOTICE) ---------------- */

const CANVAZ = "https://spclient.wg.spotify.com/canvaz-cache/v0/canvases";
/** spclient keeps canvaz-cache for Spotify's own apps, so the request wears one's user agent. */
const SPOTIFY_APP_UA = "Spotify/9.0.34.593 iOS/18.4 (iPhone15,3)";

/** The older route to a track's Canvas: protobuf in, protobuf out. */
async function canvaz(trackUri: string, token: string): Promise<string | null> {
  const res = await get(CANVAZ, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/protobuf", "Content-Type": "application/protobuf", "Accept-Language": "en", "User-Agent": SPOTIFY_APP_UA },
    body: web.canvazRequest(trackUri),
  });
  return res.ok ? web.canvazClip(new Uint8Array(await res.arrayBuffer()), trackUri) : null;
}

/**
 * Spotify's own Canvas: the web player's track search, the first hit `pick` accepts, then its clip
 * from the canvas query, or canvaz-cache when that has none. It needs the listener's session (the
 * anonymous token gets no Canvas), so it answers null at once for an owner who hasn't connected
 * Spotify. Never throws, and leaves Settings' problem alone: a missing canvas isn't one.
 */
export async function spotifyCanvas(searchTerm: string, pick: (hit: web.SpotifyTrackHit) => boolean): Promise<{ url: string; hit: web.SpotifyTrackHit } | null> {
  if (!account().cookie) return null;
  try {
    const token = await userToken();
    const search = await query("searchTracks", { searchTerm, offset: 0, limit: 10, numberOfTopResults: 5, includeAudiobooks: false, includePreReleases: false }, token);
    const hit = web.parseTrackSearch(search).find(pick);
    if (!hit) return null;
    let url: string | null = null;
    try {
      url = web.parseCanvasAnswer(await query("canvas", { trackUri: hit.uri }, token));
    } catch (err) {
      if (err instanceof SpotifySessionError) throw err;
    }
    url ??= await canvaz(hit.uri, token);
    return url ? { url, hit } : null;
  } catch (err) {
    if (err instanceof SpotifySessionError) here().access = null; // minted afresh on the next track
    return null;
  }
}

export function spotifyStatus(): SpotifyStatus {
  const a = account();
  if (!a.cookie) return { connected: false };
  if (!openSecret(a.cookie)) return { connected: false, problem: EXPIRED };
  const { problem } = here();
  return { connected: true, ...(a.name ? { name: a.name } : {}), ...(problem ? { problem } : {}) };
}

/** Liked Songs and the library's playlists. Kept per owner, so they show at once and while Spotify can't be reached. */
export async function spotifyPlaylists(): Promise<SpotifyPlaylistInfo[]> {
  const owner = currentOwner();
  try {
    const lists = await signedIn(async (token) => {
      const out: SpotifyPlaylistInfo[] = [{ id: LIKED_ID, name: "Liked Songs" }];
      for (let offset = 0; offset < MAX_PLAYLISTS; ) {
        const page = web.parseLibraryPage(
          await query("libraryV3", {
            filters: ["Playlists"], order: null, textFilter: "", features: ["LIKED_SONGS", "YOUR_EPISODES_V2", "PRERELEASES", "EVENTS"], limit: 50, offset,
            flatten: true, expandedFolders: [], folderUri: null, includeFoldersWhenFlattening: false,
          }, token)
        );
        out.push(...page.playlists);
        offset += page.read;
        if (!page.read || offset >= page.total) break;
      }
      return out;
    });
    // Unless that owner disconnected (or signed out) meanwhile.
    if (account(owner).cookie) await saveAccount({ playlists: lists }, owner);
    return lists;
  } catch (err) {
    const kept = account(owner).playlists;
    if (kept) return kept;
    throw err;
  }
}

export function spotifyPlaylist(id: string): Promise<ImportedPlaylist> {
  return signedIn((token) =>
    id === LIKED_ID
      ? allSongs(async (offset) => web.parseLikedPage(await query("fetchLibraryTracks", { offset, limit: 100 }, token)))
      : readPlaylist(id, token)
  );
}

/** Keeps a captured session for this ByTune owner: checks it's a signed-in one, and learns the account's name. */
async function adopt(cookie: string): Promise<void> {
  const s = here();
  s.access = await mint(cookie);
  // A new Spotify account here starts afresh: no name or playlists of the one before.
  await saveAccount(null);
  await saveAccount({ cookie: sealSecret(cookie) });
  try {
    const name = web.parseProfileName(await query("profileAttributes", {}, s.access.token));
    await saveAccount({ name });
  } catch (err) {
    console.warn("[bytune] spotify: profile:", err instanceof Error ? err.message : err);
  }
  s.problem = null;
}

/** Adopts an HttpOnly sp_dc cookie captured by the native Tauri auth window. */
export async function adoptSpotifyCookie(cookie: string): Promise<SpotifyStatus> {
  try {
    await adopt(cookie);
  } catch (err) {
    here().problem = err instanceof SpotifySessionError ? err.message : CHANGED;
    console.warn("[bytune] spotify: connect:", err instanceof Error ? err.message : err);
  }
  return spotifyStatus();
}

const SIGN_IN_HOST = /^(?:[a-z0-9-]+\.)*spotify\.com$|^accounts\.google\.com$|^appleid\.apple\.com$|^(?:www|m)\.facebook\.com$/i;
function signInUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && SIGN_IN_HOST.test(u.hostname);
  } catch {
    return false;
  }
}

/** Disconnect: this owner's session and playlists, the sign-in window's storage, tokens and remembered matches go. */
export async function disconnectSpotify(): Promise<void> {
  await saveAccount(null).catch(() => undefined);
  await forgetSessions(false);
}

/** A data reset: every owner's Spotify goes. */
export function forgetSpotify(): Promise<void> {
  return forgetSessions(true);
}

async function forgetSessions(everyone: boolean): Promise<void> {
  Object.assign(live, { owner: "", access: null, problem: null });
  matches = {};
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  await Promise.all([
    everyone ? persist.writeData(STORE, {}).catch(() => undefined) : null,
    persist.writeData(MATCHES, {}).catch(() => undefined),
    session.fromPartition(PARTITION).clearStorageData().catch(() => undefined),
  ]);
}

/** A guest who creates an account brings their Spotify along, as they bring their library. */
export async function moveGuestSpotify(owner: string): Promise<void> {
  await moveSpotify("guest", owner);
}

/** A connected Spotify goes along with a library that changes owner (a guest's, or a move to Drive). */
export async function moveSpotify(from: string, to: string): Promise<void> {
  const kept = account(from);
  if (from === to || !kept.cookie || account(to).cookie) return;
  await saveAccount(kept, to);
  await saveAccount(null, from);
}

/* ---------------- matching to YouTube Music ---------------- */

interface Remembered {
  t: Track | null;
  at: number;
}
const FOUND_MS = 30 * 86_400_000;
const MISSED_MS = 3_600_000;
const MAX_REMEMBERED = 15_000;
/** Bumped whenever the matching algorithm upgrades so stale cached misses are re-checked. */
const MATCH_CACHE_VERSION = "v2";
/** High-confidence song score threshold that stops extra fallback searches immediately. */
const STRONG_MATCH_SCORE = 130;
let matches: Record<string, Remembered> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const matching = new Map<string, Promise<Track | null>>();

function remember(key: string, t: Track | null): void {
  const all = (matches ??= {});
  all[key] = { t, at: Date.now() };
  const keys = Object.keys(all);
  if (keys.length > MAX_REMEMBERED) {
    for (const k of keys.sort((a, b) => all[a].at - all[b].at).slice(0, keys.length - MAX_REMEMBERED)) delete all[k];
  }
  saveTimer ??= setTimeout(() => {
    saveTimer = null;
    void persist.writeData(MATCHES, matches ?? {}).catch(() => undefined);
  }, 2000);
}

/** At most four searches at once, however many pages are matching. */
let searching = 0;
const queue: (() => void)[] = [];
async function slot<T>(run: () => Promise<T>): Promise<T> {
  if (searching >= 4) await new Promise<void>((go) => queue.push(go));
  searching++;
  try {
    return await run();
  } finally {
    searching--;
    queue.shift()?.();
  }
}

/** Hard cap on YouTube Music search requests per song so missing tracks cannot trigger rate limits. */
const MAX_MATCH_SEARCHES = 4;

/** Runs one YTM search (`music.searchPage` already handles transient retries internally). */
async function searchCandidates(q: string, filter: "songs" | "all" | "videos"): Promise<Track[]> {
  const { rows } = await music.searchPage(q, filter);
  return rows.flatMap((r) => (r.kind === "track" || r.kind === "top" ? [r.song] : []));
}

/**
 * Multi-stage YouTube Music track matcher (capped at 4 searches per song):
 *  1. Songs filter with primary + best fallback query (secondary artist / album / folded / bare title),
 *     short-circuiting immediately when a high-confidence match lands.
 *  2. "All" filter fallback (Top Result + Songs + Videos) for tracks missing from the Songs shelf.
 *  3. "Videos" filter fallback for tracks only published as official videos or topic uploads.
 * Remembered for a month (misses for an hour); `force = true` bypasses the cache.
 * Any network/search error while no match was found is rethrown and never cached as "not found".
 */
export async function matchSong(song: ImportSong, prefer: string, force = false): Promise<Track | null> {
  const lang = (MATCH_LANGUAGES as readonly string[]).includes(prefer) ? prefer : "";
  const key = `${MATCH_CACHE_VERSION}:${song.spotifyId ? `sp:${song.spotifyId}` : `t:${song.title}|${song.artist}|${song.duration}`.toLowerCase()}|${lang}`;
  matches ??= (persist.readData(MATCHES) as Record<string, Remembered> | null) ?? {};
  const hit = matches[key];
  if (!force && hit && Date.now() - hit.at < (hit.t ? FOUND_MS : MISSED_MS)) return hit.t;
  // Two pages asking for the same song share one search.
  const running = matching.get(key);
  if (running) return running;
  const search = slot(async () => {
    let best: Track | null = null;
    let bestSc = -Infinity;
    let lastError: unknown = null;
    let used = 0;

    const consider = (candidates: Track[], allowVideoFallback = false): boolean => {
      const opts = allowVideoFallback ? { allowVideoFallback: true } : undefined;
      const cand = bestMatch(song, candidates, lang, opts);
      if (!cand) return false;
      const sc = matchScore(song, cand, lang, opts) ?? -Infinity;
      if (sc > bestSc) {
        best = cand;
        bestSc = sc;
      }
      return !allowVideoFallback && bestSc >= STRONG_MATCH_SCORE;
    };

    const runSearch = async (q: string, filter: "songs" | "all" | "videos", allowVideoFallback: boolean): Promise<boolean> => {
      if (used >= MAX_MATCH_SEARCHES) return false;
      used++;
      try {
        const candidates = await searchCandidates(q, filter);
        return consider(candidates, allowVideoFallback);
      } catch (err) {
        lastError = err;
        return false;
      }
    };

    const primary = searchQueries(song);
    const extended = extendedSearchQueries(song);
    // Always keep both primary queries (title+artist and title-only, matching `main`) plus the top
    // extended query (secondary artist / album / folded) on "songs", leaving budget for "all"
    // (which includes songs and videos) while strictly capping total requests at 4.
    const songQueries = [...new Set([primary[0], primary[1], extended[0]].filter((q): q is string => !!q))];

    // Stage 1: YouTube Music "songs" catalogue search.
    for (const q of songQueries) {
      if (await runSearch(q, "songs", false)) break;
    }

    // Stage 2: "all" filter fallback (Top Result + Songs + Videos).
    if (!best && primary[0]) {
      await runSearch(primary[0], "all", true);
    }

    // Stage 3: "videos" filter fallback when budget remains (e.g. no extended query).
    if (!best && primary[0]) {
      await runSearch(primary[0], "videos", true);
    }

    // Never cache a miss when any search errored — surface the failure so the listener can retry.
    if (!best && lastError) throw lastError;
    remember(key, best);
    return best;
  }).finally(() => matching.delete(key));
  matching.set(key, search);
  return search;
}
