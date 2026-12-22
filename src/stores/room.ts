/**
 * The room the listener is in, as main last told it (lib/rooms keeps it current). A store of its
 * own so the player, the audio engine and AutoPlay can ask "in a room?" without depending on the
 * room logic, which depends on them.
 */
import { create } from "zustand";
import type { RoomEphemeralEvent, RoomView, Track } from "../types";

export const MAX_ROOM_CHAT = 50;
export const MAX_ROOM_CONTROL_REQUESTS = 5;
export const MAX_ROOM_RECENT_TRACKS = 15;

export type RoomChatMessage = Extract<RoomEphemeralEvent, { kind: "chat" }>;
export type RoomControlRequest = Extract<RoomEphemeralEvent, { kind: "control_request" }>;

interface RoomStoreState {
  view: RoomView;
  busy: boolean;
  /** In-memory ephemeral chat messages for the current room session (capped at 50, zero DB persistence). */
  chat: RoomChatMessage[];
  /** Pending "Pass the aux" requests shown to the host (capped at 5, cleared on leave). */
  controlRequests: RoomControlRequest[];
  /** Recent tracks played in this room session (capped at 15, cleared on leave). */
  recentTracks: Track[];
  pushChat(msg: RoomChatMessage): void;
  pushControlRequest(req: RoomControlRequest): void;
  dismissControlRequest(senderId: string): void;
  noteTrackPlayed(track: Track | null): void;
  clearSessionExtras(): void;
}

export const useRoom = create<RoomStoreState>((set) => ({
  view: { state: null, me: null, offsetMs: 0 },
  busy: false,
  chat: [],
  controlRequests: [],
  recentTracks: [],
  pushChat: (msg) =>
    set((s) => ({
      chat: [...s.chat.filter((m) => m.id !== msg.id), msg].slice(-MAX_ROOM_CHAT),
    })),
  pushControlRequest: (req) =>
    set((s) => ({
      controlRequests: [...s.controlRequests.filter((r) => r.senderId !== req.senderId), req].slice(-MAX_ROOM_CONTROL_REQUESTS),
    })),
  dismissControlRequest: (senderId) =>
    set((s) => ({
      controlRequests: s.controlRequests.filter((r) => r.senderId !== senderId),
    })),
  noteTrackPlayed: (track) =>
    set((s) => {
      if (!track) return s;
      if (s.recentTracks[0]?.id === track.id) return s;
      return { recentTracks: [track, ...s.recentTracks.filter((t) => t.id !== track.id)].slice(0, MAX_ROOM_RECENT_TRACKS) };
    }),
  clearSessionExtras: () => set({ chat: [], controlRequests: [], recentTracks: [] }),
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
