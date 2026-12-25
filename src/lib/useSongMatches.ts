/**
 * Matches songs from elsewhere (a Spotify playlist, an imported list) to YouTube Music, four at a
 * time, filling the page in as answers come. Answers are kept for the session (main remembers them
 * for longer), so coming back is instant; leaving the page stops whatever hasn't started.
 * Songs that already carry a `matchedTrack` (e.g. YouTube playlist links or mixed M3U8/CSV/JSON
 * files) resolve immediately without searching. Bumping `attempt` re-checks unmatched/failed songs
 * with `force = true` to bypass cached misses.
 */
import { useEffect, useState } from "react";
import { requireBridge } from "./bridge";
import type { ImportSong, Track } from "../types";

export type MatchState =
  | { state: "matching" }
  | { state: "matched"; track: Track }
  /** YouTube Music has no song that is this one */
  | { state: "missing" }
  /** the search itself failed (offline); retried on request */
  | { state: "failed" };

const KNOWN_MATCHES_MAX = 5000;
const known = new Map<string, MatchState>();
const keyOf = (s: ImportSong, prefer: string): string => `${s.spotifyId ?? `${s.title}|${s.artist}|${s.duration}`}|${prefer}`;

/** Remembers a user-chosen manual match for the session so revisiting the page keeps it. */
export function rememberManualMatch(song: ImportSong, prefer: string, track: Track): void {
  const k = keyOf(song, prefer);
  known.delete(k);
  known.set(k, { state: "matched", track });
  while (known.size > KNOWN_MATCHES_MAX) {
    const oldest = known.keys().next().value;
    if (oldest === undefined) break;
    known.delete(oldest);
  }
}

export function useSongMatches(songs: ImportSong[] | null, prefer: string, attempt: number): MatchState[] {
  const [states, setStates] = useState<MatchState[]>([]);
  useEffect(() => {
    if (!songs) {
      setStates([]);
      return;
    }
    let live = true;
    const retrying = attempt > 0;
    const out: MatchState[] = songs.map((s) => {
      if (s.matchedTrack) return { state: "matched", track: s.matchedTrack };
      const k = keyOf(s, prefer);
      const cached = known.get(k);
      if (cached) {
        if (retrying && (cached.state === "missing" || cached.state === "failed")) {
          known.delete(k);
          return { state: "matching" };
        }
        return cached;
      }
      return { state: "matching" };
    });
    setStates([...out]);
    const todo = out.flatMap((s, i) => (s.state === "matching" ? [i] : []));
    if (!todo.length) return () => {
      live = false;
    };
    let cursor = 0;
    let frame = 0;
    // One render per frame, however many answers land in it.
    const show = (): void => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        if (live) setStates([...out]);
      });
    };
    const worker = async (): Promise<void> => {
      while (live && cursor < todo.length) {
        const i = todo[cursor++];
        try {
          const bridge = requireBridge();
          const track = retrying ? await bridge.matchSong(songs[i], prefer, true) : await bridge.matchSong(songs[i], prefer);
          out[i] = track ? { state: "matched", track } : { state: "missing" };
          known.delete(keyOf(songs[i], prefer));
          known.set(keyOf(songs[i], prefer), out[i]);
          while (known.size > KNOWN_MATCHES_MAX) {
            const oldest = known.keys().next().value;
            if (oldest === undefined) break;
            known.delete(oldest);
          }
        } catch {
          out[i] = { state: "failed" };
        }
        show();
      }
    };
    for (let n = 0; n < 4; n++) void worker();
    return () => {
      live = false;
      cancelAnimationFrame(frame);
    };
  }, [songs, prefer, attempt]);
  return states;
}
