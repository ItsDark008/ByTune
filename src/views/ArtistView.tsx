/**
 * Artist page: a full-bleed photo header
 * with the artist's name, subscriber / monthly-listener chips and the
 * shuffle + play controls, followed by the recent release, "Top songs",
 * YouTube's section carousels in their original order, and "About the artist".
 */
import { useEffect, useRef, useState } from "react";
import { ChevronRight, Heart, ListPlus, MoreHorizontal, Play, Shuffle, User } from "lucide-react";
import { Artwork, ErrorState, HeroSkeleton, ListSkeleton, ShelfScroller, TrackRow } from "../components/primitives";
import { trackMenuItems } from "../lib/trackActions";
import { useDrag } from "../lib/dnd";
import { shortTitle, titleStep } from "../lib/format";
import { FitText } from "../components/FitText";
import { pageColors, useArtworkPalette } from "../lib/palette";
import { upgradeArtwork } from "../lib/artwork";
import { PageShade } from "../components/PlaylistHero";
import { useLibrary } from "../stores/library";
import { usePlayer, useTrackPlayback } from "../stores/player";
import { useSettings } from "../stores/settings";
import { useUI } from "../stores/ui";
import { playFragmented } from "../lib/canvas";
import { decodeArtwork } from "../lib/artistArtwork";
import { useWindowVisible } from "../lib/visualActivity";
import type { Album, ArtistArtwork, ArtistPageData, HomeItem, Track } from "../types";

const TOP_SONGS_PER_COLUMN = 4;

function RecentReleaseCard({ release }: { release: Album }) {
  const navigate = useUI((s) => s.navigate);
  const details = [release.releaseType, release.year].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      aria-label={`Open ${release.title}`}
      onClick={() => navigate({ name: "album", param: release.id })}
      className="fit-host group flex w-full max-w-[560px] items-center gap-4 rounded-2xl border border-ink-hi/[0.08] bg-ink-hi/[0.04] p-3 text-left transition-colors hover:bg-ink-hi/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <Artwork src={release.thumb} className="h-[76px] w-[76px] shrink-0 rounded-lg" />
      <div className="min-w-0 flex-1">
        <div className="text-[12px] font-semibold text-ink-dim">Recent release</div>
        <FitText lines={2} text={release.title} className="mt-0.5 text-[17px] font-bold leading-snug text-ink-hi" />
        {details && <div className="mt-0.5 text-[13px] text-ink-dim">{details}</div>}
      </div>
      <ChevronRight aria-hidden="true" className="mr-1 h-4 w-4 shrink-0 text-ink-faint group-hover:text-ink-hi" />
    </button>
  );
}

/** Mobile SectionCard — square art, title, subtitle, one per shelf slot. */
function SectionCard({ item }: { item: HomeItem }) {
  const navigate = useUI((s) => s.navigate);
  const thumb = item.track?.thumb ?? item.album?.thumb ?? item.artist?.thumb ?? item.playlist?.thumb;
  const title = item.track?.title ?? item.album?.title ?? item.artist?.name ?? item.playlist?.title ?? "";
  const subtitle =
    item.artist?.subtitle ??
    item.album?.artist ??
    (item.playlist?.subtitle || (item.playlist ? "Playlist" : "")) ??
    "";
  const round = item.kind === "artist";
  void round;

  const onOpen = (): void => {
    if (item.kind === "album" && item.album) navigate({ name: "album", param: item.album.id });
    else if (item.kind === "artist" && item.artist) navigate({ name: "artist", param: item.artist.id });
    else if (item.kind === "playlist" && item.playlist) navigate({ name: "ytplaylist", param: item.playlist.id });
    else if (item.kind === "track" && item.track) usePlayer.getState().playTrack(item.track);
  };

  return (
    <button
      onClick={onOpen}
      className="fit-host group w-[184px] shrink-0 p-2 rounded-xl text-left cursor-pointer hover:bg-ink-hi/[0.08] transition-colors active:scale-[0.98]"
    >
      <div className={`w-[168px] h-[168px] overflow-hidden ${round ? "rounded-full" : "rounded-xl"}`}>
        <Artwork
          src={thumb}
          rounded={round ? "rounded-full" : "rounded-xl"}
          className="w-full h-full transition-transform duration-300 group-hover:scale-[1.04]"
          iconClassName="w-7 h-7"
          alt=""
        />
      </div>
      <FitText lines={2} text={shortTitle(title)} full={title} className="mt-2.5 text-[15px] font-semibold text-ink-hi leading-snug" />
      <FitText text={subtitle} className="text-[13px] text-ink-dim mt-0.5" />
    </button>
  );
}

function SongRow({ song, songs, index, from }: { song: Track; songs: Track[]; index: number; from: string }) {
  const playQueue = usePlayer((s) => s.playQueue);
  const openContextMenu = useUI((s) => s.openContextMenu);
  const drag = useDrag({ track: song });
  const state = useTrackPlayback(song.id);
  return (
    <TrackRow
      track={song}
      isCurrent={!!state}
      isPlaying={state === "playing"}
      artworkEqOverlay
      showLike={false}
      showDownload={false}
      alwaysShowMore
      onPlay={() => playQueue(songs, index, from)}
      onMenu={(x, y) => openContextMenu(x, y, trackMenuItems(song))}
      rowProps={{
        ...drag.props,
        className: drag.dragging ? "opacity-40" : undefined,
      }}
    />
  );
}

/** "About the artist" — three lines, then a More/Less toggle (mobile AboutSection). */
function AboutSection({ title, text }: { title: string; text: string }) {
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const ref = useRef<HTMLParagraphElement | null>(null);

  const measure = (): void => {
    const el = ref.current;
    if (el) setClipped(el.scrollHeight > el.clientHeight + 2);
  };
  useEffect(() => {
    setExpanded(false);
    setClipped(false);
    const t = window.setTimeout(measure, 50);
    return () => window.clearTimeout(t);
  }, [text]);

  return (
    <section className="animate-fade-in">
      <h2 className="section-title text-[17px] mb-2">{title}</h2>
      <p
        ref={ref}
        onClick={() => clipped && setExpanded((v) => !v)}
        className={`text-[14.5px] leading-relaxed text-ink-dim whitespace-pre-line ${clipped || expanded ? "cursor-pointer" : ""}`}
        style={
          expanded
            ? undefined
            : {
                display: "-webkit-box",
                WebkitLineClamp: 3,
                WebkitBoxOrient: "vertical",
                overflow: "hidden",
              }
        }
      >
        {text}
      </p>
      {(clipped || expanded) && (
        <button
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 text-[13px] font-semibold text-accent hover:brightness-110 transition-all"
        >
          {expanded ? "Less" : "More"}
        </button>
      )}
    </section>
  );
}

function MotionVideo({ url }: { url: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    const video = ref.current;
    if (video && typeof MediaSource !== "undefined") return playFragmented(video, url);
  }, [url]);
  return (
    <video ref={ref} autoPlay muted playsInline aria-hidden="true" onPlaying={() => setPlaying(true)} onError={() => setPlaying(false)}
      className={`absolute inset-0 h-full w-full object-cover transition-opacity ${playing ? "opacity-100" : "opacity-0"}`} />
  );
}

function ArtistMotion({ url }: { url: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(false);
  const windowVisible = useWindowVisible();
  useEffect(() => {
    const hero = ref.current;
    if (!hero) return;
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting));
    observer.observe(hero);
    return () => observer.disconnect();
  }, []);
  return <div ref={ref} className="absolute inset-0 pointer-events-none">{inView && windowVisible && <MotionVideo key={url} url={url} />}</div>;
}

export function ArtistView({ artistId }: { artistId: string }) {
  const [state, setState] = useState<ArtistPageData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [artwork, setArtwork] = useState<ArtistArtwork | null>();
  const reduceAnimation = useSettings((s) => s.reduceAnimation);
  const [osReducedMotion, setOsReducedMotion] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const animate = !reduceAnimation && !osReducedMotion;
  const playQueue = usePlayer((s) => s.playQueue);

  const artist = state?.artist;
  // A neutral header stays in place until the preferred artwork resolves or falls back.
  const heroImage = artwork === undefined ? null : artwork?.still ?? upgradeArtwork(artist?.thumb, 1200);
  const wordmark = artwork?.wordmark;
  const pagePalette = useArtworkPalette(heroImage);

  useEffect(() => {
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setOsReducedMotion(preference.matches);
    preference.addEventListener("change", update);
    return () => preference.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const name = artist?.name;
    if (!name) return;
    let cancelled = false;
    const resolve = async () => {
      const result = await window.bytune?.getArtistArtwork?.(name, animate);
      if (!result || cancelled) return null;
      const [still, wordmark] = await Promise.all([decodeArtwork(result.still), decodeArtwork(result.wordmark)]);
      return { still, wordmark, motion: still ? result.motion : null };
    };
    void resolve().catch(() => null).then((result) => {
      if (!cancelled) setArtwork((current) => result ?? current ?? null);
    });
    return () => { cancelled = true; };
  }, [artist?.name, animate]);

  useEffect(() => {
    let cancelled = false;
    setState(null);
    setError(null);
    window.bytune
      ?.getArtist(artistId, true)
      .then((res) => {
        if (!cancelled) setState(res as ArtistPageData);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [artistId, nonce]);

  if (error) {
    return (
      <ErrorState
        title="Couldn't load this artist"
        body="This is usually a connection hiccup. Give it another try."
        onRetry={() => setNonce((n) => n + 1)}
      />
    );
  }
  if (!state) {
    return (
      <div className="pt-4">
        <HeroSkeleton />
        <ListSkeleton rows={6} />
      </div>
    );
  }

  const { artist: profile, description, subscriberCount, monthlyListeners, recentRelease, songs: top, shelves } = state;
  const topColumns = Array.from({ length: Math.ceil(top.length / TOP_SONGS_PER_COLUMN) }, (_, column) => {
    const start = column * TOP_SONGS_PER_COLUMN;
    return { start, songs: top.slice(start, start + TOP_SONGS_PER_COLUMN) };
  });

  const shuffle = (): void => {
    if (!top.length) return;
    usePlayer.setState({ shuffle: true });
    playQueue(top, Math.floor(Math.random() * top.length), artistId);
  };

  const openMore = (x: number, y: number): void => {
    const followed = useLibrary.getState().followedArtists.some((a) => a.id === profile.id);
    useUI.getState().openContextMenu(x, y, [
      {
        label: "Add all top songs to queue",
        icon: ListPlus,
        disabled: !top.length,
        action: () => {
          usePlayer.getState().addToQueue(top);
          useUI
            .getState()
            .toast(`Added ${top.length === 1 ? "1 song" : `${top.length} songs`} to queue`);
        },
      },
      {
        label: followed ? "Unfollow artist" : "Follow artist",
        icon: Heart,
        separatorBefore: true,
        action: () => {
          if (followed) {
            useLibrary.getState().unfollowArtist(profile.id);
            useUI.getState().toast("Removed from your library", "info");
          } else {
            useLibrary.getState().followArtist({ id: profile.id, name: profile.name, thumb: profile.thumb });
            useUI.getState().toast("Added to your library", "info");
          }
        },
      },
    ]);
  };

  return (
    <div className="page-tint -mt-5" style={pageColors(pagePalette)}>
      {/* Hero — full-bleed photo, scrim dissolving into the page, name and
          stat chips over the lower edge, exactly the mobile artist header. */}
      <div className="relative -mx-10 overflow-hidden">
        <div className="absolute inset-0">
          {heroImage ? (
            <img key={heroImage} src={heroImage} alt="" className="w-full h-full object-cover"
              onError={artwork?.still ? () => setArtwork((current) => current?.still === heroImage
                ? { ...current, still: null, motion: null } : current) : undefined} />
          ) : (
            <div className="w-full h-full bg-ink-hi/[0.04]" />
          )}
          {animate && artwork?.motion && <ArtistMotion url={artwork.motion} />}
          <PageShade
            color={pagePalette.background}
            stops={[
              [0, 0.25],
              [0.55, 0.45],
              [0.82, 0.88],
              [1, 1],
            ]}
            bare={!heroImage}
          />
        </div>

        <div className="relative flex flex-col items-center text-center px-8 pt-[300px] pb-2">
          <h1
            className={`font-display ${["text-[40px]", "text-[32px]", "text-[26px]"][titleStep(profile.name)]} leading-[1.1] font-extrabold tracking-[-0.03em] text-white drop-shadow-[0_2px_12px_rgba(0,0,0,0.55)] break-words max-w-3xl`}
          >
            {wordmark ? (
              <img key={wordmark} src={wordmark} alt={profile.name} className="mx-auto block max-h-28 w-auto max-w-full object-contain"
                onError={() => setArtwork((current) => current?.wordmark === wordmark ? { ...current, wordmark: null } : current)} />
            ) : profile.name}
          </h1>

          {(subscriberCount || monthlyListeners) && (
            <div className="flex items-center justify-center gap-2 mt-4 flex-wrap">
              {subscriberCount && (
                <span className="inline-flex items-center gap-1.5 h-7 px-3 rounded-full bg-black/45 border border-white/10 text-[12px] font-medium text-white/85 backdrop-blur-sm">
                  <User className="w-3.5 h-3.5" />
                  {subscriberCount.split(" ")[0]} subscribers
                </span>
              )}
              {monthlyListeners && (
                <span className="inline-flex items-center gap-1.5 h-7 px-3 rounded-full bg-black/45 border border-white/10 text-[12px] font-medium text-white/85 backdrop-blur-sm">
                  <svg viewBox="0 0 24 24" className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
                    <path d="M4 10v4M9 6v12M14 9v6M19 4v16" strokeLinecap="round" />
                  </svg>
                  {/* YouTube says "monthly audience"; the chip says listeners,
                      the number kept and the label re-said, as on mobile. */}
                  {monthlyListeners.split(" ")[0]} monthly listeners
                </span>
              )}
            </div>
          )}

          <div className="flex items-center justify-center gap-2.5 mt-4">
            <button
              onClick={shuffle}
              disabled={!top.length}
              title="Shuffle"
              aria-label="Shuffle"
              className="w-11 h-11 grid place-items-center rounded-full bg-black/45 border border-white/10 text-white backdrop-blur-sm hover:bg-black/60 transition-all active:scale-[0.98] disabled:opacity-40"
            >
              <Shuffle className="w-[18px] h-[18px]" />
            </button>
            <button
              onClick={() => top.length && playQueue(top, 0, artistId)}
              disabled={!top.length}
              className="inline-flex items-center gap-2 h-11 px-6 rounded-full bg-black/45 border border-white/10 text-[14.5px] font-semibold text-white backdrop-blur-sm hover:bg-black/60 transition-all active:scale-[0.98] disabled:opacity-40"
            >
              <Play className="w-[18px] h-[18px] fill-current" />
              Play
            </button>
            <button
              onClick={(e) => openMore(e.clientX, e.clientY)}
              title="More options"
              aria-label="More options"
              className="w-11 h-11 grid place-items-center rounded-full bg-black/45 border border-white/10 text-white backdrop-blur-sm hover:bg-black/60 transition-all active:scale-[0.98]"
            >
              <MoreHorizontal className="w-[18px] h-[18px]" />
            </button>
          </div>
        </div>
      </div>

      <div className="pb-12 space-y-7">
        {recentRelease && <RecentReleaseCard release={recentRelease} />}

        {top.length > 0 && (
          <section className="animate-fade-in">
            <h2 className="section-title text-[21px] mb-3">Top songs</h2>
            <ShelfScroller key={artistId} arrowTop="top-1/2 -translate-y-1/2">
              {topColumns.map(({ start, songs }) => (
                <div key={start} className="w-[360px] max-w-full shrink-0">
                  {songs.map((song, row) => (
                    <div key={song.id}>
                      <SongRow song={song} songs={top} index={start + row} from={artistId} />
                      {row < songs.length - 1 && <div className="h-px bg-ink-hi/[0.05] ml-[80px] mr-3" />}
                    </div>
                  ))}
                </div>
              ))}
            </ShelfScroller>
          </section>
        )}

        {shelves.map((shelf) => (
          <section key={shelf.title} className="animate-fade-in">
            <h2 className="section-title text-[21px] mb-3">{shelf.title}</h2>
            <ShelfScroller arrowTop="top-[68px]">
              {shelf.items.map((item, i) => (
                <SectionCard key={`${shelf.title}-${i}`} item={item} />
              ))}
            </ShelfScroller>
          </section>
        ))}

        {description && <AboutSection title="About the artist" text={description} />}
      </div>
    </div>
  );
}
