/**
 * Frosted glass drawn rather than blurred (lib/ditherGlow), for the panels that sit straight on the
 * window: what the glass shows of the window behind it (the artwork's colours, .ambient-root),
 * saturated as the blur saturated it, then the glass's own tint and sheen, as one solid picture. A
 * backdrop blur hands back 8-bit steps of the glow behind, and a see-through sheen blended over it
 * steps again; nothing but the window is ever behind these panels, so the picture is the same glass.
 * Only with liquid glass on and blur not reduced: the other two looks are solid fills already. The
 * panel takes `glass-drawn` (index.css) while it's drawn, which drops its blur and fill.
 */
import { useSyncExternalStore } from "react";
import { DitherGlow } from "./DitherGlow";
import { ambientNow, watchAmbient } from "../lib/ambient";
import { useSettings } from "../stores/settings";
import { ditherGlowSupported, rgbOf, type GlowPaint, type GlowSpec, type Rgb } from "../lib/ditherGlow";

/** .glass-pill (the side panels) or .chrome-glass (the top bar). */
export type GlassRecipe = "pill" | "chrome";

export const useGlassDrawn = (): boolean => {
  const enabled = useSettings((s) => s.liquidGlass && !s.reduceDynamicBlur);
  return enabled && ditherGlowSupported();
};

/** CSS saturate(s) on one colour. */
export function saturated([r, g, b]: Rgb, s: number): Rgb {
  const c = (v: number): number => Math.min(255, Math.max(0, v));
  return [
    c((0.213 + 0.787 * s) * r + (0.715 - 0.715 * s) * g + (0.072 - 0.072 * s) * b),
    c((0.213 - 0.213 * s) * r + (0.715 + 0.285 * s) * g + (0.072 - 0.072 * s) * b),
    c((0.213 - 0.213 * s) * r + (0.715 - 0.715 * s) * g + (0.072 + 0.928 * s) * b),
  ];
}

const WHITE: Rgb = [255, 255, 255];
const glow = (cx: number, cy: number, rx: number, ry: number, color: Rgb, alpha: number, end: number): GlowPaint => ({
  kind: "radial",
  ref: "window",
  px: true,
  cx,
  cy,
  rx,
  ry,
  stops: [
    { at: 0, color, alpha },
    { at: end, color, alpha: 0 },
  ],
});
const flat = (color: Rgb, alpha: number): GlowPaint => ({ kind: "linear", stops: [{ at: 0, color, alpha }] });

/** The glass over the window's background, as index.css draws them (.ambient-root, .glass-pill, .chrome-glass). */
export function glassSpec(recipe: GlassRecipe, primary: string, secondary: string): GlowSpec {
  const sat = recipe === "pill" ? 1.5 : 1.4;
  const a0 = saturated(rgbOf(primary), sat);
  const a1 = saturated(rgbOf(secondary), sat);
  // .ambient-root's glows, the bottom one first (CSS lists layers top first), on its black.
  const behind = [glow(0.5, 1.22, 1500, 860, a0, 0.045, 0.62), glow(0.94, -0.1, 1000, 680, a1, 0.08, 0.58), glow(0.12, -0.14, 1200, 760, a0, 0.1, 0.62)];
  const glass =
    recipe === "pill"
      ? [flat([18, 18, 18], 0.4), { kind: "linear", angle: 165, stops: [{ at: 0, color: WHITE, alpha: 0.045 }, { at: 0.55, color: WHITE, alpha: 0.015 }] } satisfies GlowPaint]
      : [flat([0, 0, 0], 0.72)];
  return { blur: 0, base: [0, 0, 0], under: [...behind, ...glass] };
}

export function GlassBackdrop({ recipe }: { recipe: GlassRecipe }) {
  const drawn = useGlassDrawn();
  const palette = useSyncExternalStore(watchAmbient, ambientNow);
  if (!drawn) return null;
  return <DitherGlow className="glass-backdrop" spec={glassSpec(recipe, palette.primary, palette.secondary)} />;
}
