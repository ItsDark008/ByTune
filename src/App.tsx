import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { BottomTabBar } from "./components/mobile/BottomTabBar";
import { MiniPlayerBar } from "./components/mobile/MiniPlayerBar";
import { isAppleMobile, isTouch } from "./lib/platform";
import { useTouchContextMenu } from "./lib/useTouchContextMenu";
import { attachEdgeSwipeBack, resolveEdgeSwipeAction } from "./lib/edgeSwipeBack";
import { useViewport } from "./lib/viewport";
import { ContextMenu } from "./components/ContextMenu";
import { Dialog } from "./components/primitives";
import { closeMoveCard, MoveToDrive, offerMoveOncePerLaunch, takeMovedNote, useMoveCard } from "./components/MoveToDrive";
import { ImageCropDialog } from "./components/ImageCrop";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { prefetchLyrics, LyricsCenter } from "./components/LyricsCenter";
import { NowPlaying } from "./components/NowPlaying";
import { PlaylistPicker } from "./components/PlaylistPicker";
import { Onboarding } from "./views/OnboardingView";
import { PlayerBar } from "./components/PlayerBar";
import { RightRail } from "./components/RightRail";
import { ResizablePanels } from "./components/ResizablePanels";
import { Sidebar } from "./components/Sidebar";
import { Toasts } from "./components/Toasts";
import { TopBar } from "./components/TopBar";
import { engineBoot } from "./lib/audio";
import { initAutoplay } from "./lib/autoplay";
import { setAmbientFromArtwork } from "./lib/ambient";
import { listenForDownloadProgress } from "./lib/downloads";
import { listenForOpenedFiles } from "./lib/openedFiles";
import { watchSpotify } from "./lib/spotify";
import { listenForRooms } from "./lib/rooms";
import { listenForDiscordRpc } from "./lib/discordRpc";
import { isLinux } from "./lib/platform";
import { DiscordJoinModal } from "./components/DiscordJoinModal";
import { DiscordJoinRequestBanner } from "./components/DiscordJoinRequestBanner";
import { FileDropOverlay } from "./components/FileDropOverlay";
import { LYRICS_NUDGE_STEP, useLyricsNudge } from "./lib/lyricsOffset";
import { watchMenuCommands } from "./lib/menuCommands";
import { watchUpdateNotice } from "./lib/updates";
import { usePanelDrop } from "./lib/panelDrop";
import { CoverGlow } from "./components/CoverGlow";
import { PanelScrollbar } from "./components/PanelScrollbar";
import { watchSession, useSession } from "./lib/session";
import { watchSyncRestores } from "./lib/syncRestore";
import { createSwipeNav, scrollsSideways, SWIPE_LIFT_MS, type SwipeDir, type SwipeUpdate } from "./lib/swipeNav";
import { SwipeArrow, swipeArrow } from "./components/SwipeArrow";
import { takeOnboardingIntent } from "./lib/onboardingIntent";
import { startPipSync } from "./pip/pipSync";
import { homeVisualActivity, VisualScope } from "./lib/visualScope";
import { usePlayer } from "./stores/player";
import { useLibrary } from "./stores/library";
import { useSettings } from "./stores/settings";
import { hasBlockingOverlay, useUI } from "./stores/ui";
import { AlbumView } from "./views/AlbumView";
import { ArtistView } from "./views/ArtistView";
import { DownloadsView } from "./views/DownloadsView";
import { FolderView } from "./views/FolderView";
import { ExploreView } from "./views/ExploreView";
import { HomeView } from "./views/HomeView";
import { RemotePlaylistView } from "./views/RemotePlaylistView";
import { MatchedPlaylistView } from "./views/MatchedPlaylistView";
import { SpotifyView } from "./views/SpotifyView";
import { AppleMusicView } from "./views/AppleMusicView";
import { MySpaceView } from "./views/MySpaceView";
import { LibraryView } from "./views/LibraryView";import { LocalMusicView } from "./views/LocalMusicView";
import { PlaylistView } from "./views/PlaylistView";
import { ReplayView } from "./views/ReplayView";
import { PodcastView } from "./views/PodcastView";
import { PodcastsView } from "./views/PodcastsView";
import { MoodView } from "./views/MoodView";
import { RoomView } from "./views/RoomView";
import { SearchView } from "./views/SearchView";
import { SettingsView } from "./views/SettingsView";
import { prepareSmoothCovers } from "./lib/smoothCovers";

function useKeyboardShortcuts(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      const typing =
        target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (e.ctrlKey || e.metaKey) {
        if (e.key.toLowerCase() === "f") {
          e.preventDefault();
          // On the Settings page Ctrl/Cmd+F searches the settings instead.
          const el = (document.getElementById("settings-filter") ??
            document.getElementById("global-search")) as HTMLInputElement | null;
          el?.focus();
          el?.select();
        }
        return;
      }
      // Chrome: in plain fullscreen, Escape leaves it — even while a field is
      // focused. (NowPlaying's own Escape path below closes the cinematic
      // view, which takes the fullscreen with it.)
      // A modal dialog is the topmost layer and owns the keyboard (Escape /
      // Enter via its own capture listener); without this guard Space toggled
      // playback behind a confirm dialog, and preventDefault kept the
      // focused Confirm button dead.
      // A menu or the playlist picker drives the keyboard while open: arrows and
      // Space must not also change the volume, seek or toggle playback.
      const layer = useUI.getState();
      if (hasBlockingOverlay(layer)) return;
      if (e.key === "Escape") {
        const ui = useUI.getState();
        // A context menu is the topmost layer and owns Escape: its own
        // listener folds the submenu first, then dismisses the menu. Without
        // this guard the same keystroke also closed the queue/lyrics panels
        // underneath it.
        if (ui.contextMenu) return;
        if (ui.osFullscreen && !ui.nowPlayingOpen) {
          void window.bytune?.setFullScreen(false);
          return;
        }
      }
      if (typing) return;

      const ui = useUI.getState();
      if (e.key === "Escape") {
        if (ui.nowPlayingOpen) ui.toggleNowPlaying();
        else if (ui.rightPanel === "queue" || ui.rightPanel === "room" || ui.lyricsCenter) ui.closePanels();
        return;
      }

      // Held keys: only the plain arrow ramps (seek/volume) may repeat.
      // Every other shortcut machine-guns on key repeat — Space strobes
      // play/pause, KeyN strobes the fullscreen view, Shift+arrows skip a
      // whole track per repeat event.
      const isPlainArrow =
        !e.shiftKey &&
        !e.altKey &&
        (e.code === "ArrowRight" || e.code === "ArrowLeft" || e.code === "ArrowUp" || e.code === "ArrowDown");
      if (e.repeat && !isPlainArrow) return;

      const player = usePlayer.getState();
      switch (e.code) {
        case "Space":
          e.preventDefault();
          player.toggle();
          break;
        case "ArrowRight":
          if (e.altKey) {
            e.preventDefault();
            ui.goForward();
          } else if (e.shiftKey) player.next(true);
          else player.seek(player.position + 5);
          break;
        case "ArrowLeft":
          if (e.altKey) {
            e.preventDefault();
            ui.goBack();
          } else if (e.shiftKey) player.prev();
          else player.seek(player.position - 5);
          break;
        case "ArrowUp":
          e.preventDefault();
          player.setVolume(player.volume + 0.05);
          break;
        case "ArrowDown":
          e.preventDefault();
          player.setVolume(player.volume - 0.05);
          break;
        case "KeyM":
          player.toggleMute();
          break;
        case "KeyS":
          player.toggleShuffle();
          break;
        case "KeyR":
          player.cycleRepeat();
          break;
        case "KeyQ":
          ui.toggleQueue();
          break;
        case "KeyL":
          ui.toggleLyrics();
          break;
        case "KeyN":
          ui.toggleNowPlaying();
          break;
        case "BracketLeft":
        case "BracketRight": {
          // This song's lyrics timing, while lyrics are on screen.
          const id = player.queue[player.index]?.id;
          if (!id || (!ui.lyricsCenter && !ui.nowPlayingOpen)) break;
          useLyricsNudge.getState().nudge(id, e.code === "BracketLeft" ? -LYRICS_NUDGE_STEP : LYRICS_NUDGE_STEP);
          break;
        }
        case "Slash": {
          e.preventDefault();
          // Like Ctrl/Cmd+F: select the old query so typing replaces it.
          const field = document.getElementById("global-search") as HTMLInputElement | null;
          field?.focus();
          field?.select();
          break;
        }
        default:
          break;
      }
    };
    // The mouse's back/forward side buttons walk the view history.
    const onMouseUp = (e: MouseEvent): void => {
      if (e.button !== 3 && e.button !== 4) return;
      e.preventDefault();
      if (e.button === 3) useUI.getState().goBack();
      else useUI.getState().goForward();
    };
    // So do two-finger trackpad swipes, as in Chrome: an arrow follows the
    // swipe out of the panel's edge, and letting go past the line takes the
    // step. Not under a dialog or a menu, nor in full-screen Now Playing,
    // where the page that would change is out of sight.
    const swipe = createSwipeNav();
    let settle = 0;
    const blocked = (): boolean => {
      const ui = useUI.getState();
      return hasBlockingOverlay(ui) || ui.nowPlayingOpen;
    };
    const apply = (u: SwipeUpdate | null): void => {
      if (!u) return;
      if (u.kind === "track") swipeArrow.track(u.dir, u.progress);
      else if (u.kind === "cancel" || blocked()) swipeArrow.cancel();
      else {
        swipeArrow.commit();
        const ui = useUI.getState();
        if (u.dir === "back") ui.goBack();
        else ui.goForward();
      }
    };
    const onWheel = (e: WheelEvent): void => {
      if (e.defaultPrevented) return;
      const ui = useUI.getState();
      const open = !blocked();
      const can = (dir: SwipeDir): boolean => open && (dir === "back" ? ui.navPast.length > 0 : ui.navFuture.length > 0);
      apply(swipe.wheel(e, (dx) => scrollsSideways(e.target, dx), can, window.innerWidth));
      // The page never sees the fingers lift: a quiet wheel settles the swipe.
      window.clearTimeout(settle);
      settle = window.setTimeout(() => apply(swipe.quiet(performance.now())), SWIPE_LIFT_MS + 10);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mouseup", onMouseUp);
    window.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mouseup", onMouseUp);
      window.removeEventListener("wheel", onWheel);
      window.clearTimeout(settle);
      swipeArrow.cancel();
    };
  }, []);
}

/** Artwork-driven ambience: recolors the app atmosphere per track. */
function useAmbient(): void {
  const current = usePlayer((s) => s.queue[s.index] ?? null);

  useEffect(() => {
    void setAmbientFromArtwork(current?.thumb ?? null);
  }, [current?.thumb]);

  // Warm the lyrics cache the moment a track starts, so the lyrics view
  // opens (or flips to the next song) with words already on screen.
  useEffect(() => {
    prefetchLyrics(current);
  }, [current?.id]);
}

/**
 * Applies the appearance settings that act on the whole shell: theme,
 * reduced motion / blur and the liquid-glass recipe land as classes on
 * <html>, so every surface honours them without each component reading the
 * setting itself.
 */
function useAppearance(): void {
  const reduceAnimation = useSettings((s) => s.reduceAnimation);
  const reduceDynamicBlur = useSettings((s) => s.reduceDynamicBlur);
  const liquidGlass = useSettings((s) => s.liquidGlass);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("reduce-motion", reduceAnimation);
    root.classList.toggle("reduce-blur", reduceDynamicBlur);
    root.classList.toggle("noglass", !liquidGlass);
  }, [reduceAnimation, reduceDynamicBlur, liquidGlass]);
}

function CurrentView(): ReactNode {
  const view = useUI((s) => s.view);
  switch (view.name) {
    case "home":
      return <HomeView />;
    case "explore":
      return <ExploreView />;
    case "search":
      return <SearchView />;
    case "library":
    case "playlists":
      return <LibraryView />;
    case "playlist":
      return <PlaylistView playlistId={view.param ?? ""} />;
    case "folder":
      return <FolderView folderId={view.param ?? ""} />;
    case "ytplaylist":
      return <RemotePlaylistView playlistId={view.param ?? ""} />;
    case "import":
      return <MatchedPlaylistView key={view.param} spotifyId={null} importId={view.param ?? ""} />;
    case "space":
      return <MySpaceView />;
    case "spotify":
      return view.param ? <MatchedPlaylistView key={view.param} spotifyId={view.param} /> : <SpotifyView />;
    case "apple":
      return view.param ? <MatchedPlaylistView key={view.param} spotifyId={null} appleId={view.param} /> : <AppleMusicView />;
    case "album":
      return <AlbumView albumId={view.param ?? ""} />;
    case "artist":
      return <ArtistView key={view.param} artistId={view.param ?? ""} />;
    case "downloads":
      return <DownloadsView />;
    case "local":
      return <LocalMusicView />;
    case "replay":
      return <ReplayView />;
    case "podcast":
      return view.param ? <PodcastView id={view.param} /> : null;
    case "podcasts":
      return <PodcastsView />;
    case "mood":
      return view.param ? <MoodView params={view.param} /> : null;
    case "room":
      return <RoomView />;
    case "settings":
      return <SettingsView />;
    default:
      return <HomeView />;
  }
}

export default function App() {
  // ByTune's own sleeves as smooth pictures (their SVG gradients come out in rings).
  useEffect(() => prepareSmoothCovers(), []);
  const viewName = useUI((s) => s.view.name);
  const rightPanel = useUI((s) => s.rightPanel);
  const rightRailHiddenInRoom = useUI((s) => s.rightRailHiddenInRoom);
  const viewReloadNonce = useUI((s) => s.viewReloadNonce);
  const pendingScroll = useUI((s) => s.pendingScroll);
  const lyricsCenter = useUI((s) => s.lyricsCenter);
  /** The page starts with a full-bleed picture. */
  const heroPage = useUI((s) => s.collectionHero || ["album", "artist", "ytplaylist"].includes(s.view.name));
  const shellRef = useRef<HTMLDivElement | null>(null);
  const mainPaneRef = useRef<HTMLElement | null>(null);
  const edgeShadowRef = useRef<HTMLDivElement | null>(null);
  const viewScrollRef = useRef<HTMLDivElement | null>(null);
  const session = useSession();
  const panelDrop = usePanelDrop();
  const { isCompact, isMedium } = useViewport();
  useTouchContextMenu(isTouch || isAppleMobile);

  const [mediumSidebarOpen, setMediumSidebarOpen] = useState(false);
  const [mediumRightOpen, setMediumRightOpen] = useState(false);

  // Reset transient medium states when switching out of medium.
  useEffect(() => {
    if (!isMedium) {
      setMediumSidebarOpen(false);
      setMediumRightOpen(false);
    }
  }, [isMedium]);

  // Native-feel iOS edge swipe-back gesture (left edge -> right). Zero setState per frame.
  useEffect(() => {
    if (!isTouch && !isAppleMobile) return;
    const surfaceEl = mainPaneRef.current;
    if (!surfaceEl) return;
    return attachEdgeSwipeBack({
      surfaceEl,
      shadowEl: edgeShadowRef.current,
      getAction: () => {
        const ui = useUI.getState();
        return resolveEdgeSwipeAction({
          navPastLength: ui.navPast.length,
          lyricsCenter: ui.lyricsCenter,
          nowPlayingOpen: ui.nowPlayingOpen,
          hasBlockingOverlay: hasBlockingOverlay(ui),
        });
      },
      onCommit: (action) => {
        const ui = useUI.getState();
        if (action === "lyrics-close") ui.toggleLyrics();
        else if (action === "nav-back") ui.goBack();
      },
    });
  }, [session.loaded, session.mode, isCompact, isMedium]);
  // In medium mode, opening queue/room drawer also opens the slide-over RightRail.
  useEffect(() => {
    if (isMedium && (rightPanel === "queue" || rightPanel === "room") && !(viewName === "room" && rightRailHiddenInRoom)) {
      setMediumRightOpen(true);
    }
  }, [isMedium, rightPanel, viewName, rightRailHiddenInRoom]);
  // Escape closes the transient medium slide-over RightRail drawer.
  useEffect(() => {
    if (!isMedium || !mediumRightOpen) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        setMediumRightOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isMedium, mediumRightOpen]);

  // Back/forward land the user at the scroll they left the view at. Runs as a
  // layout effect so the offset applies before the first paint of the restored
  // view — no jump. Static pages (Settings) restore exactly; pages that refetch
  // restore as far as their skeleton allows.
  useLayoutEffect(() => {
    if (pendingScroll === null) return;
    const el = document.getElementById("view-scroll");
    if (el) el.scrollTop = pendingScroll;
    useUI.getState().clearPendingScroll();
  }, [pendingScroll, viewName, viewReloadNonce]);

  // Session gate: onboarding until the user picks a mode (or straight in for
  // an existing guest/account). watchSession refreshes on auth:changed.
  useEffect(() => watchSession(), []);

  // Cloud restores land on disk from the main process — rehydrate the
  // zustand stores so the UI picks them up live.
  useEffect(() => watchSyncRestores(), []);

  useEffect(() => {
    const unsubscribe = listenForDownloadProgress();
    return unsubscribe;
  }, []);

  // Audio files opened with ByTune or dropped on the window play at once.
  useEffect(() => listenForOpenedFiles(), []);
  useEffect(() => watchSpotify(), []);
  useEffect(() => listenForRooms(), []);
  useEffect(() => (isAppleMobile ? undefined : listenForDiscordRpc()), []);

  // Native miniplayer bridge: push playback snapshots to the PiP window and
  // execute transport commands coming back from it.
  useEffect(() => (isAppleMobile ? undefined : startPipSync()), []);

  // macOS application menu: commands in (play/pause, navigation…), playback
  // state out (menu checkmarks). No-op off macOS.
  useEffect(() => (isAppleMobile ? undefined : watchMenuCommands()), []);

  // The old versions' synced "update available" playlist: this version is the update.
  useEffect(() => watchUpdateNotice(), []);

  // Maximize / restore settle: the OS zooms the window while the layout snaps
  // underneath, and the seam reads as a jarring reflow. A short settle on the
  // shell — replayed on every flip of the maximized state, however it was
  // asked for (title-bar double-click, caption button, snap) — masks the snap.
  // The class removes itself on animationend so no transform lingers over the
  // fixed overlays.
  useEffect(() => {
    // On Linux tiling/Wayland compositors, maximize/configure toggles fire often and
    // a shell-wide scale transform can linger or disrupt fixed overlays.
    if (isLinux) return;
    let clearTimer: number | null = null;
    const off = window.bytune?.onMaximizeChange(() => {
      const el = shellRef.current;
      if (!el || document.documentElement.classList.contains("reduce-motion")) return;
      el.classList.remove("win-settle");
      void el.offsetWidth; // restart the animation on rapid toggles
      el.classList.add("win-settle");
      if (clearTimer !== null) window.clearTimeout(clearTimer);
      clearTimer = window.setTimeout(() => {
        clearTimer = null;
        el.classList.remove("win-settle");
      }, 350);
    });
    return () => {
      if (clearTimer !== null) window.clearTimeout(clearTimer);
      off?.();
    };
  }, []);

  // Plain OS fullscreen (F11, handled in main): mirror the window state so
  // Escape can leave it and the shell knows it is in fullscreen. If fullscreen
  // leaves while the cinematic view is up, close that view too — it only
  // lives inside fullscreen. (A self-driven NowPlaying exit flips the store
  // first, so the guard never re-triggers.)
  useEffect(() => {
    const off = window.bytune?.onFullScreenChange((fs) => {
      const ui = useUI.getState();
      ui.setOsFullscreen(fs);
      if (!fs && ui.nowPlayingOpen) ui.toggleNowPlaying();
    });
    return off;
  }, []);

  useEffect(() => {
    // Boot the audio engine only after persisted state has been rehydrated —
    // player (queue), settings (quality/speed/fades) and library (history)
    // alike, so the first load never reads a default over a saved value.
    const stores = [usePlayer.persist, useSettings.persist, useLibrary.persist];
    const boot = (): void => {
      engineBoot();
      initAutoplay();
    };
    if (stores.every((p) => p.hasHydrated())) {
      boot();
      return;
    }
    const unsubs = stores.map((p) =>
      p.onFinishHydration(() => {
        if (stores.every((x) => x.hasHydrated())) boot();
      })
    );
    return () => unsubs.forEach((u) => u());
  }, []);

  // The launch intro (src/intro.ts) shows the app once it's ready: its first screen rendered with
  // the saved settings. With Reduce animation on, the intro stops there instead of finishing.
  useEffect(() => {
    if (!session.loaded) return;
    const ready = (): void => {
      window.dispatchEvent(new CustomEvent("bytune-startup-ready", { detail: { reduceMotion: useSettings.getState().reduceAnimation } }));
    };
    if (useSettings.persist.hasHydrated()) {
      ready();
      return;
    }
    return useSettings.persist.onFinishHydration(ready);
  }, [session.loaded]);

  useKeyboardShortcuts();
  useAmbient();
  useAppearance();

  // Sync is moving to Google Drive: a ByTune account still on ByTune's server is asked once a launch
  // (Settings can ask again), and after a move the app says it's done.
  const moveOpen = useMoveCard((s) => s.open);
  useEffect(() => {
    if (!session.loaded) return;
    if (takeMovedNote() && session.kind === "drive") {
      useUI.getState().toast("Your library now syncs through your Google Drive", "success");
    }
    if (session.mode === "account" && session.kind === "supabase" && session.moveBy) offerMoveOncePerLaunch();
  }, [session.loaded, session.mode, session.kind, session.moveBy]);

  // First run / reinstall gate — no shell is rendered until a mode is chosen.
  // Mount DiscordJoinModal alongside Onboarding so incoming Discord invites aren't dropped before sign-in.
  if (!session.loaded) return <div className="h-[100dvh] bg-canvas" />;
  if (session.mode === null) {
    return (
      <>
        <Onboarding initial={takeOnboardingIntent() ?? "choose"} />
        <DiscordJoinModal />
      </>
    );
  }
  if (session.mode === "guest" && session.freshInstall) {
    return (
      <>
        <Onboarding initial="resume" />
        <DiscordJoinModal />
      </>
    );
  }
  // Usernames are retiring with ByTune accounts: an account that never picked one goes straight in (and is offered the move).

  const pagePaddingClass = isCompact
    ? "view-page animate-rise-in px-4 pt-3.5 pb-10"
    : isMedium
      ? "view-page animate-rise-in px-6 pt-4 pb-5"
      : "view-page animate-rise-in px-10 pt-5 pb-6";

  const mainPane = (
    <main
      ref={mainPaneRef}
      className={`flex-1 min-w-0 flex flex-col overflow-hidden relative ${isCompact ? "" : "bg-surface rounded-2xl"}`}
      {...panelDrop.props}
    >
      {/* Full-panel drop highlight — same design as the sidebar rows'
          hover, drawn over the whole surface while a song is over a
          page that accepts it (open playlist / liked / local folder). */}
      <div
        aria-hidden
        className={`pointer-events-none absolute inset-0 z-30 rounded-2xl ring-2 ring-inset ring-accent/60 bg-ink-hi/[0.08] transition-opacity duration-150 ${
          panelDrop.hovering ? "opacity-100" : "opacity-0"
        }`}
      />
      {!isCompact && <CoverGlow />}
      <SwipeArrow />
      {/* The picture melts into the title bar instead of starting on a line. */}
      {isCompact && heroPage && !lyricsCenter && (
        <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 z-10 h-10 bg-gradient-to-b from-surface to-transparent" />
      )}
      {lyricsCenter ? (
        <LyricsCenter />
      ) : (
        <>
          {/* No native scrollbar: it would take a strip of its own and cut
              full-bleed covers short of the panel's right edge.
              PanelScrollbar draws the thumb over the page instead.
              Rooms uses its own zero-outer-scroll 3-column workspace. */}
          <div
            ref={viewScrollRef}
            className={`flex-1 min-h-0 relative ${
              viewName === "room" ? "overflow-hidden flex flex-col" : "overflow-y-auto no-scrollbar"
            }`}
            id="view-scroll"
          >
            {/* The reload nonce rides in the key: a bump remounts the current
                view so its data effects re-run — that is the Refresh button's
                mechanism everywhere except Home (which re-orchestrates its
                feed without a remount). */}
            <div
              key={`${viewReloadNonce}:${viewName}`}
              className={
                viewName === "room"
                  ? "flex-1 min-h-0 h-full overflow-hidden flex flex-col animate-rise-in"
                  : pagePaddingClass
              }
            >
              <ErrorBoundary>
                <CurrentView />
              </ErrorBoundary>
            </div>
          </div>
          {viewName !== "room" && !isCompact && <PanelScrollbar target={viewScrollRef} />}
          {viewName === "search" && (
            <div aria-hidden className="search-band pointer-events-none absolute inset-x-0 top-0 h-16" />
          )}
        </>
      )}
    </main>
  );

  return (
    <div
      ref={shellRef}
      onAnimationEnd={(e) => {
        if (e.animationName === "win-settle") e.currentTarget.classList.remove("win-settle");
      }}
      className={`h-[100dvh] relative flex flex-col ${isCompact ? "bg-surface" : "ambient-root"} text-ink overflow-hidden select-none origin-center`}
    >
      <VisualScope activity={homeVisualActivity}>
        {isCompact ? (
          <>
            {/* Edge to edge, so the glow starts at the very top, under the title bar. */}
            <CoverGlow />
            <TopBar />
            <div
              className="flex-1 min-h-0 flex flex-col overflow-hidden relative"
              style={{ paddingLeft: "var(--safe-left)", paddingRight: "var(--safe-right)" }}
            >
              <div
                ref={edgeShadowRef}
                aria-hidden
                className="pointer-events-none fixed inset-y-0 left-0 w-6 z-chrome opacity-0"
                style={{
                  background: "linear-gradient(to left, rgb(0 0 0 / 0.35), transparent)",
                }}
              />
              {mainPane}
            </div>
            <MiniPlayerBar />
            <BottomTabBar />
          </>
        ) : isMedium ? (
          <>
            <TopBar
              onToggleSidebar={() => setMediumSidebarOpen((v) => !v)}
              sidebarOpen={mediumSidebarOpen}
            />
            <div
              className="flex-1 min-h-0 flex gap-2 mx-2 mb-1 relative"
              style={
                isAppleMobile
                  ? {
                      paddingLeft: "var(--safe-left)",
                      paddingRight: "var(--safe-right)",
                    }
                  : undefined
              }
            >
              <div
                className="h-full shrink-0 flex flex-col min-h-0 transition-[width] duration-200 ease-out motion-reduce:transition-none"
                style={{ width: mediumSidebarOpen ? "clamp(240px, 31vw, 280px)" : "80px" }}
              >
                <Sidebar
                  rail={!mediumSidebarOpen}
                  onOpenLibrary={() => setMediumSidebarOpen(true)}
                  onToggleCollapse={() => setMediumSidebarOpen((v) => !v)}
                />
              </div>
              {mainPane}

              {/* Medium slide-over RightRail drawer */}
              {mediumRightOpen && !(viewName === "room" && rightRailHiddenInRoom) && (
                <div className="fixed inset-0 z-modal flex justify-end">
                  <button
                    type="button"
                    aria-label="Close right panel drawer"
                    onClick={() => setMediumRightOpen(false)}
                    className="absolute inset-0 bg-black/55 backdrop-blur-[2px]"
                  />
                  <div
                    className="relative z-10 w-[min(360px,88vw)] h-full min-h-0 p-2 bg-base/95 backdrop-blur-xl shadow-float flex flex-col"
                    style={{
                      paddingTop: "calc(8px + var(--safe-top))",
                      paddingBottom: "calc(8px + var(--safe-bottom))",
                      paddingRight: "calc(8px + var(--safe-right))",
                    }}
                  >
                    <RightRail />
                  </div>
                </div>
              )}
            </div>
            <PlayerBar onOpenRightDrawer={() => setMediumRightOpen(true)} />
          </>
        ) : (
          <>
            <TopBar />
            {/* Three-pane shell: sidebar · content · right rail, over a black canvas.
                The 8px gaps are draggable, and Your Library folds to a rail of covers; 4px strip above the play bar. */}
            <ResizablePanels
              library={(rail) => <Sidebar rail={rail} />}
              nowPlaying={<RightRail />}
              hideNowPlaying={viewName === "room" && rightRailHiddenInRoom}
            >
              {mainPane}
            </ResizablePanels>
            <PlayerBar />
          </>
        )}
      </VisualScope>
      <NowPlaying />
      <Dialog />
      {moveOpen && <MoveToDrive onClose={closeMoveCard} />}
      <ImageCropDialog />
      <PlaylistPicker />
      <ContextMenu />
      <FileDropOverlay />
      <DiscordJoinRequestBanner />
      <DiscordJoinModal />
      <Toasts />
    </div>
  );
}
