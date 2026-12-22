/**
 * Pure presentation helpers for Rooms v2: permission presets, role badges,
 * custom accent palette derivation, and relative activity timestamps.
 */
import type { ArtworkPalette } from "./palette";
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

export const ROOM_ACCENT_SWATCHES: readonly string[] = [
  "#8F9BF4", // periwinkle
  "#C58AF9", // violet
  "#E17BB0", // rose
  "#E06C75", // coral
  "#E0A458", // amber
  "#5FC9A2", // mint
  "#59A5D8", // sky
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

/** Converts a `#RRGGBB` custom accent into a dark contrast-safe `ArtworkPalette`. */
export function customAccentPalette(hex: string | null | undefined): ArtworkPalette | null {
  if (typeof hex !== "string" || !/^#[0-9A-Fa-f]{6}$/.test(hex)) return null;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const mix = (c: number, factor: number, base: number): number => Math.min(255, Math.max(0, Math.round(base + c * factor)));
  const bg = `${mix(r, 0.14, 10)} ${mix(g, 0.14, 10)} ${mix(b, 0.14, 12)}`;
  const wash = `${mix(r, 0.2, 11)} ${mix(g, 0.2, 11)} ${mix(b, 0.2, 13)}`;
  const elevated = `${mix(r, 0.24, 24)} ${mix(g, 0.24, 24)} ${mix(b, 0.24, 28)}`;
  const accent = `${Math.max(120, r)} ${Math.max(120, g)} ${Math.max(120, b)}`;
  return {
    background: bg,
    wash,
    elevated,
    accent,
    onBackground: "255 255 255",
    onBackgroundVariant: "204 204 204",
    divider: "31 31 31",
  };
}

export function formatRelativeAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 45) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}
