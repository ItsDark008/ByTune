/**
 * Box shadows as shared pictures. lib/ditherGlow draws a shadow without rings (`shadows`); this keeps
 * each drawn shadow as a PNG (a blob: URL), one per shape, size and pixel ratio, so a page of identical
 * cards shows one picture many times (components/SoftShadow) instead of a canvas apiece.
 */
import { ditherGlowSupported, renderGlow, type Rgb, type Shadow } from "./ditherGlow";

/** A shadow picture: where it sits around the element's box, in CSS px. */
export interface ShadowPicture {
  url: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

const made = new Map<string, Promise<ShadowPicture | null>>();
const MAX_KEPT = 48;
/** Pictures on screen, by URL: one dropped from the cache while shown is let go once nothing shows it. */
const shown = new Map<string, number>();
const dropped = new Set<string>();

/** Revoke cached shadow blob URLs that are not currently mounted on screen. */
export function trimShadowCache(): void {
  for (const [key, picture] of made) {
    made.delete(key);
    void picture.then((p) => {
      if (!p) return;
      if (shown.has(p.url)) dropped.add(p.url);
      else URL.revokeObjectURL(p.url);
    });
  }
}

/** Marks a picture as shown; the returned function lets it go. */
export function holdPicture(url: string): () => void {
  shown.set(url, (shown.get(url) ?? 0) + 1);
  return () => {
    const n = (shown.get(url) ?? 1) - 1;
    if (n > 0) {
      shown.set(url, n);
      return;
    }
    shown.delete(url);
    if (dropped.delete(url)) URL.revokeObjectURL(url);
  };
}

/** The picture of an element's shadows (CSS px box, corner radius or a circle) at a pixel ratio; null where it can't be drawn. */
export function shadowPicture(
  width: number,
  height: number,
  radius: number | "circle",
  shadows: ReadonlyArray<Shadow>,
  dpr: number,
  color?: Rgb
): Promise<ShadowPicture | null> {
  if (!(width > 0 && height > 0) || !ditherGlowSupported()) return Promise.resolve(null);
  const key = JSON.stringify([Math.round(width * 4) / 4, Math.round(height * 4) / 4, radius, shadows, dpr, color]);
  let hit = made.get(key);
  if (hit) {
    made.delete(key);
    made.set(key, hit);
    return hit;
  }
  hit = (async () => {
    try {
      const out = await renderGlow({ blur: 0, shadows, shadowRadius: radius, shadowColor: color }, { width, height, dpr });
      if (!out) return null;
      const canvas = new OffscreenCanvas(out.bitmap.width, out.bitmap.height);
      const cx = canvas.getContext("bitmaprenderer");
      if (!cx) {
        out.bitmap.close();
        return null;
      }
      cx.transferFromImageBitmap(out.bitmap);
      const blob = await canvas.convertToBlob({ type: "image/png" });
      return { url: URL.createObjectURL(blob), left: out.x, top: out.y, width: out.width, height: out.height };
    } catch {
      return null;
    }
  })();
  made.set(key, hit);
  // Resizing the window makes a picture per size: the oldest go (now, or once off screen).
  for (const [old, picture] of made) {
    if (made.size <= MAX_KEPT) break;
    made.delete(old);
    void picture.then((p) => {
      if (!p) return;
      if (shown.has(p.url)) dropped.add(p.url);
      else URL.revokeObjectURL(p.url);
    });
  }
  return hit;
}
