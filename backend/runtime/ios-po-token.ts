/**
 * iOS / iPadOS PO token provider (`#runtime-po-token`).
 * Delegates BotGuard minting to the native Swift offscreen WKWebView via `PlatformRuntime.poToken`.
 * Zero `jsdom`, zero `node:*`.
 */
import { getPlatformRuntime, hasPlatformRuntime } from "./types";

export async function mintPoTokenPlatform(visitorData: string): Promise<string | null> {
  if (!hasPlatformRuntime()) return null;
  const provider = getPlatformRuntime().poToken;
  if (!provider) return null;
  return provider.mint(visitorData);
}

export function invalidatePoTokenPlatform(): void {
  if (hasPlatformRuntime()) {
    getPlatformRuntime().poToken?.invalidate();
  }
}
