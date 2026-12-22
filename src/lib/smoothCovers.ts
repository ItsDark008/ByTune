/**
 * ByTune's own sleeves (lib/libraryCovers) as smooth pictures. They're SVG gradients, which Chromium
 * draws in 8 bits with no dither: a dark sleeve lit from below in an app's colour came out in rings.
 * Each is drawn once into a floating-point canvas (2D, float16), dithered into 8 bits (a triangular ±1
 * shade per channel) and kept as a PNG, a blob: URL that upgradeArtwork hands out in the SVG's place
 * (lib/artwork's smoothSleeves).
 * Until it's made, or where it can't be (no float16 canvas), the SVG itself shows. Components that
 * show the sleeves big re-render once they're ready (useSmoothCovers).
 */
import { create } from "zustand";
import { smoothSleeves } from "./artwork";
import { APPLE_SLEEVE, DOWNLOADS_COVER, LIKED_COVER, LOCAL_COVER, REPLAY_COVER, SPACE_COVER, SPOTIFY_SLEEVE } from "./libraryCovers";

/** Device pixels a side: the biggest a sleeve shows (a stack in a collection, at 2×) and then some. */
const SIZE = 512;

/** Bumps once the sleeves are made, so what shows them can draw them again. */
export const useSmoothCovers = create<{ version: number }>(() => ({ version: 0 }));

/**
 * Float channels (0..1) → 8 bits with a triangular dither; alpha as it is. A shade 8 bits already hold
 * (a flat fill, black, white) stays exactly itself: only what falls between shades is dithered.
 * Exported for the tests.
 */
export function ditherTo8(src: ArrayLike<number>, out: Uint8ClampedArray, random: () => number = Math.random): void {
  for (let i = 0; i < out.length; i += 4) {
    for (let k = 0; k < 3; k++) {
      const v = src[i + k] * 255;
      out[i + k] = Math.abs(v - Math.round(v)) < 0.02 ? Math.round(v) : Math.round(v + random() + random() - 1);
    }
    out[i + 3] = Math.round(src[i + 3] * 255);
  }
}

async function smooth(url: string): Promise<string | null> {
  const img = new Image();
  img.src = url;
  await img.decode();
  const hi = document.createElement("canvas");
  hi.width = hi.height = SIZE;
  const hx = hi.getContext("2d", { colorType: "float16", willReadFrequently: true } as CanvasRenderingContext2DSettings);
  if (!hx) return null;
  hx.drawImage(img, 0, 0, SIZE, SIZE);
  const read = hx.getImageData(0, 0, SIZE, SIZE, { pixelFormat: "rgba-float16" } as ImageDataSettings);
  // An engine without float16 canvases answers in 8 bits: nothing to gain.
  if (read.data instanceof Uint8ClampedArray) return null;
  const out = new ImageData(SIZE, SIZE);
  ditherTo8(read.data as unknown as ArrayLike<number>, out.data);
  const lo = document.createElement("canvas");
  lo.width = lo.height = SIZE;
  lo.getContext("2d")?.putImageData(out, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => lo.toBlob(resolve, "image/png"));
  return blob ? URL.createObjectURL(blob) : null;
}

let started = false;
/** Makes the sleeves (once a session); safe to call again. */
export function prepareSmoothCovers(): void {
  if (started || typeof document === "undefined") return;
  started = true;
  if (typeof window !== "undefined") {
    window.addEventListener(
      "pagehide",
      () => {
        for (const blobUrl of smoothSleeves.values()) URL.revokeObjectURL(blobUrl);
        smoothSleeves.clear();
      },
      { once: true }
    );
  }
  void (async () => {
    for (const url of [SPOTIFY_SLEEVE, APPLE_SLEEVE, SPACE_COVER, LIKED_COVER, REPLAY_COVER, DOWNLOADS_COVER, LOCAL_COVER]) {
      try {
        const blob = await smooth(url);
        if (blob) smoothSleeves.set(url, blob);
      } catch {
        /* the SVG stays */
      }
    }
    if (smoothSleeves.size) useSmoothCovers.setState((s) => ({ version: s.version + 1 }));
  })();
}
