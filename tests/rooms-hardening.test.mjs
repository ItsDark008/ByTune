import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `
      export { useRoom, getMyRoomCapabilities } from "./src/stores/room";
      export { usePlayer } from "./src/stores/player";
    `,
    resolveDir: root,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  logLevel: "silent",
});
const bundleUrl = `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`;
const { useRoom, getMyRoomCapabilities, usePlayer } = await import(bundleUrl);

const mkTrack = (id) => ({ id, title: `Song ${id}`, artist: "Artist", duration: 180, thumb: "" });
const mkRoom = (overrides = {}) => ({
  id: "00000000-0000-0000-0000-000000000001",
  code: "AB12CD",
  hostId: "host-1",
  hostOnly: false,
  defaultPerms: 15,
  maxMembers: 10,
  locked: false,
  voteSkipEnabled: true,
  skipVotes: [],
  seq: 1,
  track: mkTrack("t1"),
  positionMs: 0,
  playing: true,
  anchorMs: Date.now(),
  queue: [mkTrack("t2"), mkTrack("t3")],
  notes: [],
  members: [
    { userId: "host-1", name: "Host", lastSeenMs: Date.now(), role: "member", permsOverride: null, perms: 15 },
    { userId: "dj-1", name: "DJ", lastSeenMs: Date.now(), role: "dj", permsOverride: null, perms: 15 },
    { userId: "list-1", name: "Listener", lastSeenMs: Date.now(), role: "listener", permsOverride: null, perms: 0 },
  ],
  ...overrides,
});

test("getMyRoomCapabilities resolves Host, DJ, and Listener permissions cleanly", () => {
  const room = mkRoom();
  const hostCaps = getMyRoomCapabilities(room, "host-1");
  assert.equal(hostCaps.roleLabel, "Host");
  assert.equal(hostCaps.isHost, true);
  assert.equal(hostCaps.canSkip, true);

  const djCaps = getMyRoomCapabilities(room, "dj-1");
  assert.equal(djCaps.roleLabel, "DJ");
  assert.equal(djCaps.isHost, false);
  assert.equal(djCaps.canQueueEdit, true);

  const listCaps = getMyRoomCapabilities(room, "list-1");
  assert.equal(listCaps.roleLabel, "Listener");
  assert.equal(listCaps.canPlayback, false);
  assert.equal(listCaps.canSkip, false);
  assert.equal(listCaps.canQueueAdd, false);
  assert.equal(listCaps.canQueueEdit, false);
});

test("useRoom tracks unreadChatCount across navigation and clears when chat becomes visible", () => {
  const room = mkRoom();
  useRoom.getState().clearSessionExtras();
  useRoom.setState({ view: { state: room, me: "host-1", offsetMs: 0, connectionState: "connected" }, chatVisible: false });

  // Own message doesn't increment unread.
  useRoom.getState().pushChat({ kind: "chat", id: "m1", senderId: "host-1", senderName: "Host", sentAt: Date.now(), text: "hi" });
  assert.equal(useRoom.getState().unreadChatCount, 0);

  // Remote message increments unread while chat tab is hidden.
  useRoom.getState().pushChat({ kind: "chat", id: "m2", senderId: "dj-1", senderName: "DJ", sentAt: Date.now(), text: "hey" });
  assert.equal(useRoom.getState().unreadChatCount, 1);

  // Opening chat clears unread and suppresses future increments while visible.
  useRoom.getState().setChatVisible(true);
  assert.equal(useRoom.getState().unreadChatCount, 0);
  useRoom.getState().pushChat({ kind: "chat", id: "m3", senderId: "dj-1", senderName: "DJ", sentAt: Date.now(), text: "yo" });
  assert.equal(useRoom.getState().unreadChatCount, 0);
});

test("in Room: prev() restarts at 0:00 without wrapping/wiping queue, and shuffle/repeat are locked off", () => {
  const room = mkRoom();
  useRoom.setState({ view: { state: room, me: "host-1", offsetMs: 0, connectionState: "connected" } });
  usePlayer.setState({
    queue: [mkTrack("t1"), mkTrack("t2"), mkTrack("t3")],
    index: 0,
    position: 1,
    playing: true,
    shuffle: false,
    repeat: "off",
    seekNonce: 0,
  });

  usePlayer.getState().prev();
  assert.equal(usePlayer.getState().index, 0, "prev() in Room must never wrap to last track");
  assert.equal(usePlayer.getState().position, 0);
  assert.equal(usePlayer.getState().seekNonce, 1);

  usePlayer.getState().toggleShuffle();
  assert.equal(usePlayer.getState().shuffle, false, "shuffle must stay disabled in Room");

  usePlayer.getState().cycleRepeat();
  assert.equal(usePlayer.getState().repeat, "off", "repeat must stay disabled in Room");

  // Clean up room state so other tests stay unaffected.
  useRoom.setState({ view: { state: null, me: null, offsetMs: 0, connectionState: "offline" } });
});

test("0009-rooms-hardening.sql is idempotent and preserves backward-compatible RPC signatures", () => {
  const sql = readFileSync(new URL("../supabase/migrations/0009-rooms-hardening.sql", import.meta.url), "utf8");
  assert.match(sql, /add column if not exists playback_updated_at/i);
  assert.match(sql, /create index if not exists idx_rooms_expires_at/i);
  assert.match(sql, /select \* into r from public\.rooms where id = p_room for update/i);
  assert.match(sql, /where id = p_room and seq = p_seq/i);
  assert.match(sql, /perform public\.room_drop_away\(r\.id\)/i);
  assert.match(sql, /m\.last_seen >= now\(\) - interval '75 seconds'/i);
  assert.match(sql, /set expires_at = now\(\) \+ interval '6 hours'/i);
});
