import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Volume1, Volume2 } from "lucide-react";
import { fmtTime } from "../lib/format";
import { isAppleMobile } from "../lib/platform";
import { SEEK_HOLD_MS, seekFraction, seekHeld, seekTarget, type SeekHold } from "../lib/seekBar";
import { usePlayer } from "../stores/player";

/**
 * Releasing the pointer must not leave focus parked on a range input: the
 * global shortcut handler treats a focused INPUT as typing, so Space
 * (play/pause) went dead until the user clicked somewhere else. Blur on
 * release instead — keyboard users are untouched, since Tab focus and
 * arrow-key adjustments never fire pointer events.
 */
function releasePointerFocus(e: React.PointerEvent<HTMLInputElement>): void {
  e.currentTarget.blur();
}

interface SeekBarProps {
  large?: boolean;
  showRemaining?: boolean;
  /** slimmer hairline track — the player-bar variant */
  thin?: boolean;
  /** Disable seeking (e.g. listener in a Room without playback control). */
  disabled?: boolean;
  disabledTitle?: string;
}

/** iOS only drags a range input by its thumb, so iPhone and iPad get a bar of their own. */
export const SeekBar = isAppleMobile ? TouchSeekBar : RangeSeekBar;

/**
 * The iPhone / iPad seek bar: a hairline inside a 44px touch area. A tap anywhere on it seeks, a
 * drag scrubs, and the audio is asked to move once, on release. Position ticks and drags write to
 * the DOM through refs, so nothing re-renders while a song plays.
 */
function TouchSeekBar({ thin = false, showRemaining = false, disabled = false, disabledTitle }: SeekBarProps) {
  const root = useRef<HTMLDivElement | null>(null);
  const fill = useRef<HTMLSpanElement | null>(null);
  const buffer = useRef<HTMLSpanElement | null>(null);
  const thumb = useRef<HTMLSpanElement | null>(null);
  const elapsed = useRef<HTMLSpanElement | null>(null);
  const total = useRef<HTMLSpanElement | null>(null);
  const drag = useRef<number | null>(null);
  const hold = useRef<SeekHold | null>(null);
  const stopDrag = useRef<(() => void) | null>(null);

  /** Where the bar stands: under the finger, else on a seek the player hasn't caught up with, else the player. */
  const shownAt = (): number => {
    const { position } = usePlayer.getState();
    if (drag.current !== null) return drag.current;
    return hold.current && seekHeld(hold.current, position, performance.now()) ? hold.current.target : position;
  };

  const paint = (): void => {
    const { duration, buffered } = usePlayer.getState();
    const shown = shownAt();
    const at = seekFraction(shown, duration);
    if (fill.current) fill.current.style.transform = `scaleX(${at})`;
    if (buffer.current) buffer.current.style.transform = `scaleX(${Math.max(at, Math.min(1, buffered || 0))})`;
    if (thumb.current) thumb.current.style.transform = `translate3d(${at * 100}%, 0, 0)`;
    const now = fmtTime(shown);
    const end = showRemaining ? `-${fmtTime(Math.max(0, duration - shown))}` : fmtTime(duration);
    if (elapsed.current && elapsed.current.textContent !== now) {
      elapsed.current.textContent = now;
      root.current?.setAttribute("aria-valuenow", String(Math.round(shown) || 0));
      root.current?.setAttribute("aria-valuetext", now);
    }
    if (total.current && total.current.textContent !== end) {
      total.current.textContent = end;
      root.current?.setAttribute("aria-valuemax", String(Math.round(duration) || 0));
    }
  };

  useEffect(() => {
    paint();
    const unsubscribe = usePlayer.subscribe((s, prev) => {
      // A new song drops whatever was being asked of the old one.
      if (s.queue[s.index]?.id !== prev.queue[prev.index]?.id) {
        hold.current = null;
        stopDrag.current?.();
      }
      if (s.position !== prev.position || s.duration !== prev.duration || s.buffered !== prev.buffered) paint();
    });
    return () => {
      unsubscribe();
      stopDrag.current?.();
    };
  }, [showRemaining]);

  const commit = (target: number): void => {
    hold.current = { target, until: performance.now() + SEEK_HOLD_MS };
    usePlayer.getState().seek(target);
    paint();
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    e.stopPropagation();
    if (disabled || drag.current !== null || (e.pointerType === "mouse" && e.button !== 0)) return;
    const el = e.currentTarget;
    const { left, width } = el.getBoundingClientRect();
    const targetAt = (x: number): number | null => seekTarget(x, left, width, usePlayer.getState().duration);
    const first = targetAt(e.clientX);
    if (first === null) return;
    const id = e.pointerId;
    try {
      el.setPointerCapture(id);
    } catch {
      /* the finger already lifted: the window listeners below still end the drag */
    }
    const move = (ev: PointerEvent): void => {
      if (ev.pointerId !== id) return;
      drag.current = targetAt(ev.clientX) ?? drag.current;
      paint();
    };
    const end = (): void => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      el.removeAttribute("data-dragging");
      drag.current = null;
      stopDrag.current = null;
      paint();
    };
    const up = (ev: PointerEvent): void => {
      if (ev.pointerId !== id) return;
      const target = targetAt(ev.clientX) ?? drag.current;
      end();
      if (target !== null) commit(target);
    };
    // The system took the touch (a call, Control Centre): leave the song where it is.
    const cancel = (ev: PointerEvent): void => {
      if (ev.pointerId === id) end();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    stopDrag.current = end;
    el.setAttribute("data-dragging", "");
    drag.current = first;
    paint();
  };

  // A hardware keyboard, and VoiceOver's swipe up / down, which arrives as arrow keys.
  const onKeyDown = (e: React.KeyboardEvent): void => {
    const step = { ArrowRight: 5, ArrowUp: 5, ArrowLeft: -5, ArrowDown: -5 }[e.key];
    const { duration } = usePlayer.getState();
    if (!step || disabled || !(duration > 0)) return;
    e.preventDefault();
    e.stopPropagation();
    commit(Math.min(duration, Math.max(0, shownAt() + step)));
  };

  return (
    <div className={`touch-seek ${thin ? "is-inline" : ""}`}>
      <span ref={elapsed} className="touch-seek-time" />
      <div
        ref={root}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label="Seek"
        aria-valuemin={0}
        aria-disabled={disabled || undefined}
        title={disabled ? disabledTitle : undefined}
        data-no-edge-swipe=""
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
        className="touch-seek-hit"
      >
        <span className="touch-seek-track">
          <span ref={buffer} className="touch-seek-fill is-buffer" />
          <span ref={fill} className="touch-seek-fill" />
        </span>
        <span className="touch-seek-rail">
          <span ref={thumb} className="touch-seek-thumb" />
        </span>
      </div>
      <span ref={total} className="touch-seek-time is-end" />
    </div>
  );
}

function RangeSeekBar({ large = false, showRemaining = false, thin = false, disabled = false, disabledTitle }: SeekBarProps) {
  const position = usePlayer((s) => s.position);
  const duration = usePlayer((s) => s.duration);
  const buffered = usePlayer((s) => s.buffered);
  const seek = usePlayer((s) => s.seek);
  // While the thumb is held down the drag is purely visual — the audio keeps
  // playing untouched. Range inputs fire onChange continuously mid-drag, so
  // seeking there would make playback jump around under the cursor. The real
  // seek happens once, on release (pointer up / keyboard key up).
  const [dragValue, setDragValue] = useState<number | null>(null);
  // A length not known yet (a song restored at launch that hasn't loaded) shows
  // where it will resume, over an empty bar.
  const known = duration > 0;
  const max = known ? duration : 1;
  const shown = dragValue ?? (known ? Math.min(position, max) : position);
  const pct = known ? Math.min(100, (shown / max) * 100) : 0;
  const bufPct = Math.min(100, Math.max(buffered * 100, pct));

  const commit = () => {
    if (dragValue !== null) seek(Math.min(dragValue, max));
    setDragValue(null);
  };

  return (
    <div className={`flex items-center ${large ? "gap-3 w-full" : "gap-2 w-full"}`}>
      <span
        className={`shrink-0 text-right tabular-nums ${large ? "text-ink-faint w-12 text-[13px]" : "w-[50px] text-[12px] leading-[17px] text-ink-dim"}`}
      >
        {fmtTime(shown)}
      </span>
      <input
        type="range"
        aria-label="Seek"
        title={disabled ? disabledTitle : undefined}
        disabled={disabled}
        min={0}
        max={max}
        step={0.5}
        value={known ? shown : 0}
        onChange={(e) => {
          if (!disabled) setDragValue(Number(e.target.value));
        }}
        onPointerUp={(e) => {
          if (!disabled) commit();
          releasePointerFocus(e);
        }}
        onKeyUp={() => {
          if (!disabled) commit();
        }}
        onBlur={() => {
          if (!disabled && dragValue !== null) commit();
        }}
        className={`slider flex-1 ${thin ? "slider-thin" : ""} ${large ? "h-1.5" : ""} ${disabled ? "opacity-45 cursor-not-allowed" : ""}`}
        style={{ "--fill": `${pct}%`, "--buffered": `${bufPct}%` } as CSSProperties}
      />
      <span className={`shrink-0 tabular-nums ${large ? "text-ink-faint w-12 text-[13px]" : "w-[50px] text-[12px] leading-[17px] text-ink-dim"}`}>
        {showRemaining ? `-${fmtTime(Math.max(0, duration - shown))}` : fmtTime(duration)}
      </span>
    </div>
  );
}

export function VolumeControl({ VolIcon }: { VolIcon: (p: { className?: string }) => React.ReactElement }) {
  const volume = usePlayer((s) => s.volume);
  const muted = usePlayer((s) => s.muted);
  const setVolume = usePlayer((s) => s.setVolume);
  const toggleMute = usePlayer((s) => s.toggleMute);
  const pct = (muted ? 0 : volume) * 100;

  return (
    <div className="flex items-center">
      <button
        onClick={toggleMute}
        className="grid h-8 w-8 place-items-center text-ink-dim transition-colors hover:text-ink-hi"
        title={muted ? "Unmute" : "Mute"}
        aria-label={muted ? "Unmute" : "Mute"}
      >
        <span key={muted ? "muted" : "on"} className="icon-swap">
          <VolIcon className="w-4 h-4" />
        </span>
      </button>
      <input
        type="range"
        aria-label="Volume"
        min={0}
        max={1}
        step={0.01}
        value={muted ? 0 : volume}
        onChange={(e) => setVolume(Number(e.target.value))}
        onPointerUp={releasePointerFocus}
        className="slider slider-bar w-[93px]"
        style={{ "--fill": `${pct}%` } as CSSProperties}
      />
    </div>
  );
}

/**
 * Full-width volume row — the mobile player's volume treatment:
 * quiet speaker at the left end, loud speaker at the right, one long slider
 * between them. Used on the full-screen NowPlaying overlay.
 */
export function VolumeRow() {
  const volume = usePlayer((s) => s.volume);
  const muted = usePlayer((s) => s.muted);
  const setVolume = usePlayer((s) => s.setVolume);
  const toggleMute = usePlayer((s) => s.toggleMute);
  const pct = (muted ? 0 : volume) * 100;

  return (
    <div className="w-full flex items-center gap-3">
      <button
        onClick={toggleMute}
        className="text-ink-hi/60 hover:text-ink-hi transition-all active:scale-90 shrink-0"
        title={muted ? "Unmute" : "Mute"}
        aria-label={muted ? "Unmute" : "Mute"}
      >
        <Volume1 className="w-5 h-5" />
      </button>
      <input
        type="range"
        aria-label="Volume"
        min={0}
        max={1}
        step={0.01}
        value={muted ? 0 : volume}
        onChange={(e) => setVolume(Number(e.target.value))}
        onPointerUp={releasePointerFocus}
        className="slider flex-1"
        style={{ "--fill": `${pct}%` } as CSSProperties}
      />
      <button
        onClick={toggleMute}
        className="text-ink-hi/60 hover:text-ink-hi transition-all active:scale-90 shrink-0"
        title="Volume up"
        aria-label="Volume up"
      >
        <Volume2 className="w-5 h-5" />
      </button>
    </div>
  );
}
