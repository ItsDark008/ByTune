/**
 * Songs from this computer never sync: they can't play anywhere else. Liked
 * Songs and playlists keep them on this device and sync the rest of their
 * songs (backend/services/sync.ts leaves them out of the account copy and puts them
 * back after a restore); a playlist made only of them stays on this device
 * altogether. Every way of liking songs or putting them into a playlist goes
 * through here.
 */
import { useLibrary, type Playlist } from "../stores/library";
import { useUI } from "../stores/ui";
import type { Track } from "../types";
import { shortTitle } from "./format";
import { useSession } from "./session";

export const isLocalSong = (t: Track): boolean => t.id.startsWith("local:");

/** Every song is from this computer: the playlist stays on this device altogether. */
export const staysOnDevice = (p: Playlist): boolean => p.tracks.length > 0 && p.tracks.every(isLocalSong);

/** Liked Songs among the places songs go (a playlist goes by its id). */
const LIKED = "__liked__";

/**
 * Places already told this session. The first song from this computer to land in a place
 * (Liked Songs, each playlist) brings a popup; after that a toast, so adding ten songs isn't
 * ten popups.
 */
const explained = new Set<string>();
function tell(places: string[], body: string): void {
  const fresh = places.some((p) => !explained.has(p));
  for (const p of places) explained.add(p);
  if (!fresh) {
    useUI.getState().toast(body, "info", 6000);
    return;
  }
  useUI.getState().openDialog({ title: "Kept on this device", body, notice: true, confirmLabel: "OK", onConfirm: () => undefined });
}

const theyStay = (local: Track[]): string =>
  local.length === 1 ? `"${shortTitle(local[0].title)}" stays` : `These ${local.length} songs stay`;

/** What happens to the songs from this computer just put into these playlists. */
function explain(playlists: Playlist[], local: Track[]): void {
  const places = playlists.map((p) => p.id);
  if (playlists.length === 1 && staysOnDevice(playlists[0])) {
    tell(places, `"${playlists[0].name}" stays on this device: all its songs are from this computer, so it doesn't sync.`);
    return;
  }
  const where = playlists.length === 1 ? `"${playlists[0].name}" syncs` : "the playlists sync";
  tell(places, `${theyStay(local)} on this device. Songs from this computer don't sync, so ${where} to your account without ${local.length === 1 ? "it" : "them"}.`);
}

/**
 * Like a song, or unlike it: the heart, a menu, a drop on Liked Songs. Signed in, a song from
 * this computer that was just liked comes with a word that it stays on this device while Liked
 * Songs syncs. True when that word went out, so the caller adds no toast of its own.
 */
export function toggleLikeSong(track: Track): boolean {
  const liking = !useLibrary.getState().isLiked(track.id);
  useLibrary.getState().toggleLike(track);
  if (!liking || !isLocalSong(track) || useSession.getState().mode !== "account") return false;
  tell([LIKED], `${theyStay([track])} on this device. Songs from this computer don't sync, so Liked Songs syncs to your account without it.`);
  return true;
}

/**
 * Put songs into playlists. Signed in, songs from this computer come with a
 * word that they stay on this device while the rest of the playlist syncs
 * (without an account nothing syncs, so nothing to say). `told` means that
 * message went out, so the caller adds none of its own.
 */
export function addSongsToPlaylists(playlistIds: string[], tracks: Track[]): { added: number; told: boolean } {
  let added = 0;
  const gotLocal: Playlist[] = [];
  for (const id of playlistIds) {
    const went = tracks.filter((t) => useLibrary.getState().addToPlaylist(id, t));
    added += went.length;
    const p = useLibrary.getState().playlists.find((pl) => pl.id === id);
    if (p && went.some(isLocalSong)) gotLocal.push(p);
  }
  if (!gotLocal.length || useSession.getState().mode !== "account") return { added, told: false };
  explain(gotLocal, tracks.filter(isLocalSong));
  return { added, told: true };
}

/** A new playlist for these songs. */
export function newPlaylistWith(name: string, tracks: Track[]): Playlist {
  const created = useLibrary.getState().createPlaylist(name);
  for (const t of tracks) useLibrary.getState().addToPlaylist(created.id, t);
  const playlist = useLibrary.getState().playlists.find((p) => p.id === created.id) ?? created;
  if (useSession.getState().mode === "account" && tracks.some(isLocalSong)) explain([playlist], tracks.filter(isLocalSong));
  return playlist;
}
