/**
 * The light on Ritmo's song lists: made of the cover of the row under the pointer, blurred and
 * stretched across it, it glides from row to row; the playing song keeps a softer one of its own.
 * Moved by hand rather than through state, so a long list doesn't re-render for every row the
 * pointer crosses (only the light itself draws again, for a new cover). Motion: index.css
 * (.tl-light, .tl-playing, .tl-row). The paint is CoverLight: light added to what's under it (lib/
 * ditherGlow), where a CSS blur stepped one shade at a time.
 */
import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { upgradeArtwork } from "../lib/artwork";
import { DitherGlow } from "./DitherGlow";

/**
 * A cover blurred (30px) and stretched across a row, a card or a menu's top, as light added to what's
 * under it. Its box (`className`, .cover-light by default) overhangs the row, which clips it.
 */
export function CoverLight({
  thumb,
  className = "cover-light",
  saturate = 1.7,
  strength = 0.4,
  fade,
  active,
  clip = true,
}: {
  thumb: string;
  /** how strong, drawn in (an opacity over it would shrink the dither below a shade) */
  strength?: number;
  className?: string;
  saturate?: number;
  /** alpha down its box: [y 0..1, alpha] stops */
  fade?: ReadonlyArray<readonly [number, number]>;
  active?: boolean;
  /** clipped by the element it's in (a row); the menu's top light spills past its own */
  clip?: boolean;
}) {
  return <DitherGlow className={className} clip={clip ? "parent" : undefined} active={active} spec={{ src: upgradeArtwork(thumb), blur: 30, saturate, fit: "fill", fade, opacity: strength, add: true }} />;
}

/** The playing row's own light, inside that row (a .tl-row). */
export function PlayingLight({ thumb }: { thumb?: string | null }) {
  return thumb ? (
    <span aria-hidden className="tl-playing">
      {/* Drawn at its brightest; its breathing dims it (index.css). */}
      <CoverLight thumb={thumb} strength={0.34} />
    </span>
  ) : null;
}

/**
 * A card's own light, the same paint under its content while it's hovered (the card is a relative,
 * isolated .group). Drawn the first time the card is hovered or focused, not for every card up front.
 */
export function HoverLight({ thumb }: { thumb?: string | null }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [woken, setWoken] = useState(false);
  useEffect(() => {
    const card = ref.current?.parentElement;
    if (!card || woken) return;
    const wake = (): void => setWoken(true);
    card.addEventListener("pointerenter", wake);
    card.addEventListener("focusin", wake);
    return () => {
      card.removeEventListener("pointerenter", wake);
      card.removeEventListener("focusin", wake);
    };
  }, [woken]);
  return thumb ? (
    <span ref={ref} aria-hidden className="tl-hover">
      <CoverLight thumb={thumb} active={woken} />
    </span>
  ) : null;
}

/** A moving light's paint: the last cover it was given (through `bind`), drawn again only for a new one. */
export function MovingLightPaint({ bind }: { bind: MutableRefObject<(thumb: string) => void> }) {
  const [thumb, setThumb] = useState<string | null>(null);
  bind.current = setThumb;
  return thumb ? <CoverLight thumb={thumb} /> : null;
}

/**
 * A list's moving light. `light` goes in a relative container that also holds the rows; each row's
 * mouseenter calls `hover`, the container's mouseleave calls `leave`.
 */
export function useRowLight(): {
  light: ReactNode;
  hover: (row: HTMLElement, thumb: string | null | undefined) => void;
  leave: () => void;
} {
  const ref = useRef<HTMLSpanElement | null>(null);
  const paint = useRef<(thumb: string) => void>(() => {});
  const hover = (row: HTMLElement, thumb: string | null | undefined): void => {
    const el = ref.current;
    const box = el?.parentElement?.getBoundingClientRect();
    if (!el || !box) return;
    const r = row.getBoundingClientRect();
    const place = (): void => {
      el.style.transform = `translateY(${r.top - box.top}px)`;
      el.style.height = `${r.height}px`;
    };
    // From off, it appears on its row instead of gliding in from wherever it last was.
    if (el.classList.contains("is-on")) place();
    else {
      el.style.transition = "none";
      place();
      void el.offsetHeight;
      el.style.transition = "";
    }
    if (thumb) paint.current(thumb);
    el.classList.toggle("is-on", !!thumb);
  };
  const leave = (): void => ref.current?.classList.remove("is-on");
  return {
    light: (
      <span ref={ref} aria-hidden className="tl-light">
        <MovingLightPaint bind={paint} />
      </span>
    ),
    hover,
    leave,
  };
}
