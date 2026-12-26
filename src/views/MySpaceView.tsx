/**
 * My Space, opened from the left panel like a folder: the music apps a listener brings into Ritmo,
 * Spotify and Apple Music, each a stack led by the app's own mark, saying whether its account is
 * connected and how many of its playlists are in the library. An app opens its page (SpaceAppView).
 */
import { useEffect } from "react";
import { Link2 } from "lucide-react";
import { CollectionHero, HERO_PLAY } from "../components/CollectionHero";
import { CoverStack } from "../components/CoverStack";
import { coversOf } from "../components/PlaylistStack";
import { plural } from "../lib/format";
import { askForPlaylistLink } from "../lib/importSongs";
import { APPLE_SLEEVE, SPACE_COVER, SPOTIFY_SLEEVE } from "../lib/libraryCovers";
import { useAppleMusic } from "../lib/appleMusic";
import { APPLE_MUSIC_CONNECT } from "../lib/config";
import { useSpotify } from "../lib/spotify";
import { useLibrary } from "../stores/library";
import { useUI } from "../stores/ui";

/** The Orbit's own indigo, rising behind the title. */
const SPACE_LIGHT = "#6366F1";

export function MySpaceView() {
  const playlists = useLibrary((s) => s.playlists);
  const spotify = useSpotify((s) => s.status);
  const spotifyLists = useSpotify((s) => s.playlists);
  const apple = useAppleMusic((s) => s.status);
  const appleLists = useAppleMusic((s) => s.playlists);
  // Spotify is read at start (watchSpotify); Apple Music when its space opens.
  useEffect(() => void useAppleMusic.getState().refresh().catch(() => undefined), []);

  const brought = playlists.filter((p) => p.from);
  const apps = [
    { key: "spotify", name: "Spotify", sleeve: SPOTIFY_SLEEVE, status: spotify, account: spotifyLists },
    { key: "apple", name: "Apple Music", sleeve: APPLE_SLEEVE, status: apple, account: appleLists },
  ] as const;

  return (
    <div className="pb-16">
      <CollectionHero
        mark={<img src={SPACE_COVER} alt="" draggable={false} className="w-6 h-6 rounded-[7px] shrink-0" />}
        light={SPACE_LIGHT}
        kind="Your apps"
        title="My Space"
        covers={[...brought.flatMap((p) => coversOf(p).slice(0, 4)), ...spotifyLists.map((p) => p.thumb), ...appleLists.map((p) => p.thumb)]}
        facts={
          brought.length
            ? `Spotify and Apple Music · ${plural(brought.length, "playlist", "playlists")} in your library`
            : APPLE_MUSIC_CONNECT
              ? "Connect Spotify or Apple Music, or add a playlist with its link."
              : "Connect Spotify, or add a Spotify or Apple Music playlist with its link."
        }
      >
        <button type="button" className={HERO_PLAY} onClick={() => askForPlaylistLink()}>
          <Link2 className="w-[18px] h-[18px]" />
          Add playlist
        </button>
      </CollectionHero>

      <section aria-label="Your apps" className="mt-8">
        <h2 className="section-title text-[19px] mb-4">Apps</h2>
        <div className="stack-grid">
          {apps.map((a) => {
            const added = brought.filter((p) => p.from?.app === a.key);
            const state = !a.status.connected ? "Not connected" : a.status.problem ? "Needs reconnecting" : "Connected";
            const count = added.length ? plural(added.length, "playlist", "playlists") : "";
            // Without Connect, an app's card only counts what came in by link.
            const linksOnly = a.key === "apple" && !APPLE_MUSIC_CONNECT && !a.status.connected;
            return (
              <CoverStack
                key={a.key}
                covers={[a.sleeve, ...added.map((p) => coversOf(p).find(Boolean)), ...a.account.map((p) => p.thumb)]}
                title={a.name}
                subtitle={linksOnly ? count || "Add a playlist with its link" : count ? `${state} · ${count}` : state}
                onOpen={() => useUI.getState().navigate({ name: a.key })}
              />
            );
          })}
        </div>
      </section>
    </div>
  );
}
