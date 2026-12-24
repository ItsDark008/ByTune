/**
 * Floating compact mini-player anchored immediately above `BottomTabBar` on
 * `compact` viewports. Supports:
 *   - Tap to open the NowPlaying full sheet
 *   - Horizontal swipe left/right to skip next/previous
 *   - Vertical swipe up to open NowPlaying
 */
import { useEffect, useRef } from "react";
import { Heart, Loader2 } from "lucide-react";
import { SpCoverNote, SpPause, SpPlay } from "../SpotifyIcons";
import { toggleLikeSong } from "../../lib/devicePlaylists";
import { upgradeArtwork } from "../../lib/artwork";
import { shortTitle } from "../../lib/format";
import { triggerLightHaptic } from "../../lib/edgeSwipeBack";
import { rejoinRoomPlayback } from "../../lib/rooms";
import { useLibrary } from "../../stores/library";
import { shownTrack, usePlayer } from "../../stores/player";
import { getMyRoomCapabilities, useRoom } from "../../stores/room";
import { useUI } from "../../stores/ui";
import { useViewport } from "../../lib/viewport";
import { seekFraction } from "../../lib/seekBar";

/** The hairline along the bar's foot: moved through a ref, so a tick never re-renders the bar. */
function MiniProgress() {
  const fill = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    const paint = ({ position, duration }: { position: number; duration: number }): void => {
      if (fill.current) fill.current.style.transform = `scaleX(${seekFraction(position, duration)})`;
    };
    paint(usePlayer.getState());
    return usePlayer.subscribe((s, prev) => {
      if (s.position !== prev.position || s.duration !== prev.duration) paint(s);
    });
  }, []);
  return (
    <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-white/10">
      <span ref={fill} className="block h-full origin-left bg-ink-hi" style={{ transform: "scaleX(0)" }} />
    </div>
  );
}

export function MiniPlayerBar() {
  const { isCompactLandscape } = useViewport();
  const track = usePlayer(shownTrack);
  const playing = usePlayer((s) => s.playing);
  const buffering = usePlayer((s) => s.buffering);
  const toggle = usePlayer((s) => s.toggle);
  const next = usePlayer((s) => s.next);
  const prev = usePlayer((s) => s.prev);
  const liked = useLibrary((s) => (track ? s.liked.some((t) => t.id === track.id) : false));
  const toggleNowPlaying = useUI((s) => s.toggleNowPlaying);

  const roomView = useRoom((s) => s.view);
  const sittingOut = useRoom((s) => s.sittingOut);
  const roomCaps = getMyRoomCapabilities(roomView.state, roomView.me);

  const canUsePlayback = !roomCaps.inRoom || roomCaps.canPlayback || sittingOut;
  const canUseSkip = !roomCaps.inRoom || roomCaps.canSkip;

  const gesture = useRef<{ x: number; y: number; active: boolean; swiped: boolean }>({
    x: 0,
    y: 0,
    active: false,
    swiped: false,
  });

  if (!track) return null;

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if ((e.target as HTMLElement).closest("button")) return;
    gesture.current = { x: e.clientX, y: e.clientY, active: true, swiped: false };
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>): void => {
    const g = gesture.current;
    if (!g.active) return;
    g.active = false;
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);

    if (adx > 48 && adx > ady * 1.4) {
      g.swiped = true;
      if (dx < 0 && canUseSkip) next(true);
      else if (dx > 0 && (!roomCaps.inRoom || roomCaps.canPlayback)) prev();
    } else if (dy < -36 && ady > adx * 1.4) {
      g.swiped = true;
      toggleNowPlaying();
    }
  };

  const handlePlayPress = (e: React.MouseEvent): void => {
    e.stopPropagation();
    if (!canUsePlayback) return;
    triggerLightHaptic();
    if (sittingOut) rejoinRoomPlayback();
    else toggle();
  };

  return (
    <div
      className="shrink-0 z-player"
      style={{
        paddingLeft: "calc(10px + var(--safe-left))",
        paddingRight: "calc(10px + var(--safe-right))",
      }}
    >
      <div
        role="region"
        aria-label="Mini player"
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          gesture.current.active = false;
        }}
        onClick={() => {
          if (gesture.current.swiped) {
            gesture.current.swiped = false;
            return;
          }
          toggleNowPlaying();
        }}
        className={`${isCompactLandscape ? "mb-1" : "mb-2"} relative rounded-2xl bg-panel overflow-hidden shadow-float cursor-pointer select-none touch-none`}
      >
        <MiniProgress />

        <div className={`px-2.5 flex items-center gap-2.5 min-w-0 ${isCompactLandscape ? "h-12" : "h-[60px]"}`}>
          <div
            className={`shrink-0 rounded-lg overflow-hidden bg-elevated grid place-items-center ${
              isCompactLandscape ? "w-8 h-8" : "w-11 h-11"
            }`}
          >
            {track.thumb ? (
              <img
                src={upgradeArtwork(track.thumb)}
                alt=""
                className="w-full h-full object-cover"
              />
            ) : (
              <SpCoverNote />
            )}
          </div>

          <div className="min-w-0 flex-1">
            <div
              className={`font-semibold text-ink-hi truncate leading-tight ${
                isCompactLandscape ? "text-[13px]" : "text-[14px]"
              }`}
            >
              {shortTitle(track.title)}
            </div>
            <div
              className={`text-ink-hi/70 truncate leading-tight mt-0.5 ${
                isCompactLandscape ? "text-[11.5px]" : "text-[12.5px]"
              }`}
            >
              {track.artist}
            </div>
          </div>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              triggerLightHaptic();
              toggleLikeSong(track);
            }}
            aria-label={liked ? "Remove from Liked Songs" : "Add to Liked Songs"}
            className={`shrink-0 grid place-items-center rounded-full text-ink-hi/70 active:scale-90 transition-transform ${
              isCompactLandscape ? "w-11 h-10" : "w-11 h-11"
            }`}
          >
            <Heart className={`w-[19px] h-[19px] ${liked ? "fill-ink-hi text-ink-hi" : ""}`} />
          </button>

          <button
            type="button"
            onClick={handlePlayPress}
            disabled={!canUsePlayback}
            aria-label={sittingOut ? "Rejoin room playback" : playing ? "Pause" : "Play"}
            className={`shrink-0 grid place-items-center rounded-full text-ink-hi active:scale-90 transition-transform ${
              isCompactLandscape ? "w-11 h-10" : "w-11 h-11"
            } ${!canUsePlayback ? "opacity-40" : ""}`}
          >
            {buffering ? (
              <Loader2 className="w-5 h-5 animate-spin" />
            ) : playing ? (
              <SpPause />
            ) : (
              <SpPlay />
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
