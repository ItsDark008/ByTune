/**
 * LyricsCenter — synced lyrics in the centre pane, Spotify-style.
 *
 * Toggled by the lyrics button in the player bar: the whole content area
 * becomes a artwork-tinted lyrics surface (solid palette floor + subtle
 * accent blobs — no blurred sleeve, matching the flat tint of Spotify's
 * lyrics view) with the large synced-lines treatment from LyricsView.
 */
import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { LyricsView } from "./SyncedLyrics";
import { usePlayer } from "../stores/player";
import { useUI } from "../stores/ui";
import { useArtworkPalette } from "../lib/palette";
import { DitherGlow } from "./DitherGlow";
import { rgbOf } from "../lib/ditherGlow";
import { useLyricsOffset } from "../lib/lyricsOffset";
import { LyricsTiming } from "./LyricsTiming";
import type { LyricsResult, Track } from "../types";

/* Lyrics are fetched the moment a track starts (see prefetchLyrics) so the
   view opens with words already on screen instead of a spinner over silence.
   The same cache serves the fullscreen player's lyrics panel. */
const lyricsCache = new Map<string, Promise<LyricsResult | null>>();

export function requestLyrics(track: Track): Promise<LyricsResult | null> {
  let p = lyricsCache.get(track.id);
  if (!p) {
    if (!window.bytune) return Promise.resolve(null);
    p = window.bytune
      .getLyrics({
        id: track.id,
        title: track.title,
        artist: track.artist,
        album: track.album,
        duration: track.duration || undefined,
      })
      .then((res) => {
        if (!res && lyricsCache.get(track.id) === p) {
          lyricsCache.delete(track.id);
        }
        return res ?? null;
      })
      .catch(() => {
        if (lyricsCache.get(track.id) === p) {
          lyricsCache.delete(track.id);
        }
        return null;
      });
    lyricsCache.set(track.id, p);
    if (lyricsCache.size > 24) {
      const oldest = lyricsCache.keys().next().value;
      if (oldest) lyricsCache.delete(oldest);
    }
  }
  return p;
}

/** Fire-and-forget: warm the lyrics cache when a track starts playing. */
export function prefetchLyrics(track: Track | null): void {
  if (track) void requestLyrics(track);
}

export function LyricsCenter() {
  const track = usePlayer((s) => s.queue[s.index] ?? null);
  const close = () => useUI.setState({ lyricsCenter: false });

  const [lyrics, setLyrics] = useState<LyricsResult | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!track?.id) {
      setLyrics(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLyrics(null);
    setLoading(true);
    void requestLyrics(track).then((r) => {
      if (!cancelled) {
        setLyrics(r ?? null);
        setLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [track?.id]);

  // The listener's own timing: this song's nudge and this device's setting.
  const offset = useLyricsOffset(track?.id);

  const palette = useArtworkPalette(track?.thumb ?? null);

  return (
    <div
      className="group relative flex-1 min-h-0 rounded-2xl overflow-hidden animate-fade-in"
      style={{ background: `rgb(${palette.background})` }}
    >
      {/* Subtle artwork-coloured blobs over the palette floor, one solid picture with it (DitherGlow):
          as see-through CSS gradients they stepped a shade at a time. */}
      <DitherGlow
        className="absolute -inset-[10%] pointer-events-none"
        clip="parent"
        spec={{
          blur: 0,
          base: rgbOf(palette.background),
          under: [
            { kind: "radial", cx: 0.78, cy: 0.82, rx: 0.42, ry: 0.38, stops: [{ at: 0, color: rgbOf(palette.wash), alpha: 0.22 }, { at: 0.68, color: rgbOf(palette.wash), alpha: 0 }] },
            { kind: "radial", cx: 0.24, cy: 0.18, rx: 0.46, ry: 0.4, stops: [{ at: 0, color: rgbOf(palette.accent), alpha: 0.16 }, { at: 0.7, color: rgbOf(palette.accent), alpha: 0 }] },
          ],
        }}
      />

      <button
        onClick={close}
        title="Close lyrics (Esc)"
        aria-label="Close lyrics"
        className="absolute top-4 right-4 z-10 w-9 h-9 grid place-items-center rounded-full bg-black/40 text-ink-hi/75 hover:text-ink-hi hover:bg-black/60 transition-colors"
      >
        <X className="w-[18px] h-[18px]" />
      </button>
      {track && <LyricsTiming trackId={track.id} className="absolute top-4 right-16 z-10" />}

      <div className="relative h-full flex flex-col px-10 pt-14 pb-6">
        {track ? (
          /* Keyed by track: a new song remounts the view, so the scroll
             position resets to the top instead of staying where the previous
             song's lyrics ended. */
          <LyricsView key={track.id} trackKey={track.id} lyrics={lyrics} loading={loading} large offset={offset} />
        ) : (
          <div className="flex-1 grid place-items-center">
            <p className="text-[15px] text-ink-hi/60">Play something to sing along.</p>
          </div>
        )}
      </div>
    </div>
  );
}
