/**
 * Pure helpers for Rooms Phase 3 social features (ephemeral reactions, chat, Pass the aux,
 * vote-to-skip progress, and session track history). Kept framework-free so they can be
 * thoroughly unit-tested without DOM or Tauri mocks.
 */
import type { RoomMember, RoomState, Track } from "../types";
import type { RoomChatMessage, RoomControlRequest } from "../stores/room";
import { ROOM_AWAY_MS } from "./roomPresets";
import { effectivePerms, ROOM_PERM_PLAYBACK, ROOM_PERM_SKIP, voteSkipThreshold } from "./roomSync";

export const ROOM_REACTION_EMOJIS = ["🔥", "💜", "👏", "🤯", "🎵", "😂"] as const;

export const MAX_ROOM_CHAT = 50;
export const MAX_ROOM_CHAT_LENGTH = 160;
export const MAX_ROOM_CONTROL_REQUESTS = 5;
export const MAX_ROOM_RECENT_TRACKS = 15;
export const MAX_VISIBLE_REACTIONS = 12;

/** Pending "Pass the aux" requests auto-expire after 60 s. */
export const CONTROL_REQUEST_TTL_MS = 60_000;
/** Outgoing cooldowns mirrored in UI for crisp feedback (sidecar also enforces authoritatively). */
export const CONTROL_REQUEST_COOLDOWN_MS = 30_000;
export const CHAT_COOLDOWN_MS = 2_000;
export const REACTION_OUT_LIMIT = { max: 3, windowMs: 5_000 } as const;

/** Renderer-side belt-and-suspenders anti-spam windows per remote senderId. */
export const RENDERER_IN_LIMITS = {
  reaction: { max: 6, windowMs: 5_000 },
  chat: { max: 3, windowMs: 4_000 },
  control_request: { max: 1, windowMs: 20_000 },
} as const;

const CTRL_CHARS_RE = /[\u0000-\u001f\u007f]+/g;

/** Strips control characters, collapses linebreaks, trims, and caps at 160 characters. */
export function sanitizeChatText(raw: string): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(CTRL_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ROOM_CHAT_LENGTH);
}

/** Bounded sliding-window rate limiter used by the renderer for both outgoing UI feedback and incoming flood defense. */
export interface SlidingWindowLimiter {
  take(key: string, max: number, windowMs: number, now?: number): boolean;
  remainingMs(key: string, max: number, windowMs: number, now?: number): number;
  clear(): void;
}

export function createSlidingWindowLimiter(maxKeys = 200): SlidingWindowLimiter {
  const buckets = new Map<string, number[]>();

  const prune = (key: string, windowMs: number, now: number): number[] => {
    const cutoff = now - windowMs;
    const prev = buckets.get(key);
    if (!prev) return [];
    const kept = prev.filter((t) => t > cutoff);
    if (kept.length === 0) buckets.delete(key);
    else if (kept.length !== prev.length) buckets.set(key, kept);
    return kept;
  };

  return {
    take(key: string, max: number, windowMs: number, now = Date.now()): boolean {
      const recent = prune(key, windowMs, now);
      if (recent.length >= max) return false;
      recent.push(now);
      buckets.set(key, recent);
      if (buckets.size > maxKeys) {
        const cutoff = now - windowMs;
        for (const [k, v] of buckets) {
          if (v.every((t) => t <= cutoff)) buckets.delete(k);
        }
      }
      return true;
    },
    remainingMs(key: string, max: number, windowMs: number, now = Date.now()): number {
      const recent = prune(key, windowMs, now);
      if (recent.length < max) return 0;
      const oldest = recent[0];
      return Math.max(0, oldest + windowMs - now);
    },
    clear(): void {
      buckets.clear();
    },
  };
}

/** Counts members seen within the last `awayMs` (75 s by default), at least 1 when the room has members. */
export function countActiveMembers(
  members: readonly RoomMember[],
  serverNowMs: number,
  awayMs = ROOM_AWAY_MS
): number {
  if (members.length === 0) return 0;
  let active = 0;
  for (const m of members) {
    if (serverNowMs - m.lastSeenMs <= awayMs) active++;
  }
  return Math.max(1, active);
}

export interface VoteSkipProgress {
  count: number;
  threshold: number;
  activeCount: number;
  hasVoted: boolean;
}

/** Computes live vote-to-skip progress matching 0008-rooms-v2.sql strict majority (`floor(active / 2) + 1`). */
export function voteSkipProgress(
  room: Pick<RoomState, "members" | "skipVotes">,
  serverNowMs: number,
  me: string | null
): VoteSkipProgress {
  const activeCount = countActiveMembers(room.members, serverNowMs);
  const threshold = voteSkipThreshold(activeCount);
  const votes = room.skipVotes ?? [];
  return {
    count: votes.length,
    threshold,
    activeCount,
    hasVoted: !!me && votes.includes(me),
  };
}

/** Circular buffer append for in-memory session chat (sanitizes text, dedups by id, caps at 50). */
export function appendChatMessage(
  list: readonly RoomChatMessage[],
  msg: RoomChatMessage
): RoomChatMessage[] {
  const cleanText = sanitizeChatText(msg.text);
  if (!cleanText) return [...list];
  const cleanMsg: RoomChatMessage = cleanText === msg.text ? msg : { ...msg, text: cleanText };
  return [...list.filter((m) => m.id !== cleanMsg.id), cleanMsg].slice(-MAX_ROOM_CHAT);
}

/** Appends a track to the in-memory session history (dedups contiguous repeats and older copies, caps at 15). */
export function appendRecentTrack(list: readonly Track[], track: Track | null): Track[] {
  if (!track) return [...list];
  if (list[0]?.id === track.id) return [...list];
  return [track, ...list.filter((t) => t.id !== track.id)].slice(0, MAX_ROOM_RECENT_TRACKS);
}

/** Drops expired control requests (> 60 s), departed members, or members who already have DJ/Host/skip+playback control. */
export function pruneControlRequests(
  list: readonly RoomControlRequest[],
  room: Pick<RoomState, "hostId" | "hostOnly" | "defaultPerms" | "members">,
  nowMs: number,
  ttlMs = CONTROL_REQUEST_TTL_MS
): RoomControlRequest[] {
  if (list.length === 0) return [];
  const byId = new Map<string, RoomMember>();
  for (const m of room.members) byId.set(m.userId, m);
  return list.filter((req) => {
    if (nowMs - req.sentAt > ttlMs) return false;
    if (req.senderId === room.hostId) return false;
    const member = byId.get(req.senderId);
    if (!member) return false;
    if (member.role === "dj") return false;
    const perms = effectivePerms(room, req.senderId);
    if ((perms & (ROOM_PERM_PLAYBACK | ROOM_PERM_SKIP)) === (ROOM_PERM_PLAYBACK | ROOM_PERM_SKIP)) {
      return false;
    }
    return true;
  });
}

/** Caps visible floating reaction items at MAX_VISIBLE_REACTIONS (dropping oldest first). */
export function capFloatingReactions<T>(list: readonly T[], next: T, max = MAX_VISIBLE_REACTIONS): T[] {
  if (list.length + 1 <= max) return [...list, next];
  return [...list.slice(list.length + 1 - max), next];
}
