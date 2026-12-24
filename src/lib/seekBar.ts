/** The touch SeekBar's arithmetic (components/Controls), kept apart from the DOM so it can be tested. */

/** After a seek the bar stays on the asked-for spot until the player reports from there, or this long. */
export const SEEK_HOLD_MS = 1000;
/** A report this close to the asked-for spot (seconds) is the player having arrived. */
const SEEK_ARRIVED_SEC = 1.5;

const positive = (v: number): number => (Number.isFinite(v) && v > 0 ? v : 0);

/** How much of the bar is filled, 0..1; empty while the length isn't known. */
export function seekFraction(position: number, duration: number): number {
  const length = positive(duration);
  return length ? Math.min(1, positive(position) / length) : 0;
}

/** The second under a finger at `x`, or null when there's nothing to seek in. */
export function seekTarget(x: number, left: number, width: number, duration: number): number | null {
  const length = positive(duration);
  if (!length || !positive(width) || !Number.isFinite(x - left)) return null;
  return Math.min(1, Math.max(0, (x - left) / width)) * length;
}

export interface SeekHold {
  target: number;
  until: number;
}

/** Whether the bar shows the asked-for spot because the player's report is still from the old one. */
export const seekHeld = (hold: SeekHold | null, position: number, now: number): boolean =>
  !!hold && now < hold.until && !(Math.abs(position - hold.target) <= SEEK_ARRIVED_SEC);
