/**
 * Unit tests for Discord Rich Presence pure builder, coalescing/seek-drift,
 * join-request queue (rate-limit 15s, cap 5, TTL 60s), and pending-join state machine.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const mod = build({
  entryPoints: [fileURLToPath(new URL("../src/lib/discordActivity.ts", import.meta.url))],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
}).then((r) => import(`data:text/javascript;base64,${Buffer.from(r.outputFiles[0].text).toString("base64")}`));

const defaultSettings = {
  discordRpcEnabled: true,
  discordRpcShowPaused: true,
  discordRpcShowIdle: false,
  discordRpcShowContext: true,
  discordRpcShowTimestamps: true,
  discordRpcShowButtons: true,
  discordRpcShowRoomInfo: true,
  discordRpcAllowJoin: true,
};

const sampleTrack = {
  id: "dQw4w9WgXcQ",
  title: "Never Gonna Give You Up",
  artist: "Rick Astley",
  album: "Whenever You Need Somebody",
  duration: 213,
  thumb: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
};

const localTrack = {
  id: "local:abc123",
  title: "Private Demo",
  artist: "Me",
  duration: 120,
  thumb: "data:image/jpeg;base64,AAAA",
  localPath: "C:\\Users\\Me\\Music\\demo.mp3",
};

const makeRoom = (overrides = {}) => ({
  id: "room-uuid-1",
  code: "K7M2QX",
  hostId: "u-host",
  hostOnly: false,
  title: "Late Night Indie",
  mood: "Chill vibes",
  maxMembers: 10,
  locked: false,
  track: sampleTrack,
  positionMs: 30_000,
  anchorMs: 1_700_000_000_000,
  playing: true,
  queue: [],
  activity: [],
  members: [
    { userId: "u-host", name: "Alice", lastSeenMs: 1_700_000_000_000 },
    { userId: "u-2", name: "Bob", lastSeenMs: 1_700_000_000_000, role: "dj" },
    { userId: "u-3", name: "Carol", lastSeenMs: 1_700_000_000_000 - 120_000 }, // away > 75s
  ],
  seq: 1,
  ...overrides,
});

test("buildDiscordActivity covers solo playing, paused, buffering, local files, and idle states", async () => {
  const { buildDiscordActivity } = await mod;
  const now = 1_700_000_000_000;

  // 1. Solo playing with context, timestamps, and HTTPS buttons
  const solo = buildDiscordActivity({
    settings: defaultSettings,
    track: sampleTrack,
    playing: true,
    buffering: false,
    positionSec: 30,
    durationSec: 213,
    contextLabel: "Road Trip",
    viewName: "home",
    room: null,
    me: null,
    offsetMs: 0,
    nowMs: now,
  });
  assert.equal(solo.type, 2);
  assert.equal(solo.details, "Never Gonna Give You Up");
  assert.equal(solo.state, "Rick Astley • Whenever You Need Somebody");
  assert.equal(solo.assets.largeImage, sampleTrack.thumb);
  assert.equal(solo.assets.largeText, "Road Trip");
  assert.equal(solo.timestamps.start, now - 30_000);
  assert.equal(solo.timestamps.end, now - 30_000 + 213_000);
  assert.equal(solo.buttons.length, 2);
  assert.equal(solo.party, undefined);
  assert.equal(solo.secrets, undefined);

  // 2. Solo paused with showPaused = true -> omits timestamps; showPaused = false -> null
  const paused = buildDiscordActivity({
    settings: defaultSettings,
    track: sampleTrack,
    playing: false,
    buffering: false,
    positionSec: 30,
    durationSec: 213,
    viewName: "home",
    room: null,
    me: null,
    offsetMs: 0,
    nowMs: now,
  });
  assert.equal(paused.timestamps, undefined);
  assert.equal(paused.assets.smallText, "Paused");

  const pausedHidden = buildDiscordActivity({
    settings: { ...defaultSettings, discordRpcShowPaused: false },
    track: sampleTrack,
    playing: false,
    buffering: false,
    positionSec: 30,
    durationSec: 213,
    viewName: "home",
    room: null,
    me: null,
    offsetMs: 0,
    nowMs: now,
  });
  assert.equal(pausedHidden, null);

  // 3. Solo buffering -> omits timestamps, smallText = Loading…
  const buf = buildDiscordActivity({
    settings: defaultSettings,
    track: sampleTrack,
    playing: true,
    buffering: true,
    positionSec: 0,
    durationSec: 213,
    viewName: "home",
    room: null,
    me: null,
    offsetMs: 0,
    nowMs: now,
  });
  assert.equal(buf.timestamps, undefined);
  assert.equal(buf.assets.smallText, "Loading…");

  // 4. Local file -> strips data: thumb and omits YouTube button (keeps only Get ByTune)
  const local = buildDiscordActivity({
    settings: defaultSettings,
    track: localTrack,
    playing: true,
    buffering: false,
    positionSec: 10,
    durationSec: 120,
    viewName: "local",
    room: null,
    me: null,
    offsetMs: 0,
    nowMs: now,
  });
  assert.equal(local.assets.largeImage, undefined);
  assert.equal(local.buttons.length, 1);
  assert.equal(local.buttons[0].label, "Get ByTune");

  // 5. Idle: showIdle = false -> null; showIdle = true -> Browsing ByTune
  const idleOff = buildDiscordActivity({
    settings: defaultSettings,
    track: null,
    playing: false,
    buffering: false,
    positionSec: 0,
    durationSec: 0,
    viewName: "search",
    room: null,
    me: null,
    offsetMs: 0,
    nowMs: now,
  });
  assert.equal(idleOff, null);

  const idleOn = buildDiscordActivity({
    settings: { ...defaultSettings, discordRpcShowIdle: true },
    track: null,
    playing: false,
    buffering: false,
    positionSec: 0,
    durationSec: 0,
    viewName: "search",
    room: null,
    me: null,
    offsetMs: 0,
    idleStartedAtMs: now - 5_000,
    nowMs: now,
  });
  assert.equal(idleOn.type, 0);
  assert.equal(idleOn.details, "Browsing ByTune");
  assert.equal(idleOn.state, "Exploring Search");
});

test("buildDiscordActivity enforces Room party.size, secrets.join mutual exclusion with buttons, locked/full/privacy rules", async () => {
  const { buildDiscordActivity } = await mod;
  const now = 1_700_000_000_000;

  // Open room -> has party [3, 10], secrets.join, NO buttons, away count noted in smallText
  const openRoom = buildDiscordActivity({
    settings: defaultSettings,
    track: sampleTrack,
    playing: true,
    buffering: false,
    positionSec: 30,
    durationSec: 213,
    viewName: "room",
    room: makeRoom(),
    me: "u-host",
    offsetMs: 0,
    nowMs: now,
  });
  assert.equal(openRoom.type, 0, "joinable room uses type 0 so Discord shows Invite / Ask to Join");
  assert.deepEqual(openRoom.party, { id: "bytune-party-room-uuid-1", current: 3, max: 10 });
  assert.equal(openRoom.secrets.join, "bytune-room:v1:K7M2QX");
  assert.equal(openRoom.buttons, undefined, "never combine buttons and secrets");
  assert.match(openRoom.assets.smallText, /Host · 3\/10 \(2 active\) · Open/);

  // Locked room -> keeps party, omits secrets.join
  const locked = buildDiscordActivity({
    settings: defaultSettings,
    track: sampleTrack,
    playing: true,
    buffering: false,
    positionSec: 30,
    durationSec: 213,
    viewName: "room",
    room: makeRoom({ locked: true }),
    me: "u-host",
    offsetMs: 0,
    nowMs: now,
  });
  assert.equal(locked.type, 2, "non-joinable locked room stays Listening");
  assert.equal(locked.secrets, undefined);
  assert.match(locked.assets.smallText, /locked room · 3\/10/i);

  // Full room -> omits secrets.join
  const full = buildDiscordActivity({
    settings: defaultSettings,
    track: sampleTrack,
    playing: true,
    buffering: false,
    positionSec: 30,
    durationSec: 213,
    viewName: "room",
    room: makeRoom({ maxMembers: 3 }),
    me: "u-2",
    offsetMs: 0,
    nowMs: now,
  });
  assert.equal(full.secrets, undefined);
  assert.deepEqual(full.party, { id: "bytune-party-room-uuid-1", current: 3, max: 3 });

  // allowJoin = false -> omits secrets.join
  const noJoin = buildDiscordActivity({
    settings: { ...defaultSettings, discordRpcAllowJoin: false },
    track: sampleTrack,
    playing: true,
    buffering: false,
    positionSec: 30,
    durationSec: 213,
    viewName: "room",
    room: makeRoom(),
    me: "u-host",
    offsetMs: 0,
    nowMs: now,
  });
  assert.equal(noJoin.secrets, undefined);
  assert.ok(noJoin.party, "party still shown when showRoomInfo is true");

  // showRoomInfo = false -> hides party, secrets, room title
  const hiddenRoom = buildDiscordActivity({
    settings: { ...defaultSettings, discordRpcShowRoomInfo: false },
    track: sampleTrack,
    playing: true,
    buffering: false,
    positionSec: 30,
    durationSec: 213,
    viewName: "room",
    room: makeRoom(),
    me: "u-host",
    offsetMs: 0,
    nowMs: now,
  });
  assert.equal(hiddenRoom.party, undefined);
  assert.equal(hiddenRoom.secrets, undefined);
  assert.equal(hiddenRoom.state, "Rick Astley");

  // Empty room lobby (no track yet) -> still exposes party + secrets.join
  const emptyLobby = buildDiscordActivity({
    settings: defaultSettings,
    track: null,
    playing: false,
    buffering: false,
    positionSec: 0,
    durationSec: 0,
    viewName: "room",
    room: makeRoom({ track: null, playing: false }),
    me: "u-host",
    offsetMs: 0,
    nowMs: now,
  });
  assert.equal(emptyLobby.type, 0);
  assert.equal(emptyLobby.details, "Late Night Indie");
  assert.equal(emptyLobby.secrets.join, "bytune-room:v1:K7M2QX");
});

test("hasMeaningfulActivityChange ignores <3s drift and catches seeks >3s", async () => {
  const { hasMeaningfulActivityChange } = await mod;
  const a = { type: 2, details: "Song", state: "Artist", timestamps: { start: 1_000_000, end: 1_200_000 } };
  const smallDrift = { ...a, timestamps: { start: 1_001_500, end: 1_201_500 } };
  const bigSeek = { ...a, timestamps: { start: 1_010_000, end: 1_210_000 } };

  assert.equal(hasMeaningfulActivityChange(a, smallDrift), false);
  assert.equal(hasMeaningfulActivityChange(a, bigSeek), true);
});

test("join request queue caps at 5, dedups by userId, prunes 60s TTL; pending join resolves all 5 states", async () => {
  const { enqueueDiscordJoinRequest, pruneDiscordJoinRequests, resolvePendingJoinMode } = await mod;

  let list = [];
  for (let i = 1; i <= 7; i++) {
    list = enqueueDiscordJoinRequest(list, {
      userId: `10000000000000000${i}`,
      username: `u${i}`,
      displayName: `User ${i}`,
      receivedAt: i * 1000,
    });
  }
  assert.equal(list.length, 5);
  assert.equal(list[0].username, "u3");
  assert.equal(list[4].username, "u7");

  const pruned = pruneDiscordJoinRequests(list, 65_000);
  assert.equal(pruned.length, 3); // u5 (5s), u6 (6s), u7 (7s) survive within 60s of 65s

  const now = 500_000;
  const pending = { code: "K7M2QX", receivedAt: now - 10_000 };
  assert.equal(resolvePendingJoinMode(pending, { signedIn: false, currentRoom: null, nowMs: now }), "sign_in");
  assert.equal(resolvePendingJoinMode(pending, { signedIn: true, currentRoom: null, nowMs: now }), "join_idle");
  assert.equal(resolvePendingJoinMode(pending, { signedIn: true, currentRoom: makeRoom({ code: "K7M2QX" }), nowMs: now }), "already_in_room");
  assert.equal(resolvePendingJoinMode(pending, { signedIn: true, currentRoom: makeRoom({ code: "ABCDEF" }), nowMs: now }), "switch_room");
  assert.equal(resolvePendingJoinMode({ code: "K7M2QX", receivedAt: now - 6 * 60_000 }, { signedIn: true, currentRoom: null, nowMs: now }), "expired");
});
