/**
 * Rooms for Google Drive accounts. Rooms still run on ByTune's server, so a Drive account signs in
 * there with its Google sign-in, in the background (Supabase signInWithIdToken): a Google account
 * that had a ByTune account lands in that same account, anyone else gets one made quietly. No
 * password and no second sign-up. It only happens when Rooms (or the one-time move of an old
 * library) needs it. The session is sealed on disk like the others and tied to the Google account.
 */
import { createClient, type Session, type SupabaseClient } from "@supabase/supabase-js";
import { getPlatformRuntime, hasPlatformRuntime } from "../runtime/types";
import * as persist from "./persist";
import { openSecret, sealSecret } from "./secrets";
import * as google from "./google-auth";
import { normalizeSupabaseUrl, SUPABASE_ANON_KEY, SUPABASE_URL } from "../../src/lib/config";

const STORE = "rooms-auth";
const EARLY_MS = 60_000;

function formatSafeSupabaseError(err: unknown): string {
  if (!err || typeof err !== "object") {
    return typeof err === "string" ? err.slice(0, 200) : "no session";
  }
  const e = err as { status?: unknown; code?: unknown; message?: unknown; name?: unknown };
  const parts: string[] = [];
  if (typeof e.status === "number" && Number.isFinite(e.status)) parts.push(`status=${e.status}`);
  if (typeof e.code === "string" && e.code) parts.push(`code=${e.code.slice(0, 64)}`);
  const rawMsg =
    typeof e.message === "string" && e.message
      ? e.message
      : typeof e.name === "string" && e.name
        ? e.name
        : "unknown error";
  const safeMsg = rawMsg
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[JWT_REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._\-~+/=]+/gi, "Bearer [REDACTED]")
    .slice(0, 200);
  parts.push(`msg=${safeMsg}`);
  return parts.join(" ");
}

/**
 * What to tell the person. A client ID missing from the server's Google provider (or that provider
 * turned off) fails every time, so "try again later" would be wrong; the rest may well pass.
 */
function signInProblem(err: unknown): string {
  const e = (err ?? {}) as { message?: unknown; name?: unknown };
  const msg = typeof e.message === "string" ? e.message : "";
  if (/unacceptable audience|provider .*(not enabled|disabled|could not be found)/i.test(msg)) {
    return "Rooms aren't set up for this app's Google sign-in on ByTune's server yet.";
  }
  if (e.name === "AuthRetryableFetchError") return "Couldn't reach ByTune's Rooms server. Check your connection and try again.";
  return "Rooms couldn't sign in with your Google account right now. Please try again later.";
}

let client: SupabaseClient | null = null;
let session: Session | null = null;
/** The Google account the session above belongs to. */
let owner: string | null = null;
let restored = false;
let signingIn: Promise<{ client: SupabaseClient; userId: string }> | null = null;
let signingInOwner: string | null = null;
let onSignedOut: () => void = () => undefined;

/** Register a hook notified whenever GoTrue drops the Rooms session (e.g. expired refresh token). */
export function onRoomsAuthSignedOut(cb: () => void): void {
  onSignedOut = cb;
}

function supabase(): SupabaseClient {
  if (client) return client;
  const url = normalizeSupabaseUrl(SUPABASE_URL);
  if (!url || !SUPABASE_ANON_KEY) throw new Error("Rooms aren't available in this build of ByTune.");
  client = createClient(url, SUPABASE_ANON_KEY, {
    auth: { autoRefreshToken: true, persistSession: false, detectSessionInUrl: false },
  });
  client.auth.onAuthStateChange((event, next) => {
    if (event === "INITIAL_SESSION" && !next) return;
    if (!next && event !== "SIGNED_OUT") return;
    session = next;
    if (next) {
      void save();
    } else if (event === "SIGNED_OUT") {
      onSignedOut();
    }
  });
  return client;
}

async function save(): Promise<void> {
  await persist.writeData(STORE, session && owner ? { sealed: sealSecret(JSON.stringify({ owner, session })) } : null);
  if (hasPlatformRuntime()) await getPlatformRuntime().flushPendingWrites?.();
}

const live = (s: Session | null): boolean =>
  !!s?.user?.id && !!s.access_token && !(typeof s.expires_at === "number" && s.expires_at * 1000 <= Date.now() + EARLY_MS);

/** Picks the saved session back up; retries on subsequent calls if a prior offline boot failed. */
async function restore(): Promise<void> {
  if (restored) return;
  const raw = openSecret((persist.readData(STORE) as { sealed?: string } | null)?.sealed);
  if (!raw) {
    restored = true;
    return;
  }
  try {
    const kept = JSON.parse(raw) as { owner?: string; session?: Session };
    if (!kept.owner || !kept.session?.refresh_token) {
      restored = true;
      return;
    }
    owner = kept.owner;
    const { data, error } = await supabase().auth.setSession({
      access_token: kept.session.access_token,
      refresh_token: kept.session.refresh_token,
    });
    if (!error && data.session) {
      session = data.session;
      restored = true;
    } else if (error) {
      console.warn("[bytune] rooms session restore failed:", formatSafeSupabaseError(error));
    }
  } catch {
    /* transient offline/network error: allow retry on next roomsAccount() call */
  }
}

/**
 * The Rooms server, signed in as this Google account (`googleId` is the Drive account's user id).
 * Signs in with the Google sign-in when there's no session for it yet.
 */
export async function roomsAccount(googleId: string): Promise<{ client: SupabaseClient; userId: string }> {
  await restore();
  if (owner === googleId && live(session)) return { client: supabase(), userId: (session as Session).user.id };
  if (signingIn && signingInOwner === googleId) return signingIn;
  signingInOwner = googleId;
  const p = (async () => {
    let token: string;
    try {
      token = await google.currentIdToken();
    } catch (err) {
      const problem =
        err && typeof err === "object" && "problem" in err && typeof (err as { problem?: unknown }).problem === "string"
          ? (err as { problem: string }).problem
          : "unknown";
      console.warn("[bytune] rooms id_token failed:", `problem=${problem}`, formatSafeSupabaseError(err));
      throw err;
    }
    let { data, error } = await supabase().auth.signInWithIdToken({ provider: "google", token });
    if (error && /expired/i.test(error.message ?? "")) {
      google.forgetIdToken();
      try {
        token = await google.currentIdToken();
        ({ data, error } = await supabase().auth.signInWithIdToken({ provider: "google", token }));
      } catch (retryErr) {
        const problem =
          retryErr &&
          typeof retryErr === "object" &&
          "problem" in retryErr &&
          typeof (retryErr as { problem?: unknown }).problem === "string"
            ? (retryErr as { problem: string }).problem
            : "unknown";
        console.warn("[bytune] rooms id_token retry failed:", `problem=${problem}`, formatSafeSupabaseError(retryErr));
      }
    }
    if (error || !data.session) {
      console.warn("[bytune] rooms sign-in failed:", formatSafeSupabaseError(error));
      throw new Error(signInProblem(error));
    }
    owner = googleId;
    session = data.session;
    restored = true;
    await save();
    return { client: supabase(), userId: data.session.user.id };
  })().finally(() => {
    if (signingIn === p) {
      signingIn = null;
      signingInOwner = null;
    }
  });
  signingIn = p;
  return p;
}

/** The signed-in Rooms account, if there is one for this Google account (no new sign-in). */
export async function currentRoomsAccount(googleId: string): Promise<{ client: SupabaseClient; userId: string } | null> {
  await restore();
  return owner === googleId && live(session) ? { client: supabase(), userId: (session as Session).user.id } : null;
}

/** Signs out of the Rooms server here (the Drive account signed out, or app data was reset). */
export async function signOut(): Promise<void> {
  try {
    if (client && session) await client.auth.signOut({ scope: "local" });
  } catch {
    /* offline: forgotten here anyway */
  }
  session = null;
  owner = null;
  restored = true;
  await persist.writeData(STORE, null);
}
