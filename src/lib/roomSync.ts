/**
 * The arithmetic of keeping a room together. Pure, so it is unit-tested; the room client in main
 * (backend/services/rooms.ts) and the player side (lib/rooms) both use it.
 *
 * A room says where its song is (positionMs) at a moment of the server's clock (anchorMs). Each
 * computer measures how far its clock is from the server's (the offset), works out where the song
 * should be now, and moves only when it's off by more than DRIFT_MS: small differences are
 * inaudible across a voice call, and every correction is a skip.
 */
import type {
  RoomMember,
  RoomMemberRole,
  RoomState,
  RoomThemeMode,
  Track,
  TrackAttribution,
} from "../types";
import { normalizeRoomAvatarUrl } from "./avatar";

/** How far off a computer may be before it seeks back into place. */
export const DRIFT_MS = 1200;
/** What people type to join: no 0/O, 1/I/L. */
export const ROOM_CODE = /^[A-HJKMNP-Z2-9]{6}$/;
/** A room's queue: up to 100 songs (supabase/migrations/0004; a server still on 0002 takes 25). */
export const MAX_ROOM_QUEUE = 100;

/** Granular permission bitmask (0..15) enforced server-side in 0008-rooms-v2.sql. */
export const ROOM_PERM_PLAYBACK = 1;
export const ROOM_PERM_SKIP = 2;
export const ROOM_PERM_QUEUE_ADD = 4;
export const ROOM_PERM_QUEUE_EDIT = 8;
export const ROOM_PERM_ALL = 15;

export const ROOM_PRESET_ALL_DJ = 15;
export const ROOM_PRESET_COLLAB = 13;
export const ROOM_PRESET_QUEUE_FREE = 4;
export const ROOM_PRESET_HOST_ONLY = 0;

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const CTRL_RE = /[\u0000-\u001f\u007f]/;

export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);

/** Strict majority required for vote-to-skip: 1->1, 2->2, 3->2, 4->3. */
export const voteSkipThreshold = (activeMembers: number): number =>
  Math.floor(Math.max(1, Math.floor(activeMembers)) / 2) + 1;

/** Effective permission bitmask (0..15) for `userId` in `s` (backwards-compatible with 0004 states). */
export function effectivePerms(
  s: Pick<RoomState, "hostId" | "hostOnly" | "defaultPerms" | "members">,
  userId: string | null | undefined
): number {
  if (!userId) return 0;
  if (userId === s.hostId) return ROOM_PERM_ALL;
  const m = s.members.find((x) => x.userId === userId);
  if (!m) return 0;
  if (typeof m.perms === "number" && Number.isInteger(m.perms) && m.perms >= 0 && m.perms <= ROOM_PERM_ALL) {
    return m.perms;
  }
  if (typeof m.permsOverride === "number" && Number.isInteger(m.permsOverride) && m.permsOverride >= 0 && m.permsOverride <= ROOM_PERM_ALL) {
    return m.permsOverride;
  }
  if (m.role === "dj") return ROOM_PERM_ALL;
  if (m.role === "listener") return 0;
  if (typeof s.defaultPerms === "number" && Number.isInteger(s.defaultPerms) && s.defaultPerms >= 0 && s.defaultPerms <= ROOM_PERM_ALL) {
    return s.defaultPerms;
  }
  return s.hostOnly ? 0 : ROOM_PERM_ALL;
}

export const canPlayback = (s: Pick<RoomState, "hostId" | "hostOnly" | "defaultPerms" | "members">, userId: string | null | undefined): boolean =>
  (effectivePerms(s, userId) & ROOM_PERM_PLAYBACK) !== 0;

export const canSkip = (s: Pick<RoomState, "hostId" | "hostOnly" | "defaultPerms" | "members">, userId: string | null | undefined): boolean =>
  (effectivePerms(s, userId) & ROOM_PERM_SKIP) !== 0;

export const canQueueAdd = (s: Pick<RoomState, "hostId" | "hostOnly" | "defaultPerms" | "members">, userId: string | null | undefined): boolean =>
  (effectivePerms(s, userId) & ROOM_PERM_QUEUE_ADD) !== 0;

export const canQueueEdit = (s: Pick<RoomState, "hostId" | "hostOnly" | "defaultPerms" | "members">, userId: string | null | undefined): boolean =>
  (effectivePerms(s, userId) & ROOM_PERM_QUEUE_EDIT) !== 0;

/** A room code out of what was typed or pasted: "abc-234", " ABC234 ", or an invite link. */
export function roomCodeIn(text: string): string | null {
  const link = /^bytune:\/\/room\/([A-Za-z0-9-]+)\/?$/i.exec(text.trim());
  const code = (link ? link[1] : text).replace(/[\s-]/g, "").toUpperCase();
  return ROOM_CODE.test(code) ? code : null;
}

export const inviteLink = (code: string): string => `bytune://room/${code}`;

/** One reading of the server's clock, with this computer's clock just before and after asking. */
export interface ClockSample {
  sentAt: number;
  receivedAt: number;
  serverMs: number;
}

/**
 * The server's clock minus this one's. The reading with the shortest round trip is the surest:
 * the server read its clock somewhere inside the trip, most likely near the middle.
 */
export function clockOffset(samples: readonly ClockSample[]): number | null {
  let best: ClockSample | null = null;
  for (const s of samples) {
    if (s.receivedAt < s.sentAt || !Number.isFinite(s.serverMs)) continue;
    if (!best || s.receivedAt - s.sentAt < best.receivedAt - best.sentAt) best = s;
  }
  return best ? Math.round(best.serverMs - (best.sentAt + best.receivedAt) / 2) : null;
}

/**
 * Where the room's song is at server time `serverNow`, in ms; and, for a start anchored ahead
 * that hasn't come yet, how long until it does (the song waits at `positionMs` meanwhile).
 */
export function roomPosition(s: Pick<RoomState, "positionMs" | "anchorMs" | "playing">, serverNow: number): { ms: number; startsInMs: number } {
  if (!s.playing) return { ms: s.positionMs, startsInMs: 0 };
  const since = serverNow - s.anchorMs;
  return since < 0 ? { ms: s.positionMs, startsInMs: -since } : { ms: s.positionMs + since, startsInMs: 0 };
}

/** Whether this computer's position is far enough from the room's to seek. */
export const offBy = (localMs: number, roomMs: number): boolean => Math.abs(localMs - roomMs) > DRIFT_MS;

const YT_ID = /^[A-Za-z0-9_-]{11}$/;
const text = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length <= max ? v : undefined);

/** Sanitizes optional track attribution (`addedBy`) so it matches 0008's room_song_ok() contract. */
export function sanitizeTrackAttribution(v: unknown): TrackAttribution | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (!isUuid(o.userId) || typeof o.name !== "string") return undefined;
  const name = o.name.trim();
  if (!name || name.length > 30 || CTRL_RE.test(name)) return undefined;
  return { userId: o.userId, name };
}

/** A song as a room may carry it: a YouTube song, its display fields, nothing of this computer's. */
export function roomTrack(v: unknown): Track | null {
  const t = v as Record<string, unknown> | null;
  if (!t || typeof t !== "object" || typeof t.id !== "string" || !YT_ID.test(t.id)) return null;
  const thumb = text(t.thumb, 2000) ?? "";
  const duration = typeof t.duration === "number" && Number.isFinite(t.duration) && t.duration >= 0 && t.duration < 86_400 ? t.duration : 0;
  const addedBy = sanitizeTrackAttribution(t.addedBy);
  return {
    id: t.id,
    title: text(t.title, 300) || "Unknown title",
    artist: text(t.artist, 300) || "Unknown artist",
    duration,
    thumb: /^https:\/\//.test(thumb) ? thumb : "",
    ...(text(t.album, 300) ? { album: text(t.album, 300) } : {}),
    ...(text(t.artistId, 100) ? { artistId: text(t.artistId, 100) } : {}),
    ...(text(t.albumId, 100) ? { albumId: text(t.albumId, 100) } : {}),
    ...(t.explicit === true ? { explicit: true } : {}),
    ...(addedBy ? { addedBy } : {}),
  };
}

const finite = (v: unknown, min: number, max: number): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : null;

const intIn = (v: unknown, min: number, max: number): number | null =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null;

const cleanLabel = (v: unknown, max: number): string | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  if (!t || t.length > max || CTRL_RE.test(t)) return null;
  return t;
};

const memberRole = (v: unknown): RoomMemberRole | undefined =>
  v === "member" || v === "dj" || v === "listener" ? v : undefined;

const themeMode = (v: unknown): RoomThemeMode | undefined =>
  v === "artwork" || v === "custom" ? v : undefined;

/** A room's state as the server sends it, checked field by field; null when it isn't one. */
export function roomState(v: unknown): RoomState | null {
  const s = v as Record<string, unknown> | null;
  if (!s || typeof s !== "object") return null;
  const id = text(s.id, 64);
  const code = text(s.code, 6);
  const hostId = text(s.hostId, 64);
  const positionMs = finite(s.positionMs, 0, 86_400_000);
  const anchorMs = finite(s.anchorMs, 0, Number.MAX_SAFE_INTEGER);
  const seq = finite(s.seq, 0, Number.MAX_SAFE_INTEGER);
  if (!id || !code || !ROOM_CODE.test(code) || !hostId || positionMs === null || anchorMs === null || seq === null) return null;
  const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);

  const defaultPerms = intIn(s.defaultPerms, 0, ROOM_PERM_ALL);
  const maxMembers = intIn(s.maxMembers, 2, 50);
  const title = cleanLabel(s.title, 40);
  const mood = cleanLabel(s.mood, 80);
  const mode = themeMode(s.themeMode);
  const accentColor =
    s.accentColor === undefined
      ? undefined
      : s.accentColor === null
        ? null
        : typeof s.accentColor === "string" && HEX_COLOR_RE.test(s.accentColor)
          ? s.accentColor
          : null;
  const locked = typeof s.locked === "boolean" ? s.locked : undefined;
  const voteSkipEnabled = typeof s.voteSkipEnabled === "boolean" ? s.voteSkipEnabled : undefined;
  const skipVotes = Array.isArray(s.skipVotes)
    ? [...new Set(s.skipVotes.filter(isUuid))].slice(0, 50)
    : undefined;

  const members: RoomMember[] = list(s.members)
    .flatMap((m) => {
      const e = m as Record<string, unknown>;
      const userId = text(e?.userId, 64);
      const name = text(e?.name, 40);
      const lastSeenMs = finite(e?.lastSeenMs, 0, Number.MAX_SAFE_INTEGER) ?? 0;
      if (!userId || !name) return [];
      const role = memberRole(e.role);
      const perms = intIn(e.perms, 0, ROOM_PERM_ALL);
      const permsOverride = e.permsOverride === null ? null : intIn(e.permsOverride, 0, ROOM_PERM_ALL);
      const hasAvatarField = "avatarUrl" in e;
      const avatarUrl = hasAvatarField ? normalizeRoomAvatarUrl(e.avatarUrl) : undefined;
      const out: RoomMember = {
        userId,
        name,
        lastSeenMs,
        ...(role !== undefined ? { role } : {}),
        ...(perms !== null ? { perms } : {}),
        ...("permsOverride" in e && permsOverride !== undefined ? { permsOverride } : {}),
        ...(hasAvatarField ? { avatarUrl } : {}),
      };
      return [out];
    })
    .slice(0, 50);

  return {
    id,
    code,
    hostId,
    hostOnly: s.hostOnly === true,
    ...(defaultPerms !== null ? { defaultPerms } : {}),
    ...(maxMembers !== null ? { maxMembers } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(mood !== undefined ? { mood } : {}),
    ...(mode !== undefined ? { themeMode: mode } : {}),
    ...(accentColor !== undefined ? { accentColor } : {}),
    ...(locked !== undefined ? { locked } : {}),
    ...(voteSkipEnabled !== undefined ? { voteSkipEnabled } : {}),
    ...(skipVotes !== undefined ? { skipVotes } : {}),
    track: s.track == null ? null : roomTrack(s.track),
    positionMs,
    anchorMs,
    playing: s.playing === true,
    queue: list(s.queue).map(roomTrack).filter((t): t is Track => !!t).slice(0, MAX_ROOM_QUEUE),
    activity: list(s.activity).flatMap((a) => {
      const e = a as Record<string, unknown>;
      const atMs = finite(e?.atMs, 0, Number.MAX_SAFE_INTEGER);
      const line = text(e?.text, 200);
      return atMs !== null && line ? [{ atMs, text: line }] : [];
    }).slice(0, 20),
    members,
    seq,
  };
}
