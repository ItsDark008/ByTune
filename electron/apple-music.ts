/**
 * Apple Music, all in main. Two things, both unofficial (Apple's own web player, not an API), so
 * either may change or stop working:
 *  - a shared playlist link, read without signing in: the playlist's page has its first 300 songs,
 *    and a longer playlist continues through the catalog requests Apple's web player makes, with the
 *    public token in that player's script;
 *  - Connect Apple Music: the listener signs in to Apple Music's web player in a locked-down window,
 *    and their own sign-in (its media-user-token) reads their library playlists.
 * The sign-in is sealed (secrets.ts) in a main-only store, one per ByTune owner, like Spotify's: it
 * never reaches the renderer, sync or backups, and disconnecting or a data reset wipes it. The songs
 * then match to YouTube Music like a Spotify import's.
 */
import { BrowserWindow, session } from "electron";
import { currentOwner } from "./data-transition";
import * as persist from "./persist";
import { openSecret, sealSecret } from "./secrets";
import * as web from "./apple-music-web";
import type { AppleStatus, ApplePlaylistInfo, ImportedPlaylist, ImportSong } from "../src/types";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const WEB = "https://music.apple.com";
const API = "https://amp-api.music.apple.com";
const PARTITION = "persist:apple-music";
const STORE = "apple-music";
const TIMEOUT_MS = 15_000;
/** YouTube's own playlist maximum; anything past it isn't read. */
const MAX_SONGS = 5000;
const MAX_PLAYLISTS = 1000;

const EXPIRED = "Your Apple Music sign-in has ended. Connect Apple Music again.";
/** Apple refuses (403) a library to an account without a plan: there's no free Apple Music. */
const NO_PLAN = "Apple Music didn't share your library. Connecting needs a paid Apple Music plan, with Sync Library turned on.";
const CHANGED = "Apple Music changed something, so ByTune couldn't read it. Try again later, or reconnect Apple Music.";
class AppleSessionError extends Error {}

function get(url: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
}

/* ---------------- the web player's token ---------------- */

let token: { token: string; expiresAt: number } | null = null;

/** The web player's token, read from its 3 MB script once (named on `page`, or on a page fetched for it), then again when it runs out or stops working. */
async function webToken(fresh: boolean, page?: string): Promise<string> {
  if (!fresh && token && Date.now() < token.expiresAt - 60_000) return token.token;
  const script = web.webPlayerScriptUrl(page ?? (await (await get(`${WEB}/us/browse`)).text()));
  if (!script) throw new web.AppleMusicFormatError("No web player script on Apple Music's page");
  token = web.webPlayerToken(await (await get(script)).text());
  if (!token) throw new web.AppleMusicFormatError("No token in Apple Music's web player");
  return token.token;
}

/** A path Apple gave as "next" (or one of ours), as a full address on the API; anything leading elsewhere isn't followed. */
function apiUrl(path: string, under: string): string {
  const url = new URL(path, API);
  if (url.origin !== API || !url.pathname.startsWith(under)) throw new web.AppleMusicFormatError(`Apple Music pointed elsewhere: ${path}`);
  return url.href;
}

/* ---------------- a shared playlist link, no sign-in ---------------- */

/** One page of the rest of a playlist. */
async function catalogPage(path: string, page: string, retried = false): Promise<{ songs: ImportSong[]; next: string | null }> {
  const res = await get(apiUrl(path, "/v1/catalog/"), { Authorization: `Bearer ${await webToken(retried, page)}`, Origin: WEB, Accept: "application/json" });
  // A token Apple has retired: read the script's current one, once.
  if (res.status === 401 && !retried) return catalogPage(path, page, true);
  if (!res.ok) throw new Error(`Apple Music's song list answered ${res.status}`);
  return web.parseTracksPage(await res.json());
}

export async function publicPlaylist(link: string): Promise<ImportedPlaylist> {
  const found = web.applePlaylistLink(link);
  if (!found) throw new Error(web.NOT_A_PLAYLIST);
  // Apple sends a link without the playlist's name (or with an old one) on to its current address.
  const res = await get(`${WEB}/${found.storefront}/playlist/${found.id}`);
  if (res.status === 404) throw new Error(web.PLAYLIST_NOT_FOUND);
  if (!res.ok) throw new Error(`Apple Music didn't answer (HTTP ${res.status}). Try again in a moment.`);
  const page = await res.text();
  const { next, ...playlist } = web.parsePlaylistPage(page);
  if (!next) return playlist;
  const songs = [...playlist.songs];
  try {
    for (let path: string | null = next; path && songs.length < MAX_SONGS; ) {
      const more = await catalogPage(path, page);
      if (!more.songs.length) break;
      songs.push(...more.songs);
      path = more.next;
    }
  } catch (err) {
    console.warn("[bytune] apple music: reading past the first songs failed, keeping those:", err instanceof Error ? err.message : err);
  }
  return { ...playlist, songs: songs.slice(0, MAX_SONGS), total: Math.min(songs.length, MAX_SONGS) };
}

/* ---------------- Connect Apple Music ---------------- */

/** One ByTune owner's Apple Music. */
interface Account {
  /** sealed media-user-token */
  token?: string;
  storefront?: string;
  /** the library playlists as last read, shown at once (and while Apple can't be reached) */
  playlists?: ApplePlaylistInfo[];
}
interface Saved {
  /** by ByTune owner: an account's id, or "guest" */
  owners?: Record<string, Account>;
}

const saved = (): Saved => (persist.readData(STORE) as Saved | null) ?? {};
const account = (owner = currentOwner()): Account => saved().owners?.[owner] ?? {};
/** Updates one owner's record (null removes it). */
function saveAccount(patch: Partial<Account> | null, owner = currentOwner()): Promise<void> {
  const owners = { ...saved().owners };
  if (patch) owners[owner] = { ...owners[owner], ...patch };
  else delete owners[owner];
  return persist.writeData(STORE, { ...saved(), owners });
}

/** Why the current owner's connection last failed, for the page; another owner starts clean. */
let problem: { owner: string; text: string } | null = null;

/** A signed-in request: the web player's token plus the listener's own. An empty playlist answers 404, read as no songs. */
async function me(path: string, mut: string, fresh = false): Promise<unknown> {
  const res = await get(apiUrl(path, "/v1/me/"), { Authorization: `Bearer ${await webToken(fresh)}`, "Media-User-Token": mut, Origin: WEB, Accept: "application/json" });
  // The first 401 may be the web player's token retiring; a second is the listener's sign-in.
  if (res.status === 401 && !fresh) return me(path, mut, true);
  if (res.status === 401) throw new AppleSessionError(EXPIRED);
  if (res.status === 403) throw new AppleSessionError(NO_PLAN);
  if (res.status === 404) return { data: [] };
  if (!res.ok) throw new web.AppleMusicFormatError(`Apple Music answered ${res.status}`);
  return res.json();
}

/** Runs a signed-in read; a failure is remembered for the page. */
async function signedIn<T>(read: (mut: string) => Promise<T>): Promise<T> {
  const owner = currentOwner();
  const mut = openSecret(account(owner).token);
  if (!mut) throw new Error("Connect Apple Music first.");
  try {
    const result = await read(mut);
    if (problem?.owner === owner) problem = null;
    return result;
  } catch (err) {
    problem = { owner, text: err instanceof AppleSessionError ? err.message : CHANGED };
    console.warn("[bytune] apple music:", err instanceof Error ? err.message : err);
    throw new Error(problem.text);
  }
}

export function appleStatus(): AppleStatus {
  const owner = currentOwner();
  if (!account(owner).token) return { connected: false };
  return { connected: true, ...(problem?.owner === owner ? { problem: problem.text } : {}) };
}

/** The library's playlists. Kept per owner, so they show at once and while Apple can't be reached. */
export async function applePlaylists(): Promise<ApplePlaylistInfo[]> {
  const owner = currentOwner();
  try {
    const lists = await signedIn(async (mut) => {
      const out: ApplePlaylistInfo[] = [];
      for (let path: string | null = "/v1/me/library/playlists?limit=100"; path && out.length < MAX_PLAYLISTS; ) {
        const page = web.parseLibraryPlaylists(await me(path, mut));
        out.push(...page.playlists);
        path = page.next;
      }
      return out;
    });
    // Unless that owner disconnected (or signed out) meanwhile.
    if (account(owner).token) await saveAccount({ playlists: lists }, owner);
    return lists;
  } catch (err) {
    const kept = account(owner).playlists;
    if (kept) return kept;
    throw err;
  }
}

/** One library playlist's songs, 100 a page, up to YouTube's playlist maximum. */
export function applePlaylist(id: string): Promise<ImportedPlaylist> {
  return signedIn(async (mut) => {
    const songs: ImportSong[] = [];
    for (let path: string | null = `/v1/me/library/playlists/${encodeURIComponent(id)}/tracks?limit=100`; path && songs.length < MAX_SONGS; ) {
      const page = web.parseTracksPage(await me(path, mut));
      if (!page.songs.length) break;
      songs.push(...page.songs);
      path = page.next;
    }
    const info = account().playlists?.find((p) => p.id === id);
    return {
      name: info?.name ?? "Apple Music playlist",
      ...(info?.thumb ? { thumb: info.thumb } : {}),
      songs: songs.slice(0, MAX_SONGS),
      total: Math.min(songs.length, MAX_SONGS),
    };
  });
}

/** Keeps a captured sign-in for this ByTune owner: checks it's a signed-in one, and learns its storefront. */
async function adopt(mut: string): Promise<void> {
  const storefront = web.parseStorefront(await me("/v1/me/storefront", mut));
  // A new Apple Music account here starts afresh: no playlists of the one before.
  await saveAccount(null);
  await saveAccount({ token: sealSecret(mut), storefront });
  problem = null;
}

/** Adopts an HttpOnly media-user-token cookie captured by the native Tauri auth window. */
export async function adoptAppleToken(mut: string): Promise<AppleStatus> {
  try {
    await adopt(mut);
  } catch (err) {
    problem = { owner: currentOwner(), text: err instanceof AppleSessionError ? err.message : CHANGED };
    console.warn("[bytune] apple music: connect:", err instanceof Error ? err.message : err);
  }
  return appleStatus();
}

const SIGN_IN_HOST = /^(?:[a-z0-9-]+\.)*(?:apple\.com|icloud\.com|mzstatic\.com)$/i;
function signInUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && SIGN_IN_HOST.test(u.hostname);
  } catch {
    return false;
  }
}

/** No page in the sign-in window leaves Apple's. */
function lockDown(contents: Electron.WebContents): void {
  contents.setWindowOpenHandler(({ url }) =>
    signInUrl(url)
      ? { action: "allow", overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false } } }
      : { action: "deny" }
  );
  contents.on("did-create-window", (child) => lockDown(child.webContents));
  contents.on("will-navigate", (event) => {
    if (!signInUrl(event.url)) event.preventDefault();
  });
  contents.on("will-redirect", (event) => {
    if (event.isMainFrame && !signInUrl(event.url)) event.preventDefault();
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
}

/** A cookie value as RFC 6265 allows one: safe in a header. */
const COOKIE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{20,8192}$/;

let connecting: Promise<AppleStatus> | null = null;
let signInWindow: BrowserWindow | null = null;

/** Opens Apple Music's sign-in; resolves once the sign-in is kept, or the window is closed. */
export function connectAppleMusic(parent: BrowserWindow | null): Promise<AppleStatus> {
  if (signInWindow && !signInWindow.isDestroyed()) signInWindow.focus();
  connecting ??= openSignIn(parent).finally(() => (connecting = null));
  return connecting;
}

async function openSignIn(parent: BrowserWindow | null): Promise<AppleStatus> {
  const ses = session.fromPartition(PARTITION);
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setUserAgent(UA);
  // A fresh sign-in every time: nothing of an earlier account is left to pick up.
  await ses.clearStorageData();
  const win = new BrowserWindow({
    width: 1040,
    height: 780,
    ...(parent ? { parent } : {}),
    title: "Connect Apple Music",
    autoHideMenuBar: true,
    backgroundColor: "#1c1c1e",
    webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: false },
  });
  signInWindow = win;
  lockDown(win.webContents);
  return new Promise<AppleStatus>((resolve, reject) => {
    let done = false;
    let failed: string | null = null;
    const finish = async (mut: string | null): Promise<void> => {
      if (done) return;
      done = true;
      ses.cookies.removeListener("changed", onCookie);
      if (mut) {
        try {
          await adopt(mut);
        } catch (err) {
          problem = { owner: currentOwner(), text: err instanceof AppleSessionError ? err.message : CHANGED };
          console.warn("[bytune] apple music: connect:", err instanceof Error ? err.message : err);
        }
      }
      for (const w of BrowserWindow.getAllWindows()) if (w.webContents.session === ses) w.close();
      signInWindow = null;
      // The sealed copy is the only one kept.
      await ses.clearStorageData().catch(() => undefined);
      if (failed) reject(new Error(failed));
      else resolve(appleStatus());
    };
    // The web player keeps the listener's sign-in in this cookie once they're in.
    const onCookie = (_e: Electron.Event, cookie: Electron.Cookie, _cause: string, removed: boolean): void => {
      const domain = (cookie.domain ?? "").replace(/^\./, "");
      if (!removed && cookie.name === "media-user-token" && /(^|\.)apple\.com$/.test(domain) && COOKIE.test(cookie.value)) void finish(cookie.value);
    };
    ses.cookies.on("changed", onCookie);
    let shown = false;
    const neverShown = (): void => {
      if (shown) return;
      failed = "Apple Music's sign-in page didn't open. Apple Music may not be available where you are, or your network may be blocking it.";
      void finish(null);
    };
    win.webContents.once("did-finish-load", () => {
      shown = true;
      // Straight to the sign-in sheet, if the page shows its button; otherwise the listener presses it.
      void win.webContents
        .executeJavaScript(
          `setTimeout(() => [...document.querySelectorAll("button")].find((b) => /^\\s*sign in\\s*$/i.test(b.textContent || ""))?.click(), 1500)`
        )
        .catch(() => undefined);
    });
    win.webContents.on("did-fail-load", (_e, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) neverShown();
    });
    win.on("closed", () => void finish(null));
    void win.loadURL(`${WEB}/us/browse`).catch(() => undefined);
  });
}

/** Disconnect: this owner's sign-in and playlists, and the sign-in window's storage, go. */
export async function disconnectAppleMusic(): Promise<void> {
  await saveAccount(null).catch(() => undefined);
  await forgetSessions(false);
}

/** A data reset: every owner's Apple Music goes. */
export function forgetAppleMusic(): Promise<void> {
  return forgetSessions(true);
}

async function forgetSessions(everyone: boolean): Promise<void> {
  if (signInWindow && !signInWindow.isDestroyed()) signInWindow.close();
  problem = null;
  await Promise.all([
    everyone ? persist.writeData(STORE, {}).catch(() => undefined) : null,
    session.fromPartition(PARTITION).clearStorageData().catch(() => undefined),
  ]);
}

/** A connected Apple Music goes along with a library that changes owner (a guest's, or a move to Drive). */
export async function moveAppleMusic(from: string, to: string): Promise<void> {
  const kept = account(from);
  if (from === to || !kept.token || account(to).token) return;
  await saveAccount(kept, to);
  await saveAccount(null, from);
}
