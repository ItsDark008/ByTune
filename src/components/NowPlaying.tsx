/**
 * NowPlaying — the fullscreen cinematic mode.
 *
 * A pure presentation layer around the app's existing machinery: it holds no
 * playback, queue, lyrics or audio state of its own.
 *
 *   bottom   the exact PlayerBar the shell uses — the same component instance
 *            shape, unchanged; fullscreen adds no second transport.
 *   left     the artwork as the hero (deep shadow, a whisper of ambient glow,
 *            a barely-there breathing scale while audio plays), song
 *            information and the favourite action underneath, then a small
 *            ambient visualizer as decoration.
 *   right    the existing synced-lyrics view (LyricsView, `hero` scale) and
 *            the existing queue sheet (QueuePanel), switched by a
 *            Lyrics | Queue control.
 *   behind   the artwork's own colours — an ArtworkPalette floor plus a
 *            heavily blurred cover — crossfaded per track and held dark.
 *   idle     while music plays and the pointer rests, the controls and the
 *            cursor go and the room re-centres on the whole screen (useIdle
 *            and the .fs-idle rules in index.css).
 *
 * Entering releases the shell into a true OS fullscreen; the mount/exit
 * choreography below is the same state machine the previous fullscreen mode
 * used, kept verbatim so the window behavior (Esc, rapid toggles, reduced
 * motion) is untouched.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { flushSync } from "react-dom";
import { ChevronDown, Heart, ListPlus, Loader2, MoreHorizontal, Music2, Play, Users } from "lucide-react";
import { PlayerBar } from "./PlayerBar";
import { SeekBar } from "./Controls";
import { SpNext, SpPause, SpPlay, SpPrev, SpRepeat, SpRepeatOne, SpShuffle } from "./SpotifyIcons";
import { isAppleMobile } from "../lib/platform";
import { useViewport } from "../lib/viewport";
import { attachEdgeSwipeBack } from "../lib/edgeSwipeBack";
import { trackMenuItems } from "../lib/trackActions";
import { addSongsToPlaylists } from "../lib/devicePlaylists";
import { rejoinRoomPlayback } from "../lib/rooms";
import { getMyRoomCapabilities, useRoom } from "../stores/room";
import { QueuePanel } from "./RightRail";
import { LyricsView } from "./SyncedLyrics";
import { LyricsTiming } from "./LyricsTiming";
import { requestLyrics } from "./LyricsCenter";
import { usePlayer, shownTrack } from "../stores/player";
import { useLibrary } from "../stores/library";
import { toggleLikeSong } from "../lib/devicePlaylists";
import { useSettings } from "../stores/settings";
import { hasBlockingOverlay, useUI } from "../stores/ui";
import { useArtworkPalette, type ArtworkPalette } from "../lib/palette";
import { upgradeArtwork } from "../lib/artwork";
import { useDrag } from "../lib/dnd";
import { shortTitle, titleSource } from "../lib/format";
import { FitText } from "./FitText";
import { DitherGlow } from "./DitherGlow";
import { rgbOf, type Rgb } from "../lib/ditherGlow";
import { playFragmented, useCanvas } from "../lib/canvas";
import { useLyricsOffset } from "../lib/lyricsOffset";
import { useIdle } from "../lib/useIdle";
import { visibleActivity } from "../lib/visualActivity";
import { homeVisualActivity } from "../lib/visualScope";
import type { LyricsResult } from "../types";

/** How long the pointer rests before the controls and the cursor go (YouTube's wait). */
const IDLE_MS = 3000;

/* ================================================================ backdrop */

const BLACK: Rgb = [0, 0, 0];

/**
 * One track's atmosphere: an ArtworkPalette floor, a heavily blurred
 * over-scaled cover (the artwork "lighting the room"), two slow palette
 * glows, and a scrim that keeps every word readable on any sleeve. Each
 * layer freezes its own artwork at mount, so a song change fades whole
 * layers over each other instead of repainting one in place.
 *
 * Drawn by DitherGlow (lib/ditherGlow): as CSS layers each one landed on the
 * last in 8 bits and the room stepped one shade at a time. The floor, cover
 * and scrim are one solid picture; the glows drift over it as light added.
 */
function FsBackdropLayer({
  artwork,
  boost,
  legacy,
  enter,
  playing,
  compact = false,
}: {
  artwork: string | null;
  boost: boolean;
  legacy: boolean;
  enter: boolean;
  playing: boolean;
  compact?: boolean;
}) {
  const palette = useArtworkPalette(artwork);
  const floor = rgbOf(palette.background);
  const accent = rgbOf(palette.accent);
  const wash = rgbOf(palette.wash);
  return (
    <div className={`absolute inset-0 ${enter ? "fs-bg-in" : ""}`}>
      {/* The floor (the palette's colour into near-black), the cover blurred across the screen (was
          scale(1.4) on a 100px blur: a box 40% bigger, and the blur 1.4× as wide on screen), and the
          legibility scrim, lightened so the artwork's own colours carry the room. */}
      <DitherGlow
        className="absolute -inset-[20%]"
        clip="parent"
        spec={{
          ...(artwork && !legacy ? { src: upgradeArtwork(artwork, compact ? 600 : 1200), blur: compact ? 64 : 140 } : { blur: 0 }),
          saturate: 1.25,
          brightness: 0.78,
          fit: "cover",
          opacity: boost ? 0.65 : 0.48,
          base: BLACK,
          under: [{ kind: "linear", angle: 180, ref: "parent", stops: [{ at: 0, color: floor, alpha: 1 }, { at: 0.88, color: [10, 10, 13], alpha: 1 }] }],
          over: [
            {
              kind: "linear",
              angle: 180,
              ref: "parent",
              stops: [
                { at: 0, color: BLACK, alpha: 0.1 },
                { at: 0.5, color: BLACK, alpha: 0.04 },
                { at: 1, color: BLACK, alpha: 0.25 },
              ],
            },
          ],
        }}
      />
      {/* Two slow palette glows, light added over the floor; omitted on compact/mobile to halve fill rate. */}
      {!compact && (
        <DitherGlow
          className="absolute -inset-[20%] animate-drift"
          clip="parent"
          clipMargin={0.1}
          // CSS owns the timeline: pause preserves its phase, and Priority 2's
          // inactive !important rule still wins when playback resumes offscreen.
          style={{ animationPlayState: playing ? "running" : "paused" }}
          spec={{
            blur: 0,
            add: floor,
            under: [
              {
                kind: "radial",
                cx: 0.8,
                cy: 0.74,
                rx: 0.38,
                ry: 0.4,
                stops: [
                  { at: 0, color: wash, alpha: (boost ? 0.28 : 0.18) * 0.82 },
                  { at: 0.64, color: wash, alpha: 0 },
                ],
              },
              {
                kind: "radial",
                cx: 0.22,
                cy: 0.22,
                rx: 0.42,
                ry: 0.44,
                stops: [
                  { at: 0, color: accent, alpha: (boost ? 0.24 : 0.15) * 0.91 },
                  { at: 0.66, color: accent, alpha: 0 },
                ],
              },
            ],
          }}
        />
      )}
    </div>
  );
}

/**
 * The fullscreen background. Keeps the previous track's layer mounted
 * underneath while the new one fades in (1.3s), so a song change never
 * flashes or dips to black.
 */
function FsBackdrop({
  artwork,
  boost,
  legacy,
  playing,
  compact = false,
}: {
  artwork: string | null;
  boost: boolean;
  legacy: boolean;
  playing: boolean;
  compact?: boolean;
}) {
  const id = artwork ?? "none";
  const [layers, setLayers] = useState<string[]>([id]);

  useEffect(() => {
    setLayers((prev) => (prev[prev.length - 1] === id ? prev : [...prev.slice(-2), id]));
    const timer = window.setTimeout(() => {
      setLayers((prev) => (prev.length > 1 ? prev.filter((x) => x === id) : prev));
    }, 1300);
    return () => window.clearTimeout(timer);
  }, [id]);

  return (
    <div className="absolute inset-0 overflow-hidden pointer-events-none" aria-hidden>
      {layers.map((layerId, i) => (
        <FsBackdropLayer
          key={`${layerId}-${i}`}
          artwork={layerId === "none" ? null : layerId}
          boost={boost}
          legacy={legacy}
          enter={i === layers.length - 1}
          playing={playing}
          compact={compact}
        />
      ))}
    </div>
  );
}

/* =============================================================== visualizer */

const VIZ_BARS = 32;

/**
 * Ambient decoration, not an instrument: a thin symmetric waveform whose bars
 * dance on staggered CSS loops while audio plays and settle smoothly to rest
 * when it pauses. Pure CSS — no second audio pipeline (the engine plays
 * plain HTMLAudio elements; tapping them into WebAudio would break
 * cross-origin streams for a decoration).
 */
function FsVisualizer({ playing }: { playing: boolean }) {
  const bars = useMemo(
    () =>
      Array.from({ length: VIZ_BARS }, (_, i) => {
        const r1 = ((i * 137) % 101) / 101;
        const r2 = ((i * 61) % 97) / 97;
        return {
          dur: `${(2.2 + r1 * 1.6).toFixed(2)}s`,
          delay: `${(-r2 * 3).toFixed(2)}s`,
          rest: (0.12 + r1 * 0.1).toFixed(2),
        };
      }),
    [],
  );
  return (
    <div
      aria-hidden
      className={`fs-viz flex h-9 w-[min(300px,72%)] items-center justify-center gap-[5px] ${
        playing ? "is-playing" : ""
      }`}
    >
      {bars.map((b, i) => (
        <span
          key={i}
          className="fs-viz-bar"
          style={{ "--dur": b.dur, "--delay": b.delay, "--rest": b.rest } as CSSProperties}
        />
      ))}
    </div>
  );
}

/* ============================================================ mode switch */

function FsModeSwitch({
  mode,
  onChange,
}: {
  mode: "lyrics" | "queue";
  onChange: (m: "lyrics" | "queue") => void;
}) {
  return (
    <div className="inline-flex items-center gap-1 rounded-full bg-white/[0.06] p-1">
      {(["lyrics", "queue"] as const).map((m) => (
        <button
          key={m}
          onClick={() => onChange(m)}
          aria-pressed={mode === m}
          className={`h-8 rounded-full px-4 text-[13px] font-semibold transition-all active:scale-[0.97] ${
            mode === m ? "bg-white/[0.14] text-white" : "text-white/55 hover:text-white/90"
          }`}
        >
          {m === "lyrics" ? "Lyrics" : "Queue"}
        </button>
      ))}
    </div>
  );
}

/* ================================================================== lyrics */

/**
 * The lyrics panel. Its live line rests at the album cover's centre height:
 * the panel is measured against the artwork tile (boxes move with the
 * viewport, with maximize/restore and with the idle re-centring), so the
 * anchor is a fraction re-derived whenever either box changes size. The
 * re-centring resizes both every frame; each resize renders here inside the
 * frame that caused it (flushSync), so the line never trails the cover, and
 * only the lyrics re-render. The artwork row's entrance settles inside the
 * first ~400ms, hence the two timed re-measures.
 */
function FsLyrics({
  artRef,
  trackId,
  lyrics,
  loading,
  offset,
}: {
  artRef: RefObject<HTMLDivElement | null>;
  trackId: string;
  lyrics: LyricsResult | null;
  loading: boolean;
  offset: number;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [anchor, setAnchor] = useState(0.5);
  useLayoutEffect(() => {
    const measure = (): void => {
      const art = artRef.current;
      const panel = panelRef.current;
      if (!art || !panel) return;
      const a = art.getBoundingClientRect();
      const p = panel.getBoundingClientRect();
      if (p.height < 40) return;
      const next = Math.min(0.6, Math.max(0.08, (a.top + a.height / 2 - p.top) / p.height));
      // Half a pixel, so a glide moves the line every frame instead of in steps.
      setAnchor((prev) => (Math.abs(prev - next) * p.height > 0.5 ? next : prev));
    };
    measure();
    const ro = new ResizeObserver(() => flushSync(measure));
    if (artRef.current) ro.observe(artRef.current);
    if (panelRef.current) ro.observe(panelRef.current);
    window.addEventListener("resize", measure);
    const settles = [60, 400].map((ms) => window.setTimeout(measure, ms));
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
      settles.forEach((t) => window.clearTimeout(t));
    };
  }, [artRef, trackId]);

  return (
    <div ref={panelRef} className="group relative flex-1 min-h-0 h-full flex flex-col">
      {/* Same LyricsView the centre pane uses, hero scale — keyed per track
          so the scroll position resets with the song, exactly like
          LyricsCenter. */}
      <LyricsView key={trackId} trackKey={trackId} lyrics={lyrics} loading={loading} hero anchor={anchor} offset={offset} />
    </div>
  );
}

/* ================================================================ the view */

export function NowPlaying() {
  const { isCompact, isMedium, width, isCompactLandscape } = useViewport();
  const useSheet = isCompact || (isMedium && width < 900);
  const open = useUI((s) => s.nowPlayingOpen);
  const close = useUI((s) => s.toggleNowPlaying);
  const [sheetTab, setSheetTab] = useState<"player" | "lyrics" | "queue">("player");
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const sheetDragStartY = useRef<number | null>(null);
  const sheetDragStartTs = useRef<number>(0);
  const sheetDragYRef = useRef<number>(0);
  const roomView = useRoom((s) => s.view);
  const sittingOut = useRoom((s) => s.sittingOut);
  const roomCaps = getMyRoomCapabilities(roomView.state, roomView.me);
  const shuffle = usePlayer((s) => s.shuffle);
  const repeat = usePlayer((s) => s.repeat);
  const buffering = usePlayer((s) => s.buffering);
  const togglePlayback = usePlayer((s) => s.toggle);
  const toggleShuffle = usePlayer((s) => s.toggleShuffle);
  const cycleRepeat = usePlayer((s) => s.cycleRepeat);
  const nextTrack = usePlayer((s) => s.next);
  const prevTrack = usePlayer((s) => s.prev);

  /**
   * Fullscreen transition state machine — enter/exit choreography without
   * touching layout or functionality:
   * - open → mount and replay the entrance (fresh mounts animate on their
   *   own); reopening mid-exit cancels the exit timer and snaps back with
   *   no remount, so rapid toggling never storms effects or media.
   * - close intent → play the 210ms exit on the still-mounted overlay while
   *   the OS leaves fullscreen underneath, then unmount. One timer, no
   *   stacking, always cleaned up.
   * - reduced motion → no exit delay at all, mount/unmount instantly.
   */
  const [mounted, setMounted] = useState(open);
  // Coverage lasts through the existing exit animation. No duplicate timer or
  // close-intent snapshot can restore Home while the overlay is still mounted.
  useLayoutEffect(() => {
    homeVisualActivity.setActive(!mounted);
    return () => homeVisualActivity.setActive(true);
  }, [mounted]);
  const [exiting, setExiting] = useState(false);
  const mountedRef = useRef(open);
  const exitTimer = useRef<number | null>(null);
  /** True when THIS view put the window into fullscreen — an F11 fullscreen
      the user already had must survive closing the view. */
  const enteredFsRef = useRef(false);
  useEffect(() => {
    if (open) {
      // Reopening mid-exit: cancel the exit and snap back — no remount, so
      // rapid toggling never storms effects or media. A fresh mount needs
      // nothing: newly inserted nodes play the entrance on their own.
      if (exitTimer.current !== null) {
        window.clearTimeout(exitTimer.current);
        exitTimer.current = null;
      }
      mountedRef.current = true;
      setMounted(true);
      setExiting(false);
      enteredFsRef.current = !useUI.getState().osFullscreen;
      void window.bytune?.setFullScreen(true);
      return undefined;
    }
    if (!mountedRef.current) return undefined;
    // OS leaves fullscreen in parallel with the fade — but only when this
    // view entered it; an F11 fullscreen predating the view stays.
    if (enteredFsRef.current) {
      enteredFsRef.current = false;
      void window.bytune?.setFullScreen(false);
    }
    if (
      document.documentElement.classList.contains("reduce-motion") ||
      (typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches)
    ) {
      mountedRef.current = false;
      setMounted(false);
      return undefined;
    }
    setExiting(true);
    exitTimer.current = window.setTimeout(() => {
      exitTimer.current = null;
      mountedRef.current = false;
      setMounted(false);
      setExiting(false);
    }, 210);
    return () => {
      if (exitTimer.current !== null) {
        window.clearTimeout(exitTimer.current);
        exitTimer.current = null;
      }
    };
  }, [open]);

  const track = usePlayer((s) => s.queue[s.index] ?? null);
  // What the screen shows: switches to the incoming song half way through a
  // blend. Lyrics stay on `track`, whose clock they follow.
  const shown = usePlayer(shownTrack);
  const playing = usePlayer((s) => s.playing);

  const liked = useLibrary((s) => (shown ? s.liked.some((t) => t.id === shown.id) : false));

  // Appearance switches that shape this view: full-bleed art strengthens the
  // room's artwork presence (the atmosphere is always artwork-driven now),
  // legacy mesh drops the blurred-cover layer, animated canvas swaps the
  // sleeve for its looping video when one exists.
  const boost = useSettings((st) => st.fullBleedArtwork);
  const legacyMesh = useSettings((st) => st.legacyMeshGradient);
  const animatedCanvas = useSettings((st) => st.animatedCanvas);
  const canvas = useCanvas(shown ?? null);
  const canvasUrl = canvas?.url ?? null;
  const canvasFragmented = canvas?.source === "apple";
  const canvasVideoRef = useRef<HTMLVideoElement | null>(null);
  // Apple's clips loop through Media Source (lib/canvas); their src is set here, before play or pause.
  useEffect(() => {
    const v = canvasVideoRef.current;
    if (!v || !canvasUrl || !canvasFragmented) return;
    return playFragmented(v, canvasUrl, () => visibleActivity.getSnapshot() && usePlayer.getState().playing);
  }, [canvasUrl, canvasFragmented, animatedCanvas, mounted]);
  useEffect(() => {
    const v = canvasVideoRef.current;
    if (!v) return;
    return visibleActivity.registerVideo(v, () => playing);
  }, [playing, canvasUrl, canvasFragmented, animatedCanvas, mounted]);

  const palette: ArtworkPalette = useArtworkPalette(shown?.thumb ?? null);

  // Lyrics — the same cached lookup the centre-pane lyrics view uses (warmed
  // by prefetchLyrics the moment a track starts). No second lyrics pipeline.
  const [lyrics, setLyrics] = useState<LyricsResult | null>(null);
  const [lyricsLoading, setLyricsLoading] = useState(false);
  useEffect(() => {
    if (!open || !track) {
      setLyrics(null);
      return;
    }
    let cancelled = false;
    setLyrics(null);
    setLyricsLoading(true);
    void requestLyrics(track).then((r) => {
      if (cancelled) return;
      setLyrics(r ?? null);
      setLyricsLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [track?.id, open]);

  // This song's nudge plus this device's lyrics timing; nothing automatic.
  const lyricsOffset = useLyricsOffset(track?.id);

  const [mode, setMode] = useState<"lyrics" | "queue">("lyrics");

  // The artwork tile the lyrics panel (FsLyrics) measures its anchor against.
  const artRef = useRef<HTMLDivElement | null>(null);

  // Inside the mobile sheet, left-edge swipe-back returns from Lyrics/Queue to Player
  // without navigating the underlying route.
  useEffect(() => {
    if (!open || !useSheet || sheetTab === "player") return;
    const el = sheetRef.current;
    if (!el) return;
    return attachEdgeSwipeBack({
      surfaceEl: el,
      getAction: () => "nav-back",
      onCommit: () => setSheetTab("player"),
    });
  }, [open, useSheet, sheetTab]);

  // YouTube's rule: while music plays and the pointer rests, the controls
  // and the cursor go and the room re-centres on the whole screen (the
  // .fs-idle rules in index.css); a move brings them back. Paused, or under
  // a menu or dialog, the controls stay. It holds through the exit fade, so
  // leaving never replays the re-centring.
  const menuOpen = useUI((s) => hasBlockingOverlay(s));
  const idle = useIdle(mounted && playing && !menuOpen, IDLE_MS, ".fs-chrome");
  // While the room re-centres, the lyric lines ride their own layer
  // (.fs-moving in index.css): shifted by layout every frame, they would be
  // repainted, blur and all, every frame. Only while moving, since a layer
  // left in place can soften the live line at a fractional offset.
  const [moving, setMoving] = useState(false);
  const wasIdle = useRef(idle);
  useEffect(() => {
    if (wasIdle.current === idle) return undefined;
    wasIdle.current = idle;
    setMoving(true);
    const t = window.setTimeout(() => setMoving(false), idle ? 1000 : 520);
    return () => window.clearTimeout(t);
  }, [idle]);

  // Spotify's entry hint: "To exit full screen, press Esc" — fades in with the
  // view, lingers ~3s, fades back out.
  const [escToastShown, setEscToastShown] = useState(false);
  useEffect(() => {
    if (!open) {
      sheetDragStartY.current = null;
      sheetDragYRef.current = 0;
      const el = sheetRef.current;
      if (el) {
        el.style.removeProperty("transform");
        el.style.removeProperty("transition");
      }
      return;
    }
    setEscToastShown(true);
    const t = window.setTimeout(() => setEscToastShown(false), 3000);
    return () => window.clearTimeout(t);
  }, [open]);

  const heroDrag = useDrag({ track: shown ?? { id: "", title: "", artist: "", duration: 0, thumb: "" } });

  if (!mounted) return null;

  if (useSheet) {
    const canPlay = !roomCaps.inRoom || roomCaps.canPlayback || sittingOut;
    const canSkip = !roomCaps.inRoom || roomCaps.canSkip;
    const canSeek = !roomCaps.inRoom || roomCaps.canPlayback;
    const applySheetOffset = (y: number, animate: boolean): void => {
      sheetDragYRef.current = y;
      const el = sheetRef.current;
      if (!el) return;
      el.style.transition = animate ? "transform 220ms cubic-bezier(0.22, 1, 0.36, 1)" : "none";
      if (y > 0) el.style.transform = `translate3d(0, ${y}px, 0)`;
      else el.style.removeProperty("transform");
    };
    const beginSheetDrag = (e: React.PointerEvent<HTMLDivElement>): void => {
      if ((e.target as HTMLElement).closest('button, input[type="range"], .slider')) return;
      sheetDragStartY.current = e.clientY;
      sheetDragStartTs.current = e.timeStamp || performance.now();
      sheetDragYRef.current = 0;
      e.currentTarget.setPointerCapture?.(e.pointerId);
    };
    const moveSheetDrag = (e: React.PointerEvent<HTMLDivElement>): void => {
      if (sheetDragStartY.current === null) return;
      const dy = e.clientY - sheetDragStartY.current;
      applySheetOffset(dy > 0 ? dy : 0, false);
    };
    const endSheetDrag = (e: React.PointerEvent<HTMLDivElement>): void => {
      if (sheetDragStartY.current === null) return;
      const dy = e.clientY - sheetDragStartY.current;
      const dt = Math.max(1, (e.timeStamp || performance.now()) - sheetDragStartTs.current);
      const vy = dy / dt;
      sheetDragStartY.current = null;
      applySheetOffset(0, true);
      if (dy > 80 || (dy > 36 && vy > 0.45)) {
        close();
      }
    };
    return (
      <div
        ref={sheetRef}
        className={`fixed inset-0 z-fullscreen overflow-hidden bg-base animate-fade-in ${
          exiting ? "fs-exiting" : ""
        }`}
      >
        <FsBackdrop artwork={shown?.thumb ?? null} boost={boost} legacy={legacyMesh} playing={playing} compact />
        <div
          className="relative h-full flex flex-col"
          style={{
            paddingTop: "var(--safe-top)",
            paddingBottom: "var(--safe-bottom)",
            paddingLeft: "var(--safe-left)",
            paddingRight: "var(--safe-right)",
          }}
        >
          {/* Sheet grabber + header */}
          <div
            className="shrink-0 touch-none"
            onPointerDown={beginSheetDrag}
            onPointerMove={moveSheetDrag}
            onPointerUp={endSheetDrag}
            onPointerCancel={endSheetDrag}
          >
            <div className={`${isCompactLandscape ? "pt-1.5 pb-0.5" : "pt-2 pb-1"} flex justify-center`}>
              <span className="w-10 h-1 rounded-full bg-white/30" />
            </div>
            <div className={`${isCompactLandscape ? "h-10" : "h-12"} px-3 flex items-center justify-between gap-2`}>
              <button
                type="button"
                onClick={close}
                aria-label="Close Now Playing"
                className="w-10 h-10 shrink-0 grid place-items-center rounded-full text-white/80 active:bg-white/10"
              >
                <ChevronDown className="w-6 h-6" />
              </button>

              <div className="flex items-center p-0.5 rounded-full bg-black/45 border border-white/[0.12]">
                {(["player", "lyrics", "queue"] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setSheetTab(tab)}
                    className={`px-3.5 h-8 rounded-full text-[12.5px] font-semibold capitalize transition-colors ${
                      sheetTab === tab ? "bg-white text-black" : "text-white/75"
                    }`}
                  >
                    {tab}
                  </button>
                ))}
              </div>

              <button
                type="button"
                disabled={!shown}
                onClick={(e) => {
                  if (!shown) return;
                  const r = e.currentTarget.getBoundingClientRect();
                  useUI.getState().openContextMenu(r.right, r.bottom + 4, trackMenuItems(shown), { alignRight: true });
                }}
                aria-label="More track options"
                className="w-10 h-10 shrink-0 grid place-items-center rounded-full text-white/80 active:bg-white/10 disabled:opacity-30"
              >
                <MoreHorizontal className="w-5 h-5" />
              </button>
            </div>
          </div>

          {!track || !shown ? (
            <div className="flex-1 grid place-items-center px-6">
              <div className="text-center">
                <div className="w-16 h-16 rounded-[18px] glass grid place-items-center mx-auto mb-4">
                  <Music2 className="w-7 h-7 text-white/55" />
                </div>
                <p className="text-sm text-white/85">Nothing playing yet</p>
                <p className="text-[13px] text-white/55 mt-1">Play something and it will show up here.</p>
              </div>
            </div>
          ) : sheetTab === "player" && isCompactLandscape ? (
            <div className="flex-1 min-h-0 flex flex-row items-center gap-5 px-5 py-2 overflow-hidden">
              {/* Left: compact square artwork */}
              <div className="shrink-0 flex items-center justify-center">
                <div
                  className={`relative w-[min(36vw,58dvh,220px)] aspect-square rounded-2xl overflow-hidden shadow-art art-hairline bg-white/[0.04] transition-transform duration-300 ${
                    playing ? "scale-100" : "scale-[0.93]"
                  }`}
                >
                  {canvasUrl && animatedCanvas ? (
                    <>
                      <img src={upgradeArtwork(shown.thumb, 1200)} alt="" className="absolute inset-0 w-full h-full object-cover" />
                      <video
                        key={canvasUrl}
                        ref={canvasVideoRef}
                        src={canvasFragmented ? undefined : canvasUrl}
                        loop={!canvasFragmented}
                        muted
                        playsInline
                        className="relative w-full h-full object-cover"
                      />
                    </>
                  ) : shown.thumb ? (
                    <img
                      key={shown.id}
                      src={upgradeArtwork(shown.thumb, 1200)}
                      alt=""
                      className="w-full h-full object-cover animate-art-in"
                    />
                  ) : (
                    <div className="w-full h-full grid place-items-center">
                      <Music2 className="w-12 h-12 text-white/35" />
                    </div>
                  )}
                </div>
              </div>

              {/* Right: metadata, seekbar, transport & quick actions */}
              <div className="flex-1 min-w-0 flex flex-col justify-center gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="min-w-0 flex-1">
                    <div className="font-display text-[19px] font-extrabold tracking-tight text-white truncate">
                      {shortTitle(shown.title)}
                    </div>
                    <div className="text-[13px] text-white/65 truncate mt-0.5">{shown.artist}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => toggleLikeSong(shown)}
                    aria-label={liked ? "Remove from Liked Songs" : "Add to Liked Songs"}
                    className="w-9 h-9 shrink-0 grid place-items-center rounded-full bg-white/[0.08] text-white active:scale-90 transition-transform"
                  >
                    <Heart className={`w-4 h-4 ${liked ? "fill-white text-white" : ""}`} />
                  </button>
                  <button
                    type="button"
                    onClick={() => useUI.getState().openPlaylistPicker([shown])}
                    aria-label="Add to playlist"
                    className="w-9 h-9 shrink-0 grid place-items-center rounded-full bg-white/[0.08] text-white/85 active:scale-90 transition-transform"
                  >
                    <ListPlus className="w-4 h-4" />
                  </button>
                </div>

                <div>
                  <SeekBar disabled={!canSeek} disabledTitle="Only the host or DJs can seek in this room" />
                </div>

                <div className="flex items-center justify-between px-1">
                  <button
                    type="button"
                    onClick={toggleShuffle}
                    disabled={roomCaps.inRoom}
                    aria-label="Toggle Shuffle"
                    className={`w-10 h-10 grid place-items-center rounded-full disabled:opacity-35 ${
                      !roomCaps.inRoom && shuffle ? "text-white" : "text-white/55"
                    }`}
                  >
                    <SpShuffle />
                  </button>
                  <button
                    type="button"
                    onClick={() => prevTrack()}
                    disabled={roomCaps.inRoom && !roomCaps.canPlayback}
                    aria-label="Previous track"
                    className="w-10 h-10 grid place-items-center rounded-full text-white active:scale-90 transition-transform disabled:opacity-35"
                  >
                    <SpPrev />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (!canPlay) return;
                      if (sittingOut) rejoinRoomPlayback();
                      else togglePlayback();
                    }}
                    disabled={!canPlay}
                    aria-label={sittingOut ? "Rejoin room playback" : playing ? "Pause" : "Play"}
                    className="w-12 h-12 grid place-items-center rounded-full bg-white text-black shadow-lg active:scale-95 transition-transform disabled:opacity-40"
                  >
                    {buffering ? <Loader2 className="w-5 h-5 animate-spin" /> : playing ? <SpPause /> : <SpPlay />}
                  </button>
                  <button
                    type="button"
                    onClick={() => nextTrack(true)}
                    disabled={!canSkip}
                    aria-label="Next track"
                    className="w-10 h-10 grid place-items-center rounded-full text-white active:scale-90 transition-transform disabled:opacity-35"
                  >
                    <SpNext />
                  </button>
                  <button
                    type="button"
                    onClick={cycleRepeat}
                    disabled={roomCaps.inRoom}
                    aria-label="Cycle Repeat"
                    className={`w-10 h-10 grid place-items-center rounded-full disabled:opacity-35 ${
                      !roomCaps.inRoom && repeat !== "off" ? "text-white" : "text-white/55"
                    }`}
                  >
                    {repeat === "one" ? <SpRepeatOne /> : <SpRepeat />}
                  </button>
                </div>

                <div className="flex items-center justify-between">
                  <button
                    type="button"
                    onClick={() => setSheetTab("lyrics")}
                    className="px-3 h-8 rounded-full bg-white/[0.08] text-[12px] font-semibold text-white/85"
                  >
                    Lyrics
                  </button>
                  {roomView.state && (
                    <button
                      type="button"
                      onClick={() => {
                        close();
                        useUI.getState().navigate({ name: "room" });
                      }}
                      className="inline-flex items-center gap-1.5 px-2.5 h-8 rounded-full bg-white/[0.08] text-[12px] font-semibold text-white/90"
                    >
                      <Users className="w-3.5 h-3.5" />
                      <span>{roomView.state.members.length}</span>
                    </button>
                  )}
                  {sittingOut ? (
                    <button
                      type="button"
                      onClick={rejoinRoomPlayback}
                      className="inline-flex items-center gap-1.5 px-3 h-8 rounded-full bg-white text-black text-[12px] font-semibold"
                    >
                      <Play className="w-3 h-3 fill-current" />
                      <span>Rejoin</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setSheetTab("queue")}
                      className="px-3 h-8 rounded-full bg-white/[0.08] text-[12px] font-semibold text-white/85"
                    >
                      Queue
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : sheetTab === "player" ? (
            <div className="flex-1 min-h-0 flex flex-col justify-between px-6 pt-2 pb-5 overflow-y-auto">
              {/* Centered square artwork (also supports swipe-down to dismiss) */}
              <div
                className="flex-1 min-h-[156px] flex items-center justify-center py-2 touch-none"
                onPointerDown={beginSheetDrag}
                onPointerMove={moveSheetDrag}
                onPointerUp={endSheetDrag}
                onPointerCancel={endSheetDrag}
              >
                <div
                  className={`relative w-[min(78vw,40vh,360px)] aspect-square rounded-2xl overflow-hidden shadow-art art-hairline bg-white/[0.04] transition-transform duration-300 ${
                    playing ? "scale-100" : "scale-[0.93]"
                  }`}
                >
                  {canvasUrl && animatedCanvas ? (
                    <>
                      <img src={upgradeArtwork(shown.thumb, 1200)} alt="" className="absolute inset-0 w-full h-full object-cover" />
                      <video
                        key={canvasUrl}
                        ref={canvasVideoRef}
                        src={canvasFragmented ? undefined : canvasUrl}
                        loop={!canvasFragmented}
                        muted
                        playsInline
                        className="relative w-full h-full object-cover"
                      />
                    </>
                  ) : shown.thumb ? (
                    <img
                      key={shown.id}
                      src={upgradeArtwork(shown.thumb, 1200)}
                      alt=""
                      className="w-full h-full object-cover animate-art-in"
                    />
                  ) : (
                    <div className="w-full h-full grid place-items-center">
                      <Music2 className="w-14 h-14 text-white/35" />
                    </div>
                  )}
                </div>
              </div>

              {/* Metadata & controls */}
              <div className="shrink-0 space-y-4 pt-2">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="min-w-0 flex-1">
                    <div className="font-display text-[22px] font-extrabold tracking-tight text-white truncate">
                      {shortTitle(shown.title)}
                    </div>
                    <div className="text-[14.5px] text-white/65 truncate mt-0.5">{shown.artist}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => toggleLikeSong(shown)}
                    aria-label={liked ? "Remove from Liked Songs" : "Add to Liked Songs"}
                    className="w-11 h-11 shrink-0 grid place-items-center rounded-full bg-white/[0.08] text-white active:scale-90 transition-transform"
                  >
                    <Heart className={`w-5 h-5 ${liked ? "fill-white text-white" : ""}`} />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      useUI.getState().openPlaylistPicker([shown])
                    }
                    aria-label="Add to playlist"
                    className="w-11 h-11 shrink-0 grid place-items-center rounded-full bg-white/[0.08] text-white/85 active:scale-90 transition-transform"
                  >
                    <ListPlus className="w-5 h-5" />
                  </button>
                </div>

                {/* Seekbar */}
                <div className="py-1">
                  <SeekBar large disabled={!canSeek} disabledTitle="Only the host or DJs can seek in this room" />
                </div>

                {/* Primary transport */}
                <div className="flex items-center justify-between px-1">
                  <button
                    type="button"
                    onClick={toggleShuffle}
                    disabled={roomCaps.inRoom}
                    aria-label="Toggle Shuffle"
                    className={`w-11 h-11 grid place-items-center rounded-full disabled:opacity-35 ${
                      !roomCaps.inRoom && shuffle ? "text-white" : "text-white/55"
                    }`}
                  >
                    <SpShuffle />
                  </button>
                  <button
                    type="button"
                    onClick={() => prevTrack()}
                    disabled={roomCaps.inRoom && !roomCaps.canPlayback}
                    aria-label="Previous track"
                    className="w-12 h-12 grid place-items-center rounded-full text-white active:scale-90 transition-transform disabled:opacity-35"
                  >
                    <SpPrev />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (!canPlay) return;
                      if (sittingOut) rejoinRoomPlayback();
                      else togglePlayback();
                    }}
                    disabled={!canPlay}
                    aria-label={sittingOut ? "Rejoin room playback" : playing ? "Pause" : "Play"}
                    className="w-16 h-16 grid place-items-center rounded-full bg-white text-black shadow-lg active:scale-95 transition-transform disabled:opacity-40"
                  >
                    {buffering ? <Loader2 className="w-6 h-6 animate-spin" /> : playing ? <SpPause /> : <SpPlay />}
                  </button>
                  <button
                    type="button"
                    onClick={() => nextTrack(true)}
                    disabled={!canSkip}
                    aria-label="Next track"
                    className="w-12 h-12 grid place-items-center rounded-full text-white active:scale-90 transition-transform disabled:opacity-35"
                  >
                    <SpNext />
                  </button>
                  <button
                    type="button"
                    onClick={cycleRepeat}
                    disabled={roomCaps.inRoom}
                    aria-label="Cycle Repeat"
                    className={`w-11 h-11 grid place-items-center rounded-full disabled:opacity-35 ${
                      !roomCaps.inRoom && repeat !== "off" ? "text-white" : "text-white/55"
                    }`}
                  >
                    {repeat === "one" ? <SpRepeatOne /> : <SpRepeat />}
                  </button>
                </div>

                {/* Quick utility bar */}
                <div className="flex items-center justify-between pt-1">
                  <button
                    type="button"
                    onClick={() => setSheetTab("lyrics")}
                    className="px-4 h-10 min-w-[44px] rounded-full bg-white/[0.08] text-[13px] font-semibold text-white/90"
                  >
                    Lyrics
                  </button>
                  {roomView.state && (
                    <button
                      type="button"
                      onClick={() => {
                        close();
                        useUI.getState().navigate({ name: "room" });
                      }}
                      className="inline-flex items-center gap-1.5 px-3.5 h-10 min-w-[44px] rounded-full bg-white/[0.08] text-[13px] font-semibold text-white/90"
                    >
                      <Users className="w-3.5 h-3.5" />
                      <span>{roomView.state.members.length}</span>
                    </button>
                  )}
                  {sittingOut ? (
                    <button
                      type="button"
                      onClick={rejoinRoomPlayback}
                      className="inline-flex items-center gap-1.5 px-4 h-10 min-w-[44px] rounded-full bg-white text-black text-[13px] font-semibold"
                    >
                      <Play className="w-3 h-3 fill-current" />
                      <span>Rejoin</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setSheetTab("queue")}
                      className="px-4 h-10 min-w-[44px] rounded-full bg-white/[0.08] text-[13px] font-semibold text-white/90"
                    >
                      Queue
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : sheetTab === "lyrics" ? (
            <div className="flex-1 min-h-0 flex flex-col px-4 pb-3">
              <div className="shrink-0 flex items-center justify-between gap-2 pb-2">
                <div className="min-w-0">
                  <div className="text-[14px] font-bold text-white truncate">{shortTitle(shown.title)}</div>
                  <div className="text-[12px] text-white/60 truncate">{shown.artist}</div>
                </div>
                <LyricsTiming trackId={track.id} />
              </div>
              <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                <FsLyrics artRef={artRef} trackId={track.id} lyrics={lyrics} loading={lyricsLoading} offset={lyricsOffset} />
              </div>
            </div>
          ) : (
            <div className="flex-1 min-h-0 flex flex-col px-2 pb-2">
              <QueuePanel onClose={() => setSheetTab("player")} />
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`fixed inset-0 z-fullscreen overflow-hidden bg-base animate-fade-in ${
        exiting ? "fs-exiting" : ""
      } ${idle ? "fs-idle" : ""} ${moving ? "fs-moving" : ""}`}
    >
      <FsBackdrop artwork={shown?.thumb ?? null} boost={boost} legacy={legacyMesh} playing={playing} compact={isAppleMobile} />

      <div
        className="relative h-full flex flex-col"
        style={
          isAppleMobile
            ? {
                paddingTop: "var(--safe-top)",
                paddingBottom: "var(--safe-bottom)",
                paddingLeft: "var(--safe-left)",
                paddingRight: "var(--safe-right)",
              }
            : undefined
        }
      >
        {/* Fullscreen entry hint — Spotify's "To exit full screen, press Esc".
            Parked inside the header band so it never covers the mode switch
            that sits at the top of the lyrics column. */}
        <div
          aria-live="polite"
          className={`absolute left-1/2 top-2 z-30 -translate-x-1/2 pointer-events-none transition-all duration-300 ${
            escToastShown ? "opacity-100 translate-y-0" : "opacity-0 -translate-y-3"
          }`}
        >
          <div className="flex items-center gap-2.5 rounded-lg border border-[var(--border-default)] bg-panel/95 px-4 py-3 shadow-float">
            <span className="text-[14.5px] text-white">To exit full screen, press</span>
            <kbd className="grid h-7 min-w-[36px] place-items-center rounded-[5px] border border-white/40 px-2 text-[13px] text-white">
              Esc
            </kbd>
          </div>
        </div>

        {/* Header — close (mobile: the iOS sheet-grabber). Idle, it fades
            and gives up its height. */}
        <div className="fs-chrome fs-head relative h-14 shrink-0 flex items-center px-3">
          <button
            onClick={close}
            title="Close (Esc)"
            aria-label="Close Now Playing"
            className="relative z-10 p-2 -ml-1 rounded-full text-white/75 hover:text-white hover:bg-white/[0.08] transition-colors"
          >
            <ChevronDown className="w-5 h-5" />
          </button>
        </div>

        {!track || !shown ? (
          <div className="flex-1 grid place-items-center">
            <div className="text-center">
              <div className="w-16 h-16 rounded-[18px] glass grid place-items-center mx-auto mb-5">
                <Music2 className="w-7 h-7 text-white/55" />
              </div>
              <p className="text-sm text-white/85">Nothing playing yet</p>
              <p className="text-[13px] text-white/55 mt-1">Play something and it will show up here.</p>
            </div>
          </div>
        ) : (
          /* Body — artwork column and lyrics column share the space between
             the header and the play bar. Percent-based widths + min() sizing,
             so the composition holds from 16:9 laptops to ultrawides. */
          <div className="flex-1 min-h-0 min-w-0 flex flex-col lg:flex-row items-stretch justify-center gap-8 lg:gap-12 xl:gap-20 px-8 lg:px-14 pb-4">
            {/* LEFT — the artwork is the hero; info and visualizer stay compact. */}
            <div className="flex-1 lg:flex-none lg:w-[44%] xl:w-[42%] max-w-[640px] min-w-0 min-h-0 flex flex-col items-center justify-center">
              <div className="relative w-full flex justify-center fs-enter">
                {/* Ambient glow — the sleeve's own accent, spilling behind it, as light added (DitherGlow):
                    a see-through gradient on the room stepped one shade at a time. The longer falloff stands
                    in for what a blur (48px) used to soften. */}
                <DitherGlow
                  className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 aspect-square w-[min(52vh,44vw,660px)] rounded-full"
                  spec={{
                    blur: 0,
                    add: rgbOf(palette.background),
                    under: [
                      {
                        kind: "radial",
                        cy: 0.52,
                        stops: [
                          { at: 0, color: rgbOf(palette.accent), alpha: 0.13 },
                          { at: 0.45, color: rgbOf(palette.accent), alpha: 0.07 },
                          { at: 1, color: rgbOf(palette.accent), alpha: 0 },
                        ],
                      },
                    ],
                  }}
                />
                {/* Breathing scale lives on its own wrapper: the entrance
                    animation above and the pulse below never fight over the
                    same transform. Pausing removes the pulse and the wrapper's
                    transition settles the scale back instead of snapping. */}
                <div className={`fs-art-wrap ${playing ? "fs-art-breathe" : ""}`}>
                  <div
                    ref={artRef}
                    {...heroDrag.props}
                    className={`fs-art relative rounded-[20px] overflow-hidden shadow-art art-hairline aspect-square grid place-items-center bg-white/[0.04] ${
                      heroDrag.dragging ? "opacity-60" : ""
                    }`}
                    title="Drag to a playlist to add this song"
                  >
                    {canvasUrl && animatedCanvas ? (
                      <>
                        {/* Still art underneath: if the video stalls, the cover stands. */}
                        <img src={upgradeArtwork(shown.thumb, 1200)} alt="" className="absolute inset-0 w-full h-full object-cover" />
                        <video
                          key={canvasUrl}
                          ref={canvasVideoRef}
                          src={canvasFragmented ? undefined : canvasUrl}
                          loop={!canvasFragmented}
                          muted
                          playsInline
                          className="relative w-full h-full object-cover animate-fade-in"
                        />
                      </>
                    ) : shown.thumb ? (
                      <img
                        key={shown.id}
                        src={upgradeArtwork(shown.thumb, 1200)}
                        alt=""
                        className="w-full h-full object-cover animate-art-in"
                      />
                    ) : (
                      <Music2 className="w-16 h-16 text-white/35" />
                    )}
                  </div>
                </div>
              </div>

              {/* Song information — keyed per track so a song change replays
                  the small fade instead of hard-swapping the words. */}
              <div
                key={`fsmeta-${shown.id}`}
                className="mt-7 flex flex-col items-center text-center max-w-full animate-meta-in"
              >
                <div className="font-display text-[26px] xl:text-[30px] font-extrabold tracking-[-0.03em] text-white min-w-0 max-w-full">
                  <FitText mode="auto" autoActive={playing} text={shortTitle(shown.title)} full={shown.title} />
                </div>
                <div className="text-[14px] xl:text-[15px] text-white/55 mt-1.5 min-w-0 max-w-full">
                  <FitText mode="auto" autoActive={playing} text={shown.artist} />
                </div>
                {titleSource(shown.title) && <div className="text-[12.5px] text-white/40 mt-1">From {titleSource(shown.title)}</div>}
                {/* Idle, the pill fades and its row closes up. */}
                <div className="fs-chrome fs-like mt-4 h-8">
                  <button
                    onClick={() => toggleLikeSong(shown)}
                    title={liked ? "Remove from Liked Songs" : "Add to Liked Songs"}
                    aria-pressed={liked}
                    className="inline-flex items-center gap-2 h-8 px-4 rounded-full bg-white/[0.06] hover:bg-white/[0.11] text-white/60 hover:text-white text-[12.5px] font-semibold transition-all active:scale-95"
                  >
                    <Heart className={`w-3.5 h-3.5 shrink-0 ${liked ? "fill-current" : ""}`} />
                    {liked ? "In Your Library" : "Add to Library"}
                  </button>
                </div>
              </div>

              {/* Full-width row so the visualizer's percentage width resolves
                  against the column, not a fit-content wrapper — a fit-content
                  parent made the container resolve narrow and hug left. */}
              <div className="mt-7 w-full flex justify-center fs-enter fs-d2">
                <FsVisualizer playing={playing} />
              </div>
            </div>

            {/* RIGHT — the mode switch over the existing lyrics / queue views.
                Idle, the switch fades and its row closes up, so the lyrics
                run from top to bottom. (The fade sits on an outer box: the
                entrance's `both` fill would hold the switch's own opacity.) */}
            <div className="flex-1 min-w-0 min-h-0 max-w-[780px] flex flex-col py-1">
              <div className="fs-chrome fs-switch shrink-0 h-10 mb-5">
                <div className="flex items-center justify-center lg:justify-between gap-3 fs-enter fs-d1">
                  <FsModeSwitch mode={mode} onChange={setMode} />
                  {mode === "lyrics" && <LyricsTiming trackId={track.id} />}
                </div>
              </div>
              <div className="flex-1 min-h-0 flex flex-col">
                {mode === "lyrics" ? (
                  <FsLyrics artRef={artRef} trackId={track.id} lyrics={lyrics} loading={lyricsLoading} offset={lyricsOffset} />
                ) : (
                  /* The exact queue sheet from the right rail — same data,
                     tabs and actions; its close returns to the lyrics view. */
                  <QueuePanel onClose={() => setMode("lyrics")} />
                )}
              </div>
            </div>
          </div>
        )}

        {/* The existing play bar — the exact component the shell renders,
            unchanged; fullscreen adds nothing to it. No top border: the bar's
            black and the backdrop's near-black floor meet seamlessly. Idle,
            its dock closes and the bar fades as it slides off the bottom. */}
        <div className="fs-chrome fs-dock h-[88px] shrink-0">
          <PlayerBar embedded />
        </div>
      </div>
    </div>
  );
}
