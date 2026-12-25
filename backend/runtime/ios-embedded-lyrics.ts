/**
 * iOS / iPadOS embedded lyrics reader (`#runtime-embedded-lyrics`).
 * Local audio tags on iOS are read natively in Rust (`lofty` in `mobile_bridge.rs`).
 * Zero `music-metadata`, zero `node:*`.
 */
import type { LyricsResult } from "../../src/types";

export async function readEmbeddedLyricsFile(_file: string): Promise<LyricsResult | null> {
  return null;
}
