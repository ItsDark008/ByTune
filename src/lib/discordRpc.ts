/**
 * Discord Rich Presence orchestrator in the renderer:
 * - Single lifecycle mount (`listenForDiscordRpc()` called once from App.tsx, StrictMode-safe).
 * - Syncs config (`discordRpcEnabled`, `discordClientId`) and builds live activity snapshots
 *   from player, room, library context, UI view, and settings stores.
 * - Rate-limits `SET_ACTIVITY` to 1 per 5s with trailing flush and ignores normal playback ticks
 *   (only re-emits on track/state/room/context/settings change or seek drift > 3s).
 * - Continues updating even when the window is minimized to tray (`!visibleActivity`).
 * - Handles incoming `ACTIVITY_JOIN_REQUEST` (15s per-user rate limit, cap 5, TTL 60s, auto-clear
 *   on room leave/change/disable) and `ACTIVITY_JOIN` (confirmation modal, never silent auto-join).
 */
import { hasBridge, requireBridge } from "./bridge";
import {
  buildDiscordActivity,
  DISCORD_JOIN_REQ_COOLDOWN_MS,
  DISCORD_SET_ACTIVITY_FLOOR_MS,
  hasMeaningfulActivityChange,
} from "./discordActivity";
import { createSlidingWindowLimiter } from "./roomSocial";
import { roomCodeIn, roomPosition } from "./roomSync";
import { ipcMessage } from "./spotify";
import { useDiscord } from "../stores/discord";
import { useLibrary } from "../stores/library";
import { shownTrack, usePlayer } from "../stores/player";
import { useRoom } from "../stores/room";
import { useSettings } from "../stores/settings";
import { useUI } from "../stores/ui";
import type { DiscordActivityPayload } from "../types";

function resolveContextLabel(playingFrom: string | null): string | null {
  if (!playingFrom) return null;
  if (playingFrom === "__liked__") return "Liked Songs";
  if (playingFrom === "__downloads__") return "Downloads";
  if (playingFrom === "__local__") return "Local Music";
  const lib = useLibrary.getState();
  const pl = lib.playlists.find((p) => p.id === playingFrom);
  if (pl) return pl.name;
  const artist = lib.followedArtists.find((a) => a.id === playingFrom);
  if (artist) return artist.name;
  return null;
}

export async function reconnectDiscordRpc(): Promise<void> {
  if (!hasBridge()) return;
  try {
    await requireBridge().discordRpcReconnect();
  } catch (err) {
    useUI.getState().toast(ipcMessage(err, "Couldn't reconnect to Discord"), "error");
  }
}

export async function replyDiscordJoinRequest(userId: string, accept: boolean): Promise<boolean> {
  useDiscord.getState().removeJoinRequest(userId);
  if (!hasBridge()) return true;
  try {
    await requireBridge().discordRpcReplyJoinRequest(userId, accept);
    return true;
  } catch (err) {
    useUI.getState().toast(ipcMessage(err, "Couldn't reply to Discord invite request"), "error");
    return false;
  }
}

/** Rejects and clears all pending Discord join requests (e.g. on room leave/switch or RPC disable). */
function clearAndRejectJoinRequests(): void {
  const reqs = useDiscord.getState().joinRequests;
  if (reqs.length === 0) return;
  useDiscord.getState().clearJoinRequests();
  if (!hasBridge()) return;
  const bridge = requireBridge();
  for (const r of reqs) {
    void bridge.discordRpcReplyJoinRequest(r.userId, false).catch(() => undefined);
  }
}

export function listenForDiscordRpc(): () => void {
  if (!hasBridge()) return () => undefined;
  const bridge = requireBridge();
  const joinReqLimiter = createSlidingWindowLimiter(64);

  let idleStartedAtMs = Date.now();
  let lastSent: DiscordActivityPayload | null = null;
  let lastSentAt = 0;
  let flushTimer: number | null = null;
  let sweepTimer: number | null = null;
  let lastConfigKey = "";
  let lastRoomId: string | null = useRoom.getState().view.state?.id ?? null;

  const stopFlush = (): void => {
    if (flushTimer !== null) {
      window.clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const syncSweepTimer = (): void => {
    const hasReqs = useDiscord.getState().joinRequests.length > 0;
    if (hasReqs && sweepTimer === null) {
      sweepTimer = window.setInterval(() => {
        const before = useDiscord.getState().joinRequests;
        useDiscord.getState().pruneJoinRequests(Date.now());
        const after = useDiscord.getState().joinRequests;
        // Explicitly notify Discord when join requests expire so the friend's UI doesn't hang.
        if (after.length < before.length) {
          const kept = new Set(after.map((r) => r.userId));
          for (const expired of before) {
            if (!kept.has(expired.userId)) {
              void bridge.discordRpcReplyJoinRequest(expired.userId, false).catch(() => undefined);
            }
          }
        }
        if (after.length === 0 && sweepTimer !== null) {
          window.clearInterval(sweepTimer);
          sweepTimer = null;
        }
      }, 10_000);
    } else if (!hasReqs && sweepTimer !== null) {
      window.clearInterval(sweepTimer);
      sweepTimer = null;
    }
  };

  const computeCurrentActivity = (): DiscordActivityPayload | null => {
    const settings = useSettings.getState();
    const player = usePlayer.getState();
    const roomView = useRoom.getState().view;
    const room = roomView.state;
    const viewName = useUI.getState().view.name;
    const track = room ? room.track : shownTrack(player);

    if (track || room) {
      idleStartedAtMs = Date.now();
    }

    let positionSec = player.position;
    let durationSec = player.duration || track?.duration || 0;
    let playing = player.playing;
    if (room && room.track) {
      const at = roomPosition(room, Date.now() + roomView.offsetMs);
      positionSec = at.ms / 1000;
      durationSec = room.track.duration || player.duration || 0;
      // Keep playing = room.playing during the 600ms synchronized lead-in so Discord doesn't
      // flash a false "Paused" status for 5 seconds due to the rate-limit floor.
      playing = room.playing;
    }

    return buildDiscordActivity({
      settings,
      track,
      playing,
      buffering: player.buffering,
      positionSec,
      durationSec,
      shuffle: player.shuffle,
      repeat: player.repeat,
      contextLabel: room ? null : resolveContextLabel(player.playingFrom),
      viewName,
      room,
      me: roomView.me,
      offsetMs: roomView.offsetMs,
      idleStartedAtMs,
    });
  };

  const pushActivity = (force = false): void => {
    const next = computeCurrentActivity();
    useDiscord.getState().setPreviewActivity(next);

    if (!force && !hasMeaningfulActivityChange(lastSent, next)) return;

    const elapsed = Date.now() - lastSentAt;
    if (!force && lastSentAt > 0 && elapsed < DISCORD_SET_ACTIVITY_FLOOR_MS) {
      if (flushTimer === null) {
        flushTimer = window.setTimeout(() => {
          flushTimer = null;
          pushActivity(true);
        }, Math.max(120, DISCORD_SET_ACTIVITY_FLOOR_MS - elapsed));
      }
      return;
    }

    stopFlush();
    lastSent = next;
    lastSentAt = Date.now();
    if (next === null) {
      void bridge.discordRpcClearActivity().catch(() => undefined);
    } else {
      void bridge.discordRpcSetActivity(next).catch(() => undefined);
    }
  };

  const pushConfig = (): void => {
    const s = useSettings.getState();
    const key = String(s.discordRpcEnabled);
    if (key === lastConfigKey) return;
    lastConfigKey = key;
    if (!s.discordRpcEnabled || !s.discordRpcAllowJoin) {
      clearAndRejectJoinRequests();
    }
    void bridge
      .discordRpcUpdateConfig(s.discordRpcEnabled)
      .then((status) => useDiscord.getState().setStatus(status))
      .catch(() => undefined);
  };

  // Subscribe to Rust Discord IPC events
  const offStatus = bridge.onDiscordRpcStatus((status) => {
    useDiscord.getState().setStatus(status);
    if (status.status === "connected") pushActivity(true);
  });

  const offJoin = bridge.onDiscordRpcJoin((payload) => {
    const code = roomCodeIn(payload?.code ?? "");
    if (!code) return;
    useDiscord.getState().setPendingJoin({ code, receivedAt: Date.now() });
  });

  const offJoinReq = bridge.onDiscordRpcJoinRequest((req) => {
    const s = useSettings.getState();
    const room = useRoom.getState().view.state;
    if (!s.discordRpcEnabled || !s.discordRpcAllowJoin || !room) {
      void bridge.discordRpcReplyJoinRequest(req.userId, false).catch(() => undefined);
      return;
    }
    if (!joinReqLimiter.take(req.userId, 1, DISCORD_JOIN_REQ_COOLDOWN_MS)) return;
    useDiscord.getState().pushJoinRequest({ ...req, receivedAt: Date.now() });
    syncSweepTimer();
  });

  // Subscribe to app stores
  const offPlayer = usePlayer.subscribe((p, prev) => {
    const curTrack = shownTrack(p);
    const prevTrack = shownTrack(prev);
    const changed =
      curTrack?.id !== prevTrack?.id ||
      p.playing !== prev.playing ||
      p.buffering !== prev.buffering ||
      p.shuffle !== prev.shuffle ||
      p.repeat !== prev.repeat ||
      p.playingFrom !== prev.playingFrom ||
      p.seekNonce !== prev.seekNonce ||
      Math.abs(p.duration - prev.duration) > 1;
    if (changed) pushActivity(false);
  });

  const offRoom = useRoom.subscribe((r, prev) => {
    const nextState = r.view.state;
    const prevState = prev.view.state;
    const nextId = nextState?.id ?? null;
    if (lastRoomId && nextId !== lastRoomId) {
      clearAndRejectJoinRequests();
    }
    lastRoomId = nextId;
    // Ignore unrelated store updates (chat messages, controlRequests, busy flips).
    const roomRelevantChanged =
      nextState?.id !== prevState?.id ||
      nextState?.seq !== prevState?.seq ||
      nextState?.track?.id !== prevState?.track?.id ||
      nextState?.playing !== prevState?.playing ||
      nextState?.locked !== prevState?.locked ||
      nextState?.members.length !== prevState?.members.length ||
      nextState?.title !== prevState?.title ||
      r.view.me !== prev.view.me;
    if (roomRelevantChanged) pushActivity(false);
  });

  const offUI = useUI.subscribe((u, prev) => {
    if (u.view.name !== prev.view.name && useSettings.getState().discordRpcShowIdle) {
      pushActivity(false);
    }
  });

  const offSettings = useSettings.subscribe((s, prev) => {
    const configChanged = s.discordRpcEnabled !== prev.discordRpcEnabled;
    if (configChanged) pushConfig();
    if (!s.discordRpcAllowJoin && prev.discordRpcAllowJoin) {
      clearAndRejectJoinRequests();
    }
    const visualChanged =
      configChanged ||
      s.discordRpcShowPaused !== prev.discordRpcShowPaused ||
      s.discordRpcShowIdle !== prev.discordRpcShowIdle ||
      s.discordRpcShowContext !== prev.discordRpcShowContext ||
      s.discordRpcShowTimestamps !== prev.discordRpcShowTimestamps ||
      s.discordRpcShowButtons !== prev.discordRpcShowButtons ||
      s.discordRpcShowRoomInfo !== prev.discordRpcShowRoomInfo ||
      s.discordRpcAllowJoin !== prev.discordRpcAllowJoin;
    if (visualChanged) pushActivity(true);
  });

  const offDiscordStore = useDiscord.subscribe(() => {
    syncSweepTimer();
  });

  // Initial hydration + config sync + drain any buffered ACTIVITY_JOIN from boot
  const boot = (): void => {
    pushConfig();
    void bridge
      .discordRpcGetStatus()
      .then((st) => useDiscord.getState().setStatus(st))
      .catch(() => undefined);
    void bridge
      .discordRpcTakePendingJoin?.()
      .then((code) => {
        const clean = roomCodeIn(code ?? "");
        if (clean) useDiscord.getState().setPendingJoin({ code: clean, receivedAt: Date.now() });
      })
      .catch(() => undefined);
    pushActivity(true);
  };

  let offHydrate: (() => void) | undefined;
  if (useSettings.persist.hasHydrated()) {
    boot();
  } else {
    offHydrate = useSettings.persist.onFinishHydration(boot);
  }

  return () => {
    stopFlush();
    if (sweepTimer !== null) {
      window.clearInterval(sweepTimer);
      sweepTimer = null;
    }
    offHydrate?.();
    offStatus();
    offJoin();
    offJoinReq();
    offPlayer();
    offRoom();
    offUI();
    offSettings();
    offDiscordStore();
    joinReqLimiter.clear();
  };
}
