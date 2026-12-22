/**
 * Pure presentation helpers for Rooms v2: permission presets, role badges,
 * and relative activity timestamps.
 */
import {
  ROOM_PRESET_ALL_DJ,
  ROOM_PRESET_COLLAB,
  ROOM_PRESET_HOST_ONLY,
  ROOM_PRESET_QUEUE_FREE,
} from "./roomSync";
import type { RoomMember, RoomState } from "../types";

export const ROOM_AWAY_MS = 75_000;

export interface RoomPresetInfo {
  perms: number;
  label: string;
  shortLabel: string;
  description: string;
}

export const ROOM_PRESETS: readonly RoomPresetInfo[] = [
  {
    perms: ROOM_PRESET_ALL_DJ,
    label: "Everyone is DJ",
    shortLabel: "All DJ",
    description: "Anyone can play, pause, skip, and manage the queue",
  },
  {
    perms: ROOM_PRESET_COLLAB,
    label: "Collaborative",
    shortLabel: "Collab",
    description: "Anyone can play/pause and edit the queue; host & DJs skip",
  },
  {
    perms: ROOM_PRESET_QUEUE_FREE,
    label: "Open queue",
    shortLabel: "Open queue",
    description: "Anyone can add songs; only host & DJs skip or pause",
  },
  {
    perms: ROOM_PRESET_HOST_ONLY,
    label: "Host only",
    shortLabel: "Host only",
    description: "Only the host (and promoted DJs) control the music",
  },
];

export function roomPresetFor(defaultPerms: number | undefined, hostOnly: boolean): RoomPresetInfo {
  const effective = typeof defaultPerms === "number" ? defaultPerms : hostOnly ? ROOM_PRESET_HOST_ONLY : ROOM_PRESET_ALL_DJ;
  return (
    ROOM_PRESETS.find((p) => p.perms === effective) ?? {
      perms: effective,
      label: "Custom",
      shortLabel: "Custom",
      description: "Custom room permissions",
    }
  );
}

export function memberRoleLabel(member: RoomMember, room: Pick<RoomState, "hostId">, away: boolean): string {
  if (member.userId === room.hostId) return away ? "Host · Away" : "Host";
  const base =
    member.permsOverride != null
      ? "Custom"
      : member.role === "dj"
        ? "DJ"
        : member.role === "listener"
          ? "Listener"
          : "Listening";
  return away ? `${base} · Away` : base;
}

export function formatRelativeAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 45) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}
