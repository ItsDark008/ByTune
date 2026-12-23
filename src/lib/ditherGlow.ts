/**
 * Smooth light and shade without banding. Chromium draws a see-through gradient, a blur or a mask fade
 * in 8 bits with no dither, and blends every see-through layer onto what's under it in 8 bits as well,
 * so a long dark fade comes out as flat steps one shade apart: lines across it. A dither inside a layer
 * doesn't survive that last blend either, because the blend's own rounding follows the fade, not the
 * dither. So a smooth area has to reach the screen whole, and this draws it that way: CSS-like gradients
 * and a blurred cover, composited in floating point on a small grid (a texel is a third of the blur, or
 * 1/64 of the box), scaled up smoothly (cubic B-spline) on the GPU to the element's own device pixels,
 * and dithered (a triangular ±1 shade per channel) just before it becomes 8-bit. It comes out one of
 * three ways:
 *  - solid (`base`): everything over a known colour, nothing see-through left for anything to blend;
 *  - added (`add`): only the light it adds, its colour over an alpha of 1/255: blended normally that
 *    adds whole shades to what's under it (wherever it sits, isolated or not), so it rounds nothing;
 *  - see-through (neither): only over busy content (covers), whose own detail scatters the rounding;
 *  - a box shadow (`shadows`): black, clipped to outside its element, its alpha dithered by enough to
 *    move the dark panel it lands on by half a shade (B · Δα), which no smaller alpha dither does.
 * One WebGL2 context, on an OffscreenCanvas, serves every glow; components/DitherGlow shows each result
 * in a canvas of its own. Anything that can't be drawn here answers null, and the caller falls back to CSS.
 */
import { loadArtworkImage } from "./ambient";

export type Rgb = readonly [number, number, number];
/** Premultiplied red, green, blue and alpha, each 0..1. */
export type Rgba = [number, number, number, number];
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The panel's colour (index.css --surface). */
export const SURFACE: Rgb = [13, 13, 15];

/** "#5b4bd6" (or "#abc") → [r, g, b]; black for anything else. */
export function hexOf(hex: string): Rgb {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [0, 0, 0];
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/** A CSS "r g b" triplet (an artwork palette's colours, the ambient ones) → [r, g, b]. */
export const rgbOf = (triplet: string): Rgb => {
  const [r = 0, g = 0, b = 0] = triplet.trim().split(/\s+/).map(Number);
  return [r, g, b];
};

export interface GlowStop {
  /** where along the gradient, 0..1 (CSS: the stop's percentage) */
  at: number;
  color: Rgb;
  alpha: number;
}

/** A CSS gradient, measured against the element's own box, its offset parent's, or the window. */
export interface GlowPaint {
  /** "linear": linear-gradient(angle, …); "radial": radial-gradient(rx ry at cx cy, …) */
  kind: "linear" | "radial";
  /** linear: CSS degrees (0 is to top, 90 to right, 180 to bottom) */
  angle?: number;
  /** radial: the centre, as fractions of the box */
  cx?: number;
  cy?: number;
  /** radial: the radii, as fractions of the box, or CSS px with `px` */
  rx?: number;
  ry?: number;
  px?: boolean;
  stops: ReadonlyArray<GlowStop>;
  /** mix-blend-mode: screen onto what's under it (otherwise normal) */
  blend?: "screen";
  /** what it's measured against, when not the element's own box */
  ref?: "parent" | "window";
}

export interface GlowLight {
  /** sRGB 0..255 */
  color: Rgb;
  alpha: number;
  /** the ellipse, as CSS radial-gradient(rx ry at cx cy, …) in fractions of the box */
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  /** where it's fully transparent, as a fraction of the ellipse (CSS: "transparent 72%") */
  end: number;
}

export interface GlowSpec {
  /** the cover (or a data: image) to blur */
  src?: string;
  /** or a light of one colour */
  light?: GlowLight;
  /** CSS px, as filter: blur() on the cover; 0 for none */
  blur: number;
  saturate?: number;
  brightness?: number;
  /** how the cover fills the box: stretched (background-size: 100% 100%) or cropped (cover) */
  fit?: "fill" | "cover";
  /** the box's corner radius in CSS px (a pill: half its height), applied before the blur */
  radius?: number;
  /** the cover's (or light's) alpha down the box: [y 0..1, alpha] stops, in order */
  fade?: ReadonlyArray<readonly [number, number]>;
  /** the cover (or light) fades to nothing over this many CSS px at the bottom of the box */
  fadeBottom?: number;
  /** the cover's (or light's) own opacity */
  opacity?: number;
  /** how the cover (or light) lands on what's under it */
  blend?: "screen";
  /** gradients under the cover or light (the first at the bottom), and over it */
  under?: ReadonlyArray<GlowPaint>;
  over?: ReadonlyArray<GlowPaint>;
  /** solid: all of it over this colour (sRGB 0..255), with nothing see-through left */
  base?: Rgb;
  /** added light: what drawing it normally over this colour (true: the panel's) would add there */
  add?: true | Rgb;
  /** the element's box shadows, as CSS box-shadow (black): drawn alone, outside the element */
  shadows?: ReadonlyArray<Shadow>;
  /** the element's corner radius in CSS px, for its shadows (a circle: "circle") */
  shadowRadius?: number | "circle";
  /** a coloured glow rather than a black shadow: drawn as the light it adds over the panel */
  shadowColor?: Rgb;
}

/** One shadow, as CSS box-shadow writes it (black, `alpha` its opacity), in CSS px. */
export interface Shadow {
  x: number;
  y: number;
  blur: number;
  spread?: number;
  alpha: number;
}

/**
 * The alpha dither on a shadow: half a shade of the panel's 13 (B · Δα = 0.5). A triangular dither
 * half a shade wide leaves rings of ±0.13 of a shade, which no eye finds; a smaller one leaves them.
 * Over brighter things a shadow lands on, the same dither is a fine grain their own detail hides.
 */
export const SHADOW_DITHER = 0.5 / 13;

/** How far shadows reach past their element on each side, CSS px: 3σ (σ = half the blur) past spread and offset. */
export function shadowReach(shadows: ReadonlyArray<Shadow>): { left: number; right: number; top: number; bottom: number } {
  const r = { left: 0, right: 0, top: 0, bottom: 0 };
  for (const s of shadows) {
    const out = s.blur * 1.5 + (s.spread ?? 0);
    r.left = Math.max(r.left, Math.ceil(out - s.x));
    r.right = Math.max(r.right, Math.ceil(out + s.x));
    r.top = Math.max(r.top, Math.ceil(out - s.y));
    r.bottom = Math.max(r.bottom, Math.ceil(out + s.y));
  }
  return r;
}

/** Signed distance from (x, y) to a rounded box centred on the origin (half sizes, corner radius). */
export function roundBoxDistance(x: number, y: number, hw: number, hh: number, r: number): number {
  const qx = Math.abs(x) - hw + r;
  const qy = Math.abs(y) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** An element's corner radius in CSS px, as CSS clamps it. */
export const cornerOf = (radius: number | "circle" | undefined, width: number, height: number): number =>
  radius === "circle" ? Math.min(width, height) / 2 : Math.min(radius ?? 0, width / 2, height / 2);

/** What to draw: the box in CSS px, and which part of it (plus the blur's spill) is seen. */
export interface GlowFrame {
  width: number;
  height: number;
  dpr: number;
  /** the region to draw, in box coordinates (CSS px); defaults to the box plus the blur's spill */
  view?: Box;
  /** the offset parent's box and the window, in box coordinates (CSS px), for gradients measured against them */
  parent?: Box;
  window?: Box;
  /** where the cover sits, in box coordinates (CSS px), when not over the whole box */
  srcBox?: Box;
}

/** The boxes gradients are measured against, in the element's own CSS px. */
export interface Refs {
  own: Box;
  parent?: Box;
  window?: Box;
}

const refFor = (p: GlowPaint, refs: Refs): Box => (p.ref === "parent" ? refs.parent : p.ref === "window" ? refs.window : undefined) ?? refs.own;

export interface GlowResult {
  bitmap: ImageBitmap;
  /** where the bitmap's top left sits in the box, in CSS px */
  x: number;
  y: number;
  /** its size in CSS px (device pixels / dpr) */
  width: number;
  height: number;
}

/** How far a blur spills past its box: three standard deviations, as CSS draws it. */
export const spillOf = (blur: number): number => (blur > 0 ? Math.ceil(blur * 3) : 0);

/* ---------------- colour, the CSS way (premultiplied, 0..1) ---------------- */

const premul = (s: GlowStop): Rgba => [(s.color[0] / 255) * s.alpha, (s.color[1] / 255) * s.alpha, (s.color[2] / 255) * s.alpha, s.alpha];

/** A gradient's colour at `t` along it: CSS interpolates between stops premultiplied, and holds the ends. */
export function stopsAt(stops: ReadonlyArray<GlowStop>, t: number): Rgba {
  if (!stops.length) return [0, 0, 0, 0];
  if (t <= stops[0].at) return premul(stops[0]);
  for (let i = 1; i < stops.length; i++) {
    const b = stops[i];
    if (t <= b.at) {
      const a = stops[i - 1];
      const f = b.at > a.at ? (t - a.at) / (b.at - a.at) : 1;
      const pa = premul(a), pb = premul(b);
      return [pa[0] + (pb[0] - pa[0]) * f, pa[1] + (pb[1] - pa[1]) * f, pa[2] + (pb[2] - pa[2]) * f, pa[3] + (pb[3] - pa[3]) * f];
    }
  }
  return premul(stops[stops.length - 1]);
}

/** A gradient's colour at (x, y), measured against `ref` (all in the same CSS px). */
export function paintAt(p: GlowPaint, x: number, y: number, ref: Box): Rgba {
  let t: number;
  if (p.kind === "linear") {
    // CSS: the gradient line runs through the box's centre at `angle`, just long enough to reach its corners.
    const a = ((p.angle ?? 180) * Math.PI) / 180;
    const dx = Math.sin(a);
    const dy = -Math.cos(a);
    const length = Math.abs(ref.width * dx) + Math.abs(ref.height * dy) || 1;
    t = ((x - (ref.x + ref.width / 2)) * dx + (y - (ref.y + ref.height / 2)) * dy) / length + 0.5;
  } else {
    const rx = Math.max(1e-6, p.px ? (p.rx ?? 1) : (p.rx ?? 0.5) * ref.width);
    const ry = Math.max(1e-6, p.px ? (p.ry ?? 1) : (p.ry ?? 0.5) * ref.height);
    t = Math.hypot((x - (ref.x + (p.cx ?? 0.5) * ref.width)) / rx, (y - (ref.y + (p.cy ?? 0.5) * ref.height)) / ry);
  }
  return stopsAt(p.stops, t);
}

/** `src` drawn onto `dst`, both premultiplied: normal (source-over), or mix-blend-mode: screen. */
export function blendOnto(dst: Rgba, src: Rgba, mode?: "screen"): Rgba {
  const sa = src[3], da = dst[3];
  if (mode !== "screen") {
    const k = 1 - sa;
    return [src[0] + dst[0] * k, src[1] + dst[1] * k, src[2] + dst[2] * k, sa + da * k];
  }
  // CSS compositing: co = cs·(1 − αb) + cb·(1 − αs) + αs·αb·B(Cb, Cs), with B = Cb + Cs − Cb·Cs.
  const out: Rgba = [0, 0, 0, sa + da * (1 - sa)];
  for (let i = 0; i < 3; i++) {
    const cb = da > 1e-6 ? dst[i] / da : 0;
    const cs = sa > 1e-6 ? src[i] / sa : 0;
    out[i] = src[i] * (1 - da) + dst[i] * (1 - sa) + sa * da * (cb + cs - cb * cs);
  }
  return out;
}

/** CSS filter: saturate(s) brightness(b) on a premultiplied colour. */
function colourOps(c: Rgba, s: number, b: number): Rgba {
  const a = c[3];
  if (a <= 1e-6) return [0, 0, 0, 0];
  const r = Math.min(1, c[0] / a), g = Math.min(1, c[1] / a), bl = Math.min(1, c[2] / a);
  const clamp = (v: number): number => Math.min(1, Math.max(0, v));
  const sr = clamp((0.213 + 0.787 * s) * r + (0.715 - 0.715 * s) * g + (0.072 - 0.072 * s) * bl);
  const sg = clamp((0.213 - 0.213 * s) * r + (0.715 + 0.285 * s) * g + (0.072 - 0.072 * s) * bl);
  const sb = clamp((0.213 - 0.213 * s) * r + (0.715 - 0.715 * s) * g + (0.072 + 0.928 * s) * bl);
  return [clamp(sr * b) * a, clamp(sg * b) * a, clamp(sb * b) * a, a];
}

/** The cover's (or light's) fade down the box, at y (0..1 of the box's height). */
function fadeAt(stops: ReadonlyArray<readonly [number, number]>, y: number): number {
  if (!stops.length) return 1;
  if (y <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    if (y <= stops[i][0]) {
      const [y0, a0] = stops[i - 1];
      const [y1, a1] = stops[i];
      return y1 > y0 ? a0 + ((a1 - a0) * (y - y0)) / (y1 - y0) : a1;
    }
  }
  return stops[stops.length - 1][1];
}

/**
 * Everything but the cover, and the cover once blurred, at one point of the box (CSS px): the base, the
 * gradients under, the cover or light (`source`, premultiplied, as blurred) with its colour, fade and
 * opacity, the gradients over, and for added light what it adds over its colour.
 */
export function composeAt(spec: GlowSpec, x: number, y: number, refs: Refs, source: Rgba | null): Rgba {
  const box = refs.own;
  let c: Rgba = spec.base ? [spec.base[0] / 255, spec.base[1] / 255, spec.base[2] / 255, 1] : [0, 0, 0, 0];
  for (const p of spec.under ?? []) c = blendOnto(c, paintAt(p, x, y, refFor(p, refs)), p.blend);
  if (source) {
    let s = spec.src ? colourOps(source, spec.saturate ?? 1, spec.brightness ?? 1) : source;
    let k = spec.opacity ?? 1;
    if (spec.fade?.length) k *= fadeAt(spec.fade, y / box.height);
    if (spec.fadeBottom) k *= Math.min(1, Math.max(0, (box.height - y) / spec.fadeBottom));
    if (k !== 1) s = [s[0] * k, s[1] * k, s[2] * k, s[3] * k];
    c = blendOnto(c, s, spec.blend);
  }
  for (const p of spec.over ?? []) c = blendOnto(c, paintAt(p, x, y, refFor(p, refs)), p.blend);
  if (spec.add) {
    const under = spec.add === true ? SURFACE : spec.add;
    // What drawing it normally over `under` would change there, as light added (never taken away).
    for (let i = 0; i < 3; i++) c[i] = Math.max(0, c[i] - (under[i] / 255) * c[3]);
  }
  return c;
}

/* ---------------- the grid (CPU, floating point) ---------------- */

/** A Gaussian kernel of standard deviation `sigma` (texels), normalised. */
export function gaussian(sigma: number): Float32Array {
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const k = new Float32Array(radius * 2 + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) sum += k[i + radius] = Math.exp(-(i * i) / (2 * sigma * sigma));
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return k;
}

/** Separable Gaussian blur of a premultiplied RGBA grid; outside it is transparent, as CSS pads a blur. */
export function blurGrid(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  if (sigma <= 0) return src;
  const k = gaussian(sigma);
  const r = (k.length - 1) / 2;
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let a = 0, b = 0, c = 0, d = 0;
      for (let i = -r; i <= r; i++) {
        const xx = x + i;
        if (xx < 0 || xx >= w) continue;
        const wt = k[i + r];
        const o = (y * w + xx) * 4;
        a += src[o] * wt; b += src[o + 1] * wt; c += src[o + 2] * wt; d += src[o + 3] * wt;
      }
      const o = (y * w + x) * 4;
      tmp[o] = a; tmp[o + 1] = b; tmp[o + 2] = c; tmp[o + 3] = d;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let a = 0, b = 0, c = 0, d = 0;
      for (let i = -r; i <= r; i++) {
        const yy = y + i;
        if (yy < 0 || yy >= h) continue;
        const wt = k[i + r];
        const o = (yy * w + x) * 4;
        a += tmp[o] * wt; b += tmp[o + 1] * wt; c += tmp[o + 2] * wt; d += tmp[o + 3] * wt;
      }
      const o = (y * w + x) * 4;
      out[o] = a; out[o + 1] = b; out[o + 2] = c; out[o + 3] = d;
    }
  }
  return out;
}

/** A light's premultiplied colour at (u, v) of the box: CSS's linear fade from the centre to `end`. */
export function lightAt(l: GlowLight, u: number, v: number): Rgba {
  const d = Math.hypot((u - l.cx) / l.rx, (v - l.cy) / l.ry);
  const a = l.alpha * Math.max(0, 1 - d / l.end);
  return [(l.color[0] / 255) * a, (l.color[1] / 255) * a, (l.color[2] / 255) * a, a];
}

/** How much of a texel centred at (x, y) lies inside a rounded box (w × h, corner r), all in texels. */
function insideRounded(x: number, y: number, w: number, h: number, r: number): number {
  const qx = Math.abs(x - w / 2) - (w / 2 - r);
  const qy = Math.abs(y - h / 2) - (h / 2 - r);
  const dist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  return Math.min(1, Math.max(0, 0.5 - dist));
}

/* ---------------- covers ---------------- */

const COVER_PX = 256;
const COVER_CACHE_MAX = 32;
const covers = new Map<string, Promise<ImageBitmap | null>>();

/** Release all cached cover ImageBitmaps (rebuilt lazily when the window is visible again). */
export function clearCoverBitmapCache(): void {
  for (const [k, bmp] of covers) {
    covers.delete(k);
    void bmp.then((b) => b?.close());
  }
}

/** An SVG data URL with no size of its own (ByTune's sleeves) can't be drawn: give it one. */
function sized(src: string): string {
  if (!src.startsWith("data:image/svg+xml,")) return src;
  const body = decodeURIComponent(src.slice("data:image/svg+xml,".length));
  if (/<svg[^>]*\swidth=/.test(body)) return src;
  return `data:image/svg+xml,${encodeURIComponent(body.replace("<svg", `<svg width="${COVER_PX}" height="${COVER_PX}"`))}`;
}

/** The cover, at most 256 px a side, kept for the session (the 32 newest). */
function coverBitmap(src: string): Promise<ImageBitmap | null> {
  let hit = covers.get(src);
  if (hit) {
    covers.delete(src);
    covers.set(src, hit);
    return hit;
  }
  hit = (async () => {
    const loaded = await loadArtworkImage(sized(src));
    if (!loaded) return null;
    try {
      const { naturalWidth: w, naturalHeight: h } = loaded.image;
      const scale = Math.min(1, COVER_PX / Math.max(w, h));
      return await createImageBitmap(loaded.image, {
        resizeWidth: Math.max(1, Math.round(w * scale)),
        resizeHeight: Math.max(1, Math.round(h * scale)),
        resizeQuality: "high",
      });
    } catch {
      return null;
    } finally {
      loaded.cleanup();
    }
  })();
  covers.set(src, hit);
  for (const [old, bmp] of covers) {
    if (covers.size <= COVER_CACHE_MAX) break;
    covers.delete(old);
    void bmp.then((b) => b?.close());
  }
  return hit;
}

/* ---------------- the GPU ---------------- */

const VERT = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`;

const FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_grid;
uniform vec2 u_gridSize;   // texels, padding included
uniform vec2 u_origin;     // where the canvas's top left sits, in grid texels
uniform vec2 u_scale;      // grid texels per device pixel, per axis
uniform float u_outH;      // device pixels, to turn gl_FragCoord's y downwards
uniform int u_mode;        // 0 see-through, 1 solid, 2 added light, 3 a box shadow, 4 a coloured glow
uniform vec4 u_box;        // shadow: the element's centre and half size, canvas device px
uniform float u_radius;    // shadow: its corner radius, device px
uniform float u_dither;    // shadow: the alpha dither's half width
out vec4 o;

uint pcg(uint v) {
  uint s = v * 747796405u + 2891336453u;
  uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
float rnd(uvec2 p, uint k) { return float(pcg(p.x ^ pcg(p.y ^ pcg(k)))) / 4294967295.0; }
float tri(uvec2 p, uint k) { return rnd(p, k) + rnd(p, k + 101u) - 1.0; }

vec4 bspline(vec2 g) {
  vec2 st = g - 0.5;
  vec2 i = floor(st);
  vec2 f = st - i;
  vec2 f2 = f * f, f3 = f2 * f;
  vec2 w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
  vec2 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  vec2 w2 = (1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3) / 6.0;
  vec2 w3 = f3 / 6.0;
  vec2 g0 = w0 + w1;
  vec2 g1 = w2 + w3;
  vec2 h0 = (i - 1.0 + w1 / g0 + 0.5) / u_gridSize;
  vec2 h1 = (i + 1.0 + w3 / g1 + 0.5) / u_gridSize;
  return g0.y * (g0.x * texture(u_grid, vec2(h0.x, h0.y)) + g1.x * texture(u_grid, vec2(h1.x, h0.y)))
       + g1.y * (g0.x * texture(u_grid, vec2(h0.x, h1.y)) + g1.x * texture(u_grid, vec2(h1.x, h1.y)));
}

void main() {
  vec2 dev = vec2(gl_FragCoord.x, u_outH - gl_FragCoord.y);
  vec4 c = bspline(u_origin + dev * u_scale);
  uvec2 p = uvec2(dev);
  vec3 d = vec3(tri(p, 1u), tri(p, 3u), tri(p, 5u)) / 255.0;
  if (u_mode == 1) {
    o = vec4(clamp(c.rgb + d, 0.0, 1.0), 1.0);
  } else if (u_mode == 2) {
    // Light to add: its colour over an alpha of 1/255, so a normal blend adds it (B + rgb - B/255, whole
    // shades for anything under 128); nothing to add stays exactly transparent, and undithered.
    float m = max(c.r, max(c.g, c.b));
    vec3 rgb = clamp(c.rgb + d * clamp(m * 255.0, 0.0, 1.0), 0.0, 1.0);
    o = max(rgb.r, max(rgb.g, rgb.b)) > 0.0 ? vec4(rgb, 1.0 / 255.0) : vec4(0.0);
  } else if (u_mode >= 3) {
    // Outside the element only (as CSS clips a box-shadow), smoothly over one device pixel.
    vec2 q = abs(dev - u_box.xy) - u_box.zw + u_radius;
    float dist = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - u_radius;
    float outside = clamp(dist + 0.5, 0.0, 1.0);
    if (u_mode == 3) {
      // A black shadow: the alpha dither, faded out where there's next to no shadow (the canvas's edge never shows).
      float a = c.a * outside;
      float k = u_dither * clamp(a / u_dither, 0.0, 1.0);
      o = vec4(0.0, 0.0, 0.0, clamp(a + tri(p, 7u) * k, 0.0, 1.0));
    } else {
      // A coloured glow: the light it adds, as in mode 2.
      vec3 add = c.rgb * outside;
      float m = max(add.r, max(add.g, add.b));
      vec3 rgb = clamp(add + d * clamp(m * 255.0, 0.0, 1.0), 0.0, 1.0);
      o = max(rgb.r, max(rgb.g, rgb.b)) > 0.0 ? vec4(rgb, 1.0 / 255.0) : vec4(0.0);
    }
  } else {
    float k = clamp(c.a * 255.0, 0.0, 1.0);
    float a = clamp(c.a + k * tri(p, 7u) / 255.0, 0.0, 1.0);
    o = vec4(clamp(c.rgb + d * k, 0.0, a), a);
  }
}`;

/**
 * Whether the WebGL2 OffscreenCanvas dithering pipeline should be used.
 *
 * Disabled on Linux (WebKitGTK): the shader's added-light modes (`u_mode == 2` / `4`)
 * rely on Chromium's GPU compositor allowing super-luminous premultiplied alpha
 * (`rgb > alpha`), and repeated WebGL2 `OffscreenCanvas` resizes + `transferToImageBitmap()`
 * trigger context loss, corruption, and WebKitWebProcess crashes under WebKitGTK.
 * On Linux every `DitherGlow`, `GlassBackdrop`, and `SoftShadow` uses its native CSS path instead.
 */
export function ditherGlowSupported(
  platformOverride?: string,
  hasOffscreen: boolean = typeof OffscreenCanvas !== "undefined",
): boolean {
  const plat =
    platformOverride ??
    (typeof window !== "undefined"
      ? (window as { bytune?: { platform?: string }; __BYTUNE_RUNTIME__?: { platform?: string } }).bytune?.platform ??
        (window as { __BYTUNE_RUNTIME__?: { platform?: string } }).__BYTUNE_RUNTIME__?.platform
      : undefined);
  if (plat === "linux") return false;
  return hasOffscreen;
}

interface Gpu {
  canvas: OffscreenCanvas;
  gl: WebGL2RenderingContext;
  program: WebGLProgram;
  texture: WebGLTexture;
  maxTextureSize: number;
  u: Record<string, WebGLUniformLocation | null>;
}
let gpu: Gpu | null | undefined;

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const s = gl.createShader(type);
  if (!s) return null;
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (gl.getShaderParameter(s, gl.COMPILE_STATUS)) return s;
  console.warn("[bytune] glow shader:", gl.getShaderInfoLog(s));
  return null;
}

/** The one context every glow draws with; null where WebGL2 (or an OffscreenCanvas) isn't there. */
function getGpu(): Gpu | null {
  if (!ditherGlowSupported()) return null;
  if (gpu !== undefined) {
    if (gpu && gpu.gl.isContextLost()) {
      gpu = null;
      return null;
    }
    return gpu;
  }
  gpu = null;
  try {
    if (typeof OffscreenCanvas === "undefined") return null;
    const canvas = new OffscreenCanvas(1, 1);
    canvas.addEventListener?.("webglcontextlost", (e) => {
      e.preventDefault();
      gpu = null;
    });
    const gl = canvas.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false });
    if (!gl || gl.isContextLost()) return null;
    // A software GPU composites in software too, which holds a colour to its alpha: added light would vanish.
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    if (info && /swiftshader|llvmpipe|software/i.test(String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)))) return null;
    const vs = compile(gl, gl.VERTEX_SHADER, VERT);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG);
    const program = gl.createProgram();
    if (!vs || !fs || !program) return null;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    gl.useProgram(program);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(program, "p");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const texture = gl.createTexture();
    if (!texture) return null;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const names = ["u_grid", "u_gridSize", "u_origin", "u_scale", "u_outH", "u_mode", "u_box", "u_radius", "u_dither"];
    const u = Object.fromEntries(names.map((n) => [n, gl.getUniformLocation(program, n)]));
    const maxTex = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096;
    gpu = { canvas, gl, program, texture, maxTextureSize: Math.min(8192, maxTex), u };
  } catch (err) {
    console.warn("[bytune] glow: no WebGL2:", err instanceof Error ? err.message : err);
    gpu = null;
  }
  return gpu;
}

/* ---------------- one glow ---------------- */

interface Grid {
  data: Float32Array;
  w: number;
  h: number;
  /** CSS px per texel, per axis (the box spans a whole number of texels exactly) */
  tx: number;
  ty: number;
  /** texels from the grid's corner to the box's */
  ox: number;
  oy: number;
  /** all the glow reaches, in box px: the box, and the cover's box with its blur's spill */
  reach: Box;
}

/**
 * The finished glow on a grid, premultiplied: the cover drawn small and blurred (a texel is a third of
 * the blur), or the light, then everything composed over and under it (composeAt). A grid with no cover
 * has a texel of 1/64 of the box: gradients and lights are smooth far past that. The cover fills the box,
 * or `srcBox` (box px) when it sits elsewhere; the grid takes in the box and the cover's box with the
 * blur's spill, and three texels more for the scaling up.
 */
export async function composeGrid(spec: GlowSpec, width: number, height: number, refs: Refs, srcBox?: Box): Promise<Grid | null> {
  if (spec.shadows?.length) return shadowGrid(spec.shadows, spec.shadowRadius, width, height, spec.shadowColor);
  let texel = spec.src && spec.blur > 0 ? spec.blur / 3 : Math.max(width, height) / 64;
  // Keep the grid small: a huge box with a small blur draws on a coarser grid (still far finer than the blur's falloff).
  texel = Math.max(texel, Math.max(width, height) / 160);
  // The box spans a whole number of texels: a texel is a hair under `texel` px.
  const tx = width / Math.max(2, Math.ceil(width / texel));
  const ty = height / Math.max(2, Math.ceil(height / texel));
  const cb = spec.src && srcBox ? srcBox : { x: 0, y: 0, width, height };
  const spill = spillOf(spec.src ? spec.blur : 0);
  const reach = {
    x: Math.min(0, cb.x - spill),
    y: Math.min(0, cb.y - spill),
    width: 0,
    height: 0,
  };
  reach.width = Math.max(width, cb.x + cb.width + spill) - reach.x;
  reach.height = Math.max(height, cb.y + cb.height + spill) - reach.y;
  const x0 = Math.floor(reach.x / tx) - 3;
  const y0 = Math.floor(reach.y / ty) - 3;
  const w = Math.ceil((reach.x + reach.width) / tx) + 3 - x0;
  const h = Math.ceil((reach.y + reach.height) / ty) + 3 - y0;
  const ox = -x0;
  const oy = -y0;

  let source: Float32Array | null = null;
  if (spec.src) {
    const cover = await coverBitmap(spec.src);
    if (!cover) return null;
    const cv = new OffscreenCanvas(w, h);
    const cx = cv.getContext("2d", { willReadFrequently: true });
    if (!cx) return null;
    cx.imageSmoothingEnabled = true;
    cx.imageSmoothingQuality = "high";
    // The cover's box on the grid, in texels.
    const dx = ox + cb.x / tx;
    const dy = oy + cb.y / ty;
    const dw = cb.width / tx;
    const dh = cb.height / ty;
    if (spec.fit === "cover") {
      const boxAspect = cb.width / cb.height;
      const coverAspect = cover.width / cover.height;
      let sw = cover.width, sh = cover.height;
      if (coverAspect > boxAspect) sw = cover.height * boxAspect;
      else sh = cover.width / boxAspect;
      cx.drawImage(cover, (cover.width - sw) / 2, (cover.height - sh) / 2, sw, sh, dx, dy, dw, dh);
    } else {
      cx.drawImage(cover, dx, dy, dw, dh);
    }
    let pixels: Uint8ClampedArray;
    try {
      pixels = cx.getImageData(0, 0, w, h).data;
    } catch {
      return null; // a cover the page may not read
    }
    const raw = new Float32Array(w * h * 4);
    const r = spec.radius ? Math.min(spec.radius / tx, dw / 2, dh / 2) : 0;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        const a = (pixels[o + 3] / 255) * (r > 0 ? insideRounded(x + 0.5 - dx, y + 0.5 - dy, dw, dh, r) : 1);
        raw[o] = (pixels[o] / 255) * a;
        raw[o + 1] = (pixels[o + 1] / 255) * a;
        raw[o + 2] = (pixels[o + 2] / 255) * a;
        raw[o + 3] = a;
      }
    source = blurGrid(raw, w, h, spec.blur > 0 ? spec.blur / texel : 0);
  }

  const data = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      // The texel's centre in box px; past the box, gradients and lights carry on.
      const bx = (x - ox + 0.5) * tx;
      const by = (y - oy + 0.5) * ty;
      const o = (y * w + x) * 4;
      let s: Rgba | null = null;
      if (source) s = [source[o], source[o + 1], source[o + 2], source[o + 3]];
      else if (spec.light) s = lightAt(spec.light, bx / width, by / height);
      data.set(composeAt(spec, bx, by, refs, s), o);
    }
  return { data, w, h, tx, ty, ox, oy, reach };
}

/**
 * An element's box shadows on a grid (a texel a third of the smallest σ): each shadow's spread box,
 * offset, blurred as CSS blurs it (a Gaussian of half the blur radius), the shadows layered as blacks.
 * Alpha only; the shader clips it to outside the element and dithers it. Exported for the tests.
 */
export function shadowGrid(shadows: ReadonlyArray<Shadow>, radius: number | "circle" | undefined, width: number, height: number, color?: Rgb): Grid {
  const reach = shadowReach(shadows);
  const sigmaMin = Math.min(...shadows.map((s) => Math.max(0.5, s.blur / 2)));
  const texel = Math.max(sigmaMin / 3, Math.max(width, height) / 160, 0.5);
  const tx = width / Math.max(2, Math.ceil(width / texel));
  const ty = height / Math.max(2, Math.ceil(height / texel));
  const x0 = Math.floor(-reach.left / tx) - 3;
  const y0 = Math.floor(-reach.top / ty) - 3;
  const w = Math.ceil((width + reach.right) / tx) + 3 - x0;
  const h = Math.ceil((height + reach.bottom) / ty) + 3 - y0;
  const ox = -x0;
  const oy = -y0;
  const corner = cornerOf(radius, width, height);
  const keep = new Float32Array(w * h).fill(1); // what passes every shadow: Π(1 − α · blurred)
  for (const s of shadows) {
    const spread = s.spread ?? 0;
    const hw = Math.max(0, width / 2 + spread);
    const hh = Math.max(0, height / 2 + spread);
    const r = Math.max(0, Math.min(corner + spread, hw, hh));
    const box = new Float32Array(w * h * 4);
    const t = Math.min(tx, ty);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        // The texel's centre from the shadow box's centre (CSS px): how much of the texel it covers.
        const d = roundBoxDistance((x - ox + 0.5) * tx - width / 2 - s.x, (y - oy + 0.5) * ty - height / 2 - s.y, hw, hh, r);
        box[(y * w + x) * 4 + 3] = Math.min(1, Math.max(0, 0.5 - d / t));
      }
    const blurred = s.blur > 0 ? blurGrid(box, w, h, s.blur / 2 / t) : box;
    for (let i = 0; i < w * h; i++) keep[i] *= 1 - s.alpha * Math.min(1, blurred[i * 4 + 3]);
  }
  const data = new Float32Array(w * h * 4);
  // A coloured glow is what it adds over the panel: CSS's src-over there is the panel plus α·(colour − panel).
  const add = color ? color.map((c, k) => Math.max(0, c - SURFACE[k]) / 255) : null;
  for (let i = 0; i < w * h; i++) {
    const a = 1 - keep[i];
    if (add) for (let k = 0; k < 3; k++) data[i * 4 + k] = add[k] * a;
    data[i * 4 + 3] = a;
  }
  const reachBox = { x: -reach.left, y: -reach.top, width: width + reach.left + reach.right, height: height + reach.top + reach.bottom };
  return { data, w, h, tx, ty, ox, oy, reach: reachBox };
}

/**
 * Draws a glow for a box `width` × `height` CSS px at `dpr`: the part of it inside `view` (by default
 * all it reaches, or for a solid one its own box), as a bitmap of exactly that many device pixels. Null
 * when it can't be drawn here.
 */
export async function renderGlow(spec: GlowSpec, frame: GlowFrame): Promise<GlowResult | null> {
  const { width, height, dpr } = frame;
  if (!(width > 0 && height > 0 && dpr > 0)) return null;
  const g = getGpu();
  if (!g) return null;
  const own = { x: 0, y: 0, width, height };
  const built = await composeGrid(spec, width, height, { own, parent: frame.parent, window: frame.window }, frame.srcBox);
  if (!built) return null;
  const full = built.reach;
  // A solid picture covers its own box and no more (past it, it would paint over its neighbours).
  const v = frame.view ?? (spec.base ? own : full);
  // Only what can be seen: the view, inside the glow's own reach.
  const x0 = Math.max(v.x, full.x);
  const y0 = Math.max(v.y, full.y);
  const x1 = Math.min(v.x + v.width, full.x + full.width);
  const y1 = Math.min(v.y + v.height, full.y + full.height);
  // Whole device pixels, starting on one: the canvas maps 1:1 onto the screen, so the dither survives.
  const dx0 = Math.floor(x0 * dpr);
  const dy0 = Math.floor(y0 * dpr);
  const outW = Math.ceil(x1 * dpr) - dx0;
  const outH = Math.ceil(y1 * dpr) - dy0;
  const { gl, canvas, texture, maxTextureSize, u } = g;
  if (gl.isContextLost()) {
    gpu = null;
    return null;
  }
  if (outW <= 0 || outH <= 0 || outW > maxTextureSize || outH > maxTextureSize) return null;
  if (built.w > maxTextureSize || built.h > maxTextureSize) return null;

  try {
    canvas.width = outW;
    canvas.height = outH;
    gl.viewport(0, 0, outW, outH);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, built.w, built.h, 0, gl.RGBA, gl.FLOAT, built.data);
    gl.uniform1i(u.u_grid, 0);
    gl.uniform2f(u.u_gridSize, built.w, built.h);
    // Box CSS px → grid texels: the box's corner is texel (ox, oy).
    gl.uniform2f(u.u_origin, built.ox + dx0 / dpr / built.tx, built.oy + dy0 / dpr / built.ty);
    gl.uniform1f(u.u_outH, outH);
    gl.uniform1i(u.u_mode, spec.shadows?.length ? (spec.shadowColor ? 4 : 3) : spec.base ? 1 : spec.add ? 2 : 0);
    if (spec.shadows?.length) {
      // The element's box in the canvas's device pixels (the canvas starts at dx0, dy0 of the box).
      gl.uniform4f(u.u_box, (width / 2) * dpr - dx0, (height / 2) * dpr - dy0, (width / 2) * dpr, (height / 2) * dpr);
      gl.uniform1f(u.u_radius, cornerOf(spec.shadowRadius, width, height) * dpr);
      gl.uniform1f(u.u_dither, SHADOW_DITHER);
    }
    // One device pixel is 1/dpr CSS px: the shader steps the grid by that, per axis.
    gl.uniform2f(u.u_scale, 1 / dpr / built.tx, 1 / dpr / built.ty);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (gl.isContextLost()) {
      gpu = null;
      return null;
    }
    return { bitmap: canvas.transferToImageBitmap(), x: dx0 / dpr, y: dy0 / dpr, width: outW / dpr, height: outH / dpr };
  } catch {
    gpu = null;
    return null;
  }
}
