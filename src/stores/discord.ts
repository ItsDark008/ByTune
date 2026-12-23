/**
 * Zustand store for Discord Rich Presence status, live activity preview,
 * incoming ACTIVITY_JOIN_REQUEST queue (capped at 5, TTL 60s), and
 * incoming ACTIVITY_JOIN confirmation modal state (TTL 5m).
 */
import { create } from "zustand";
import type {
  DiscordActivityPayload,
  DiscordJoinRequest,
  DiscordPendingJoin,
  DiscordRpcStatus,
} from "../types";
import { enqueueDiscordJoinRequest, pruneDiscordJoinRequests } from "../lib/discordActivity";

interface DiscordStoreState {
  status: DiscordRpcStatus;
  /** Latest computed activity payload (drives Settings → Discord live preview card). */
  previewActivity: DiscordActivityPayload | null;
  /** Incoming "Ask to Join" requests from Discord friends (capped at 5, TTL 60s). */
  joinRequests: DiscordJoinRequest[];
  /** Pending room join triggered by clicking Join / accepting invite on Discord (TTL 5m). */
  pendingJoin: DiscordPendingJoin | null;

  setStatus(status: DiscordRpcStatus): void;
  setPreviewActivity(activity: DiscordActivityPayload | null): void;
  pushJoinRequest(req: DiscordJoinRequest): void;
  removeJoinRequest(userId: string): void;
  pruneJoinRequests(nowMs?: number): void;
  clearJoinRequests(): void;
  setPendingJoin(pending: DiscordPendingJoin | null): void;
}

const PENDING_JOIN_KEY = "bytune:discord-pending-join";
const PENDING_JOIN_TTL_MS = 5 * 60_000;

function readPersistedPendingJoin(): DiscordPendingJoin | null {
  try {
    const raw = sessionStorage.getItem(PENDING_JOIN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DiscordPendingJoin> | null;
    if (!parsed || typeof parsed.code !== "string" || typeof parsed.receivedAt !== "number") return null;
    if (Date.now() - parsed.receivedAt > PENDING_JOIN_TTL_MS) {
      sessionStorage.removeItem(PENDING_JOIN_KEY);
      return null;
    }
    return { code: parsed.code, receivedAt: parsed.receivedAt };
  } catch {
    return null;
  }
}

function writePersistedPendingJoin(pending: DiscordPendingJoin | null): void {
  try {
    if (pending) sessionStorage.setItem(PENDING_JOIN_KEY, JSON.stringify(pending));
    else sessionStorage.removeItem(PENDING_JOIN_KEY);
  } catch {
    /* ignore storage unavailable */
  }
}

export const useDiscord = create<DiscordStoreState>((set) => ({
  status: { status: "disconnected", hasClientId: false },
  previewActivity: null,
  joinRequests: [],
  pendingJoin: readPersistedPendingJoin(),

  setStatus: (status) => set({ status }),
  setPreviewActivity: (previewActivity) => set({ previewActivity }),
  pushJoinRequest: (req) =>
    set((s) => ({
      joinRequests: enqueueDiscordJoinRequest(s.joinRequests, req),
    })),
  removeJoinRequest: (userId) =>
    set((s) => ({
      joinRequests: s.joinRequests.filter((r) => r.userId !== userId),
    })),
  pruneJoinRequests: (nowMs = Date.now()) =>
    set((s) => {
      if (s.joinRequests.length === 0) return s;
      const next = pruneDiscordJoinRequests(s.joinRequests, nowMs);
      return next.length === s.joinRequests.length ? s : { joinRequests: next };
    }),
  clearJoinRequests: () => set({ joinRequests: [] }),
  setPendingJoin: (pendingJoin) => {
    writePersistedPendingJoin(pendingJoin);
    set({ pendingJoin });
  },
}));
