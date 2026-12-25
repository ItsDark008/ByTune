/**
 * PlayerBar — point-for-point clone of the Spotify web player's
 * now-playing bar. All values below were extracted from Spotify's live
 * computed styles (DevTools), and every icon is Spotify's own SVG
 * geometry extracted verbatim from the page (SpotifyIcons.tsx):
 *
 *  - black 88px bar (measured off the desktop app), 56px content row
 *    centred → 16px inset top/bottom; 16px to the cover on the left, 8px
 *    footer padding + 8px button padding = 16px to the last glyph on the right
 *  - left: 56px cover (4px radius, #282828 placeholder), 10px gap,
 *    title 14/19 white + artists 12/17 #b3b3b3, both with Spotify's
 *    6px underline-padding trick and hover underline; like button 16×32
 *    with a 16px icon (#b3b3b3 → white), 16px after the text
 *  - centre: [shuffle, prev] —16px— play disc —16px— [next, repeat], the
 *    groups flex-1 so the disc sits dead centre; buttons 32×32 (8px pad,
 *    full radius), icons 16×16 #b3b3b3 → white on hover; disc 32px white
 *    with the black 16px glyph; active modes keep their colour with a
 *    white dot beneath (Spotify's treatment)
 *  - seek row (8px below transport): fixed 50px time boxes (12/17
 *    #b3b3b3) flanking a flexible bar — 12px hit area, 4px track (2px
 *    radius, white @30%), white fill, 12px white handle on hover
 *  - right: sleep timer / lyrics / queue / volume (speaker 32px + 67px track)
 *    / miniplayer / fullscreen — 16px icons white @70% → white on hover
 */
import { useEffect, useRef, useState } from "react";
import { Airplay, Cast, Heart, ListMusic, ListPlus, Loader2, Moon, Play, Users } from "lucide-react";
import { openNativeRoutePicker } from "../lib/audio";
import { capabilities, isAndroid, isMobile } from "../lib/platform";
import { useViewport } from "../lib/viewport";
import { getMyRoomCapabilities, useRoom } from "../stores/room";
import { rejoinRoomPlayback } from "../lib/rooms";
import {
  SpCheck,
  SpCoverNote,
  SpExitFullscreen,
  SpFullscreen,
  SpLyrics,
  SpMiniplayer,
  SpNext,
  SpPause,
  SpPlay,
  SpPlus,
  SpPrev,
  SpQueue,
  SpRepeat,
  SpRepeatOne,
  SpShuffle,
  SpVolumeHigh,
  SpVolumeOff,
} from "./SpotifyIcons";
import { SeekBar, VolumeControl } from "./Controls";
import { useLibrary } from "../stores/library";
import { usePlayer, shownTrack } from "../stores/player";
import { useSettings } from "../stores/settings";
import { useUI, type MenuItem } from "../stores/ui";
import { upgradeArtwork } from "../lib/artwork";
import { useDrag } from "../lib/dnd";
import { shortTitle } from "../lib/format";
import { addSongsToPlaylists, newPlaylistWith, toggleLikeSong } from "../lib/devicePlaylists";
import { FitText } from "./FitText";
import { SLEEP_MAX_MINUTES, formatSleepLeft, parseSleepMinutes, useSleepTimer } from "../lib/sleepTimer";

/** Buttons are 32px for a mouse, 44px for a finger. */
const BUTTON_SIZE = isMobile ? "touch-key h-11 w-11" : "h-8 w-8";

/* Transport button — 32×32, 16px glyph, colour-only hover (Spotify). */
function TransportButton({
  onClick,
  active,
  disabled,
  title,
  children,
}: {
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={disabled ? undefined : onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      className={`relative grid ${BUTTON_SIZE} place-items-center rounded-full transition-colors ${
        disabled
          ? "text-ink-faint/35 cursor-not-allowed"
          : active
            ? "text-ink-hi"
            : "text-ink-dim hover:text-ink-hi"
      }`}
    >
      {children}
      {active && !disabled && (
        <span className="absolute bottom-[2px] left-1/2 h-1 w-1 -translate-x-1/2 rounded-full bg-primary" />
      )}
    </button>
  );
}

/* Right-cluster button — 32×32, 16px icon white @70% → white. */
function BarButton({
  onClick,
  active,
  title,
  className: extra = "",
  menu,
  children,
}: {
  onClick: () => void;
  active?: boolean;
  title: string;
  className?: string;
  /** opens a menu instead of toggling */
  menu?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      aria-label={title}
      aria-pressed={menu ? undefined : active}
      aria-haspopup={menu ? "menu" : undefined}
      className={`relative grid ${BUTTON_SIZE} shrink-0 place-items-center rounded-full transition-colors ${extra} ${
        active ? "text-ink-hi" : "text-ink-hi/70 hover:text-ink-hi"
      }`}
    >
      {children}
      {/* Spotify's selected treatment for the right-cluster toggles: full
          white icon plus a small dot beneath — no highlight circle. */}
      {active && (
        <span className="absolute bottom-[2px] left-1/2 h-1 w-1 -translate-x-1/2 rounded-full bg-primary" />
      )}
    </button>
  );
}

/* Sleep timer — a moon in the right cluster; its menu hangs above it. While a
   timer runs the moon carries the active dot and the time left beside it. */
function SleepTimerButton() {
  const endsAt = useSleepTimer((s) => s.endsAt);
  const endOfSong = useSleepTimer((s) => s.endOfSong);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (endsAt == null) return;
    setNow(performance.now());
    const id = window.setInterval(() => setNow(performance.now()), 1000);
    return () => window.clearInterval(id);
  }, [endsAt]);

  const left = endsAt != null ? formatSleepLeft(endsAt - now) : null;
  const status = endOfSong ? "Stops after this song" : left ? `Stops in ${left}` : null;

  const open = (): void => {
    const ui = useUI.getState();
    const sleep = useSleepTimer.getState();
    const start = (minutes: number, label: string): void => {
      sleep.start(minutes);
      ui.toast(`Music stops in ${label}`, "info");
    };
    const preset = (minutes: number, label: string): MenuItem => ({ label, action: () => start(minutes, label) });
    const items: MenuItem[] = [
      { label: status ?? "Sleep timer", header: true },
      preset(5, "5 minutes"),
      preset(15, "15 minutes"),
      preset(30, "30 minutes"),
      preset(45, "45 minutes"),
      preset(60, "1 hour"),
      preset(120, "2 hours"),
      {
        label: "End of this song",
        action: () => {
          sleep.startEndOfSong();
          ui.toast("Music stops after this song", "info");
        },
      },
      {
        label: "Custom",
        action: () =>
          ui.openDialog({
            title: "Sleep timer",
            body: "Stop the music after how long? Minutes, or hours and minutes like 1:30 — up to 12 hours.",
            initialValue: "60",
            placeholder: "Minutes",
            confirmLabel: "Start",
            onConfirm: (value) => {
              const minutes = parseSleepMinutes(value);
              if (minutes == null || minutes < 1 || minutes > SLEEP_MAX_MINUTES) {
                useUI.getState().toast("Enter a time from 1 minute to 12 hours", "error");
                return;
              }
              start(minutes, formatSleepLeft(minutes * 60_000));
            },
          }),
      },
    ];
    if (status) items.push({ label: "Turn off", separatorBefore: true, action: () => sleep.cancel() });
    const rect = anchorRef.current?.getBoundingClientRect();
    ui.openContextMenu(rect?.left ?? window.innerWidth / 2, rect?.top ?? window.innerHeight / 2, items, { above: true });
  };

  return (
    <span ref={anchorRef} className="flex items-center">
      <BarButton onClick={open} title={status ? `Sleep timer: ${status.toLowerCase()}` : "Sleep timer"} active={!!status} menu>
        <Moon size={16} strokeWidth={2} />
      </BarButton>
      {left && <span className="-ml-0.5 mr-1 text-[11px] tabular-nums text-white/70">{left}</span>}
    </span>
  );
}

export function PlayerBar({
  embedded = false,
  onOpenRightDrawer,
}: {
  embedded?: boolean;
  onOpenRightDrawer?: () => void;
} = {}) {
  const { isMedium } = useViewport();
  const track = usePlayer(shownTrack);
  const playing = usePlayer((s) => s.playing);
  const buffering = usePlayer((s) => s.buffering);
  const shuffle = usePlayer((s) => s.shuffle);
  const repeat = usePlayer((s) => s.repeat);
  const toggle = usePlayer((s) => s.toggle);
  const next = usePlayer((s) => s.next);
  const prev = usePlayer((s) => s.prev);
  const toggleShuffle = usePlayer((s) => s.toggleShuffle);
  const cycleRepeat = usePlayer((s) => s.cycleRepeat);
  const volume = usePlayer((s) => s.volume);
  const muted = usePlayer((s) => s.muted);

  const liked = useLibrary((s) => (track ? s.liked.some((t) => t.id === track.id) : false));
  const hideVolumeBar = useSettings((s) => s.hideVolumeBar);
  const coverDrag = useDrag({ track: track ?? { id: "", title: "", artist: "", duration: 0, thumb: "" } });

  /** The "+" beside the track — two top-level options: liked, and the
      playlists flyout (hover → every playlist + "New playlist"), so a big
      playlist library never floods the first click. */
  const addToPlaylistRef = useRef<HTMLButtonElement | null>(null);
  const openAddToPlaylist = (): void => {
    if (!track) return;
    // Real toggle: when the picker is already open, this click closes it.
    // (The pointerdown handler on the button below keeps the open menu alive
    // until the click arrives — otherwise the menu's outside-press dismissal
    // fired first and every press on "+" re-opened it, never closing it.)
    if (useUI.getState().contextMenu) {
      useUI.getState().closeContextMenu();
      return;
    }
    const lib = useLibrary.getState();
    const items: MenuItem[] = [
      {
        label: liked ? "Remove from Liked Songs" : "Add to Liked Songs",
        icon: Heart,
        action: () => toggleLikeSong(track),
      },
      {
        label: "Add to playlist",
        icon: ListMusic,
        children: [
          // Each playlist on or off: checked when it holds the song, and choosing it adds or removes.
          ...lib.playlists.map((p): MenuItem => {
            const inList = p.tracks.some((t) => t.id === track.id);
            return {
              label: p.name,
              checked: inList,
              toggle: true,
              action: () => {
                if (inList) {
                  useLibrary.getState().removeFromPlaylist(p.id, track.id);
                  useUI.getState().toast(`Removed from "${p.name}"`);
                } else {
                  const { added, told } = addSongsToPlaylists([p.id], [track]);
                  if (!told) useUI.getState().toast(added ? `Added to "${p.name}"` : "Already in this playlist");
                }
              },
            };
          }),
          {
            separatorBefore: lib.playlists.length > 0,
            label: "New playlist",
            icon: ListPlus,
            action: () => {
              // Name it before it exists — cancel adds nothing. Blank
              // confirm keeps the numbered default.
              const suggested = `Playlist ${useLibrary.getState().playlists.length + 1}`;
              useUI.getState().openDialog({
                title: "New playlist",
                body: `Add "${shortTitle(track.title)}" to a new playlist.`,
                initialValue: suggested,
                placeholder: "Playlist name",
                confirmLabel: "Create",
                onConfirm: (value) => {
                  const playlist = newPlaylistWith(value.trim() || suggested, [track]);
                  useUI.getState().navigate({ name: "playlist", param: playlist.id });
                },
              });
            },
          },
        ],
      },
      { subject: { title: track.title, subtitle: track.artist, thumb: track.thumb } },
    ];
    const rect = addToPlaylistRef.current?.getBoundingClientRect();
    // The playbar hugs the window bottom — the menu hangs ABOVE the button.
    useUI
      .getState()
      .openContextMenu(rect?.left ?? window.innerWidth / 2, rect?.top ?? window.innerHeight / 2, items, {
        above: true,
      });
  };

  const lyricsCenter = useUI((s) => s.lyricsCenter);
  const rightPanel = useUI((s) => s.rightPanel);
  const nowPlayingOpen = useUI((s) => s.nowPlayingOpen);
  const toggleLyrics = useUI((s) => s.toggleLyrics);
  const toggleQueue = useUI((s) => s.toggleQueue);
  const toggleRoom = useUI((s) => s.toggleRoom);
  const viewName = useUI((s) => s.view.name);
  const roomView = useRoom((s) => s.view);
  const sittingOut = useRoom((s) => s.sittingOut);
  const roomState = roomView.state;
  const roomCaps = getMyRoomCapabilities(roomState, roomView.me);
  const roomCode = roomState?.code ?? null;
  const roomCount = roomState?.members.length ?? 0;
  const roomDotClass =
    roomView.connectionState === "offline"
      ? "bg-status-danger"
      : roomView.connectionState === "reconnecting" || roomView.connectionState === "connecting"
        ? "bg-status-warn"
        : "bg-status-live";
  const toggleNowPlaying = useUI((s) => s.toggleNowPlaying);

  const canUsePlayback = !roomCaps.inRoom || roomCaps.canPlayback || sittingOut;
  const canUseSeek = !roomCaps.inRoom || roomCaps.canPlayback;
  const canUseSkip = !roomCaps.inRoom || roomCaps.canSkip;
  const handlePlayToggle = (): void => {
    if (sittingOut) {
      rejoinRoomPlayback();
      return;
    }
    toggle();
  };

  // The miniplayer is a separate native always-on-top window (see
  // src-tauri/src/pip.rs); this button just toggles it and mirrors its state.
  // Skip duplicate IPC subscriptions when rendered embedded inside NowPlaying.
  const [pipOpen, setPipOpen] = useState(false);
  useEffect(() => {
    if (embedded) return;
    const bridge = window.bytune;
    if (!bridge?.pipToggle) return;
    void bridge.pipIsOpen?.().then((open) => setPipOpen(!!open));
    const off = bridge.onPipOpenChange?.((open) => setPipOpen(open));
    return off;
  }, [embedded]);
  const toggleMiniPlayer = (): void => void window.bytune?.pipToggle();

  const VolIcon = muted || volume === 0 ? SpVolumeOff : SpVolumeHigh;

  const Wrapper = embedded ? "div" : "footer";

  return (
    <Wrapper
      className="shrink-0 z-player bg-base px-2"
      style={
        !embedded && isMobile
          ? {
              paddingBottom: "var(--safe-bottom)",
              paddingLeft: "calc(8px + var(--safe-left))",
              paddingRight: "calc(8px + var(--safe-right))",
            }
          : undefined
      }
    >
      <div
        className={`h-[88px] grid items-center ${
          isMobile
            ? "grid-cols-[minmax(0,3fr)_minmax(0,4fr)_minmax(auto,3fr)] gap-3"
            : isMedium
              ? "grid-cols-[minmax(0,2.5fr)_minmax(0,4fr)_minmax(0,2.5fr)] gap-2"
              : "grid-cols-[3fr_4fr_3fr]"
        }`}
        role={embedded ? undefined : "contentinfo"}
        aria-label={embedded ? undefined : "Now playing bar"}
      >
        {/* Track info — click opens the Now Playing view. */}
        <div className="flex items-center min-w-0 pl-2">
          <button
            onClick={toggleNowPlaying}
            {...(track ? coverDrag.props : {})}
            title="Now playing view — drag to a playlist to add this song"
            aria-label="Now playing view"
            className={`h-14 w-14 shrink-0 overflow-hidden rounded-[4px] bg-panel focus:outline-none ${
              track && coverDrag.dragging ? "opacity-50" : ""
            }`}
          >
            {track?.thumb ? (
              <img
                key={track.id}
                src={upgradeArtwork(track.thumb)}
                alt=""
                className="h-full w-full object-cover animate-art-in"
              />
            ) : (
              <div className="grid h-full w-full place-items-center">
                <SpCoverNote />
              </div>
            )}
          </button>
          <div className="ml-2.5 min-w-0">
            <button onClick={toggleNowPlaying} className="block w-full text-left animate-meta-in" key={track ? `meta-${track.id}` : "meta-none"}>
              <span className="block min-w-0 px-1.5 -mx-1.5 text-[14px] leading-[19px] text-ink-hi hover:underline">
                <FitText mode="auto" autoActive={playing} text={track ? shortTitle(track.title) : "Nothing playing"} full={track?.title} />
              </span>
              <span className="block min-w-0 px-1.5 -mx-1.5 text-[12px] leading-[17px] text-ink-dim hover:underline">
                <FitText mode="auto" autoActive={playing} text={track ? track.artist : "Search for something to play"} />
              </span>
            </button>
          </div>
          {track && (
            <button
              ref={addToPlaylistRef}
              onPointerDown={(e) => {
                // Keep the context menu's outside-press dismissal from
                // closing an open picker on this press — the click handler
                // then sees the open menu and toggles it closed instead.
                e.stopPropagation();
              }}
              onClick={(e) => {
                // The opening click must not bubble to the ContextMenu's
                // click-outside listener, or it closes itself immediately.
                e.stopPropagation();
                openAddToPlaylist();
              }}
              title="Add to playlist"
              aria-label="Add to playlist"
              aria-haspopup="menu"
              className={`${isMobile ? "touch-key ml-1 h-11 w-11" : "ml-4 h-8 w-4"} flex shrink-0 items-center justify-center text-ink-dim transition-all hover:scale-105 hover:text-ink-hi active:scale-95`}
            >
              {/* Spotify's model: the glyph reflects Liked state, the click
                  always opens the add-to-playlist picker. */}
              {liked ? <SpCheck /> : <SpPlus />}
            </button>
          )}
        </div>

        {/* Centre — [shuffle prev] play [next repeat], disc dead centre. */}
        <div className={`flex flex-col justify-center ${isMobile ? "h-full" : "h-14 gap-2"}`}>
          <div className="flex w-full items-center gap-4">
            <div className="flex flex-1 items-center justify-end gap-2">
              <TransportButton
                onClick={toggleShuffle}
                active={!roomCaps.inRoom && shuffle}
                disabled={roomCaps.inRoom}
                title={roomCaps.inRoom ? "Shuffle is disabled in Rooms" : shuffle ? "Disable Shuffle" : "Enable Shuffle"}
              >
                <SpShuffle />
              </TransportButton>
              <TransportButton
                onClick={() => prev()}
                disabled={roomCaps.inRoom && !roomCaps.canPlayback}
                title={roomCaps.inRoom && !roomCaps.canPlayback ? "Only the host or DJs can restart playback" : "Previous"}
              >
                <SpPrev />
              </TransportButton>
            </div>
            <button
              type="button"
              onClick={canUsePlayback ? handlePlayToggle : undefined}
              disabled={!canUsePlayback}
              title={
                sittingOut
                  ? "Rejoin room playback"
                  : !canUsePlayback
                    ? "Only the host or DJs can control playback"
                    : playing
                      ? "Pause"
                      : "Play"
              }
              aria-label={sittingOut ? "Rejoin room playback" : playing ? "Pause" : "Play"}
              className={`grid ${BUTTON_SIZE} shrink-0 place-items-center rounded-full bg-primary text-on-primary transition-transform ${
                canUsePlayback ? "hover:scale-[1.06] active:scale-95" : "opacity-40 cursor-not-allowed"
              }`}
            >
              {buffering ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : playing ? (
                <SpPause />
              ) : (
                <SpPlay />
              )}
            </button>
            <div className="flex flex-1 items-center gap-2">
              <TransportButton
                onClick={() => next(true)}
                disabled={!canUseSkip}
                title={!canUseSkip ? "Only the host or DJs can skip tracks" : "Next"}
              >
                <SpNext />
              </TransportButton>
              <TransportButton
                onClick={cycleRepeat}
                active={!roomCaps.inRoom && repeat !== "off"}
                disabled={roomCaps.inRoom}
                title={
                  roomCaps.inRoom
                    ? "Repeat is disabled in Rooms"
                    : repeat === "off"
                      ? "Enable repeat"
                      : repeat === "all"
                        ? "Disable repeat"
                        : "Enable repeat one"
                }
              >
                {repeat === "one" ? <SpRepeatOne /> : <SpRepeat />}
              </TransportButton>
            </div>
          </div>
          <SeekBar
            thin
            disabled={!canUseSeek}
            disabledTitle="Only the host or DJs can seek in this room"
          />
        </div>

        {/* Right — lyrics, queue, volume, miniplayer, fullscreen. */}
        <div className="flex items-center justify-end">
          <SleepTimerButton />
          <BarButton onClick={toggleLyrics} title="Lyrics" active={lyricsCenter}>
            <SpLyrics />
          </BarButton>
          <BarButton
            onClick={() => {
              toggleQueue();
              if (isMedium && onOpenRightDrawer) onOpenRightDrawer();
            }}
            title="Queue"
            active={rightPanel === "queue"}
          >
            <SpQueue />
          </BarButton>
          {/* Sitting out quick-rejoin pill */}
          {roomCode && sittingOut && (
            <button
              type="button"
              onClick={rejoinRoomPlayback}
              title="Playback paused locally — click to rejoin room playback"
              className="mr-1 inline-flex items-center gap-1 h-7 px-2.5 rounded-full text-[11px] font-semibold bg-primary text-on-primary hover:bg-primary/90 transition-colors"
            >
              <Play className="w-3 h-3 fill-current" />
              <span>Rejoin</span>
            </button>
          )}
          {/* In a room: monochrome-first live pill with 6px semantic dot. */}
          {roomCode && (
            <button
              type="button"
              onClick={() => useUI.getState().navigate({ name: "room" })}
              title={`Open Room ${roomCode}`}
              className={`mr-1 inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full text-[11.5px] font-semibold transition-colors border ${
                viewName === "room"
                  ? "bg-ink-hi/[0.16] text-ink-hi border-[var(--border-strong)]"
                  : "bg-ink-hi/[0.07] text-ink-hi/85 hover:bg-ink-hi/[0.13] border-[var(--border-subtle)]"
              }`}
            >
              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${roomDotClass}`} />
              <span className="tabular-nums">{roomCount}</span>
            </button>
          )}
          <BarButton
            onClick={() => {
              toggleRoom();
              if (isMedium && onOpenRightDrawer) onOpenRightDrawer();
            }}
            title={
              viewName === "room"
                ? "Viewing Room"
                : roomCode
                  ? `Toggle Room ${roomCode} panel`
                  : "Room"
            }
            active={viewName !== "room" && rightPanel === "room"}
          >
            <Users size={16} strokeWidth={2} />
          </BarButton>
          {!hideVolumeBar && !isMobile && !isMedium && <VolumeControl VolIcon={VolIcon} />}
          {isMobile && (
            <BarButton
              onClick={() => void openNativeRoutePicker()}
              title={isAndroid ? "Audio output" : "AirPlay & Audio Output"}
            >
              {isAndroid ? <Cast size={16} strokeWidth={2} /> : <Airplay size={16} strokeWidth={2} />}
            </BarButton>
          )}
          {capabilities.supportsPipWindow && (
            <BarButton
              onClick={toggleMiniPlayer}
              active={pipOpen}
              title={pipOpen ? "Close Miniplayer" : "Open Miniplayer"}
              className="ml-2"
            >
              <SpMiniplayer />
            </BarButton>
          )}
          {/* On an iPad the cover opens Now Playing; there's no window to make full screen. */}
          {!isMobile && (
            <BarButton
              onClick={toggleNowPlaying}
              title={nowPlayingOpen ? "Exit Full screen" : "Enter Full screen"}
            >
              {nowPlayingOpen ? <SpExitFullscreen /> : <SpFullscreen />}
            </BarButton>
          )}
        </div>
      </div>
    </Wrapper>
  );
}
