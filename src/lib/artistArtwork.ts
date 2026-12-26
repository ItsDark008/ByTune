import { useEffect, useState } from "react";

export async function decodeArtwork(url: string | null): Promise<string | null> {
  if (!url) return null;
  const image = new Image();
  image.src = url;
  return image.decode().then(() => url, () => null);
}

/** Resolves the artist header's still without loading its motion video. */
export function useArtistStill(name: string | undefined): string | null {
  const [resolved, setResolved] = useState<{ name: string; still: string | null }>();

  useEffect(() => {
    if (!name) return;
    let cancelled = false;
    void window.ritmo?.getArtistArtwork?.(name, false)
      .then((artwork) => decodeArtwork(artwork?.still ?? null))
      .catch(() => null)
      .then((still) => {
        if (!cancelled) setResolved({ name, still });
      });
    return () => { cancelled = true; };
  }, [name]);

  return resolved?.name === name ? resolved?.still ?? null : null;
}
