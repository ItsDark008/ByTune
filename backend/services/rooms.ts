/**
 * Rooms (listen together), the network side, all in main: the functions of
 * supabase/migrations/0002-rooms.sql, and the room's private Realtime channel "room:<id>". The page
 * gets the room's state (checked by lib/roomSync) and this computer's clock offset to the server's,
 * and asks for changes through IPC; it never talks to Supabase.
 *
 * While in a room: the clock is measured on entering and on waking from sleep; a ping every 30 s
 * keeps presence, the clock and any missed update fresh; a dropped channel re-subscribes with
 * backoff (1 s doubling to 30 s) and reads the room again. Nothing runs outside a room.
 *
 * The listener's own queue is set aside while in a room (store "room-stash", main-only, written by
 * the page). If ByTune quits or crashes in a room, the next start leaves that room and the page
 * puts the queue back.
 */
import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import { utf8ByteLength } from "../runtime/iso";
import * as persist from "./persist";
import * as auth from "./supabase";
import { clockOffset, MAX_ROOM_QUEUE, roomState, roomTrack, type ClockSample } from "../../src/lib/roomSync";
import type {
  RoomChange,
  RoomConnectionState,
  RoomCreateOptions,
  RoomEphemeralEvent,
  RoomEphemeralInput,
  RoomMemberRole,
  RoomSettingsPatch,
  RoomState,
  RoomView,
  Track,
} from "../../src/types";

const STASH = "room-stash";
const PING_MS = 30_000;
/** The server takes up to 128 KB of queue (0004); this leaves room for how Postgres writes JSON out. */
const QUEUE_BYTES = 120_000;
/** Single track JSON byte cap enforced by room_song_ok in 0008. */
const SONG_BYTES = 4_096;
/** What a server still on 0002 takes. */
const OLD_MAX_QUEUE = 25;
/** Unheard from for this long, a member has been let go (matches server 3-minute drop in 0004/0009). */
const AWAY_MS = 3 * 60_000;
const CTRL_RE = /[\u0000-\u001f\u007f]/;
const CLOCK_RPC_TIMEOUT_MS = 1_500;
const CLOCK_BUDGET_MS = 2_500;
const REALTIME_AUTH_TIMEOUT_MS = 4_000;
const CHANNEL_CLEANUP_TIMEOUT_MS = 2_500;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/** Outgoing / incoming sliding-window rate limits for ephemeral broadcasts on `room-social:<id>`. */
const OUT_LIMITS = {
  chat: { max: 1, windowMs: 2_000, error: "Slow down a bit before sending another message." },
  control_request: { max: 1, windowMs: 30_000, error: "You already asked for control recently. Please wait a moment." },
} as const;

const IN_LIMITS = {
  chat: { max: 3, windowMs: 4_000 },
  control_request: { max: 1, windowMs: 20_000 },
} as const;

let state: RoomState | null = null;
let problem: string | undefined;
let connectionState: RoomConnectionState = "offline";
let channel: RealtimeChannel | null = null;
let socialChannel: RealtimeChannel | null = null;
let socialFailed = false;
let listenGen = 0;
let resyncInFlight: Promise<RoomView> | null = null;
let recoverPromise: Promise<void> | null = null;
let samples: ClockSample[] = [];
let offsetMs = 0;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryMs = 1000;
/** When the room last answered this listener as one of its members. */
let lastHeard = 0;
let ephemeralSeq = 0;
const outWindows = new Map<string, number[]>();
const inWindows = new Map<string, number[]>();
let publish: (view: RoomView) => void = () => undefined;
let publishEphemeral: (event: RoomEphemeralEvent) => void = () => undefined;

function takeWindow(map: Map<string, number[]>, key: string, max: number, windowMs: number, now = Date.now()): boolean {
  const cutoff = now - windowMs;
  const recent = (map.get(key) ?? []).filter((t) => t > cutoff);
  if (recent.length >= max) {
    map.set(key, recent);
    return false;
  }
  recent.push(now);
  map.set(key, recent);
  if (map.size > 200) {
    for (const [k, v] of map) {
      if (v.every((t) => t <= cutoff)) map.delete(k);
    }
  }
  return true;
}

/** Out of the room: after being out of touch long enough, that was for being away. */
const outOfRoom = (otherwise: string): string =>
  Date.now() - lastHeard > AWAY_MS ? "You were away too long and left the room." : otherwise;

/** Where the room's changes go (main sends them to the page). */
export function onRoomChange(send: (view: RoomView) => void): void {
  publish = send;
}

/** Where ephemeral social events (reactions, chat, control requests) go. */
export function onRoomEphemeral(send: (event: RoomEphemeralEvent) => void): void {
  publishEphemeral = send;
}

/** Who is in rooms here: the server client signed in for them, and their id on it. */
export interface RoomsAccount {
  client: SupabaseClient;
  userId: string;
}

/** A ByTune account uses its own session; main.ts binds the Google-sign-in one for Drive accounts. */
let resolveAccount: () => Promise<RoomsAccount> = async () => {
  const c = auth.getClient();
  const id = auth.sessionInfo().userId;
  if (!c || auth.sessionInfo().mode !== "account" || !id) throw new Error("Rooms need an account: sign in first.");
  return { client: c, userId: id };
};
let account: RoomsAccount | null = null;

export function bindRoomsAccount(resolve: () => Promise<RoomsAccount>): void {
  resolveAccount = resolve;
  account = null;
}

/** The account changed (sign-in, sign-out, a move to Drive): the next room signs in again. */
export function forgetAccount(): void {
  account = null;
}

async function signedIn(): Promise<RoomsAccount> {
  if (!account) account = await resolveAccount();
  return account;
}

export function roomView(): RoomView {
  return {
    state,
    me: account?.userId ?? null,
    offsetMs,
    connectionState,
    ...(problem ? { problem } : {}),
  };
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** One of the room functions. Its own errors read as they are ("No room with that code"). */
async function rpc(fn: string, args?: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await (await signedIn()).client.rpc(fn, args);
  if (!error) return data;
  // The migration isn't on the server yet: PostgREST can't find the function.
  if (/schema cache|could not find the function|does not exist/i.test(error.message)) {
    throw new Error("Rooms aren't set up on ByTune's server yet.");
  }
  throw new Error(error.message);
}

function addSample(sentAt: number, receivedAt: number, serverMs: unknown): void {
  if (typeof serverMs !== "number" && typeof serverMs !== "string") return;
  samples = [...samples, { sentAt, receivedAt, serverMs: Number(serverMs) }].slice(-12);
  offsetMs = clockOffset(samples) ?? offsetMs;
}

/** Up to five readings of the server's clock, bounded by a per-RPC timeout and total
 * budget so slow/stalled networks never hang room entry while fast connections get full accuracy. */
async function measureClock(): Promise<void> {
  samples = [];
  const deadline = Date.now() + CLOCK_BUDGET_MS;
  for (let i = 0; i < 5; i++) {
    const remaining = deadline - Date.now();
    if (i > 0 && remaining <= 200) break;
    const sentAt = Date.now();
    try {
      const serverMs = await withTimeout(
        rpc("room_clock"),
        Math.min(CLOCK_RPC_TIMEOUT_MS, Math.max(remaining, 250)),
        "room_clock"
      );
      addSample(sentAt, Date.now(), serverMs);
    } catch {
      break;
    }
  }
}

/** Takes a state the server sent (an answer or a broadcast) if it's this room's and not older. */
function take(raw: unknown, timing?: { sentAt: number; receivedAt: number }): void {
  const next = roomState(raw);
  if (!next) return;
  if (timing) addSample(timing.sentAt, timing.receivedAt, (raw as { serverMs?: unknown }).serverMs);
  if (state && next.id === state.id && next.seq < state.seq) return; // overtaken on the way
  if (!next.members.some((m) => m.userId === account?.userId)) {
    end(outOfRoom("You were removed from the room."));
    return;
  }
  state = next;
  lastHeard = Date.now();
  problem = undefined;
  publish(roomView());
}

function handleIncomingSocial(kind: RoomEphemeralEvent["kind"], raw: unknown): void {
  if (!state || !raw || typeof raw !== "object") return;
  const p = raw as Record<string, unknown>;
  const senderId = typeof p.senderId === "string" ? p.senderId : "";
  // Never duplicate our own broadcasts (belt-and-suspenders alongside broadcast.self = false).
  if (!senderId || senderId === account?.userId) return;
  // Must be a current member; always use server-authoritative name & avatar from state.members.
  const member = state.members.find((m) => m.userId === senderId);
  if (!member) return;
  const lim = IN_LIMITS[kind];
  if (!takeWindow(inWindows, `${kind}:${senderId}`, lim.max, lim.windowMs)) return;

  const id = typeof p.id === "string" && p.id.length <= 64 ? p.id : `rx_${Date.now()}_${++ephemeralSeq}`;
  const sentAt = Date.now();
  const base = {
    id,
    senderId,
    senderName: member.name,
    ...(member.avatarUrl !== undefined ? { senderAvatarUrl: member.avatarUrl } : {}),
    sentAt,
  };
  if (kind === "chat") {
    const text = typeof p.text === "string" ? p.text.trim() : "";
    if (!text || text.length > 160 || CTRL_RE.test(text)) return;
    publishEphemeral({ kind: "chat", ...base, text });
  } else if (kind === "control_request") {
    publishEphemeral({ kind: "control_request", ...base });
  }
}

async function listen(roomId: string): Promise<void> {
  const gen = ++listenGen;
  const c = (await signedIn()).client;
  await stopListening();
  if (gen !== listenGen || state?.id !== roomId) return;
  // Private channels authorize with the signed-in user's token (the realtime.messages policy).
  await withTimeout(c.realtime.setAuth(), REALTIME_AUTH_TIMEOUT_MS, "realtime.setAuth");
  if (gen !== listenGen || state?.id !== roomId) return;

  // Authoritative server-only state topic: members have SELECT-only policy, never INSERT.
  const ch = c.channel(`room:${roomId}`, { config: { private: true } });
  ch.on("broadcast", { event: "state" }, (msg) => {
    if (channel !== ch) return;
    take(msg.payload);
  });
  channel = ch;
  ch.subscribe((status) => {
    if (channel !== ch) return; // an old channel closing
    if (status === "SUBSCRIBED") {
      retryMs = 1000;
      connectionState = "connected";
      publish(roomView());
      void ping(); // catch up on anything sent while connecting
    } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
      reconnect();
    }
  });

  // Dedicated social topic for client ephemeral broadcasts (isolated from authoritative state).
  // broadcast.self = false prevents echoing sender's own messages back.
  const sch = c.channel(`room-social:${roomId}`, { config: { private: true, broadcast: { self: false } } });
  sch.on("broadcast", { event: "chat" }, (msg) => {
    if (socialChannel !== sch) return;
    handleIncomingSocial("chat", msg.payload);
  });
  sch.on("broadcast", { event: "control_request" }, (msg) => {
    if (socialChannel !== sch) return;
    handleIncomingSocial("control_request", msg.payload);
  });
  socialChannel = sch;
  socialFailed = false;
  sch.subscribe((status) => {
    if (socialChannel !== sch) return;
    if (status === "SUBSCRIBED") {
      socialFailed = false;
    } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
      socialFailed = true;
      reconnect();
    }
  });
}

function reconnect(): void {
  if (!state || retryTimer) return;
  if (connectionState !== "reconnecting") {
    connectionState = "reconnecting";
    publish(roomView());
  }
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (state) void listen(state.id).catch(() => reconnect());
  }, retryMs);
  retryMs = Math.min(retryMs * 2, 30_000);
}

async function stopListening(): Promise<void> {
  const ch = channel;
  const sch = socialChannel;
  channel = null;
  socialChannel = null;
  socialFailed = false;
  const client = account?.client ?? auth.getClient();
  if (ch && client) await withTimeout(client.removeChannel(ch), CHANNEL_CLEANUP_TIMEOUT_MS, "removeChannel").catch(() => undefined);
  if (sch && client) await withTimeout(client.removeChannel(sch), CHANNEL_CLEANUP_TIMEOUT_MS, "removeChannel").catch(() => undefined);
}

async function ping(): Promise<void> {
  if (!state) return;
  const sentAt = Date.now();
  try {
    take(await rpc("room_ping", { p_room: state.id }), { sentAt, receivedAt: Date.now() });
  } catch (err) {
    if (/not in this room/i.test(message(err))) {
      end(outOfRoom("The room has ended, or you were removed."));
    } else if (state && connectionState !== "reconnecting") {
      connectionState = "reconnecting";
      publish(roomView());
    }
  }
}

/** Stops everything of this room here; `why` is shown when the room ended without the listener leaving. */
function end(why?: string): void {
  listenGen++;
  if (pingTimer) clearInterval(pingTimer);
  if (retryTimer) clearTimeout(retryTimer);
  pingTimer = null;
  retryTimer = null;
  retryMs = 1000;
  void stopListening();
  outWindows.clear();
  inWindows.clear();
  state = null;
  connectionState = "offline";
  problem = why;
  publish(roomView());
}

async function enter(raw: unknown): Promise<RoomView> {
  end();
  problem = undefined;
  retryMs = 1000;
  const next = roomState(raw);
  if (!next) throw new Error("The server's answer didn't read as a room.");
  state = next;
  connectionState = "connecting";
  lastHeard = Date.now();
  await persist.writeData(STASH, { ...((persist.readData(STASH) as object | null) ?? {}), roomId: next.id }).catch(() => undefined);
  await measureClock().catch(() => undefined);
  await listen(next.id).catch((err) => {
    console.warn("[bytune] room channel:", message(err));
    reconnect();
  });
  pingTimer = setInterval(() => void ping(), PING_MS);
  publish(roomView());
  return roomView();
}

export async function createRoom(opts?: RoomCreateOptions): Promise<RoomView> {
  const hasOpts =
    !!opts &&
    (opts.title !== undefined ||
      opts.mood !== undefined ||
      opts.defaultPerms !== undefined ||
      opts.maxMembers !== undefined);
  if (!hasOpts) return enter(await rpc("room_create"));
  return enter(
    await rpc("room_create", {
      p_title: opts.title ?? null,
      p_mood: opts.mood ?? null,
      p_default_perms: opts.defaultPerms ?? 15,
      p_max_members: opts.maxMembers ?? 10,
    })
  );
}

export async function joinRoom(code: string): Promise<RoomView> {
  return enter(await rpc("room_join", { p_code: code }));
}

/** Leaves the room (the server hands host over or closes it). */
export async function leaveRoom(): Promise<RoomView> {
  const id = state?.id;
  end();
  if (id) await rpc("room_leave", { p_room: id }).catch((err) => console.warn("[bytune] room leave:", message(err)));
  return roomView();
}

/** The queue as the server takes it: room songs, each <= 4096 B and total <= 120 KB (100 songs). */
function fitQueue(queue: Track[]): Track[] {
  const fit: Track[] = [];
  let bytes = 2;
  for (const song of queue.map(roomTrack)) {
    if (!song) continue;
    const songBytes = utf8ByteLength(JSON.stringify(song));
    if (songBytes > SONG_BYTES) continue;
    bytes += songBytes + 1;
    if (fit.length >= MAX_ROOM_QUEUE || bytes > QUEUE_BYTES) break;
    fit.push(song);
  }
  return fit;
}

/** A change to what's playing. A stale one comes back as the room's current state, which the page applies. */
export async function updateRoom(change: RoomChange): Promise<RoomView> {
  if (!state) throw new Error("You're not in a room.");
  const room = state.id;
  const send = (queue: Track[]): Promise<unknown> =>
    rpc("room_update", {
      p_room: room,
      p_seq: change.baseSeq,
      p_track: change.track ? roomTrack(change.track) : null,
      p_position_ms: Math.max(0, Math.round(change.positionMs)),
      p_playing: change.playing,
      p_queue: queue,
      p_lead: change.lead,
      p_note: change.note.slice(0, 100),
    });
  const queue = fitQueue(change.queue);
  let sentAt = Date.now();
  let raw: unknown;
  try {
    raw = await send(queue);
  } catch (err) {
    // A server still on 0002 takes 25 songs: the change goes through with those.
    if (queue.length <= OLD_MAX_QUEUE || !/Not a queue/.test(message(err))) throw err;
    sentAt = Date.now();
    raw = await send(queue.slice(0, OLD_MAX_QUEUE));
  }
  take(raw, { sentAt, receivedAt: Date.now() });
  return roomView();
}

export async function setHostOnly(on: boolean): Promise<RoomView> {
  if (!state) throw new Error("You're not in a room.");
  take(await rpc("room_set_host_only", { p_room: state.id, p_on: on }));
  return roomView();
}

export async function updateRoomSettings(patch: RoomSettingsPatch): Promise<RoomView> {
  if (!state) throw new Error("You're not in a room.");
  take(
    await rpc("room_update_settings", {
      p_room: state.id,
      p_title: patch.title === undefined ? null : (patch.title ?? ""),
      p_mood: patch.mood === undefined ? null : (patch.mood ?? ""),
      p_default_perms: patch.defaultPerms ?? null,
      p_max_members: patch.maxMembers ?? null,
      p_locked: patch.locked ?? null,
      p_theme_mode: patch.themeMode ?? null,
      p_accent_color: patch.accentColor === undefined ? null : (patch.accentColor ?? ""),
      p_vote_skip: patch.voteSkipEnabled ?? null,
    })
  );
  return roomView();
}

export async function setMemberPerms(userId: string, role: RoomMemberRole, permsOverride?: number | null): Promise<RoomView> {
  if (!state) throw new Error("You're not in a room.");
  take(
    await rpc("room_set_member_perms", {
      p_room: state.id,
      p_user: userId,
      p_role: role,
      p_perms_override: permsOverride ?? null,
    })
  );
  return roomView();
}

export async function voteSkip(): Promise<RoomView> {
  if (!state) throw new Error("You're not in a room.");
  take(await rpc("room_vote_skip", { p_room: state.id }));
  return roomView();
}

export async function broadcastEphemeral(input: RoomEphemeralInput): Promise<RoomEphemeralEvent> {
  if (!state || !account?.userId) throw new Error("You're not in a room.");
  if (!socialChannel || socialFailed) throw new Error("Room live channel isn't connected yet.");
  const lim = OUT_LIMITS[input.kind];
  if (!takeWindow(outWindows, input.kind, lim.max, lim.windowMs)) {
    throw new Error(lim.error);
  }
  const me = state.members.find((m) => m.userId === account!.userId);
  const id = `tx_${Date.now()}_${++ephemeralSeq}`;
  const sentAt = Date.now();
  const base = {
    id,
    senderId: account.userId,
    senderName: me?.name ?? "Someone",
    ...(me?.avatarUrl !== undefined ? { senderAvatarUrl: me.avatarUrl } : {}),
    sentAt,
  };
  let evt: RoomEphemeralEvent;
  if (input.kind === "chat") {
    const text = input.text.trim();
    if (!text || text.length > 160 || CTRL_RE.test(text)) throw new Error("Message must be 1 to 160 characters.");
    evt = { kind: "chat", ...base, text };
  } else {
    evt = { kind: "control_request", ...base };
  }

  const res = await socialChannel.send({ type: "broadcast", event: evt.kind, payload: evt });
  if (res !== "ok" && res !== undefined) {
    throw new Error("Couldn't send that to the room right now.");
  }
  publishEphemeral(evt);
  return evt;
}

export async function makeHost(userId: string): Promise<RoomView> {
  if (!state) throw new Error("You're not in a room.");
  take(await rpc("room_make_host", { p_room: state.id, p_user: userId }));
  return roomView();
}

export async function removeMember(userId: string): Promise<RoomView> {
  if (!state) throw new Error("You're not in a room.");
  take(await rpc("room_remove", { p_room: state.id, p_user: userId }));
  return roomView();
}

/** Back from sleep or user-requested 1-click resync: serialized clock re-measure, ping, and channel re-auth. */
export async function resync(): Promise<RoomView> {
  if (!state) return roomView();
  if (resyncInFlight) return resyncInFlight;
  const roomId = state.id;
  resyncInFlight = (async () => {
    await measureClock().catch(() => undefined);
    await ping();
    if (state?.id === roomId) {
      const needsResubscribe =
        !channel || !socialChannel || socialFailed || connectionState === "reconnecting" || connectionState === "offline";
      if (needsResubscribe) {
        await listen(roomId).catch(() => reconnect());
      } else {
        const c = (await signedIn().catch(() => null))?.client;
        if (c) await withTimeout(c.realtime.setAuth(), REALTIME_AUTH_TIMEOUT_MS, "realtime.setAuth").catch(() => undefined);
      }
    }
    return roomView();
  })().finally(() => {
    resyncInFlight = null;
  });
  return resyncInFlight;
}

/* ---------------- the listener's own queue, set aside ---------------- */

export async function stash(snapshot: unknown): Promise<void> {
  await persist.writeData(STASH, { snapshot, ...(state ? { roomId: state.id } : {}) });
}

/** Gate unstash() until the boot recovery task has completed (bounded so offline boots never hang). */
export function registerBootRecovery(p: Promise<void>): void {
  recoverPromise = p.finally(() => {
    if (recoverPromise === p) recoverPromise = null;
  });
}

/** The queue set aside, once (null when there's none). Waits for boot crash recovery first. */
export async function unstash(): Promise<unknown> {
  if (recoverPromise) await withTimeout(recoverPromise, 4_000, "room.recover").catch(() => undefined);
  const kept = persist.readData(STASH) as { snapshot?: unknown } | null;
  await persist.writeData(STASH, null).catch(() => undefined);
  return kept?.snapshot ?? null;
}

/** At start: a room ByTune quit or crashed in is left (best effort); the page restores the queue. */
export async function recover(): Promise<void> {
  const run = async (): Promise<void> => {
    const kept = persist.readData(STASH) as { roomId?: unknown } | null;
    if (typeof kept?.roomId !== "string" || state) return;
    // Leaving needs the room's account: a Drive account's sign-in to the Rooms server was kept with the room.
    if (auth.sessionInfo().mode === "account") await rpc("room_leave", { p_room: kept.roomId }).catch(() => undefined);
    await persist.writeData(STASH, { snapshot: (kept as { snapshot?: unknown }).snapshot ?? null }).catch(() => undefined);
  };
  recoverPromise = run().finally(() => {
    recoverPromise = null;
  });
  return recoverPromise;
}
