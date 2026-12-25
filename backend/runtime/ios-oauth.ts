/**
 * iOS / iPadOS OAuth provider (`#runtime-oauth`).
 * Delegates Google OAuth PKCE to `ASWebAuthenticationSession` via `PlatformRuntime.oauth`.
 * Zero `node:http`, zero `node:net`.
 */
import { getPlatformRuntime, hasPlatformRuntime } from "./types";

export async function awaitOAuthCode(
  state: string,
  authUrl: (redirect: string) => string,
  opts?: { timeoutMs?: number; onRedirect?: string }
): Promise<{ code: string; redirect: string }> {
  if (!hasPlatformRuntime() || !getPlatformRuntime().oauth) {
    throw new Error("iOS OAuth bridge is not initialized.");
  }
  return getPlatformRuntime().oauth!.authorize({
    state,
    authUrl,
    redirectUri: opts?.onRedirect,
  });
}

export function cancelOAuthFlow(): void {
  if (hasPlatformRuntime()) {
    getPlatformRuntime().oauth?.cancel();
  }
}
