/**
 * The room the listener is in, as main last told it (lib/rooms keeps it current). A store of its
 * own so the player, the audio engine and AutoPlay can ask "in a room?" without depending on the
 * room logic, which depends on them.
 */
import { create } from "zustand";
import type { RoomEphemeralEvent, RoomState, RoomView, Track } from "../types";
import { canPlayback, canQueueAdd, canQueueEdit, canSkip } from "../lib/roomSync";
import {
  appendChatMessage,
  appendRecentTrack,
  MAX_ROOM_CHAT,
  MAX_ROOM_CONTROL_REQUESTS,
  MAX_ROOM_RECENT_TRACKS,
  pruneControlRequests as filterControlRequests,
} from "../lib/roomSocial";

export { MAX_ROOM_CHAT, MAX_ROOM_CONTROL_REQUESTS, MAX_ROOM_RECENT_TRACKS };

export type RoomChatMessage = Extract<RoomEphemeralEvent, { kind: "chat" }>;
export type RoomControlRequest = Extract<RoomEphemeralEvent, { kind: "control_request" }>;

export interface RoomCapabilities {
  inRoom: boolean;
  isHost: boolean;
  canPlayback: boolean;
  canSkip: boolean;
  canQueueAdd: boolean;
  canQueueEdit: boolean;
  roleLabel: "Host" | "DJ" | "Listener" | "Member" | null;
}

/** Single source of truth for what the signed-in user can do in the current Room. */
export function getMyRoomCapabilities(room: RoomState | null, me: string | null): RoomCapabilities {
  if (!room) {
    return {
      inRoom: false,
      isHost: false,
      canPlayback: true,
      canSkip: true,
      canQueueAdd: true,
      canQueueEdit: true,
      roleLabel: null,
    };
  }
  const isHost = !!me && room.hostId === me;
  const playback = canPlayback(room, me);
  const skip = canSkip(room, me);
  const queueAdd = canQueueAdd(room, me);
  const queueEdit = canQueueEdit(room, me);
  const member = me ? room.members.find((m) => m.userId === me) : undefined;
  const roleLabel = isHost
    ? "Host"
    : playback && skip && queueAdd && queueEdit
      ? "DJ"
      : !playback && !skip && !queueAdd && !queueEdit
        ? "Listener"
        : member?.role === "dj"
          ? "DJ"
          : "Member";
  return {
    inRoom: true,
    isHost,
    canPlayback: playback,
    canSkip: skip,
    canQueueAdd: queueAdd,
    canQueueEdit: queueEdit,
    roleLabel,
  };
}

interface RoomStoreState {
  view: RoomView;
  busy: boolean;
  /** True when this computer stopped locally (e.g. sleep timer / output lost) while the room plays on. */
  sittingOut: boolean;
  /** In-memory ephemeral chat messages for the current room session (capped at 50, zero DB persistence). */
  chat: RoomChatMessage[];
  /** Unread chat count persisted across view navigation while in the room. */
  unreadChatCount: number;
  /** True while the Chat tab is actively visible in RoomView. */
  chatVisible: boolean;
  /** Pending "Pass the aux" requests shown to the host (capped at 5, cleared on leave). */
  controlRequests: RoomControlRequest[];
  /** Recent tracks played in this room session (capped at 15, cleared on leave). */
  recentTracks: Track[];
  pushChat(msg: RoomChatMessage): void;
  setChatVisible(visible: boolean): void;
  markChatRead(): void;
  pushControlRequest(req: RoomControlRequest): void;
  dismissControlRequest(senderId: string): void;
  pruneControlRequests(room: Pick<RoomState, "hostId" | "hostOnly" | "defaultPerms" | "members">, nowMs?: number): void;
  noteTrackPlayed(track: Track | null): void;
  clearSessionExtras(): void;
}

export const useRoom = create<RoomStoreState>((set) => ({
  view: { state: null, me: null, offsetMs: 0, connectionState: "offline" },
  busy: false,
  sittingOut: false,
  chat: [],
  unreadChatCount: 0,
  chatVisible: false,
  controlRequests: [],
  recentTracks: [],
  pushChat: (msg) =>
    set((s) => ({
      chat: appendChatMessage(s.chat, msg),
      unreadChatCount: !s.chatVisible && msg.senderId !== s.view.me ? s.unreadChatCount + 1 : s.unreadChatCount,
    })),
  setChatVisible: (visible) =>
    set((s) => ({
      chatVisible: visible,
      unreadChatCount: visible ? 0 : s.unreadChatCount,
    })),
  markChatRead: () => set({ unreadChatCount: 0 }),
  pushControlRequest: (req) =>
    set((s) => ({
      controlRequests: [...s.controlRequests.filter((r) => r.senderId !== req.senderId), req].slice(-MAX_ROOM_CONTROL_REQUESTS),
    })),
  dismissControlRequest: (senderId) =>
    set((s) => ({
      controlRequests: s.controlRequests.filter((r) => r.senderId !== senderId),
    })),
  pruneControlRequests: (room, nowMs = Date.now()) =>
    set((s) => {
      if (s.controlRequests.length === 0) return s;
      const next = filterControlRequests(s.controlRequests, room, nowMs);
      return next.length === s.controlRequests.length ? s : { controlRequests: next };
    }),
  noteTrackPlayed: (track) =>
    set((s) => {
      if (!track || s.recentTracks[0]?.id === track.id) return s;
      return { recentTracks: appendRecentTrack(s.recentTracks, track) };
    }),
  clearSessionExtras: () => set({ chat: [], unreadChatCount: 0, controlRequests: [], recentTracks: [], sittingOut: false }),
}));

export const inRoom = (): boolean => useRoom.getState().view.state !== null;

/**
 * Why this computer stopped on its own while a room plays on: until the listener presses play (the
 * output went away, the sleep timer), or for one song it can't play (it plays the room's next one).
 */
export type LocalStop = { until: "play" } | { until: "next song"; song: string };

let stopping: LocalStop | null = null;

/** A stop only this computer makes: in a room it stays here, and the room plays on. */
export function stopHere(why: LocalStop, change: () => void): void {
  stopping = why;
  try {
    change();
  } finally {
    stopping = null;
  }
}

export const stoppingHere = (): LocalStop | null => stopping;
