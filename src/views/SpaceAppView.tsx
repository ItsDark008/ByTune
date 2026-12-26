/**
 * One app inside My Space, Spotify or Apple Music, under the app's own mark and a light of its colour:
 * the connected account's playlists (each opening matched to YouTube Music), and the playlists brought
 * into the library from the app, by link or saved from the account. Add playlist takes another link at
 * any time, connected or not; not connected, the page offers to connect as well.
 */
import { useEffect, useState, type ReactNode } from "react";
import { ExternalLink, Link2, ListMusic, MoreHorizontal, RefreshCw, Settings, Unplug } from "lucide-react";
import { CollectionHero, HERO_PLAY } from "../components/CollectionHero";
import { CoverStack } from "../components/CoverStack";
import { HERO_PILL, HERO_ROUND } from "../components/PlaylistHero";
import { PlaylistStack, coversOf } from "../components/PlaylistStack";
import { plural } from "../lib/format";
import { aApp, askForPlaylistLink } from "../lib/importSongs";
import { useLibrary } from "../stores/library";
import { useUI, type MenuItem } from "../stores/ui";
import type { SpotifyPlaylistInfo } from "../types";

export interface SpaceApp {
  app: "spotify" | "apple";
  name: string;
  mark: ReactNode;
  light: string;
  status: { connected: boolean; name?: string; problem?: string };
  /** the connected account's playlists */
  playlists: SpotifyPlaylistInfo[];
  connecting: boolean;
  refresh(): Promise<void>;
  /** absent: the app can't be connected in this version, so links are the way in */
  connect?: () => void;
  askToDisconnect(): void;
  /** opens one of the account's playlists, matched to YouTube Music */
  openPlaylist(id: string): void;
  /** the app's web player, or one of the account's playlists there */
  webUrl(id?: string): string;
  /** what connecting brings, said before connecting */
  pitch: string;
  /** what connecting needs, shown under the header until connected (Apple Music: a paid plan) */
  connectNote?: string;
  /** a sleeve for a playlist with no cover of its own (Spotify's Liked Songs) */
  sleeveOf?: (p: SpotifyPlaylistInfo) => string | undefined;
  /** what an account playlist's stack says under its name */
  subtitleOf?: (p: SpotifyPlaylistInfo) => string;
  /** where the app's connection lives in Settings, if anywhere */
  openSettings?: () => void;
}

const openOnWeb = (url: string): void => void window.open(url, "_blank", "noopener");

export function SpaceAppView({ app }: { app: SpaceApp }) {
  // The store's own array, filtered here: a selector that made a new array every time would never settle.
  const playlists = useLibrary((s) => s.playlists);
  const added = playlists.filter((p) => p.from?.app === app.app);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = (): void => {
    setRefreshing(true);
    void app.refresh().finally(() => setRefreshing(false));
  };
  // Opening the page reads the account again: playlists made or removed in the app since show up.
  useEffect(refresh, [app.app]);

  const { connected, problem } = app.status;
  const live = connected && !problem;
  const kind = !connected
    ? app.connect
      ? "Not connected"
      : "Playlists by link"
    : problem
      ? "Needs reconnecting"
      : app.status.name
        ? `Connected as ${app.status.name}`
        : "Connected";
  const facts = [
    added.length ? `${plural(added.length, "playlist", "playlists")} in your library` : null,
    live ? (app.playlists.length ? `${plural(app.playlists.length, "playlist", "playlists")} in your account` : refreshing ? "Reading your account" : null) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const menu = (x: number, y: number): void => {
    const items: MenuItem[] = [
      { label: `Open ${app.name}`, icon: ExternalLink, action: () => openOnWeb(app.webUrl()) },
      ...(app.openSettings ? [{ label: `${app.name} in Settings`, icon: Settings, action: app.openSettings }] : []),
      ...(connected ? [{ label: `Disconnect ${app.name}`, icon: Unplug, danger: true, separatorBefore: true, action: app.askToDisconnect }] : []),
    ];
    useUI.getState().openContextMenu(x, y, items);
  };
  const addButton = (primary: boolean) => (
    <button type="button" className={primary ? HERO_PLAY : HERO_PILL} onClick={() => askForPlaylistLink(app.app)}>
      <Link2 className="w-[18px] h-[18px]" />
      Add playlist
    </button>
  );

  return (
    <div className="pb-16">
      <CollectionHero
        mark={app.mark}
        light={app.light}
        kind={kind}
        title={app.name}
        covers={[...app.playlists.map((p) => p.thumb), ...added.flatMap((p) => coversOf(p).slice(0, 4))]}
        facts={
          <>
            {live || added.length ? facts || "Add a playlist with its link" : <span className="block max-w-[56ch]">{problem ?? app.pitch}</span>}
            {!live && app.connectNote && <span className="block mt-1.5 text-[13px] text-white/60 max-w-[56ch]">{app.connectNote}</span>}
          </>
        }
      >
        {live ? (
          <>
            {addButton(true)}
            <button type="button" className={HERO_PILL} onClick={refresh} disabled={refreshing} title={`Read your ${app.name} account again`}>
              <RefreshCw className={`w-[18px] h-[18px] ${refreshing ? "animate-spin" : ""}`} />
              Refresh
            </button>
          </>
        ) : (
          <>
            {app.connect && (
              <button type="button" className={HERO_PLAY} onClick={app.connect} disabled={app.connecting}>
                {app.connecting ? `Finish signing in in the ${app.name} window` : connected ? "Reconnect" : `Connect ${app.name}`}
              </button>
            )}
            {addButton(!app.connect)}
          </>
        )}
        <button type="button" className={HERO_ROUND} aria-label="More options" title="More options" onClick={(e) => menu(e.clientX, e.clientY)}>
          <MoreHorizontal className="w-5 h-5" />
        </button>
      </CollectionHero>

      {live && (
        <section aria-label={`Your ${app.name} playlists`} className="mt-8">
          <h2 className="section-title text-[19px] mb-4">Your {app.name} playlists</h2>
          {app.playlists.length ? (
            <div className="stack-grid">
              {app.playlists.map((p) => {
                const menuOf = (x: number, y: number): void =>
                  useUI.getState().openContextMenu(x, y, [{ label: `Open in ${app.name}`, icon: ExternalLink, action: () => openOnWeb(app.webUrl(p.id)) }]);
                return (
                  <CoverStack
                    key={p.id}
                    covers={[app.sleeveOf?.(p) ?? p.thumb]}
                    title={p.name}
                    subtitle={app.subtitleOf?.(p) ?? "Playlist"}
                    fallback={ListMusic}
                    onOpen={() => app.openPlaylist(p.id)}
                    onMenu={menuOf}
                    rootProps={{
                      onContextMenu: (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        menuOf(e.clientX, e.clientY);
                      },
                    }}
                  />
                );
              })}
            </div>
          ) : (
            !refreshing && <p className="text-[14px] text-ink-dim">This {app.name} account has no playlists yet.</p>
          )}
        </section>
      )}

      <section aria-label={`From ${app.name}, in your library`} className="mt-10">
        <h2 className="section-title text-[19px] mb-1.5">In your library</h2>
        <p className="text-[13px] text-ink-dim mb-4 max-w-[60ch]">
          Playlists you add with {aApp(app.app)} link, or save from your account, play from YouTube Music and sync with your library.
        </p>
        {added.length ? (
          <div className="stack-grid">
            {added.map((p) => (
              <PlaylistStack key={p.id} playlist={p} />
            ))}
          </div>
        ) : (
          <button type="button" className={HERO_PILL} onClick={() => askForPlaylistLink(app.app)}>
            <Link2 className="w-[18px] h-[18px]" />
            Add {aApp(app.app)} playlist
          </button>
        )}
      </section>

      <p className="pt-10 text-[12px] text-ink-faint leading-relaxed max-w-2xl">
        Songs play from YouTube Music, matched by title, artist and length. Ritmo reads {app.name} the way its own web player does, which isn&apos;t an
        official {app.name} feature, so it may stop working.
      </p>
    </div>
  );
}
