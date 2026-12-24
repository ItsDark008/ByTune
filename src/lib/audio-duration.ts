/**
 * Pure playback duration & position sanitization helpers.
 *
 * YouTube DASH fragmented MP4 (`itag 140`) streams frequently report an inflated
 * container duration (often 2× real track length) inside iOS `AVPlayer`, causing
 * phantom silence past the real end of the song. These helpers clamp inflated
 * durations and positions against the authoritative stream/track duration hint.
 */

export const DURATION_INFLATION_RATIO = 1.35;
export const DURATION_MISMATCH_WARN_SEC = 5;

export interface SanitizedDuration {
  duration: number;
  inflated: boolean;
  mismatchSec: number;
}

function positiveFinite(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function sanitizePlaybackDuration(
  streamDuration: number,
  expectedDuration: number
): SanitizedDuration {
  const stream = positiveFinite(streamDuration);
  const expected = positiveFinite(expectedDuration);

  if (stream > 0 && expected > 0) {
    const mismatchSec = Math.abs(stream - expected);
    if (stream > expected * DURATION_INFLATION_RATIO) {
      return { duration: expected, inflated: true, mismatchSec };
    }
    return { duration: stream, inflated: false, mismatchSec };
  }

  return { duration: stream > 0 ? stream : expected, inflated: false, mismatchSec: 0 };
}

export function clampPlaybackPosition(position: number, duration: number): number {
  const pos = typeof position === "number" && Number.isFinite(position) && position > 0 ? position : 0;
  const dur = positiveFinite(duration);
  return dur > 0 ? Math.min(pos, dur) : pos;
}

export function appendDurationHint(url: string, durationSec?: number | null): string {
  const dur = positiveFinite(durationSec);
  if (!url || dur <= 0) return url;
  if (/[?&]dur=/.test(url)) return url;
  const rounded = Math.round(dur * 10) / 10;
  return `${url}${url.includes("?") ? "&" : "?"}dur=${rounded}`;
}

export function readDurationHint(url: string): number {
  if (!url) return 0;
  const match = /[?&]dur=([0-9]+(?:\.[0-9]+)?)/.exec(url);
  if (!match) return 0;
  const parsed = Number(match[1]);
  return positiveFinite(parsed);
}
