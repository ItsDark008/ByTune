/**
 * Rooms for Google Drive accounts. Rooms still run on ByTune's server, so a Drive account signs in
 * there with its Google sign-in, in the background (Supabase signInWithIdToken): a Google account
 * that had a ByTune account lands in that same account, anyone else gets one made quietly. No
 * password and no second sign-up. It only happens when Rooms (or the one-time move of an old
 * library) needs it. The session is sealed on disk like the others and tied to the Google account.
 */
import { createClient, type Session, type SupabaseClient } from "@supabase/supabase-js";
import * as persist from "./persist";
import { openSecret, sealSecret } from "./secrets";
import * as google from "./google-auth";
import { normalizeSupabaseUrl, SUPABASE_ANON_KEY, SUPABASE_URL } from "../../src/lib/config";

const STORE = "rooms-auth";

let client: SupabaseClient | null = null;
let session: Session | null = null;
/** The Google account the session above belongs to. */
let owner: string | null = null;
let restored = false;
let signingIn: Promise<{ client: SupabaseClient; userId: string }> | null = null;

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
    if (next) void save();
  });
  return client;
}

async function save(): Promise<void> {
  await persist.writeData(STORE, session && owner ? { sealed: sealSecret(JSON.stringify({ owner, session })) } : null);
}

const live = (s: Session | null): boolean =>
  !!s?.user?.id && !!s.access_token && !(typeof s.expires_at === "number" && s.expires_at * 1000 <= Date.now());

/** Picks the saved session back up (once). */
async function restore(): Promise<void> {
  if (restored) return;
  restored = true;
  const raw = openSecret((persist.readData(STORE) as { sealed?: string } | null)?.sealed);
  if (!raw) return;
  try {
    const kept = JSON.parse(raw) as { owner?: string; session?: Session };
    if (!kept.owner || !kept.session?.refresh_token) return;
    owner = kept.owner;
    const { data, error } = await supabase().auth.setSession({ access_token: kept.session.access_token, refresh_token: kept.session.refresh_token });
    if (!error) session = data.session;
  } catch {
    /* unreadable: sign in afresh */
  }
}

/**
 * The Rooms server, signed in as this Google account (`googleId` is the Drive account's user id).
 * Signs in with the Google sign-in when there's no session for it yet.
 */
export async function roomsAccount(googleId: string): Promise<{ client: SupabaseClient; userId: string }> {
  await restore();
  if (owner === googleId && live(session)) return { client: supabase(), userId: (session as Session).user.id };
  if (signingIn) return signingIn;
  signingIn = (async () => {
    const token = await google.currentIdToken();
    const { data, error } = await supabase().auth.signInWithIdToken({ provider: "google", token });
    if (error || !data.session) {
      console.warn("[bytune] rooms sign-in:", error?.message ?? "no session");
      throw new Error("Rooms couldn't sign in with your Google account right now. Please try again later.");
    }
    owner = googleId;
    session = data.session;
    await save();
    return { client: supabase(), userId: data.session.user.id };
  })().finally(() => {
    signingIn = null;
  });
  return signingIn;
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
