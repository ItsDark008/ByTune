/**
 * Unit tests for Rooms Phase 3 social features (src/lib/roomSocial.ts & src/stores/room.ts):
 * - Ephemeral chat circular buffer (cap 50, dedup, control-char stripping, 160-char limit)
 * - Sliding-window rate-limiting (reactions 3/5s, chat 1/2s, control_request 1/30s)
 * - Vote-to-skip strict majority threshold (2->2, 3->2, 4->3) & 75s active-member filtering
 * - Session recent track history (contiguous dedup, cap 15)
 * - Pass-the-aux request pruning (60s TTL, member departure, promotion to DJ/Host)
 * - Floating reaction cap (max 12) & store state cleanup on leaveRoom
 */
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const bundle = (rel) =>
  build({
    entryPoints: [fileURLToPath(new URL(rel, import.meta.url))],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  }).then((r) => import(`data:text/javascript;base64,${Buffer.from(r.outputFiles[0].text).toString("base64")}`));

const socialMod = bundle("../src/lib/roomSocial.ts");
const storeMod = bundle("../src/stores/room.ts");

const makeTrack = (i) => ({
  id: `trk${String(i).padStart(8, "0")}`,
  title: `Track ${i}`,
  artist: `Artist ${i}`,
  duration: 180,
  thumb: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
});

const makeChat = (id, text, senderId = "u1") => ({
  kind: "chat",
  id,
  senderId,
  senderName: "Alice",
  text,
  sentAt: 1_000_000,
});

test("sanitizeChatText strips control chars, trims whitespace, and caps at 160 chars", async () => {
  const { sanitizeChatText, MAX_ROOM_CHAT_LENGTH } = await socialMod;

  assert.equal(sanitizeChatText("  hello\u0000\u0007\n\tworld  "), "hello world");
  assert.equal(sanitizeChatText("\u0001\u001f   \u007f"), "");
  assert.equal(sanitizeChatText("a".repeat(220)).length, MAX_ROOM_CHAT_LENGTH);
  assert.equal(sanitizeChatText("<b>not html</b>"), "<b>not html</b>");
});

test("appendChatMessage enforces circular cap of 50, dedups by id, and drops empty messages", async () => {
  const { appendChatMessage, MAX_ROOM_CHAT } = await socialMod;

  let list = [];
  for (let i = 1; i <= 60; i++) {
    list = appendChatMessage(list, makeChat(`m${i}`, `msg ${i}`));
  }
  assert.equal(list.length, MAX_ROOM_CHAT);
  assert.equal(list[0].id, "m11");
  assert.equal(list[49].id, "m60");

  // Duplicate id replaces in place rather than duplicating
  list = appendChatMessage(list, makeChat("m60", "msg 60 updated"));
  assert.equal(list.length, MAX_ROOM_CHAT);
  assert.equal(list.filter((m) => m.id === "m60").length, 1);

  // Empty after sanitization is ignored
  const before = list.length;
  list = appendChatMessage(list, makeChat("m61", "   \u0000\u001f  "));
  assert.equal(list.length, before);
});

test("createSlidingWindowLimiter enforces reaction (3/5s), chat (1/2s), and control_request (1/30s) windows", async () => {
  const {
    createSlidingWindowLimiter,
    REACTION_OUT_LIMIT,
    CHAT_COOLDOWN_MS,
    CONTROL_REQUEST_COOLDOWN_MS,
  } = await socialMod;

  const lim = createSlidingWindowLimiter(10);
  const t0 = 10_000;

  // Reactions: 3 allowed in 5s, 4th rejected until oldest expires
  assert.equal(lim.take("rx", REACTION_OUT_LIMIT.max, REACTION_OUT_LIMIT.windowMs, t0), true);
  assert.equal(lim.take("rx", REACTION_OUT_LIMIT.max, REACTION_OUT_LIMIT.windowMs, t0 + 500), true);
  assert.equal(lim.take("rx", REACTION_OUT_LIMIT.max, REACTION_OUT_LIMIT.windowMs, t0 + 1000), true);
  assert.equal(lim.take("rx", REACTION_OUT_LIMIT.max, REACTION_OUT_LIMIT.windowMs, t0 + 1500), false);
  assert.equal(lim.remainingMs("rx", REACTION_OUT_LIMIT.max, REACTION_OUT_LIMIT.windowMs, t0 + 1500), 3500);
  assert.equal(lim.take("rx", REACTION_OUT_LIMIT.max, REACTION_OUT_LIMIT.windowMs, t0 + 5001), true);

  // Chat: 1 per 2s
  assert.equal(lim.take("chat", 1, CHAT_COOLDOWN_MS, t0), true);
  assert.equal(lim.take("chat", 1, CHAT_COOLDOWN_MS, t0 + 1999), false);
  assert.equal(lim.take("chat", 1, CHAT_COOLDOWN_MS, t0 + 2001), true);

  // Control request: 1 per 30s
  assert.equal(lim.take("ctrl", 1, CONTROL_REQUEST_COOLDOWN_MS, t0), true);
  assert.equal(lim.take("ctrl", 1, CONTROL_REQUEST_COOLDOWN_MS, t0 + 15_000), false);
  assert.equal(lim.remainingMs("ctrl", 1, CONTROL_REQUEST_COOLDOWN_MS, t0 + 15_000), 15_000);
  assert.equal(lim.take("ctrl", 1, CONTROL_REQUEST_COOLDOWN_MS, t0 + 30_001), true);

  // clear() resets all buckets
  lim.clear();
  assert.equal(lim.take("ctrl", 1, CONTROL_REQUEST_COOLDOWN_MS, t0 + 30_002), true);
});

test("voteSkipProgress computes strict majority (2->2, 3->2, 4->3) and excludes away members (>75s)", async () => {
  const { voteSkipProgress } = await socialMod;
  const now = 500_000;
  const mkMember = (id, ageMs = 5_000) => ({ userId: id, name: id, lastSeenMs: now - ageMs });

  // 2 active members -> threshold 2
  const p2 = voteSkipProgress({ members: [mkMember("u1"), mkMember("u2")], skipVotes: ["u2"] }, now, "u2");
  assert.deepEqual(p2, { count: 1, threshold: 2, activeCount: 2, hasVoted: true });

  // 3 active members -> threshold 2
  const p3 = voteSkipProgress(
    { members: [mkMember("u1"), mkMember("u2"), mkMember("u3")], skipVotes: ["u2"] },
    now,
    "u3"
  );
  assert.deepEqual(p3, { count: 1, threshold: 2, activeCount: 3, hasVoted: false });

  // 4 active members -> threshold 3
  const p4 = voteSkipProgress(
    { members: [mkMember("u1"), mkMember("u2"), mkMember("u3"), mkMember("u4")], skipVotes: [] },
    now,
    "u2"
  );
  assert.deepEqual(p4, { count: 0, threshold: 3, activeCount: 4, hasVoted: false });

  // 4 total members, 1 away (>75s) -> 3 active -> threshold 2
  const pAway = voteSkipProgress(
    { members: [mkMember("u1"), mkMember("u2"), mkMember("u3"), mkMember("u4", 90_000)], skipVotes: ["u2"] },
    now,
    "u2"
  );
  assert.deepEqual(pAway, { count: 1, threshold: 2, activeCount: 3, hasVoted: true });
});

test("appendRecentTrack dedups contiguous repeats, promotes replayed tracks, and caps at 15", async () => {
  const { appendRecentTrack, MAX_ROOM_RECENT_TRACKS } = await socialMod;

  let history = [];
  const t1 = makeTrack(1);
  history = appendRecentTrack(history, t1);
  history = appendRecentTrack(history, t1); // contiguous repeat -> no-op
  assert.equal(history.length, 1);

  for (let i = 2; i <= 20; i++) {
    history = appendRecentTrack(history, makeTrack(i));
  }
  assert.equal(history.length, MAX_ROOM_RECENT_TRACKS);
  assert.equal(history[0].id, makeTrack(20).id);
  assert.equal(history[14].id, makeTrack(6).id);

  // Replaying track 10 moves it to top without duplicating
  history = appendRecentTrack(history, makeTrack(10));
  assert.equal(history.length, MAX_ROOM_RECENT_TRACKS);
  assert.equal(history[0].id, makeTrack(10).id);
  assert.equal(history.filter((t) => t.id === makeTrack(10).id).length, 1);
});

test("pruneControlRequests drops expired (>60s), departed, and already-promoted members", async () => {
  const { pruneControlRequests } = await socialMod;
  const now = 200_000;
  const room = {
    hostId: "host",
    hostOnly: true,
    defaultPerms: 0,
    members: [
      { userId: "host", name: "Host", lastSeenMs: now },
      { userId: "listener", name: "Listener", lastSeenMs: now, role: "listener", perms: 0 },
      { userId: "dj", name: "DJ", lastSeenMs: now, role: "dj", perms: 15 },
      { userId: "custom_ctrl", name: "Custom", lastSeenMs: now, role: "member", perms: 3 },
    ],
  };

  const reqs = [
    { kind: "control_request", id: "1", senderId: "listener", senderName: "Listener", sentAt: now - 10_000 },
    { kind: "control_request", id: "2", senderId: "listener", senderName: "Listener", sentAt: now - 65_000 }, // expired
    { kind: "control_request", id: "3", senderId: "dj", senderName: "DJ", sentAt: now - 5_000 }, // already DJ
    { kind: "control_request", id: "4", senderId: "custom_ctrl", senderName: "Custom", sentAt: now - 5_000 }, // already playback+skip
    { kind: "control_request", id: "5", senderId: "left_user", senderName: "Gone", sentAt: now - 5_000 }, // departed
    { kind: "control_request", id: "6", senderId: "host", senderName: "Host", sentAt: now - 5_000 }, // is host
  ];

  const kept = pruneControlRequests(reqs, room, now);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].id, "1");
});

test("capFloatingReactions enforces strict max of 12 simultaneous items", async () => {
  const { capFloatingReactions, MAX_VISIBLE_REACTIONS } = await socialMod;
  let items = [];
  for (let i = 1; i <= 20; i++) {
    items = capFloatingReactions(items, { id: `r${i}` });
  }
  assert.equal(items.length, MAX_VISIBLE_REACTIONS);
  assert.equal(items[0].id, "r9");
  assert.equal(items[11].id, "r20");
});

test("useRoom store tracks chat, control requests, recent tracks, and clears everything on leave", async () => {
  const { useRoom } = await storeMod;
  const st = useRoom.getState();
  st.clearSessionExtras();

  st.pushChat(makeChat("c1", "hello\u0007 room"));
  st.pushControlRequest({
    kind: "control_request",
    id: "req1",
    senderId: "u2",
    senderName: "Bob",
    sentAt: Date.now(),
  });
  st.noteTrackPlayed(makeTrack(1));
  st.noteTrackPlayed(makeTrack(2));

  assert.equal(useRoom.getState().chat.length, 1);
  assert.equal(useRoom.getState().chat[0].text, "hello room");
  assert.equal(useRoom.getState().controlRequests.length, 1);
  assert.equal(useRoom.getState().recentTracks.length, 2);

  // Simulates leaveRoom / room end cleanup
  useRoom.getState().clearSessionExtras();
  assert.equal(useRoom.getState().chat.length, 0);
  assert.equal(useRoom.getState().controlRequests.length, 0);
  assert.equal(useRoom.getState().recentTracks.length, 0);
});
