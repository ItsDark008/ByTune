/**
 * Pure Discord Rich Presence activity builder, coalescing/rate-limit helpers,
 * join-request queue management, and pending-join state machine.
 *
 * Kept 100% framework-free so every state in the matrix is unit-tested in Node
 * and reused verbatim by both the IPC sync engine and the live Settings preview card.
 */
import type {
  DiscordActivityButton,
  DiscordActivityPayload,
  DiscordJoinRequest,
  DiscordPendingJoin,
  DiscordRpcStatus,
  RoomState,
  Track,
} from "../types";
import type { ViewName } from "../stores/ui";
import { countActiveMembers } from "./roomSocial";
import { ROOM_CODE } from "./roomSync";

export const BYTUNE_REPO_URL = "https://github.com/TaxPhobiaDevs/ByTune";
export const DISCORD_SET_ACTIVITY_FLOOR_MS = 5_000;
export const DISCORD_SEEK_DRIFT_MS = 3_000;
export const DISCORD_JOIN_REQ_COOLDOWN_MS = 15_000;
export const DISCORD_JOIN_REQ_TTL_MS = 60_000;
export const MAX_DISCORD_JOIN_REQUESTS = 5;
export const DISCORD_PENDING_JOIN_TTL_MS = 5 * 60_000;

export interface DiscordSettingsSlice {
  discordRpcEnabled: boolean;
  discordRpcShowPaused: boolean;
  discordRpcShowIdle: boolean;
  discordRpcShowContext: boolean;
  discordRpcShowTimestamps: boolean;
  discordRpcShowButtons: boolean;
  discordRpcShowRoomInfo: boolean;
  discordRpcAllowJoin: boolean;
}

export interface DiscordActivityContext {
  settings: DiscordSettingsSlice;
  track: Track | null;
  playing: boolean;
  buffering: boolean;
  /** Playback position in seconds. */
  positionSec: number;
  /** Track duration in seconds. */
  durationSec: number;
  shuffle?: boolean;
  repeat?: "off" | "all" | "one";
  /** Human-readable context label (e.g. playlist name, "Liked Songs", "Downloads", "Local Music"). */
  contextLabel?: string | null;
  viewName: ViewName;
  room: RoomState | null;
  me: string | null;
  offsetMs: number;
  /** Epoch ms when the current idle browsing session started (for optional idle timer). */
  idleStartedAtMs?: number;
  nowMs?: number;
}

const YT_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const CTRL_RE = /[\u0000-\u001f\u007f]+/g;

export function isValidDiscordSnowflake(raw: string): boolean {
  return /^[0-9]{17,20}$/.test(raw.trim());
}

/** Sanitizes text for Discord's 2..=128 char constraint. */
export function clampDiscordText(raw: string | null | undefined, max = 128): string | undefined {
  if (!raw) return undefined;
  const clean = raw.replace(CTRL_RE, " ").replace(/\s+/g, " ").trim();
  if (!clean) return undefined;
  if (clean.length === 1) return `${clean}\u200B`;
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

export function isSafeDiscordHttpsUrl(raw: string | null | undefined, max = 256): boolean {
  if (!raw || typeof raw !== "string") return false;
  const s = raw.trim();
  if (!s || s.length > max || /\s/.test(s)) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local")) return false;
    return true;
  } catch {
    return false;
  }
}

export function publicTrackUrl(track: Track | null): { label: string; url: string } | null {
  if (!track) return null;
  if (track.id.startsWith("local:") || track.localPath) return null;
  if (YT_VIDEO_ID.test(track.id)) {
    return { label: "Listen on YouTube Music", url: `https://music.youtube.com/watch?v=${track.id}` };
  }
  return null;
}

export function idleViewLabel(viewName: ViewName): string {
  switch (viewName) {
    case "home":
      return "Home";
    case "explore":
      return "Exploring";
    case "search":
      return "Exploring Search";
    case "library":
    case "playlists":
    case "playlist":
    case "folder":
    case "ytplaylist":
      return "In Library";
    case "downloads":
      return "In Downloads";
    case "local":
      return "Local Music";
    case "album":
      return "Viewing an Album";
    case "artist":
      return "Viewing an Artist";
    case "podcasts":
    case "podcast":
      return "Browsing Podcasts";
    case "mood":
      return "Browsing Moods";
    case "replay":
      return "Checking Replay";
    case "room":
      return "In Room Lobby";
    case "settings":
      return "Checking Settings";
    case "space":
    case "spotify":
    case "apple":
    case "import":
      return "In My Space";
    default:
      return "Browsing ByTune";
  }
}

function buildSoloButtons(track: Track | null, showButtons: boolean): DiscordActivityButton[] | undefined {
  if (!showButtons) return undefined;
  const out: DiscordActivityButton[] = [];
  const pub = publicTrackUrl(track);
  if (pub && isSafeDiscordHttpsUrl(pub.url, 256)) {
    out.push(pub);
  }
  out.push({ label: "Get ByTune", url: BYTUNE_REPO_URL });
  return out.slice(0, 2);
}

function roomRoleLabel(room: RoomState, me: string | null): string {
  if (me && me === room.hostId) return "Host";
  const member = me ? room.members.find((m) => m.userId === me) : undefined;
  if (member?.role === "dj") return "DJ";
  return "Listener";
}

/**
 * Pure, deterministic builder covering all ByTune states:
 * - Solo playing / paused / buffering
 * - In Room playing / paused / empty lobby (with party.size, role, lock/full status, secrets.join)
 * - Idle browsing (cleared when showIdle is false)
 */
export function buildDiscordActivity(ctx: DiscordActivityContext): DiscordActivityPayload | null {
  const { settings, track, playing, buffering, room, me, offsetMs } = ctx;
  if (!settings.discordRpcEnabled) return null;
  const nowMs = ctx.nowMs ?? Date.now();
  const safeImage = track?.thumb && isSafeDiscordHttpsUrl(track.thumb, 256) ? track.thumb.trim() : undefined;

  /* ---------------- 1. IN ROOM ---------------- */
  if (room) {
    const maxMembers = Math.max(1, Math.min(50, room.maxMembers ?? 10));
    const currentCount = Math.max(1, Math.min(maxMembers, room.members.length || 1));
    const activeCount = countActiveMembers(room.members, nowMs + offsetMs);
    const isFull = currentCount >= maxMembers;
    const isLocked = room.locked === true;
    const canJoin =
      settings.discordRpcShowRoomInfo &&
      settings.discordRpcAllowJoin &&
      !isLocked &&
      !isFull &&
      ROOM_CODE.test(room.code);

    const role = roomRoleLabel(room, me);
    const roomTitle = clampDiscordText(room.title || "Listening Room", 40) ?? "Listening Room";
    const activeSuffix = activeCount < currentCount ? ` (${activeCount} active)` : "";
    const statusTag = isLocked ? "Locked" : isFull ? "Full" : "Open";

    const roomSmallText = settings.discordRpcShowRoomInfo
      ? isLocked
        ? `In a locked room · ${currentCount}/${maxMembers}`
        : `${role} · ${currentCount}/${maxMembers}${activeSuffix} · ${statusTag}`
      : playing
        ? "Playing on ByTune"
        : "Paused";

    const party = settings.discordRpcShowRoomInfo
      ? { id: `bytune-party-${room.id}`, current: currentCount, max: maxMembers }
      : undefined;
    const secrets = canJoin ? { join: `bytune-room:v1:${room.code}` } : undefined;
    // Never combine `buttons` and `secrets` in the same Discord activity!
    const buttons = secrets ? undefined : buildSoloButtons(track, settings.discordRpcShowButtons);

    if (track) {
      const details = clampDiscordText(track.title, 128) ?? "Unknown title";
      const artist = clampDiscordText(track.artist, 80) ?? "Unknown artist";
      const state = settings.discordRpcShowRoomInfo
        ? clampDiscordText(`${artist} • ${roomTitle}`, 128)
        : artist;
      const largeText =
        (settings.discordRpcShowContext && track.album ? clampDiscordText(track.album, 128) : undefined) ??
        (settings.discordRpcShowRoomInfo ? roomTitle : "ByTune");

      const durMs = Math.round((ctx.durationSec || track.duration || 0) * 1000);
      const posMs = Math.max(0, Math.round(ctx.positionSec * 1000));
      let timestamps: { start?: number; end?: number } | undefined;
      if (playing && !buffering && settings.discordRpcShowTimestamps && durMs > 0) {
        const start = Math.round(nowMs - Math.min(posMs, durMs));
        timestamps = { start, end: start + durMs };
      }

      const smallText = buffering
        ? "Loading…"
        : !playing
          ? settings.discordRpcShowRoomInfo
            ? `Paused · ${currentCount}/${maxMembers}`
            : "Paused"
          : roomSmallText;

      return {
        // Discord Desktop only exposes "+ Invite" in chat and "Ask to Join" on type 0 (Playing).
        type: secrets ? 0 : 2,
        details,
        state,
        ...(timestamps ? { timestamps } : {}),
        assets: {
          ...(safeImage ? { largeImage: safeImage } : {}),
          largeText,
          smallText: clampDiscordText(smallText, 128),
        },
        ...(party ? { party } : {}),
        ...(secrets ? { secrets } : {}),
        ...(buttons ? { buttons } : {}),
      };
    }

    // Room with no track playing yet (empty room lobby)
    const lobbyDetails = settings.discordRpcShowRoomInfo ? roomTitle : "ByTune Room";
    const lobbyState =
      settings.discordRpcShowRoomInfo && room.mood
        ? clampDiscordText(`Waiting for music • ${room.mood}`, 128)
        : "Waiting for music";

    return {
      type: 0,
      details: lobbyDetails,
      state: lobbyState,
      assets: {
        largeText: "ByTune",
        smallText: clampDiscordText(
          settings.discordRpcShowRoomInfo ? `Room ${statusTag.toLowerCase()} · ${currentCount}/${maxMembers}` : "In a Room",
          128
        ),
      },
      ...(party ? { party } : {}),
      ...(secrets ? { secrets } : {}),
      ...(buttons ? { buttons } : {}),
    };
  }

  /* ---------------- 2. SOLO PLAYBACK ---------------- */
  if (track) {
    if (!playing && !buffering && !settings.discordRpcShowPaused) {
      return null;
    }

    const details = clampDiscordText(track.title, 128) ?? "Unknown title";
    const artist = clampDiscordText(track.artist, 80) ?? "Unknown artist";
    const album = track.album ? clampDiscordText(track.album, 60) : undefined;
    const state =
      settings.discordRpcShowContext && album
        ? clampDiscordText(`${artist} • ${album}`, 128)
        : artist;

    const largeText =
      settings.discordRpcShowContext
        ? clampDiscordText(ctx.contextLabel || album || "ByTune", 128)
        : "ByTune";

    const durMs = Math.round((ctx.durationSec || track.duration || 0) * 1000);
    const posMs = Math.max(0, Math.round(ctx.positionSec * 1000));
    let timestamps: { start?: number; end?: number } | undefined;
    if (playing && !buffering && settings.discordRpcShowTimestamps && durMs > 0) {
      const start = Math.round(nowMs - Math.min(posMs, durMs));
      timestamps = { start, end: start + durMs };
    }

    let smallText = "Playing on ByTune";
    if (buffering) {
      smallText = "Loading…";
    } else if (!playing) {
      smallText = "Paused";
    } else if (ctx.repeat === "one") {
      smallText = "Playing · Repeat one";
    } else if (ctx.shuffle) {
      smallText = "Playing · Shuffle";
    }

    const buttons = buildSoloButtons(track, settings.discordRpcShowButtons);

    return {
      type: 2,
      details,
      state,
      ...(timestamps ? { timestamps } : {}),
      assets: {
        ...(safeImage ? { largeImage: safeImage } : {}),
        largeText,
        smallText: clampDiscordText(smallText, 128),
      },
      ...(buttons ? { buttons } : {}),
    };
  }

  /* ---------------- 3. IDLE BROWSING ---------------- */
  if (!settings.discordRpcShowIdle) return null;

  const buttons = settings.discordRpcShowButtons
    ? [{ label: "Get ByTune", url: BYTUNE_REPO_URL }]
    : undefined;

  return {
    type: 0,
    details: "Browsing ByTune",
    state: idleViewLabel(ctx.viewName),
    ...(settings.discordRpcShowTimestamps && ctx.idleStartedAtMs
      ? { timestamps: { start: Math.round(ctx.idleStartedAtMs) } }
      : {}),
    assets: {
      largeText: "ByTune",
      smallText: "Idle",
    },
    ...(buttons ? { buttons } : {}),
  };
}

/**
 * Stable signature ignoring small timestamp drift (< 3s) so normal playback ticks
 * never trigger redundant SET_ACTIVITY calls, while seeks > 3s DO trigger an update.
 */
export function hasMeaningfulActivityChange(
  prev: DiscordActivityPayload | null,
  next: DiscordActivityPayload | null
): boolean {
  if (prev === null && next === null) return false;
  if (prev === null || next === null) return true;
  if (
    prev.type !== next.type ||
    prev.details !== next.details ||
    prev.state !== next.state ||
    prev.assets?.largeImage !== next.assets?.largeImage ||
    prev.assets?.largeText !== next.assets?.largeText ||
    prev.assets?.smallText !== next.assets?.smallText ||
    prev.party?.id !== next.party?.id ||
    prev.party?.current !== next.party?.current ||
    prev.party?.max !== next.party?.max ||
    prev.secrets?.join !== next.secrets?.join ||
    JSON.stringify(prev.buttons ?? null) !== JSON.stringify(next.buttons ?? null)
  ) {
    return true;
  }
  const pStart = prev.timestamps?.start ?? null;
  const nStart = next.timestamps?.start ?? null;
  const pEnd = prev.timestamps?.end ?? null;
  const nEnd = next.timestamps?.end ?? null;
  if ((pStart === null) !== (nStart === null) || (pEnd === null) !== (nEnd === null)) return true;
  if (pStart !== null && nStart !== null && Math.abs(pStart - nStart) > DISCORD_SEEK_DRIFT_MS) return true;
  if (pEnd !== null && nEnd !== null && Math.abs(pEnd - nEnd) > DISCORD_SEEK_DRIFT_MS) return true;
  return false;
}

/** Discreet tooltip copy for the RoomView / RoomPanel Discord micro-indicator. */
export function describeRoomDiscordStatus(
  rpc: DiscordRpcStatus,
  room: RoomState,
  settings: Pick<DiscordSettingsSlice, "discordRpcShowRoomInfo" | "discordRpcAllowJoin">
): string {
  if (rpc.status !== "connected") return "Discord not connected";
  if (!settings.discordRpcShowRoomInfo) return "Room info hidden in Discord settings";
  const max = room.maxMembers ?? 10;
  const cur = room.members.length;
  if (room.locked) return `Sharing ${cur}/${max} · Join paused (Room locked)`;
  if (cur >= max) return `Sharing ${cur}/${max} · Room full`;
  if (!settings.discordRpcAllowJoin) return `Sharing ${cur}/${max} · Join disabled in settings`;
  return `Sharing ${cur}/${max} · Friends can join`;
}

/* ---------------- Join Request queue helpers (pure) ---------------- */

export function enqueueDiscordJoinRequest(
  list: readonly DiscordJoinRequest[],
  req: DiscordJoinRequest,
  max = MAX_DISCORD_JOIN_REQUESTS
): DiscordJoinRequest[] {
  const without = list.filter((r) => r.userId !== req.userId);
  return [...without, req].slice(-max);
}

export function pruneDiscordJoinRequests(
  list: readonly DiscordJoinRequest[],
  nowMs: number,
  ttlMs = DISCORD_JOIN_REQ_TTL_MS
): DiscordJoinRequest[] {
  if (list.length === 0) return [];
  return list.filter((r) => nowMs - r.receivedAt <= ttlMs);
}

/* ---------------- Pending Join state machine (pure) ---------------- */

export type PendingJoinActionMode = "expired" | "sign_in" | "already_in_room" | "switch_room" | "join_idle";

export function resolvePendingJoinMode(
  pending: DiscordPendingJoin | null,
  opts: { signedIn: boolean; currentRoom: RoomState | null; nowMs?: number }
): PendingJoinActionMode {
  if (!pending) return "expired";
  const now = opts.nowMs ?? Date.now();
  if (now - pending.receivedAt > DISCORD_PENDING_JOIN_TTL_MS) return "expired";
  if (!opts.signedIn) return "sign_in";
  if (opts.currentRoom) {
    return opts.currentRoom.code === pending.code ? "already_in_room" : "switch_room";
  }
  return "join_idle";
}
