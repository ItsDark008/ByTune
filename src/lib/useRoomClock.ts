/**
 * Shared 15-second clock ticker for Room components (relative ages, Away > 75s
 * presence dots, and active Vote-Skip denominators). Uses a single ref-counted
 * interval across the entire app — starts on first subscriber, stops on last.
 */
import { useSyncExternalStore } from "react";

const TICK_MS = 15_000;

let currentNow = Date.now();
let timer: number | null = null;
const listeners = new Set<() => void>();

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  if (timer === null && typeof window !== "undefined") {
    currentNow = Date.now();
    timer = window.setInterval(() => {
      currentNow = Date.now();
      for (const fn of listeners) fn();
    }, TICK_MS);
  }
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0 && timer !== null && typeof window !== "undefined") {
      window.clearInterval(timer);
      timer = null;
    }
  };
}

function getSnapshot(): number {
  return currentNow;
}

/**
 * Returns the current timestamp (plus optional server `offsetMs`), updating
 * every 15 seconds while mounted.
 */
export function useRoomClock(offsetMs = 0): number {
  const now = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return now + offsetMs;
}
