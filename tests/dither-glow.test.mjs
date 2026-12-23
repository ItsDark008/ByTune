/**
 * The banding-free renderer's CSS maths (src/lib/ditherGlow.ts) and the sleeves' dither
 * (src/lib/smoothCovers.ts): gradients measured as CSS measures them, stops mixed premultiplied, screen
 * blended as CSS blends, a solid picture that meets the panel exactly, light added that leaves the
 * panel's own share out, and a dither that is unbiased and never more than a shade off.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `export * from "./src/lib/ditherGlow"; export { ditherTo8 } from "./src/lib/smoothCovers"; export { mixOklab } from "./src/lib/coverColor";`,
    resolveDir: root,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  logLevel: "silent",
});
const url = `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`;
const { SURFACE, rgbOf, hexOf, stopsAt, paintAt, blendOnto, composeAt, ditherTo8, shadowReach, shadowGrid, roundBoxDistance, mixOklab } = await import(url);

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
const box = (width, height) => ({ x: 0, y: 0, width, height });
const grey = (v) => [v, v, v];
// A paint whose colour is its own position along it (0 → black, 1 → white): reads back t.
const ramp = (p) => ({ ...p, stops: [{ at: 0, color: [0, 0, 0], alpha: 1 }, { at: 1, color: [255, 255, 255], alpha: 1 }] });
const tAt = (p, x, y, ref) => paintAt(ramp(p), x, y, ref)[0];

test("the panel colour here is tokens.css's --surface", () => {
  const css = readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");
  const m = /--surface:\s*(\d+)\s+(\d+)\s+(\d+);/.exec(css);
  assert.deepEqual(SURFACE, m.slice(1).map(Number));
  assert.deepEqual(rgbOf(" 30 215 96 "), [30, 215, 96]);
});

test("linear gradients run as CSS runs them: through the centre, corner to corner", () => {
  const ref = box(300, 600);
  // to top: 0 at the foot, 1 at the head
  close(tAt({ kind: "linear", angle: 0 }, 150, 600, ref), 0);
  close(tAt({ kind: "linear", angle: 0 }, 150, 0, ref), 1);
  // 165deg points down and a little right: the top left corner starts it, the bottom right ends it
  close(tAt({ kind: "linear", angle: 165 }, 0, 0, ref), 0);
  close(tAt({ kind: "linear", angle: 165 }, 300, 600, ref), 1);
  // 90deg: left to right, whatever the height
  close(tAt({ kind: "linear", angle: 90 }, 75, 13, ref), 0.25);
});

test("radial gradients: the centre and radii are fractions of the box, or px", () => {
  const ref = box(400, 200);
  const p = { kind: "radial", cx: 0, cy: 1, rx: 1.1, ry: 0.95 };
  close(tAt(p, 0, 200, ref), 0);
  close(tAt(p, 440, 200, ref), 1);
  close(tAt(p, 0, 200 - 190, ref), 1);
  const px = { kind: "radial", cx: 0.5, cy: 0.5, rx: 50, ry: 25, px: true };
  close(tAt(px, 250, 100, ref), 1);
  close(tAt(px, 200, 125, ref), 1);
  // measured against another box (the window): its own offset counts
  close(tAt({ kind: "radial", cx: 0, cy: 0, rx: 100, ry: 100, px: true }, 0, 0, { x: -60, y: -80, width: 1000, height: 800 }), 1);
});

test("stops mix premultiplied, and the ends hold", () => {
  const stops = [
    { at: 0.2, color: [255, 0, 0], alpha: 1 },
    { at: 0.6, color: [0, 0, 255], alpha: 0 },
  ];
  assert.deepEqual(stopsAt(stops, 0), [1, 0, 0, 1]);
  assert.deepEqual(stopsAt(stops, 1), [0, 0, 0, 0]);
  const mid = stopsAt(stops, 0.4);
  // Halfway to transparent blue: half the red, no blue at all (premultiplied), half the alpha.
  close(mid[0], 0.5);
  close(mid[2], 0);
  close(mid[3], 0.5);
});

test("screen lands as CSS mix-blend-mode: screen does", () => {
  const base = [0.2, 0.4, 0.6, 1];
  const light = [0.3 * 0.5, 0.6 * 0.5, 0.9 * 0.5, 0.5];
  const out = blendOnto(base, light, "screen");
  // over an opaque backdrop: cb + αs·cs·(1 − cb)
  for (let i = 0; i < 3; i++) close(out[i], base[i] + light[i] * (1 - base[i]), 1e-12);
  close(out[3], 1);
  // normal: source-over
  const over = blendOnto(base, light);
  for (let i = 0; i < 3; i++) close(over[i], light[i] + base[i] * 0.5, 1e-12);
});

test("a solid header meets the panel exactly at its foot, darker on the words' side above it", () => {
  const S = SURFACE;
  const shade = [
    { kind: "radial", cx: 0, cy: 1, rx: 1.1, ry: 0.95, stops: [{ at: 0, color: [0, 0, 0], alpha: 0.55 }, { at: 0.62, color: [0, 0, 0], alpha: 0 }] },
    { kind: "linear", angle: 0, stops: [{ at: 0, color: S, alpha: 1 }, { at: 0.16, color: S, alpha: 0.9 }, { at: 0.48, color: S, alpha: 0.4 }, { at: 1, color: S, alpha: 0.08 }] },
  ];
  const spec = { blur: 0, base: S, under: shade };
  const refs = { own: box(1000, 500) };
  const foot = composeAt(spec, 10, 500, refs, null);
  for (let i = 0; i < 3; i++) close(foot[i], S[i] / 255, 1e-12);
  close(foot[3], 1);
  const words = composeAt(spec, 10, 350, refs, null);
  assert.ok(words[0] < S[0] / 255, "the lower left is darker than the panel");
  const far = composeAt(spec, 990, 10, refs, null);
  close(far[0], S[0] / 255, 1e-12);
});

test("added light leaves out what drawing it over the panel would have kept of the panel", () => {
  const spec = { blur: 0, add: true, under: [{ kind: "linear", stops: [{ at: 0, color: [200, 100, 50], alpha: 0.5 }] }] };
  const c = composeAt(spec, 0, 0, { own: box(10, 10) }, null);
  const over = (v, s) => (v / 255) * 0.5 + (s / 255) * 0.5;
  // panel + added light = the light drawn normally over the panel
  close(SURFACE[0] / 255 + c[0], over(200, SURFACE[0]), 1e-12);
  close(SURFACE[2] / 255 + c[2], over(50, SURFACE[2]), 1e-12);
  // and never takes light away
  const dark = composeAt({ blur: 0, add: true, under: [{ kind: "linear", stops: [{ at: 0, color: [0, 0, 0], alpha: 0.9 }] }] }, 0, 0, { own: box(10, 10) }, null);
  assert.deepEqual(dark.slice(0, 3), [0, 0, 0]);
});

test("the cover's own colour, fade and opacity apply to it alone", () => {
  const spec = { blur: 10, src: "x", saturate: 1, brightness: 1, opacity: 0.5, fade: [[0, 1], [1, 0]], base: grey(0) };
  const top = composeAt(spec, 0, 0, { own: box(10, 100) }, [1, 1, 1, 1]);
  const bottom = composeAt(spec, 0, 100, { own: box(10, 100) }, [1, 1, 1, 1]);
  close(top[0], 0.5);
  close(bottom[0], 0);
  close(bottom[3], 1, 1e-12);
});

test("the sleeves' dither is unbiased, never more than a shade off, and leaves exact shades alone", () => {
  const n = 20000;
  const src = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) src.set([13.3 / 255, 100.5 / 255, 0, 1], i * 4);
  const out = new Uint8ClampedArray(n * 4);
  ditherTo8(src, out);
  let r = 0, g = 0;
  for (let i = 0; i < n; i++) {
    const R = out[i * 4], G = out[i * 4 + 1];
    // a triangular ±1 dither before rounding: within a shade of the nearest
    assert.ok(Math.abs(R - 13.3) < 1.5 && Math.abs(G - 100.5) < 1.5, `${R} ${G}`);
    r += R;
    g += G;
  }
  close(r / n, 13.3, 0.03);
  close(g / n, 100.5, 0.03);
  for (let i = 0; i < n; i++) assert.equal(out[i * 4 + 2], 0, "black stays black");
  assert.equal(out[3], 255);
  const flat = new Uint8ClampedArray(4);
  ditherTo8([13 / 255 + 1e-5, 1, 0.5 + 0.3 / 255, 1], flat);
  assert.equal(flat[0], 13, "a flat fill stays flat");
  assert.equal(flat[1], 255, "white stays white");
});

test("a shadow reaches as far as CSS draws it: three σ (half the blur) past its spread and offset", () => {
  // the menu's 0 22px 50px -14px: 75 − 14 = 61 out, then the 22px drop
  assert.deepEqual(shadowReach([{ x: 0, y: 22, blur: 50, spread: -14, alpha: 0.78 }]), { left: 61, right: 61, top: 39, bottom: 83 });
  close(roundBoxDistance(60, 0, 50, 50, 10), 10);
  close(roundBoxDistance(0, 0, 50, 50, 10), -50);
  close(roundBoxDistance(50, 50, 50, 50, 10), (Math.SQRT2 - 1) * 10, 1e-9);
});

test("a shadow's grid: the box's alpha under it, half at its blurred edge, nothing past its reach", () => {
  const g = shadowGrid([{ x: 0, y: 10, blur: 20, alpha: 0.5 }], 0, 100, 100);
  // The texel nearest a point of the box (CSS px): its alpha, and where its centre really is.
  const texel = (x, y) => {
    const gx = Math.round(x / g.tx - 0.5 + g.ox);
    const gy = Math.round(y / g.ty - 0.5 + g.oy);
    return { a: g.data[(gy * g.w + gx) * 4 + 3], y: (gy - g.oy + 0.5) * g.ty };
  };
  // CSS blurs a box's edge into a normal CDF of σ = half the blur (Abramowitz–Stegun's erf).
  const erf = (z) => {
    const t = 1 / (1 + 0.3275911 * Math.abs(z));
    return Math.sign(z) * (1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z));
  };
  const phi = (z) => 0.5 * (1 + erf(z / Math.SQRT2));
  close(texel(50, 60).a, 0.5, 0.01);
  const edge = texel(50, 110); // the shadow box's foot (the box dropped 10px)
  close(edge.a, 0.5 * phi((110 - edge.y) / 10), 0.02);
  close(texel(50, 145).a, 0, 0.01);
  assert.ok(g.reach.y + g.reach.height >= 100 + 40, "reaches below the box");
  // A coloured glow is the light it adds over the panel: α · (colour − panel).
  const c = shadowGrid([{ x: 0, y: 0, blur: 10, alpha: 1 }], 0, 40, 40, [200, 100, 13]);
  const i = (Math.round(20 / c.ty - 0.5 + c.oy) * c.w + Math.round(20 / c.tx - 0.5 + c.ox)) * 4;
  close(c.data[i], (200 - SURFACE[0]) / 255, 0.01);
  close(c.data[i + 1], (100 - SURFACE[1]) / 255, 0.01);
  close(c.data[i + 2], 0, 1e-9);
});

test("a category's colours: hex parsed, mixed in OKLab as CSS color-mix mixes", () => {
  assert.deepEqual(hexOf("#5b4bd6"), [91, 75, 214]);
  assert.deepEqual(hexOf("#abc"), [170, 187, 204]);
  assert.deepEqual(hexOf("nope"), [0, 0, 0]);
  const a = [91, 75, 214], b = [8, 8, 10];
  mixOklab(a, b, 1).forEach((v, k) => close(v, a[k], 0.01));
  mixOklab(a, b, 0).forEach((v, k) => close(v, b[k], 0.01));
  // OKLab's middle of black and white is a light grey (perceptual), well above sRGB's 127.5 for linear light… and below white.
  const mid = mixOklab([255, 255, 255], [0, 0, 0], 0.5);
  assert.ok(mid[0] > 90 && mid[0] < 140 && Math.abs(mid[0] - mid[2]) < 0.5, `${mid}`);
});
