/**
 * PO token minting coordinator (isomorphic).
 *
 * Delegates the platform-specific BotGuard minting to `#runtime-po-token`:
 *   - Desktop (Node sidecar): JSDOM + bgutils-js (`backend/runtime/node-po-token.ts`)
 *   - iOS / iPadOS (Web Worker): offscreen WKWebView via Rust/Swift bridge (`backend/runtime/ios-po-token.ts`)
 */
import { invalidatePoTokenPlatform, mintPoTokenPlatform } from "#runtime-po-token";

const TOKEN_TTL_MS = 3 * 60 * 60 * 1000;

interface MintedToken {
  poToken: string;
  visitorData: string;
  mintedAt: number;
}

let cached: MintedToken | null = null;
let minting: Promise<MintedToken | null> | null = null;

/** Returns a cached PO token for `visitorData`, minting one if needed. */
export async function getPoToken(visitorData: string): Promise<string> {
  if (cached && cached.visitorData === visitorData && Date.now() - cached.mintedAt < TOKEN_TTL_MS) {
    return cached.poToken;
  }
  if (!minting) {
    minting = mintPoTokenPlatform(visitorData)
      .then((poToken) => {
        if (!poToken) return null;
        const result: MintedToken = { poToken, visitorData, mintedAt: Date.now() };
        cached = result;
        return result;
      })
      .finally(() => {
        minting = null;
      });
  }
  const result = await minting;
  if (!result) throw new Error("PO token unavailable on this runtime");
  return result.poToken;
}

/** Drop the cached token so the next attempt mints a fresh one. */
export function invalidatePoToken(): void {
  cached = null;
  invalidatePoTokenPlatform();
}
