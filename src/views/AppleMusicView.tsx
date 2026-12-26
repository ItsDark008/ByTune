/**
 * Apple Music in My Space (SpaceAppView): the connected account's library playlists, each opening
 * matched to YouTube Music (MatchedPlaylistView), and the playlists brought into the library from Apple
 * Music. Not connected, it offers to connect (while APPLE_MUSIC_CONNECT is on); a shared playlist link works either way.
 */
import { APPLE_MUSIC_RED, AppleMusicIcon } from "../components/AppleMusicIcon";
import { appleMusicUrl, askToDisconnectAppleMusic, connectAppleMusic, useAppleMusic } from "../lib/appleMusic";
import { APPLE_MUSIC_CONNECT } from "../lib/config";
import { useUI } from "../stores/ui";
import { SpaceAppView } from "./SpaceAppView";

export function AppleMusicView() {
  const status = useAppleMusic((s) => s.status);
  const playlists = useAppleMusic((s) => s.playlists);
  const connecting = useAppleMusic((s) => s.connecting);
  return (
    <SpaceAppView
      app={{
        app: "apple",
        name: "Apple Music",
        mark: <AppleMusicIcon className="w-6 h-6 shrink-0" />,
        light: APPLE_MUSIC_RED,
        status,
        playlists,
        connecting,
        refresh: () => useAppleMusic.getState().refresh(),
        connect: APPLE_MUSIC_CONNECT ? () => void connectAppleMusic() : undefined,
        askToDisconnect: askToDisconnectAppleMusic,
        openPlaylist: (id) => useUI.getState().navigate({ name: "apple", param: id }),
        webUrl: appleMusicUrl,
        pitch: APPLE_MUSIC_CONNECT
          ? "Sign in to Apple Music in a window of its own, and your library's playlists show up here, played from YouTube Music."
          : "Add a shared Apple Music playlist with its link, and Ritmo plays it from YouTube Music.",
        // Apple has no free plan, and shares a library only with a subscriber's sign-in.
        connectNote: APPLE_MUSIC_CONNECT ? "Connecting needs a paid Apple Music plan. Adding a shared playlist with its link works without one." : undefined,
      }}
    />
  );
}
