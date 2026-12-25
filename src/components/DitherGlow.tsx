/**
 * Light and shade drawn without banding (lib/ditherGlow): a cover blurred into light, a light of one
 * colour, CSS-like gradients, or all of them over a solid colour. The element keeps its own class
 * (position, size, opacity, transitions); what's drawn, with the spill of a blur past the box, is a
 * canvas inside it, mapped 1:1 onto device pixels so the dither survives. It redraws when its
 * size changes: a cover once the resize settles, gradients and lights every frame (a dragged panel's
 * glass keeps up). Where it can't be drawn (no WebGL2, a cover the page can't read) the element falls
 * back to the CSS it replaced.
 */
import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { ditherGlowSupported, renderGlow, type Box, type GlowPaint, type GlowSpec, type Rgb } from "../lib/ditherGlow";
import { isLinux } from "../lib/platform";

const REDRAW_MS = 120;
/** Caps CSS fallback Gaussian blur radius on Linux WebKitGTK so huge blurred backdrops
 * (e.g. 2500x580 CoverGlow or fullscreen NowPlaying) don't stall software/compositor passes. */
export const LINUX_MAX_CSS_BLUR_PX = 24;

const cssColor = (c: Rgb, alpha: number): string => `rgb(${c[0]} ${c[1]} ${c[2]} / ${alpha})`;

function cssPaint(p: GlowPaint): string {
  const stops = p.stops.map((s) => `${cssColor(s.color, s.alpha)} ${s.at * 100}%`).join(", ");
  if (p.kind === "linear") return `linear-gradient(${p.angle ?? 180}deg, ${stops})`;
  const size = p.px ? `${p.rx}px ${p.ry}px` : `${(p.rx ?? 0.5) * 100}% ${(p.ry ?? 0.5) * 100}%`;
  return `radial-gradient(${size} at ${(p.cx ?? 0.5) * 100}% ${(p.cy ?? 0.5) * 100}%, ${stops})`;
}

/** Builds a CSS mask-image gradient matching `spec.fade` and/or `spec.fadeBottom`. */
export function buildFadeMask(spec: Pick<GlowSpec, "fade" | "fadeBottom">): string | undefined {
  if (spec.fade?.length) {
    const stops = spec.fade.map(([y, a]) => `rgb(0 0 0 / ${a}) ${(y * 100).toFixed(2)}%`).join(", ");
    return `linear-gradient(180deg, ${stops})`;
  }
  if (spec.fadeBottom && spec.fadeBottom > 0) {
    return `linear-gradient(180deg, #000 0%, #000 calc(100% - ${spec.fadeBottom}px), transparent 100%)`;
  }
  return undefined;
}

export interface FallbackLayers {
  /** Applied to the outer element (base + under gradients, or single-layer style). */
  outer: CSSProperties;
  /** Blurred image layer when `spec.src` is combined with base/under/over/fade. */
  srcLayer?: CSSProperties;
  /** Optional over-gradient scrim layer drawn above `srcLayer`. */
  overLayer?: CSSProperties;
}

/** The CSS a glow replaced: what shows where WebGL2 dithering isn't used. */
export function buildFallbackLayers(spec: GlowSpec, opts?: { maxBlur?: number }): FallbackLayers {
  // A shadow's CSS stays on its element (it's only dropped once DitherGlow is drawn).
  if (spec.shadows?.length) return { outer: {} };
  const mask = buildFadeMask(spec);
  const maskStyle: CSSProperties = mask ? { maskImage: mask, WebkitMaskImage: mask } : {};

  if (spec.src) {
    const blurPx = opts?.maxBlur !== undefined ? Math.min(spec.blur, opts.maxBlur) : spec.blur;
    const srcCss: CSSProperties = {
      backgroundImage: `url(${JSON.stringify(spec.src)})`,
      backgroundPosition: "center",
      backgroundRepeat: "no-repeat",
      backgroundSize: spec.fit === "cover" ? "cover" : "100% 100%",
      borderRadius: spec.radius,
      filter: `blur(${blurPx}px) saturate(${spec.saturate ?? 1}) brightness(${spec.brightness ?? 1})`,
      opacity: spec.opacity,
    };
    const hasUnder = !!spec.under?.length;
    const hasOver = !!spec.over?.length;
    if (!hasUnder && !hasOver) {
      // CSS applies `filter` before `mask-image`, so placing both directly on the outer
      // element smoothly fades the blurred cover without extra wrapper nodes.
      return { outer: { ...srcCss, ...maskStyle } };
    }
    const underLayers = [...(spec.under ?? [])].reverse().map(cssPaint);
    const overLayers = [...(spec.over ?? [])].reverse().map(cssPaint);
    return {
      outer: {
        backgroundImage: underLayers.join(", ") || undefined,
        backgroundColor: spec.base ? cssColor(spec.base, 1) : undefined,
      },
      srcLayer: {
        position: "absolute",
        inset: 0,
        pointerEvents: "none",
        ...srcCss,
        ...maskStyle,
      },
      ...(overLayers.length
        ? {
            overLayer: {
              position: "absolute",
              inset: 0,
              pointerEvents: "none",
              backgroundImage: overLayers.join(", "),
            },
          }
        : {}),
    };
  }

  // CSS lists background layers top first.
  const layers = [...(spec.over ?? [])].reverse().map(cssPaint);
  if (spec.light) {
    const { color, alpha, cx, cy, rx, ry, end } = spec.light;
    layers.push(`radial-gradient(${rx * 100}% ${ry * 100}% at ${cx * 100}% ${cy * 100}%, ${cssColor(color, alpha * (spec.opacity ?? 1))}, transparent ${end * 100}%)`);
  }
  layers.push(...[...(spec.under ?? [])].reverse().map(cssPaint));
  return {
    outer: {
      backgroundImage: layers.join(", ") || undefined,
      backgroundColor: spec.base ? cssColor(spec.base, 1) : undefined,
      ...maskStyle,
    },
  };
}

export function DitherGlow({
  spec,
  className,
  style,
  active = true,
  clip,
  clipMargin = 0,
  coverAt,
}: {
  spec: GlowSpec;
  className?: string;
  style?: CSSProperties;
  /** draws only once true (a glow shown on hover needn't be drawn for every card up front) */
  active?: boolean;
  /** "parent": only the part inside the parent's box is drawn (it clips the rest anyway) */
  clip?: "parent";
  /** with clip: this much more of the parent's size on every side (for a glow that moves about) */
  clipMargin?: number;
  /** the cover drawn over another element's box (grown `scale` times about its centre), not this one's */
  coverAt?: { el: RefObject<HTMLElement | null>; scale?: number };
}) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(() => !ditherGlowSupported());
  const [place, setPlace] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const key = JSON.stringify(spec);

  useEffect(() => {
    // Somewhere without a supported GPU canvas (Linux WebKitGTK, software GPU, test DOM): the CSS it replaced.
    if (!ditherGlowSupported() || typeof ResizeObserver === "undefined") {
      setFailed(true);
      return;
    }
    setFailed(false);
    const el = host.current;
    if (!el || !active) return;
    let live = true;
    let timer = 0;
    let frame = 0;
    let drawn = "";
    let busy = false;
    let again = false;
    const paints = [...(spec.under ?? []), ...(spec.over ?? [])];
    const byParent = paints.some((p) => p.ref === "parent");
    const byWindow = paints.some((p) => p.ref === "window");
    const parentBox = (): Box | undefined => {
      const parent = el.offsetParent as HTMLElement | null;
      return parent ? { x: -el.offsetLeft, y: -el.offsetTop, width: parent.clientWidth, height: parent.clientHeight } : undefined;
    };
    const windowBox = (): Box => {
      const r = el.getBoundingClientRect();
      return { x: -r.left, y: -r.top, width: window.innerWidth, height: window.innerHeight };
    };
    const coverBox = (): Box | undefined => {
      const at = coverAt?.el.current;
      if (!at) return undefined;
      const r = at.getBoundingClientRect();
      const h = el.getBoundingClientRect();
      const s = el.offsetWidth ? h.width / el.offsetWidth : 1; // a scaled ancestor (the launch)
      const k = coverAt?.scale ?? 1;
      const w = r.width / s, hh = r.height / s;
      return { x: (r.left - h.left) / s - (w * (k - 1)) / 2, y: (r.top - h.top) / s - (hh * (k - 1)) / 2, width: w * k, height: hh * k };
    };
    const draw = async (): Promise<void> => {
      if (busy) {
        again = true;
        return;
      }
      const cs = getComputedStyle(el);
      const width = parseFloat(cs.width);
      const height = parseFloat(cs.height);
      const dpr = window.devicePixelRatio || 1;
      const seen = clip === "parent" ? parentBox() : undefined;
      const view = seen && clipMargin
        ? { x: seen.x - seen.width * clipMargin, y: seen.y - seen.height * clipMargin, width: seen.width * (1 + 2 * clipMargin), height: seen.height * (1 + 2 * clipMargin) }
        : seen;
      const parent = byParent ? parentBox() : undefined;
      const win = byWindow ? windowBox() : undefined;
      const srcBox = coverBox();
      const box = (b?: Box): string => (b ? `${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.width)}x${Math.round(b.height)}` : "");
      const sig = `${width}x${height}@${dpr}|${box(view)}|${box(parent)}|${box(win)}|${box(srcBox)}`;
      if (!(width > 0 && height > 0) || sig === drawn) return;
      busy = true;
      try {
        const out = await renderGlow(spec, { width, height, dpr, view, parent, window: win, srcBox });
        if (!live) {
          out?.bitmap.close();
          return;
        }
        if (!out) {
          setFailed(true);
          return;
        }
        const c = canvas.current;
        if (!c) {
          out.bitmap.close();
          return;
        }
        const cx = c.getContext("bitmaprenderer");
        if (!cx) {
          out.bitmap.close();
          setFailed(true);
          return;
        }
        // Onto whole device pixels where the box itself sits between two (no scaling transform on it).
        const rect = el.getBoundingClientRect();
        const unscaled = Math.abs(rect.width - width) < 0.5;
        const shiftX = unscaled ? (Math.round(rect.left * dpr) - rect.left * dpr) / dpr : 0;
        const shiftY = unscaled ? (Math.round(rect.top * dpr) - rect.top * dpr) / dpr : 0;
        c.width = out.bitmap.width;
        c.height = out.bitmap.height;
        cx.transferFromImageBitmap(out.bitmap);
        setPlace({ x: out.x + shiftX, y: out.y + shiftY, width: out.width, height: out.height });
        drawn = sig;
      } catch {
        if (live) setFailed(true);
      } finally {
        busy = false;
        if (again && live) {
          again = false;
          void draw();
        }
      }
    };
    void draw();
    // A cover's blur takes a moment, so it waits for a resize to settle; gradients and lights keep up.
    const soon = (): void => {
      if (spec.src) {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => void draw(), REDRAW_MS);
      } else if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          void draw();
        });
      }
    };
    const ro = new ResizeObserver(soon);
    ro.observe(el);
    if ((clip === "parent" || byParent) && el.offsetParent) ro.observe(el.offsetParent);
    if (byWindow) window.addEventListener("resize", soon);
    if (coverAt?.el.current) ro.observe(coverAt.el.current);
    return () => {
      live = false;
      ro.disconnect();
      window.removeEventListener("resize", soon);
      window.clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
    // `key` stands for the spec's contents.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, active, clip, clipMargin]);

  if (failed) {
    const fb = buildFallbackLayers(spec, isLinux ? { maxBlur: LINUX_MAX_CSS_BLUR_PX } : undefined);
    if (!fb.srcLayer && !fb.overLayer) {
      return <div aria-hidden className={className} style={{ ...style, ...fb.outer }} />;
    }
    return (
      <div aria-hidden className={className} style={{ ...style, ...fb.outer }}>
        {fb.srcLayer && <div aria-hidden style={fb.srcLayer} />}
        {fb.overLayer && <div aria-hidden style={fb.overLayer} />}
      </div>
    );
  }
  return (
    <div ref={host} aria-hidden className={className} style={style} data-drawn={place ? "" : undefined}>
      <canvas
        ref={canvas}
        style={{
          position: "absolute",
          pointerEvents: "none",
          left: place?.x ?? 0,
          top: place?.y ?? 0,
          width: place?.width ?? 0,
          height: place?.height ?? 0,
          visibility: place ? "visible" : "hidden",
        }}
      />
    </div>
  );
}
