/**
 * The header of a collection page (Liked Songs, a folder of playlists): a wall of the collection's own
 * covers, edge to edge, its rows sliding slowly past each other and sinking into the page as it
 * scrolls; the title big over its lower left, the facts under it, the page's buttons below. It has no
 * colour of its own: the covers light it. A service's page (Spotify) leads with the service's own mark
 * and may add a light of its colour. Motion lives in index.css (.collection-hero); the shade and the
 * light are drawn by DitherGlow, as one solid picture when there's no wall (a see-through fade blended
 * onto the plain header in 8 bits stepped one shade at a time), over the wall when there is one.
 */
import { useEffect, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { wallCovers } from "../lib/collection";
import { upgradeArtwork } from "../lib/artwork";
import { titleStep } from "../lib/format";
import { useUI } from "../stores/ui";
import { DitherGlow } from "./DitherGlow";
import { SoftShadow } from "./SoftShadow";
import { SURFACE, type GlowLight, type GlowPaint } from "../lib/ditherGlow";
import { useSmoothCovers } from "../lib/smoothCovers";

/** "#1ED760" → [30, 215, 96]; null for anything else. */
function hexRgb(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/** Darker on the words' side (a black glow from the lower left), the foot melting into the panel. */
const SHADE: GlowPaint[] = [
  { kind: "radial", cx: 0, cy: 1, rx: 1.1, ry: 0.95, stops: [{ at: 0, color: [0, 0, 0], alpha: 0.55 }, { at: 0.62, color: [0, 0, 0], alpha: 0 }] },
  {
    kind: "linear",
    angle: 0,
    stops: [
      { at: 0, color: SURFACE, alpha: 1 },
      { at: 0.06, color: SURFACE, alpha: 1 },
      { at: 0.2, color: SURFACE, alpha: 0.92 },
      { at: 0.5, color: SURFACE, alpha: 0.42 },
      { at: 1, color: SURFACE, alpha: 0.08 },
    ],
  },
];
/** A service's light rises from the lower left, behind the words, and is gone before the header's foot. */
const LIGHT_FADE = 120;

const ROWS = 4;
/** Tiles per row, drawn twice so a row can slide by one length and start over unseen. */
const PER_ROW = 14;
/** A tile's shadow (index.css .cover-wall-tile), drawn without rings (components/SoftShadow). */
const TILE_SHADOW = [{ x: 0, y: 10, blur: 28, alpha: 0.45 }];
/** By name length (titleStep): a short name goes big. */
const TITLE_SIZE = ["text-[clamp(44px,5vw,76px)]", "text-[clamp(36px,3.8vw,56px)]", "text-[clamp(28px,2.8vw,40px)]"] as const;

/** The Play pill on a collection header; the round buttons beside it are PlaylistHero's HERO_ROUND. */
export const HERO_PLAY =
  "inline-flex items-center gap-2 h-12 pl-5 pr-6 rounded-full bg-white text-black text-[15px] font-semibold shadow-[0_10px_30px_rgba(0,0,0,0.35)] hover:scale-[1.03] active:scale-[0.98] transition-transform disabled:opacity-40 disabled:hover:scale-100";

export function CollectionHero({
  icon: Icon,
  mark,
  light,
  kind,
  title,
  covers,
  facts,
  children,
}: {
  icon?: LucideIcon;
  /** drawn in place of the icon's chip: a service's own mark, as the service draws it */
  mark?: ReactNode;
  /** a light of this colour rising from the lower left, behind the words (a service's own colour) */
  light?: string;
  /** what the page is, over its title ("Folder", "Liked by you"; a link back to Local Music) */
  kind: ReactNode;
  title: string;
  /** the collection's covers in order; repeats and blanks are fine, none gives empty tiles */
  covers: ReadonlyArray<string | null | undefined>;
  facts: ReactNode;
  /** the page's buttons */
  children: ReactNode;
}) {
  useSmoothCovers((s) => s.version); // ByTune's own sleeves on the wall, once smooth (upgradeArtwork)
  const tiles = wallCovers(covers, ROWS * PER_ROW);
  const lightRgb = light ? hexRgb(light) : null;
  const glow: GlowLight | undefined = lightRgb ? { color: lightRgb, alpha: 0.34, cx: 0.1, cy: 0.82, rx: 0.55, ry: 0.8, end: 0.72 } : undefined;
  // While a header is up, the middle panel's glow (CoverGlow) stands down: this wall is the page's light.
  useEffect(() => {
    useUI.setState({ collectionHero: true });
    return () => useUI.setState({ collectionHero: false });
  }, []);
  return (
    <header className="collection-hero -mx-10 -mt-5">
      {/* No covers yet: no wall (empty tiles would only draw a grid of faint outlines), and the shade
          and light are one solid picture of the header. */}
      {tiles.length === 0 && (
        <DitherGlow
          className={`collection-bg${glow ? " collection-light" : ""}`}
          spec={{ blur: 0, base: SURFACE, under: SHADE, light: glow, blend: "screen", fadeBottom: LIGHT_FADE }}
        />
      )}
      {tiles.length > 0 && (
      <div aria-hidden className="cover-wall">
        <div className="cover-wall-rows">
          {Array.from({ length: ROWS }, (_, r) => {
            const row = Array.from({ length: PER_ROW }, (_, i) => tiles[r * PER_ROW + i] ?? null);
            return (
              <div
                key={r}
                className="cover-wall-row"
                style={{ animationDuration: `${150 + r * 25}s`, animationDirection: r % 2 ? "reverse" : "normal" }}
              >
                {[...row, ...row].map((src, i) => (
                  <span
                    key={i}
                    className="cover-wall-tile"
                    // The rows' own cover URL: one download fills both, so the wall comes in with the list.
                    style={src ? { backgroundImage: `url(${JSON.stringify(upgradeArtwork(src))})` } : undefined}
                  >
                    <SoftShadow shadows={TILE_SHADOW} radius={12} />
                  </span>
                ))}
              </div>
            );
          })}
        </div>
      </div>
      )}
      {/* Over the wall the shade and light stay see-through: the covers' own detail scatters the blend. */}
      {tiles.length > 0 && <DitherGlow className="cover-wall-shade" spec={{ blur: 0, under: SHADE }} />}
      {tiles.length > 0 && glow && <DitherGlow className="collection-light is-over-wall" spec={{ blur: 0, light: glow, fadeBottom: LIGHT_FADE }} />}
      <div className="collection-hero-text relative px-10 pt-[184px] pb-8">
        <div className="flex items-center gap-2 text-[13px] font-semibold text-white/80">
          {mark ??
            (Icon && (
              <span className="w-6 h-6 rounded-full bg-white/[0.14] grid place-items-center">
                <Icon className="w-3.5 h-3.5" />
              </span>
            ))}
          {kind}
        </div>
        <h1
          className={`mt-2 font-display ${TITLE_SIZE[titleStep(title)]} font-extrabold leading-[0.98] tracking-[-0.045em] text-white break-words max-w-[18ch]`}
        >
          {title}
        </h1>
        <div className="mt-3 text-[14.5px] text-white/75">{facts}</div>
        <div className="mt-6 flex items-center gap-2.5">{children}</div>
      </div>
    </header>
  );
}
