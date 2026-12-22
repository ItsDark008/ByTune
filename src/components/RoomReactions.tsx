/**
 * Ephemeral live reactions for Rooms:
 * - RoomReactionBar: 6 curated quick-reaction buttons with local sliding-window cooldown feedback.
 * - RoomReactionOverlay: pointer-events-none floating emoji layer over the Hero using compositor-only
 *   transform + opacity keyframes, capped at 12 simultaneous DOM nodes, dropping incoming events when
 *   the window is hidden/minimized to tray (`!visibleActivity.getSnapshot()`), and cleaning up strictly
 *   on `onAnimationEnd` + unmount (zero orphan timers).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { onRoomReaction, sendRoomReaction } from "../lib/rooms";
import {
  capFloatingReactions,
  createSlidingWindowLimiter,
  MAX_VISIBLE_REACTIONS,
  REACTION_OUT_LIMIT,
  ROOM_REACTION_EMOJIS,
} from "../lib/roomSocial";
import { visibleActivity } from "../lib/visualActivity";
import { Tooltip } from "./Tooltip";

const REACTION_NAMES: Record<(typeof ROOM_REACTION_EMOJIS)[number], string> = {
  "🔥": "Fire",
  "💜": "Love",
  "👏": "Applause",
  "🤯": "Mind blown",
  "🎵": "Vibe",
  "😂": "Laugh",
};

interface FloatingReaction {
  id: string;
  emoji: string;
  senderName: string;
  /** Horizontal start position (%) */
  xPct: number;
  /** Gentle horizontal drift (px) */
  driftPx: number;
  /** Rise duration (ms) */
  durationMs: number;
}

/** Shared outgoing limiter so clicking quickly across RoomView & RoomPanel respects the same 3/5s window. */
const reactionOutLimiter = createSlidingWindowLimiter(8);

export function RoomReactionBar({ compact = false }: { compact?: boolean }) {
  const [cooldownMs, setCooldownMs] = useState(0);
  const [bouncing, setBouncing] = useState<string | null>(null);
  const cooldownTimer = useRef<number | null>(null);
  const bounceTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (cooldownTimer.current !== null) window.clearTimeout(cooldownTimer.current);
      if (bounceTimer.current !== null) window.clearTimeout(bounceTimer.current);
    };
  }, []);

  const scheduleCooldownClear = (ms: number): void => {
    setCooldownMs(ms);
    if (cooldownTimer.current !== null) window.clearTimeout(cooldownTimer.current);
    cooldownTimer.current = window.setTimeout(() => {
      cooldownTimer.current = null;
      const left = reactionOutLimiter.remainingMs("reaction", REACTION_OUT_LIMIT.max, REACTION_OUT_LIMIT.windowMs);
      if (left > 50) scheduleCooldownClear(left);
      else setCooldownMs(0);
    }, Math.max(120, ms));
  };

  const trigger = (emoji: string): void => {
    if (!reactionOutLimiter.take("reaction", REACTION_OUT_LIMIT.max, REACTION_OUT_LIMIT.windowMs)) {
      const left = reactionOutLimiter.remainingMs("reaction", REACTION_OUT_LIMIT.max, REACTION_OUT_LIMIT.windowMs);
      scheduleCooldownClear(left);
      return;
    }
    setBouncing(emoji);
    if (bounceTimer.current !== null) window.clearTimeout(bounceTimer.current);
    bounceTimer.current = window.setTimeout(() => {
      bounceTimer.current = null;
      setBouncing(null);
    }, 220);

    // If that click saturated the 3/5s window, show a subtle cooldown until a slot frees up.
    const nextWait = reactionOutLimiter.remainingMs("reaction", REACTION_OUT_LIMIT.max, REACTION_OUT_LIMIT.windowMs);
    if (nextWait > 100) scheduleCooldownClear(nextWait);

    void sendRoomReaction(emoji);
  };

  const coolingDown = cooldownMs > 0;

  return (
    <div
      role="group"
      aria-label="Quick reactions"
      className={`inline-flex items-center ${compact ? "gap-1 w-full justify-between" : "gap-1.5"} rounded-full bg-ink-hi/[0.06] border border-ink-hi/[0.08] ${
        compact ? "px-1.5 py-1" : "px-2 py-1"
      }`}
    >
      {ROOM_REACTION_EMOJIS.map((emoji) => {
        const name = REACTION_NAMES[emoji];
        const tip = coolingDown ? "Slow down — wait a moment" : `React: ${name}`;
        return (
          <Tooltip key={emoji} label={tip}>
            <button
              type="button"
              disabled={coolingDown}
              onClick={() => trigger(emoji)}
              aria-label={`React with ${name}`}
              className={`${
                compact ? "w-7 h-7 text-[14px]" : "w-8 h-8 text-[15px]"
              } rounded-full grid place-items-center transition-transform duration-150 ${
                coolingDown
                  ? "opacity-45 cursor-not-allowed"
                  : "hover:bg-ink-hi/[0.12] hover:scale-110 active:scale-95"
              } ${bouncing === emoji ? "scale-125" : ""}`}
            >
              <span aria-hidden>{emoji}</span>
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

/** Deterministic pseudo-random spread from event id so concurrent emojis don't stack on top of each other. */
function reactionGeometry(id: string): { xPct: number; driftPx: number; durationMs: number } {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const u1 = ((h >>> 0) % 1000) / 1000;
  const u2 = (((h >>> 10) ^ h) >>> 0) % 1000 / 1000;
  return {
    xPct: 12 + Math.round(u1 * 76),
    driftPx: Math.round((u2 - 0.5) * 44),
    durationMs: 2100 + Math.round(u1 * 550),
  };
}

export function RoomReactionOverlay() {
  const [items, setItems] = useState<FloatingReaction[]>([]);

  const remove = useCallback((id: string) => {
    setItems((prev) => prev.filter((item) => item.id !== id));
  }, []);

  useEffect(() => {
    const off = onRoomReaction((evt) => {
      // Never allocate DOM nodes or run animations while the window is hidden/minimized to tray.
      if (!visibleActivity.getSnapshot()) return;
      const geo = reactionGeometry(evt.id);
      const next: FloatingReaction = {
        id: evt.id,
        emoji: evt.emoji,
        senderName: evt.senderName,
        ...geo,
      };
      setItems((prev) => capFloatingReactions(prev, next, MAX_VISIBLE_REACTIONS));
    });
    return () => {
      off();
      setItems([]);
    };
  }, []);

  if (items.length === 0) return null;

  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden z-10">
      {items.map((item) => (
        <div
          key={item.id}
          data-visual-animation="decorative"
          onAnimationEnd={() => remove(item.id)}
          className="room-reaction-float absolute bottom-3 flex flex-col items-center select-none"
          style={
            {
              left: `${item.xPct}%`,
              animationDuration: `${item.durationMs}ms`,
              "--rx-drift": `${item.driftPx}px`,
            } as React.CSSProperties
          }
        >
          <span className="text-[26px] leading-none drop-shadow-[0_2px_6px_rgba(0,0,0,0.45)]">{item.emoji}</span>
          <span className="mt-0.5 px-1.5 py-0.5 rounded-full bg-black/55 text-[10px] font-medium text-white/90 max-w-[96px] truncate">
            {item.senderName}
          </span>
        </div>
      ))}
    </div>
  );
}
