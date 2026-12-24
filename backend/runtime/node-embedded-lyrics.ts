/**
 * Node.js embedded lyrics reader (`#runtime-embedded-lyrics`).
 * Reads timed LRC/SYLT tags from local audio files via `music-metadata`.
 */
import type { LyricsResult } from "../../src/types";
import { embeddedLrc } from "../services/lyrics";

export async function readEmbeddedLyricsFile(file: string): Promise<LyricsResult | null> {
  try {
    const { parseFile } = await import("music-metadata");
    const { common } = await parseFile(file, { duration: false, skipCovers: true });
    for (const tag of common.lyrics ?? []) {
      if (typeof tag.text !== "string" || tag.text.length > 256 * 1024) continue;
      const stamp = (t: number): string =>
        `[${Math.floor(t / 60000)}:${String(Math.floor(t / 1000) % 60).padStart(2, "0")}.${String(t % 1000).padStart(3, "0")}]`;
      const raw = tag.syncText?.length
        ? tag.syncText.map(({ timestamp, text }) => stamp(Math.round(timestamp ?? 0)) + text).join("\n")
        : tag.text;
      const found = embeddedLrc(raw);
      if (found) return { synced: found.synced, plain: null, source: found.source, wordSynced: found.wordSynced };
    }
  } catch {
    /* unreadable or untagged */
  }
  return null;
}
