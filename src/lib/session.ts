/** Renderer-side session state — mirrors the main process's local profile. */
import { create } from "zustand";
import { hasBridge } from "./bridge";

export interface SessionInfo {
  mode: "guest" | "account" | null;
  /**
   * An account's kind: "drive" syncs through the person's own Google Drive; "supabase" is a Ritmo
   * account on Ritmo's server, which can move to Drive until `moveBy` (config.ts ACCOUNTS_CLOSE).
   */
  kind?: "drive" | "supabase" | null;
  userId: string | null;
  /** A Drive account's Google address. */
  email?: string | null;
  /** A Ritmo-server account still open: the last day it can move (YYYY-MM-DD). */
  moveBy?: string;
  /** A Drive account whose Google sign-in lapsed: syncing waits for a fresh one. */
  googleSignInNeeded?: boolean;
  /** A Ritmo-server account whose saved sign-in is gone or can't be read: nothing syncs until it moves. */
  signInNeeded?: boolean;
  username: string | null;
  /** What people see (Rooms, the avatar). The username shows only in Settings. */
  displayName: string | null;
  /** Offered as the display name on the sign-up screens: a guest's own, or a new Google account's. */
  suggestedDisplayName?: string;
  /** Normalized Google profile photo thumbnail URL (=s96-c) for Rooms, when available. */
  avatarUrl?: string | null;
  freshInstall: boolean;
  /** Fresh Google sign-in still using the auto-generated username. */
  needsUsername?: boolean;
}

interface SessionState extends SessionInfo {
  loaded: boolean;
  refresh(): Promise<void>;
}

export const useSession = create<SessionState>((set) => ({
  mode: null,
  kind: null,
  userId: null,
  email: null,
  moveBy: undefined,
  googleSignInNeeded: false,
  signInNeeded: false,
  username: null,
  displayName: null,
  suggestedDisplayName: undefined,
  avatarUrl: null,
  freshInstall: false,
  needsUsername: false,
  loaded: false,
  refresh: async () => {
    try {
      const info = (await window.ritmo?.authGetSession()) as SessionInfo | undefined;
      set({
        mode: info?.mode ?? null,
        kind: info?.kind === "drive" || info?.kind === "supabase" ? info.kind : null,
        userId: info?.userId ?? null,
        email: typeof info?.email === "string" ? info.email : null,
        moveBy: typeof info?.moveBy === "string" ? info.moveBy : undefined,
        googleSignInNeeded: info?.googleSignInNeeded === true,
        signInNeeded: info?.signInNeeded === true,
        username: info?.username ?? null,
        displayName: typeof info?.displayName === "string" ? info.displayName : null,
        suggestedDisplayName: typeof info?.suggestedDisplayName === "string" ? info.suggestedDisplayName : undefined,
        avatarUrl: typeof info?.avatarUrl === "string" ? info.avatarUrl : null,
        freshInstall: info?.freshInstall === true,
        needsUsername: info?.needsUsername === true,
        loaded: true,
      });
    } catch {
      set({ loaded: true });
    }
  },
}));

/** The name shown for this person: their display name, else (an account without one yet) their username. */
export function shownName(s: Pick<SessionInfo, "mode" | "username" | "displayName">): string | null {
  return s.displayName?.trim() || (s.mode === "account" ? s.username?.trim() || null : null);
}

/** What keeps an account's avatar colour steady: its username, or a Drive account's Google address. */
export function avatarSeed(s: Pick<SessionInfo, "username" | "email" | "userId">): string | null {
  return s.username ?? s.email ?? s.userId ?? null;
}

/** "15 February 2027" for a YYYY-MM-DD day, in the reader's own way of writing dates. */
export function dayText(day: string): string {
  const at = new Date(`${day}T12:00:00`);
  return Number.isNaN(at.getTime()) ? day : at.toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
}

/** Subscribe once (App mount) so auth changes anywhere re-render the gate. */
export function watchSession(): () => void {
  if (!hasBridge()) return () => undefined;
  const off = window.ritmo!.onAuthChanged(() => void useSession.getState().refresh());
  void useSession.getState().refresh();
  return off;
}
