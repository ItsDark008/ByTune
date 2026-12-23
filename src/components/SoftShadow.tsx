/**
 * An element's outer box-shadow drawn without rings: CSS draws a shadow's blur as an 8-bit alpha with
 * no dither, and over a flat dark panel every step of it shows. lib/ditherGlow draws the same shadow
 * (`shadows`) with its alpha dithered; lib/softShadow keeps a black one as a picture, one per size,
 * shared by every element that size. A coloured glow is the light it adds (`color`), which a PNG can't
 * carry (it keeps colour unpremultiplied): it stays a canvas, drawn the first time its element is
 * hovered or focused.
 *
 * This goes inside the element it shadows (or, for an element that clips, inside a shell around it),
 * which must be a stacking context (positioned with a z-index, or `isolation: isolate`): the shadow sits
 * at z-index -1, under the element's content and over what's behind it, drawn only outside the element
 * as CSS draws it. The element keeps its CSS shadow until this shows (index.css drops it with
 * :has(> .soft-shadow.is-ready), or [data-drawn] for a glow), and wherever it can't be drawn.
 */
import { useEffect, useRef, useState } from "react";
import { holdPicture, shadowPicture, type ShadowPicture } from "../lib/softShadow";
import { DitherGlow } from "./DitherGlow";
import type { Rgb, Shadow } from "../lib/ditherGlow";

/** A floating sheet's shadow (surfaces.css .surface-sheet / .glass-strong): dialogs and modals. */
export const SHEET_SHADOW = [{ x: 0, y: 24, blur: 64, spread: -16, alpha: 0.75 }];

/** A menu / popover sheet's shadow (index.css .menu), drawn without rings. */
export const POPOVER_SHADOW = [{ x: 0, y: 22, blur: 50, spread: -14, alpha: 0.78 }];

interface Props {
  shadows: ReadonlyArray<Shadow>;
  radius: number | "circle";
  /** a coloured glow (CSS: a coloured box-shadow), drawn as the light it adds */
  color?: Rgb;
  className?: string;
}

export function SoftShadow(props: Props) {
  return props.color ? <GlowShadow {...props} color={props.color} /> : <PictureShadow {...props} />;
}

function PictureShadow({ shadows, radius, className }: Props) {
  const ref = useRef<HTMLSpanElement>(null);
  const [picture, setPicture] = useState<ShadowPicture | null>(null);
  const key = JSON.stringify([shadows, radius]);

  useEffect(() => {
    const host = ref.current?.parentElement;
    // Somewhere without a GPU canvas (a test's DOM): the element's CSS shadow stays.
    if (!host || typeof OffscreenCanvas === "undefined" || typeof ResizeObserver === "undefined") return;
    let live = true;
    let frame = 0;
    let asked = "";
    const draw = (): void => {
      frame = 0;
      // The element's own size, before any transform (a shadow turns and scales with its element).
      const width = host.offsetWidth;
      const height = host.offsetHeight;
      const dpr = window.devicePixelRatio || 1;
      const sig = `${width}x${height}@${dpr}`;
      if (sig === asked || !(width > 0 && height > 0)) return;
      asked = sig;
      void shadowPicture(width, height, radius, shadows, dpr).then((p) => {
        if (live && asked === sig) setPicture(p);
      });
    };
    draw();
    const ro = new ResizeObserver(() => {
      if (!frame) frame = requestAnimationFrame(draw);
    });
    ro.observe(host);
    return () => {
      live = false;
      ro.disconnect();
      cancelAnimationFrame(frame);
    };
    // `key` stands for the shadows and radius.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // A shown picture stays made while it's on screen (lib/softShadow lets the oldest go).
  useEffect(() => (picture ? holdPicture(picture.url) : undefined), [picture]);

  return (
    <span
      ref={ref}
      aria-hidden
      className={`soft-shadow${className ? ` ${className}` : ""}${picture ? " is-ready" : ""}`}
      style={
        picture
          ? { left: picture.left, top: picture.top, width: picture.width, height: picture.height, backgroundImage: `url(${picture.url})` }
          : undefined
      }
    />
  );
}

function GlowShadow({ shadows, radius, color, className }: Props & { color: Rgb }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [woken, setWoken] = useState(false);
  useEffect(() => {
    const host = ref.current?.parentElement;
    if (!host || woken) return;
    const wake = (): void => setWoken(true);
    host.addEventListener("pointerenter", wake);
    host.addEventListener("focusin", wake);
    return () => {
      host.removeEventListener("pointerenter", wake);
      host.removeEventListener("focusin", wake);
    };
  }, [woken]);
  return (
    <>
      <span ref={ref} hidden />
      <DitherGlow
        className={`soft-shadow is-live${className ? ` ${className}` : ""}`}
        active={woken}
        spec={{ blur: 0, shadows, shadowRadius: radius, shadowColor: color }}
      />
    </>
  );
}
