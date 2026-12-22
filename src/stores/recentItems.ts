/**
 * What you played or opened from search lately — songs, artists, albums,
 * playlists — with their art: the search field's Recent searches, and the
 * empty search page. Newest first, 20 kept. Signed in, it syncs with the
 * account like the typed searches (recents.ts): adds, removals and clears are
 * versioned (lib/deletion-sync), so another computer's copy can't bring back
 * what you took off.
 */
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { storage } from "../lib/persist";
import { recentKey, recordDeletionChanges, type DeletionChange, type DeletionSync } from "../lib/deletion-sync";
import type { Track } from "../types";

export type RecentItem =
  | { kind: "song"; id: string; title: string; subtitle: string; thumb: string; track: Track }
  | { kind: "artist" | "album" | "playlist"; id: string; title: string; subtitle: string; thumb: string };

/** Also the cloud merge's cap (backend/services/sync-merge.ts mergeRecentItems). */
const KEEP = 20;

const KIND_LABEL: Record<RecentItem["kind"], string> = { song: "Song", artist: "Artist", album: "Album", playlist: "Playlist" };
/** "Song • Lex Amarni": what it is, then its own line (YouTube's lines often start with the kind already). */
export const recentLine = (item: RecentItem): string => {
  const rest = (item.subtitle || "").replace(/^(artist|album|single|ep|playlist|song)\s*•\s*/i, "");
  return rest ? `${KIND_LABEL[item.kind]} • ${rest}` : KIND_LABEL[item.kind];
};

interface RecentItemsState {
  items: RecentItem[];
  deletionSync?: DeletionSync;
  add(item: RecentItem): void;
  remove(kind: RecentItem["kind"], id: string): void;
  clear(): void;
}

type Action = { kind: "add"; item: RecentItem } | { kind: "delete"; key: string } | { kind: "clear" };
/** Actions taken while a saved or restored copy loads, replayed onto it (as recents.ts does). */
let hydrationActions: Action[] | null = null;

function apply(state: RecentItemsState, action: Action): Partial<RecentItemsState> {
  const key = action.kind === "add" ? recentKey(action.item) : action.kind === "delete" ? action.key : "";
  const rest = state.items.filter((x) => recentKey(x) !== key);
  const items = action.kind === "clear" ? [] : action.kind === "add" ? [action.item, ...rest].slice(0, KEEP) : rest;
  const change: DeletionChange = { kind: action.kind, group: "recents", id: key || undefined };
  return { items, deletionSync: recordDeletionChanges(state, { items }, [change]) };
}

export const useRecentItems = create<RecentItemsState>()(
  persist(
    (set, get) => {
      const run = (action: Action): void => {
        hydrationActions?.push(action);
        set(apply(get(), action));
      };
      return {
        items: [],
        add: (item) => run({ kind: "add", item }),
        remove: (kind, id) => run({ kind: "delete", key: recentKey({ kind, id }) }),
        clear: () => run({ kind: "clear" }),
      };
    },
    {
      name: "recent-items",
      storage: createJSONStorage(() => storage),
      onRehydrateStorage: () => {
        const buffer = hydrationActions ?? [];
        hydrationActions = buffer;
        return (state) => {
          if (hydrationActions !== buffer) return;
          hydrationActions = null;
          if (!state || buffer.length === 0) return;
          let replay = state;
          for (const action of buffer) replay = { ...replay, ...apply(replay, action) };
          useRecentItems.setState({ items: replay.items, deletionSync: replay.deletionSync });
        };
      },
    },
  ),
);
