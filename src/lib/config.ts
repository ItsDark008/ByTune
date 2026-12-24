/**
 * App-level configuration.
 *
 * ByTune's Supabase project isn't written here: scripts/build-main.mjs bakes it
 * into the build from BYTUNE_SUPABASE_URL / BYTUNE_SUPABASE_KEY (a local,
 * uncommitted .env, or CI secrets), so a copy of this code doesn't come wired
 * to ByTune's database. The publishable key still ships inside the app, as
 * Supabase intends; the real gate is Row-Level Security on the server. Without
 * them a build runs guest-only.
 */
/** Strip trailing slashes and any accidental `/rest/v1` suffix from a Supabase project URL. */
export function normalizeSupabaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "").replace(/\/+$/, "");
}

// Prefer standalone Vite defines (`__BYTUNE_*__`) so values survive in WKWebView where `process` is undefined.
// Literal member expressions stay intact for Node/esbuild `process.env.*` defines and test sandboxes.
const rawSupabaseUrl =
  (typeof __BYTUNE_SUPABASE_URL__ === "string" && __BYTUNE_SUPABASE_URL__
    ? __BYTUNE_SUPABASE_URL__
    : undefined) ??
  (typeof process === "undefined" ? undefined : process.env.BYTUNE_SUPABASE_URL) ??
  "";
export const SUPABASE_URL = normalizeSupabaseUrl(rawSupabaseUrl);
export const SUPABASE_ANON_KEY =
  (typeof __BYTUNE_SUPABASE_KEY__ === "string" && __BYTUNE_SUPABASE_KEY__
    ? __BYTUNE_SUPABASE_KEY__
    : undefined) ??
  (typeof process === "undefined" ? undefined : process.env.BYTUNE_SUPABASE_KEY) ??
  "";

/**
 * ByTune's Google sign-in for Drive sync: an OAuth client of type "Desktop app", baked in at build
 * time from BYTUNE_GOOGLE_CLIENT_ID / BYTUNE_GOOGLE_CLIENT_SECRET like the Supabase project. Google
 * treats a desktop app's client secret as public (every copy of the app carries it); PKCE is what
 * protects each sign-in (backend/services/google-auth.ts).
 */
export const GOOGLE_CLIENT_ID = (typeof process === "undefined" ? undefined : process.env.BYTUNE_GOOGLE_CLIENT_ID) ?? "";
export const GOOGLE_CLIENT_SECRET = (typeof process === "undefined" ? undefined : process.env.BYTUNE_GOOGLE_CLIENT_SECRET) ?? "";

/**
 * iOS / iPadOS Google OAuth client placeholders (public installed-app client, no secret needed).
 * Configured via `BYTUNE_GOOGLE_IOS_CLIENT_ID` and `BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID`.
 */
export const GOOGLE_IOS_CLIENT_ID =
  (typeof __BYTUNE_GOOGLE_IOS_CLIENT_ID__ === "string" && __BYTUNE_GOOGLE_IOS_CLIENT_ID__
    ? __BYTUNE_GOOGLE_IOS_CLIENT_ID__
    : undefined) ??
  (typeof process === "undefined" ? undefined : process.env.BYTUNE_GOOGLE_IOS_CLIENT_ID) ??
  "";
export const GOOGLE_IOS_REVERSED_CLIENT_ID =
  (typeof __BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID__ === "string" && __BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID__
    ? __BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID__
    : undefined) ??
  (typeof process === "undefined" ? undefined : process.env.BYTUNE_GOOGLE_IOS_REVERSED_CLIENT_ID) ??
  "";

/**
 * The last day ByTune's own accounts (username or Google through ByTune's server) keep syncing.
 * Until then they can move their library to Google Drive with one sign-in; after it, ByTune stops
 * using its server for sync and the old sign-in goes away. 60 days after 1.3.0, the Drive release (2026-12-10).
 */
export const ACCOUNTS_CLOSE = "2027-02-08";
export const accountsOpen = (now = Date.now()): boolean => now < Date.parse(`${ACCOUNTS_CLOSE}T23:59:59Z`);

/** Connect Apple Music stays hidden until it's tried with a paid plan; adding a playlist by its link works without it. */
export const APPLE_MUSIC_CONNECT = false;

/** Deep-link scheme used for the Google OAuth redirect back into the app. */
export const OAUTH_PROTOCOL = "bytune";
export const OAUTH_REDIRECT = "bytune://oauth/callback";

/** Local JSON stores replicated to the cloud when signed in. */
export const SYNCED_STORES = [
  "library",
  "settings",
  "recent-searches",
  "listening-signals",
  "listening-history",
  // Not "artist-meta-cache": a lookup cache every device refills itself.
  "recent-items",
] as const;

/**
 * Username namespace that never collides with real email addresses.
 *
 * Usernames may contain `_` and `@`; the auth provider's email validation
 * rejects a raw `@` inside the local part, so every `@` maps to `--`. The
 * mapping is injective over the allowed charset (`-` is not a legal username
 * character, so `--` can only ever come from an `@`), and names without `@`
 * map exactly as they always have — existing accounts are unaffected.
 */
export const syntheticEmail = (username: string): string =>
  `${username.toLowerCase().replace(/@/g, "--")}@users.bytune.local`;
