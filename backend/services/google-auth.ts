/**
 * Google sign-in for the Drive-synced account, in the main process only.
 *
 * The installed-app flow Google requires for desktop apps (RFC 8252): the person signs in on
 * Google's own page in their default browser, which hands an authorization code back to a one-time
 * address on this computer (http://127.0.0.1:<random port>). PKCE (S256) ties the code to this
 * sign-in and a random `state` ties the answer to this request, so no other app can use either.
 *
 * ByTune asks for the person's name and email (openid email profile) and drive.appdata: its own
 * hidden folder in their Drive, nothing else in it. The refresh token is sealed on disk
 * (secrets.ts); access and ID tokens live in memory only.
 */
import { awaitOAuthCode, cancelOAuthFlow } from "#runtime-oauth";
import { hostShell as shell } from "../host";
import { base64UrlToUtf8, bytesToBase64Url } from "../runtime/iso";
import { randomBytes, sha256Base64Url } from "../runtime/iso-crypto";
import { getPlatformRuntime, hasPlatformRuntime } from "../runtime/types";
import * as persist from "./persist";
import { openSecret, sealSecret } from "./secrets";
import { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_IOS_CLIENT_ID } from "../../src/lib/config";
import { normalizeRoomAvatarUrl } from "../../src/lib/avatar";

export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.appdata";
const SCOPES = ["openid", "email", "profile", DRIVE_SCOPE];
const STORE = "google-auth";
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
/** Refresh a little before Google's expiry, so a request never leaves with a token about to lapse. */
const EARLY_MS = 60_000;

const endpoints = {
  auth: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
};
let clientId = GOOGLE_CLIENT_ID;
let clientSecret = GOOGLE_CLIENT_SECRET;
let openBrowser: (url: string) => Promise<void> = (url) => shell.openExternal(url);

/** Tests and the dev build's stand-in Google point these elsewhere. */
export function configureForTest(next: { endpoints?: Partial<typeof endpoints>; clientId?: string; clientSecret?: string; open?: (url: string) => Promise<void> }): void {
  if (next.endpoints) Object.assign(endpoints, next.endpoints);
  if (next.clientId !== undefined) clientId = next.clientId;
  if (next.clientSecret !== undefined) clientSecret = next.clientSecret;
  if (next.open) openBrowser = next.open;
}

export type GoogleAuthProblem = "config" | "cancelled" | "denied" | "scope" | "expired" | "network" | "failed";

/** A sign-in or token problem, with a message that can be shown as it is. */
export class GoogleAuthError extends Error {
  constructor(message: string, readonly problem: GoogleAuthProblem) {
    super(message);
    this.name = "GoogleAuthError";
  }
}

export interface GoogleIdentity {
  /** Google's stable id for the account. */
  sub: string;
  email: string;
  name: string;
  /** Normalized Google profile photo thumbnail URL (=s96-c), when present in the ID token. */
  picture?: string;
}

interface Stored extends GoogleIdentity {
  refreshToken: string;
}

interface Expiring {
  token: string;
  expiresAt: number;
}

let stored: Stored | null | undefined; // undefined: not read from disk yet
let access: Expiring | null = null;
let idToken: Expiring | null = null;
let refreshing: Promise<void> | null = null;
/** Google refused the saved sign-in (revoked, or expired): the person has to sign in again. */
let expired = false;

const isMobileOAuth = (): boolean => hasPlatformRuntime() && !getPlatformRuntime().capabilities.supportsLocalHttpOAuth;
const activeClientId = (): string => {
  if (isMobileOAuth()) {
    const rt = getPlatformRuntime().oauth;
    return rt?.clientId() || GOOGLE_IOS_CLIENT_ID || clientId;
  }
  return clientId;
};
const activeClientSecret = (): string => {
  if (isMobileOAuth()) {
    const rt = getPlatformRuntime().oauth;
    return rt?.clientSecret() || "";
  }
  return clientSecret;
};

export const configured = (): boolean => {
  if (isMobileOAuth()) {
    const rt = getPlatformRuntime().oauth;
    if (rt) return rt.isConfigured() || !!activeClientId();
    return !!GOOGLE_IOS_CLIENT_ID;
  }
  return !!clientId && !!clientSecret;
};

/** PKCE: a random verifier and its S256 challenge. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = bytesToBase64Url(randomBytes(32));
  return { verifier, challenge: sha256Base64Url(verifier) };
}

function load(): Stored | null {
  if (stored !== undefined) return stored;
  const sealed = (persist.readData(STORE) as { sealed?: string } | null)?.sealed;
  const raw = openSecret(sealed);
  try {
    const value = raw ? (JSON.parse(raw) as Partial<Stored>) : null;
    const picture = normalizeRoomAvatarUrl(value?.picture) ?? undefined;
    stored = value?.sub && value.refreshToken
      ? { sub: value.sub, email: value.email ?? "", name: value.name ?? "", ...(picture ? { picture } : {}), refreshToken: value.refreshToken }
      : null;
  } catch {
    stored = null;
  }
  return stored;
}

async function save(value: Stored | null): Promise<void> {
  stored = value;
  await persist.writeData(STORE, value ? { sealed: sealSecret(JSON.stringify(value)) } : null);
}

/** The signed-in Google account, or null. */
export function identity(): GoogleIdentity | null {
  const s = load();
  return s ? { sub: s.sub, email: s.email, name: s.name, ...(s.picture ? { picture: s.picture } : {}) } : null;
}

/** True after Google refused the saved sign-in: syncing waits until the person signs in again. */
export const needsSignIn = (): boolean => expired;

/** The claims of an ID token that came straight from Google's token endpoint (over TLS). */
export function readIdToken(token: string): GoogleIdentity & { exp: number } {
  const part = token.split(".")[1];
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(base64UrlToUtf8(part ?? "")) as Record<string, unknown>;
  } catch {
    throw new GoogleAuthError("Google sent back a sign-in ByTune couldn't read.", "failed");
  }
  const iss = claims.iss;
  const aud = claims.aud;
  const exp = Number(claims.exp);
  const expectedClientId = activeClientId();
  if (
    (iss !== "https://accounts.google.com" && iss !== "accounts.google.com") ||
    (aud !== expectedClientId && !(Array.isArray(aud) && aud.includes(expectedClientId))) ||
    typeof claims.sub !== "string" ||
    !claims.sub ||
    !Number.isFinite(exp) ||
    exp * 1000 < Date.now() - 5 * 60_000
  ) {
    throw new GoogleAuthError("Google sent back a sign-in for a different app.", "failed");
  }
  const picture = normalizeRoomAvatarUrl(claims.picture) ?? undefined;
  return {
    sub: claims.sub,
    email: typeof claims.email === "string" ? claims.email : "",
    name: typeof claims.name === "string" ? claims.name : "",
    ...(picture ? { picture } : {}),
    exp,
  };
}

async function awaitCode(state: string, authUrl: (redirect: string) => string): Promise<{ code: string; redirect: string }> {
  try {
    return await awaitOAuthCode(state, authUrl, { openBrowser, timeoutMs: SIGN_IN_TIMEOUT_MS });
  } catch (err) {
    const e = err as { message?: string; problem?: GoogleAuthProblem } | null;
    if (e && (e.problem === "cancelled" || e.problem === "denied" || e.problem === "failed")) {
      throw new GoogleAuthError(e.message ?? "Google sign-in didn't finish. Please try again.", e.problem);
    }
    throw new GoogleAuthError(
      err instanceof Error ? err.message : "Google sign-in didn't finish. Please try again.",
      "failed"
    );
  }
}

/** Stops a sign-in still waiting for the browser. */
export function cancelSignIn(): void {
  cancelOAuthFlow();
}

async function tokenRequest(params: Record<string, string>): Promise<Record<string, unknown>> {
  let res: Response;
  const reqParams: Record<string, string> = { client_id: activeClientId(), ...params };
  const secret = activeClientSecret();
  if (secret) reqParams.client_secret = secret;
  try {
    res = await fetch(endpoints.token, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(reqParams).toString(),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new GoogleAuthError("Couldn't reach Google. Check your connection and try again.", "network");
  }
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (body.error === "invalid_grant") throw new GoogleAuthError("Your Google sign-in has expired. Sign in again to keep syncing.", "expired");
    if (res.status === 408 || res.status === 429 || res.status >= 500) {
      throw new GoogleAuthError("Google isn't answering right now. Please try again.", "network");
    }
    throw new GoogleAuthError("Google sign-in didn't finish. Please try again.", "failed");
  }
  return body;
}

const keepAccess = (body: Record<string, unknown>): void => {
  const token = typeof body.access_token === "string" ? body.access_token : "";
  const secs = Number(body.expires_in);
  if (!token) throw new GoogleAuthError("Google sign-in didn't finish. Please try again.", "failed");
  access = { token, expiresAt: Date.now() + (Number.isFinite(secs) && secs > 0 ? secs : 3600) * 1000 };
};

const keepIdToken = (body: Record<string, unknown>): GoogleIdentity | null => {
  if (typeof body.id_token !== "string") return null;
  const who = readIdToken(body.id_token);
  idToken = { token: body.id_token, expiresAt: who.exp * 1000 };
  return { sub: who.sub, email: who.email, name: who.name, ...(who.picture ? { picture: who.picture } : {}) };
};

/**
 * Signs in through the browser. Resolves with the Google account (and its ID token, for ByTune's
 * Rooms server) once the person allowed both their profile and ByTune's Drive folder.
 */
export async function signIn(opts: { loginHint?: string } = {}): Promise<{ identity: GoogleIdentity; idToken: string }> {
  if (!configured()) throw new GoogleAuthError("Google sign-in isn't set up in this build of ByTune.", "config");
  cancelSignIn(); // one sign-in at a time: a newer click wins
  const { verifier, challenge } = pkcePair();
  const state = bytesToBase64Url(randomBytes(16));
  const { code, redirect } = await awaitCode(state, (redirectUri) => {
    const url = new URL(endpoints.auth);
    url.search = new URLSearchParams({
      client_id: activeClientId(),
      redirect_uri: redirectUri,
      response_type: "code",
      scope: SCOPES.join(" "),
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      // A refresh token every time, and always the account picker (shared computers).
      access_type: "offline",
      prompt: "consent select_account",
      ...(opts.loginHint ? { login_hint: opts.loginHint } : {}),
    }).toString();
    return url.toString();
  });
  const body = await tokenRequest({ code, code_verifier: verifier, redirect_uri: redirect, grant_type: "authorization_code" });
  const granted = String(body.scope ?? "").split(/\s+/);
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
  if (!granted.includes(DRIVE_SCOPE)) {
    // Google lets people untick a permission. Without the folder there's nowhere to keep the library.
    throw new GoogleAuthError("ByTune needs your OK to keep your library in your Google Drive. Sign in again and leave that box ticked.", "scope");
  }
  if (!refreshToken || typeof body.id_token !== "string") throw new GoogleAuthError("Google sign-in didn't finish. Please try again.", "failed");
  const who = readIdToken(body.id_token);
  keepAccess(body);
  keepIdToken(body);
  expired = false;
  await save({ sub: who.sub, email: who.email, name: who.name, ...(who.picture ? { picture: who.picture } : {}), refreshToken });
  return { identity: { sub: who.sub, email: who.email, name: who.name, ...(who.picture ? { picture: who.picture } : {}) }, idToken: body.id_token };
}

/** Exchanges the saved refresh token for fresh tokens; concurrent callers share one request. */
function refresh(): Promise<void> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const s = load();
    if (!s) {
      expired = true;
      throw new GoogleAuthError("Sign in with Google again to keep syncing.", "expired");
    }
    try {
      const body = await tokenRequest({ refresh_token: s.refreshToken, grant_type: "refresh_token" });
      keepAccess(body);
      if (typeof body.id_token !== "string") {
        console.warn("[google-auth] refresh response omitted id_token");
      }
      const refreshedIdentity = keepIdToken(body);
      expired = false;
      const nextRefresh = typeof body.refresh_token === "string" && body.refresh_token !== s.refreshToken ? body.refresh_token : s.refreshToken;
      const nextPicture = refreshedIdentity?.picture ?? s.picture;
      if (nextRefresh !== s.refreshToken || nextPicture !== s.picture) {
        await save({ ...s, ...(nextPicture ? { picture: nextPicture } : {}), refreshToken: nextRefresh });
      }
    } catch (err) {
      if (err instanceof GoogleAuthError && err.problem === "expired") expired = true;
      throw err;
    }
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

/** A Google access token good for at least another minute. */
export async function accessToken(): Promise<string> {
  if (access && access.expiresAt - EARLY_MS > Date.now()) return access.token;
  await refresh();
  return (access as Expiring).token;
}

/** Drops the access token in memory (Google said it no longer works): the next call refreshes. */
export function forgetAccessToken(): void {
  access = null;
}

/** Drops the ID token in memory so the next `currentIdToken()` call refreshes once from Google. */
export function forgetIdToken(): void {
  idToken = null;
}

/** A Google ID token good for at least another minute (Rooms signs in to ByTune's server with it). */
export async function currentIdToken(): Promise<string> {
  if (!idToken || idToken.expiresAt - EARLY_MS <= Date.now()) await refresh();
  if (!idToken) throw new GoogleAuthError("Sign in with Google again to use Rooms.", "expired");
  return idToken.token;
}

/**
 * Signs out on this computer: the tokens are forgotten here. ByTune's access isn't revoked at
 * Google, since that would sign the person out on their other computers too; they can remove it in
 * their Google Account (Security → third-party connections) whenever they like.
 */
export async function signOut(): Promise<void> {
  forgetLocal();
  await save(null);
}

/** Forgets the tokens in memory (an app data reset deletes the file itself). */
export function forgetLocal(): void {
  cancelSignIn();
  stored = null;
  access = null;
  idToken = null;
  expired = false;
}

/** Resets in-memory cache without touching disk (used by tests to simulate an app restart/update). */
export function reloadFromDiskForTest(): void {
  stored = undefined;
  access = null;
  idToken = null;
  expired = false;
}
