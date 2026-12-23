/**
 * The middle panel's glow: the cover of the song playing (or of the card under the mouse) blurred into
 * light across the top of the panel, fading down into it. The real image keeps a cover's own colours,
 * a black-and-white one stays black and white and bright parts stay bright, where one colour picked
 * from it went muddy on warm covers. A new cover glows in over the last; with none, the glow fades
 * away. With nothing playing yet, Home glows with the cover it leads with, so a first visit is lit
 * too. Not on the pages that wear their own artwork (an artist, an album, a YouTube playlist), nor on
 * Settings. The band is drawn solid over the panel's colour (lib/ditherGlow): a see-through glow is
 * blended onto the panel in 8 bits, and that blend alone stepped it one shade at a time.
 */
import { useEffect, useState } from "react";
import { DitherGlow } from "./DitherGlow";
import { SURFACE } from "../lib/ditherGlow";
import { glowBrightness } from "../lib/coverColor";
import { useCoverRead } from "../lib/palette";
import { usePlayer } from "../stores/player";
import { useHomeLead } from "../lib/recs/feed";
import { useUI } from "../stores/ui";

/** How long a cover takes to glow in over the last one (and to fade away). */
export const GLOW_FADE_MS = 600;

interface Layer {
  id: number;
  url: string;
}

/**
 * The band's fade down the panel (1, .78 at 30%, .36 at 62%, 0), drawn into the glow itself: a CSS mask
 * would step one shade at a time. In the art's own box, which overhangs the band by 30% on each side.
 */
const FADE = ([[0, 1], [0.3, 0.78], [0.62, 0.36], [1, 0]] as const).map(([y, a]) => [(0.3 + y) / 1.6, a] as const);

function GlowLayer({ url, out }: { url: string; out: boolean }) {
  // A light cover glows dimmer, so white text on it stays readable.
  const brightness = glowBrightness(useCoverRead(url));
  return (
    <DitherGlow
      className={`cover-glow-art${out ? " cover-glow-out" : ""}`}
      clip="parent"
      spec={{ src: url, blur: 90, saturate: 1.6, brightness, fit: "fill", fade: FADE, opacity: 0.9, base: SURFACE }}
    />
  );
}

export function CoverGlow() {
  const viewName = useUI((s) => s.view.name);
  const collectionHero = useUI((s) => s.collectionHero);
  const tintThumb = useUI((s) => s.tintThumb);
  const playingThumb = usePlayer((s) => s.queue[s.index]?.thumb ?? null);
  const leadThumb = useHomeLead((s) => s.playlist?.thumb ?? null);
  const url = tintThumb ?? playingThumb ?? (viewName === "home" ? leadThumb : null);
  const [layers, setLayers] = useState<Layer[]>(() => (url ? [{ id: 0, url }] : []));

  // A new cover goes on top of the one showing (anything older goes).
  useEffect(() => {
    if (!url) return;
    setLayers((list) => {
      const top = list[list.length - 1];
      if (top?.url === url) return list;
      return top ? [top, { id: top.id + 1, url }] : [{ id: 0, url }];
    });
  }, [url]);

  // Once the newest has glowed in, what's under it goes; with no cover, all of it once faded.
  useEffect(() => {
    const settled = url ? layers.length <= 1 : layers.length === 0;
    if (settled) return;
    const timer = window.setTimeout(() => setLayers((list) => (url ? list.slice(-1) : [])), GLOW_FADE_MS);
    return () => window.clearTimeout(timer);
  }, [layers, url]);

  // A page with a collection header has its own wall of covers up there, and a page that wears its
  // artwork (page-tint) fades its own colour into the panel; the glow, which stays put while the page
  // scrolls, would show under either as a hard line.
  if (
    viewName === "artist" ||
    viewName === "album" ||
    viewName === "ytplaylist" ||
    viewName === "settings" ||
    viewName === "room" ||
    collectionHero
  )
    return null;
  return (
    <div aria-hidden className="cover-glow pointer-events-none absolute inset-x-0 top-0 h-[360px]">
      {layers.map((layer) => (
        <GlowLayer key={layer.id} url={layer.url} out={!url} />
      ))}
    </div>
  );
}
