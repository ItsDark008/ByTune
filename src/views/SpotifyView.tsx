/**
 * Spotify in My Space (SpaceAppView): the connected account's playlists as stacks of their covers (Liked
 * Songs first, on a sleeve of Ritmo's own), each opening matched to YouTube Music (MatchedPlaylistView),
 * and the playlists brought into the library from Spotify. Not connected, it offers to connect; a
 * playlist link works either way.
 */
import { SPOTIFY_GREEN, SpotifyIcon } from "../components/SpotifyIcon";
import { askToDisconnectSpotify, connectSpotify, spotifyUrl, useSpotify } from "../lib/spotify";
import { useUI } from "../stores/ui";
import { SpaceAppView } from "./SpaceAppView";

const LIKED = "liked";

/** Liked Songs has no artwork on Spotify: its sleeve is Ritmo's own, a white heart in Spotify's green light. */
const LIKED_SLEEVE = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240"><defs><radialGradient id="l" cx="50%" cy="115%" r="100%">` +
    `<stop offset="0" stop-color="${SPOTIFY_GREEN}" stop-opacity="0.95"/><stop offset="0.45" stop-color="${SPOTIFY_GREEN}" stop-opacity="0.3"/>` +
    `<stop offset="1" stop-color="${SPOTIFY_GREEN}" stop-opacity="0"/></radialGradient></defs>` +
    `<rect width="240" height="240" fill="#0c120e"/><rect width="240" height="240" fill="url(#l)"/>` +
    `<path transform="translate(84 82) scale(3)" fill="#fff" d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>`
)}`;

export function SpotifyView() {
  const status = useSpotify((s) => s.status);
  const playlists = useSpotify((s) => s.playlists);
  const connecting = useSpotify((s) => s.connecting);
  const ordered = [...playlists.filter((p) => p.id === LIKED), ...playlists.filter((p) => p.id !== LIKED)];
  return (
    <SpaceAppView
      app={{
        app: "spotify",
        name: "Spotify",
        mark: <SpotifyIcon className="w-6 h-6 shrink-0" />,
        light: SPOTIFY_GREEN,
        status,
        playlists: ordered,
        connecting,
        refresh: () => useSpotify.getState().refresh(),
        connect: () => void connectSpotify(),
        askToDisconnect: askToDisconnectSpotify,
        openPlaylist: (id) => useUI.getState().navigate({ name: "spotify", param: id }),
        webUrl: (id) => (id ? spotifyUrl(id) : "https://open.spotify.com"),
        pitch:
          "Sign in to Spotify in a window of its own, and your playlists and Liked Songs show up here, played from YouTube Music. Or add any public Spotify playlist with its link.",
        sleeveOf: (p) => (p.id === LIKED ? LIKED_SLEEVE : undefined),
        subtitleOf: (p) => (p.id === LIKED ? "Liked on Spotify" : !p.owner ? "Playlist" : p.owner === status.name ? "By you" : `By ${p.owner}`),
        openSettings: () => useUI.getState().openSettings("account"),
      }}
    />
  );
}
