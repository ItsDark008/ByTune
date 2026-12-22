/**
 * The round avatar: its colour and its letter. The top bar's profile button and the account card in
 * Settings draw the same one, so you see the button you pressed again at the top of Settings.
 */

/* Every tone is mid-saturation and light enough that near-black text stays readable on it. */
const AVATAR_COLORS = [
  "#d97757", "#e0a458", "#d4c95a", "#8fc74f", "#5fc9a2",
  "#59a5d8", "#8f9bf4", "#c58af9", "#e17bb0", "#e06c75",
];

/* Deterministic per-user colour: a simple FNV-1a hash of the username picks
   the palette entry, so an account always gets the same colour across
   launches while different users land on effectively random ones. */
function avatarColor(seed: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

const GOOGLE_AVATAR_HOST = /^lh\d+\.googleusercontent\.com$/i;
const MAX_AVATAR_URL_LEN = 512;
export const MAX_FAILED_AVATAR_URLS = 64;

const failedAvatarUrls = new Set<string>();

/** Records an avatar URL that failed to load, evicting the oldest entry past 64 URLs (FIFO). */
export function rememberFailedAvatarUrl(url: string): void {
  if (!url) return;
  if (failedAvatarUrls.has(url)) return;
  if (failedAvatarUrls.size >= MAX_FAILED_AVATAR_URLS) {
    const oldest = failedAvatarUrls.values().next().value;
    if (oldest !== undefined) failedAvatarUrls.delete(oldest);
  }
  failedAvatarUrls.add(url);
}

export function isFailedAvatarUrl(url: string): boolean {
  return failedAvatarUrls.has(url);
}

export function clearFailedAvatarUrls(): void {
  failedAvatarUrls.clear();
}

export function failedAvatarCacheSize(): number {
  return failedAvatarUrls.size;
}

/** Deterministic two-stop gradient for room avatar fallbacks. */
export function roomAvatarStyle(seed: string, name: string): { letter: string; background: string; color: string } {
  const base = avatarColor(seed.trim().toLowerCase() || "guest");
  const idx = AVATAR_COLORS.indexOf(base);
  const next = AVATAR_COLORS[(idx + 2) % AVATAR_COLORS.length];
  const letter = name.trim() ? Array.from(name.trim())[0].toUpperCase() : "?";
  return {
    letter,
    color: base,
    background: `linear-gradient(135deg, ${base} 0%, ${next} 100%)`,
  };
}

/**
 * Validates and normalizes a Google profile photo URL for Rooms:
 * - Strict https:// + lh<N>.googleusercontent.com host (no userinfo/hash, <= 512 chars)
 * - Normalizes any existing size suffix (=s..., =w..., ?sz=...) to =s96-c thumbnails.
 * Returns null for any invalid or non-Google URL.
 */
export function normalizeRoomAvatarUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_AVATAR_URL_LEN) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || !GOOGLE_AVATAR_HOST.test(parsed.hostname)) return null;
  if (parsed.username || parsed.password || !parsed.pathname || parsed.pathname === "/") return null;
  parsed.hash = "";
  parsed.searchParams.delete("sz");
  const cleanPath = parsed.pathname.replace(/=(?:s|w|h)\d+[^/]*$/i, "");
  parsed.pathname = `${cleanPath}=s96-c`;
  const out = parsed.toString();
  return out.length <= MAX_AVATAR_URL_LEN ? out : null;
}

/**
 * The avatar for a session. The colour stays tied to the account, so it doesn't change with a new
 * display name. The letter is the first one of the name shown (a guest without a name, and a session
 * not loaded yet, show "G"), by code point, so an emoji stays whole.
 */
export function avatarFor(mode: "guest" | "account" | null, username: string | null, shown: string | null | undefined): { color: string; letter: string } {
  return {
    color: avatarColor(mode === "account" && username?.trim() ? username.trim().toLowerCase() : "guest"),
    letter: shown ? Array.from(shown)[0].toUpperCase() : "G",
  };
}
