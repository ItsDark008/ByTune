/**
 * Isomorphic local track lookup shared by `music-service.ts` and `local-library.ts`.
 *
 * Desktop (`local-library.ts`) registers its live in-memory index here.
 * On iOS / iPadOS (where `local-library.ts` / `music-metadata` are never bundled),
 * falls back to reading `local-library` and `opened-files` directly from `persist`.
 */
import * as persist from "./persist";

export interface LocalTrackEntry {
  id: string;
  path: string;
  gainDb?: number;
}

type LookupFn = (id: string) => LocalTrackEntry | undefined;

let registeredLookup: LookupFn | null = null;

export function registerLocalTrackLookup(fn: LookupFn): void {
  registeredLookup = fn;
}

function readFromPersist(id: string): LocalTrackEntry | undefined {
  const lib = persist.readData("local-library") as { tracks?: Array<{ id?: string; path?: string; gainDb?: number }> } | null;
  const hit = lib?.tracks?.find((t) => t?.id === id && typeof t.path === "string");
  if (hit?.path) {
    return { id, path: hit.path, gainDb: typeof hit.gainDb === "number" ? hit.gainDb : undefined };
  }
  const opened = persist.readData("opened-files") as Array<{ id?: string; path?: string; gainDb?: number }> | null;
  const openedHit = Array.isArray(opened)
    ? opened.find((t) => t?.id === id && typeof t.path === "string")
    : undefined;
  if (openedHit?.path) {
    return { id, path: openedHit.path, gainDb: typeof openedHit.gainDb === "number" ? openedHit.gainDb : undefined };
  }
  return undefined;
}

export function localTrackById(id: string): LocalTrackEntry | undefined {
  if (registeredLookup) return registeredLookup(id);
  return readFromPersist(id);
}
