/**
 * The Rooms and display-name migrations (supabase/migrations/0002-rooms.sql, 0003-display-names.sql)
 * run on real Postgres (PGlite), with stand-ins for what Supabase provides: the anon/authenticated
 * roles, auth.uid() from the request's user, and realtime.send/topic writing to and reading
 * realtime.messages. Every call is made as a signed-in user would make it, through the authenticated
 * role, so the access rules are what's tested, not a superuser's view.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const MIGRATION = readFileSync(new URL("../supabase/migrations/0002-rooms.sql", import.meta.url), "utf8");
const NAMES = readFileSync(new URL("../supabase/migrations/0003-display-names.sql", import.meta.url), "utf8");
const LONGER = readFileSync(new URL("../supabase/migrations/0004-room-queue-and-away.sql", import.meta.url), "utf8");
const ADVISOR = readFileSync(new URL("../supabase/migrations/0005-advisor-fixes.sql", import.meta.url), "utf8");
const ROOMS_V2 = readFileSync(new URL("../supabase/migrations/0008-rooms-v2.sql", import.meta.url), "utf8");
const SUPABASE = `
  create role anon nologin;
  create role authenticated nologin;
  grant usage on schema public to anon, authenticated;
  -- Supabase's defaults: tables in public are granted to both roles; RLS decides the rows.
  alter default privileges in schema public grant all on tables to anon, authenticated;
  create schema auth;
  create table auth.users (id uuid primary key, raw_user_meta_data jsonb default '{}'::jsonb);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated;
  create schema realtime;
  create table realtime.messages (id bigserial primary key, topic text not null, extension text not null,
    payload jsonb, event text, private boolean);
  alter table realtime.messages enable row level security;
  grant usage on schema realtime to authenticated;
  grant select, insert on realtime.messages to authenticated;
  grant usage, select on sequence realtime.messages_id_seq to authenticated;
  create function realtime.topic() returns text language sql stable as $$ select current_setting('realtime.topic', true) $$;
  create function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void
    language sql as $$ insert into realtime.messages (topic, extension, payload, event, private) values (topic, 'broadcast', payload, event, private) $$;
  create table public.profiles (id uuid primary key references auth.users(id), username text unique not null);
  create table public.user_data (user_id uuid not null references auth.users(id), store_name text not null, payload jsonb not null, primary key (user_id, store_name));
  alter table public.profiles enable row level security;
  alter table public.user_data enable row level security;
  create policy "insert own profile" on public.profiles for insert with check (auth.uid() = id);
  create policy "update own profile" on public.profiles for update using (auth.uid() = id) with check (auth.uid() = id);
  create policy "read own data" on public.user_data for select using (auth.uid() = user_id);
  create policy "insert own data" on public.user_data for insert with check (auth.uid() = user_id);
  create policy "update own data" on public.user_data for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
`;
const ALICE = "00000000-0000-4000-8000-00000000000a";
const BOB = "00000000-0000-4000-8000-00000000000b";
const CAROL = "00000000-0000-4000-8000-00000000000c";
const song = (id, title = `Song ${id}`) => ({ id, title, artist: "Artist", duration: 200, thumb: "" });
const YT = (n) => `yt${String(n).padStart(9, "0")}`;

async function database() {
  const db = new PGlite();
  await db.exec(SUPABASE);
  for (const [id, name] of [[ALICE, "alice"], [BOB, "bob"], [CAROL, "carol"]]) {
    await db.query("insert into auth.users (id) values ($1)", [id]);
    await db.query("insert into public.profiles (id, username) values ($1, $2)", [id, name]);
  }
  await db.exec(MIGRATION);
  await db.exec(NAMES);
  await db.exec(LONGER);
  await db.exec(ADVISOR);
  await db.exec(ROOMS_V2);
  // Runs one statement as a signed-in user (or signed out with user null), as Supabase's API would.
  const as = async (user, sql, params = [], topic = "") => {
    await db.query("select set_config('request.jwt.claim.sub', $1, false), set_config('realtime.topic', $2, false)", [user ?? "", topic]);
    await db.exec(`set role ${user ? "authenticated" : "anon"}`);
    try {
      return (await db.query(sql, params)).rows;
    } finally {
      await db.exec("reset role");
    }
  };
  const call = async (user, fn, args = []) => {
    const list = args.map((_, i) => `$${i + 1}`).join(", ");
    const [row] = await as(user, `select public.${fn}(${list}) as r`, args);
    return row.r;
  };
  return { db, as, call };
}

test("starting and joining a room; a signed-out caller can do neither", async () => {
  const { call } = await database();
  await assert.rejects(call(null, "room_create"), /permission denied/, "signed out: the function isn't even callable");
  const room = await call(ALICE, "room_create");
  assert.match(room.code, /^[A-HJKMNP-Z2-9]{6}$/);
  assert.equal(room.hostId, ALICE);
  assert.deepEqual(room.members.map((m) => m.name), ["alice"]);
  assert.equal(room.activity[0].text, "alice started the room");
  const joined = await call(BOB, "room_join", [` ${room.code.toLowerCase()} `]);
  assert.deepEqual(joined.members.map((m) => m.name), ["alice", "bob"]);
  assert.equal(joined.activity[0].text, "bob joined");
  assert.ok(Math.abs(joined.serverMs - Date.now()) < 5000, "the server's clock comes with every state");
  await assert.rejects(call(BOB, "room_join", ["ZZZZZZ"]), /No room with that code/);
});

test("no direct access to the tables, and the helpers aren't callable", async () => {
  const { as, call } = await database();
  const room = await call(ALICE, "room_create");
  assert.deepEqual(await as(ALICE, "select * from public.rooms"), [], "not even the host reads the table directly");
  assert.deepEqual(await as(ALICE, "select * from public.room_members"), []);
  await assert.rejects(as(BOB, "insert into public.rooms (code, host_id) values ('ABCDEF', $1)", [BOB]), /row-level security/);
  await assert.rejects(as(BOB, "insert into public.room_members (room_id, user_id, name) values ($1, $2, 'bob')", [room.id, BOB]), /row-level security/);
  for (const helper of ["room_state($1::uuid)", "room_drop($1::uuid, $1::uuid, 'x')", "room_broadcast($1::uuid)", "room_note($1::uuid, 'x')"]) {
    await assert.rejects(as(BOB, `select public.${helper}`, [room.id]), /permission denied/, helper);
  }
  await assert.rejects(call(CAROL, "room_ping", [room.id]), /not in this room/, "outsiders get nothing back");
});

test("playback changes: seq guards against stale updates, starts are anchored ahead, input is checked", async () => {
  const { call } = await database();
  const room = await call(ALICE, "room_create");
  await call(BOB, "room_join", [room.code]);
  const now = Date.now();
  const played = await call(ALICE, "room_update", [room.id, room.seq + 1, song(YT(1)), 0, true, [song(YT(2))], true, "played Song 1"]);
  // room.seq + 1: bob's join bumped it once.
  assert.equal(played.track.id, YT(1));
  assert.equal(played.playing, true);
  assert.equal(played.queue.length, 1);
  assert.ok(played.anchorMs - now >= 550 && played.anchorMs - now < 3000, `a start is anchored ~600 ms ahead (${played.anchorMs - now})`);
  assert.equal(played.activity[0].text, "alice played Song 1");
  // Bob acts on the state before alice's: refused, nothing changes, he gets the current state back.
  const stale = await call(BOB, "room_update", [room.id, room.seq + 1, song(YT(9)), 0, true, [], true, "played x"]);
  assert.equal(stale.stale, true);
  assert.equal(stale.track.id, YT(1));
  // A song that just ended and moved on isn't anchored ahead.
  const next = await call(BOB, "room_update", [room.id, played.seq, song(YT(2)), 0, true, [], false, ""]);
  assert.ok(Math.abs(next.anchorMs - Date.now()) < 1000);
  assert.equal(next.activity[0].text, "alice played Song 1", "no note, no activity line");
  for (const [track, pos, queue, message] of [
    [{ id: "../etc/passwd" }, 0, [], "Not a song"],
    [song(YT(3)), 0, Array.from({ length: 101 }, (_, i) => song(YT(100 + i))), "Not a queue"],
    [song(YT(3)), 0, [{ id: 1 }], "Not a queue"],
    [song(YT(3)), -5, [], "Not a position"],
  ]) {
    await assert.rejects(call(BOB, "room_update", [room.id, next.seq, track, pos, true, queue, true, ""]), new RegExp(message));
  }
  await assert.rejects(call(CAROL, "room_update", [room.id, next.seq, song(YT(3)), 0, true, [], true, ""]), /not in this room/);
});

test("the host decides: only-host control, handing over, removing someone", async () => {
  const { call } = await database();
  const room = await call(ALICE, "room_create");
  let s = await call(BOB, "room_join", [room.code]);
  await assert.rejects(call(BOB, "room_set_host_only", [room.id, true]), /Only the host/);
  s = await call(ALICE, "room_set_host_only", [room.id, true]);
  assert.equal(s.hostOnly, true);
  await assert.rejects(call(BOB, "room_update", [room.id, s.seq, song(YT(1)), 0, true, [], true, ""]), /Only the host can control/);
  s = await call(ALICE, "room_update", [room.id, s.seq, song(YT(1)), 0, true, [], true, ""]);
  assert.equal(s.track.id, YT(1), "the host still can");
  s = await call(ALICE, "room_make_host", [room.id, BOB]);
  assert.equal(s.hostId, BOB);
  await assert.rejects(call(ALICE, "room_set_host_only", [room.id, false]), /Only the host/, "alice isn't host anymore");
  await assert.rejects(call(BOB, "room_make_host", [room.id, CAROL]), /aren't in this room/);
  await assert.rejects(call(BOB, "room_remove", [room.id, BOB]), /Leave the room instead/);
  s = await call(BOB, "room_remove", [room.id, ALICE]);
  assert.deepEqual(s.members.map((m) => m.name), ["bob"]);
  assert.equal(s.activity[0].text, "alice was removed");
  await assert.rejects(call(ALICE, "room_ping", [room.id]), /not in this room/);
});

test("leaving: the host hands over, the last one out closes the room, one room at a time", async () => {
  const { call, db } = await database();
  const room = await call(ALICE, "room_create");
  await call(BOB, "room_join", [room.code]);
  await call(CAROL, "room_join", [room.code]);
  await call(ALICE, "room_leave", [room.id]);
  let s = await call(BOB, "room_ping", [room.id]);
  assert.equal(s.hostId, BOB, "whoever joined first after the host");
  assert.deepEqual(s.activity.slice(0, 2).map((a) => a.text), ["bob is the host now", "alice left"]);
  // Bob starts a room of his own: he leaves this one.
  const other = await call(BOB, "room_create");
  s = await call(CAROL, "room_ping", [room.id]);
  assert.deepEqual(s.members.map((m) => m.name), ["carol"]);
  assert.equal(s.hostId, CAROL);
  await call(CAROL, "room_leave", [room.id]);
  assert.equal((await db.query("select count(*)::int as n from public.rooms where id = $1", [room.id])).rows[0].n, 0, "the empty room is gone");
  // Full and expired rooms can't be joined.
  await db.query("update public.rooms set max_members = 2 where id = $1", [other.id]);
  await call(ALICE, "room_join", [other.code]);
  await assert.rejects(call(CAROL, "room_join", [other.code]), /full/);
  await db.query("update public.rooms set expires_at = now() - interval '1 minute' where id = $1", [other.id]);
  await assert.rejects(call(CAROL, "room_join", [other.code]), /No room with that code/);
});

test("live updates reach the room's members only", async () => {
  const { as, call } = await database();
  const room = await call(ALICE, "room_create");
  await call(BOB, "room_join", [room.code]);
  const topic = `room:${room.id}`;
  const heard = async (user) => (await as(user, "select payload from realtime.messages where topic = $1", [topic], topic)).length;
  assert.ok((await heard(BOB)) > 0, "bob's join was broadcast, and bob may hear it");
  assert.ok((await heard(ALICE)) > 0);
  assert.equal(await heard(CAROL), 0, "an outsider hears nothing, even naming the topic");
  const [last] = await as(BOB, "select payload, event, private from realtime.messages where topic = $1 order by id desc limit 1", [topic], topic);
  assert.equal(last.event, "state");
  assert.equal(last.private, true);
  assert.deepEqual(last.payload.members.map((m) => m.name), ["alice", "bob"]);
});

test("the clock: signed-in users can read it, signed-out can't", async () => {
  const { call } = await database();
  const ms = Number(await call(ALICE, "room_clock"));
  assert.ok(Math.abs(ms - Date.now()) < 5000);
  await assert.rejects(call(null, "room_clock"), /permission denied/);
});

test("the migration runs twice without trouble", async () => {
  const { db, call } = await database();
  await call(ALICE, "room_create");
  await db.exec(MIGRATION);
  await db.exec(NAMES);
  await db.exec(LONGER);
  await db.exec(ADVISOR);
  await db.exec(ROOMS_V2);
  const again = await call(BOB, "room_create");
  assert.match(again.code, /^[A-HJKMNP-Z2-9]{6}$/);
});

/* ---------------- display names (0003) ---------------- */

const SAVE_NAME = "insert into public.display_names (user_id, name) values ($1, $2) on conflict (user_id) do update set name = excluded.name";

test("a display name is private: each user reads and sets only their own, signed out nothing", async () => {
  const { as } = await database();
  await as(ALICE, SAVE_NAME, [ALICE, "Alice Liddell"]);
  assert.deepEqual(await as(ALICE, "select name from public.display_names"), [{ name: "Alice Liddell" }]);
  assert.deepEqual(await as(BOB, "select name from public.display_names"), [], "not someone else's");
  await assert.rejects(as(null, "select name from public.display_names"), /permission denied/, "signed out: not readable at all");
  await assert.rejects(as(BOB, SAVE_NAME, [ALICE, "Not Alice"]), /row-level security/, "not for someone else");
  await as(BOB, "update public.display_names set name = 'Not Alice' where user_id = $1", [ALICE]);
  await assert.rejects(as(BOB, "delete from public.display_names"), /permission denied/);
  assert.deepEqual(await as(ALICE, "select name from public.display_names"), [{ name: "Alice Liddell" }], "untouched by bob");
  await as(ALICE, SAVE_NAME, [ALICE, "Alice"]);
  assert.deepEqual(await as(ALICE, "select name from public.display_names"), [{ name: "Alice" }], "changed by its owner");
});

test("a display name is 1-30 characters, trimmed, with no control characters", async () => {
  const { as } = await database();
  for (const bad of ["", " Alice", "Alice ", "a".repeat(31), "Al\nice", "Al\u0007ice"]) {
    await assert.rejects(as(ALICE, SAVE_NAME, [ALICE, bad]), /violates check constraint/, JSON.stringify(bad));
  }
  for (const good of ["A", "a".repeat(30), "Ana María", "リシ", "🎧 Rishi", `${"x".repeat(29)}🎧`]) {
    await as(ALICE, SAVE_NAME, [ALICE, good]);
  }
});

test("Rooms show a member's display name, the username until there is one, and a new name at once", async () => {
  const { as, call } = await database();
  const room = await call(ALICE, "room_create");
  assert.deepEqual(room.members.map((m) => m.name), ["alice"], "no display name yet: the username");
  await as(BOB, SAVE_NAME, [BOB, "Bobby"]);
  const joined = await call(BOB, "room_join", [room.code]);
  assert.deepEqual(joined.members.map((m) => m.name), ["alice", "Bobby"]);
  assert.equal(joined.activity[0].text, "Bobby joined");
  // Alice names herself while in the room: everyone in it hears the new name.
  await as(ALICE, SAVE_NAME, [ALICE, "Alice Liddell"]);
  const topic = `room:${room.id}`;
  const [last] = await as(BOB, "select payload from realtime.messages where topic = $1 order by id desc limit 1", [topic], topic);
  assert.deepEqual(last.payload.members.map((m) => m.name), ["Alice Liddell", "Bobby"]);
  const played = await call(ALICE, "room_update", [room.id, joined.seq, song(YT(1)), 0, true, [], true, "played Song 1"]);
  assert.equal(played.activity[0].text, "Alice Liddell played Song 1");
});

/* ---------------- a longer queue, and people who drop off (0004) ---------------- */

test("a room's queue holds 100 songs, and no more than 128 KB of them", async () => {
  const { call } = await database();
  const room = await call(ALICE, "room_create");
  const hundred = Array.from({ length: 100 }, (_, i) => song(YT(200 + i)));
  const full = await call(ALICE, "room_update", [room.id, room.seq, song(YT(1)), 0, true, hundred, true, ""]);
  assert.equal(full.queue.length, 100);
  await assert.rejects(
    call(ALICE, "room_update", [room.id, full.seq, song(YT(1)), 0, true, [...hundred, song(YT(999))], true, ""]),
    /Not a queue/
  );
  // 40 songs of 3.5 KB each: 140 KB.
  const heavy = Array.from({ length: 40 }, (_, i) => ({ ...song(YT(400 + i)), thumb: `https://example.com/${"x".repeat(3400)}` }));
  await assert.rejects(call(ALICE, "room_update", [room.id, full.seq, song(YT(1)), 0, true, heavy, true, ""]), /Not a queue/);
});

test("someone who stops checking in for 3 minutes leaves the room, and the host role passes on", async () => {
  const { db, call } = await database();
  const room = await call(ALICE, "room_create");
  await call(BOB, "room_join", [room.code]);
  await call(CAROL, "room_join", [room.code]);
  const quiet = (user, minutes) => db.query(`update public.room_members set last_seen = now() - interval '${minutes} minutes' where user_id = $1`, [user]);
  await quiet(ALICE, 4); // the host's laptop went to sleep
  await quiet(CAROL, 2); // carol's last check-in was 2 minutes ago: still here
  const state = await call(BOB, "room_ping", [room.id]);
  assert.deepEqual(state.members.map((m) => m.name), ["bob", "carol"]);
  assert.equal(state.hostId, BOB, "the host role passes to whoever joined first");
  assert.deepEqual(state.activity.slice(0, 2).map((a) => a.text), ["bob is the host now", "alice left"]);
  await assert.rejects(call(ALICE, "room_ping", [room.id]), /not in this room/, "back from sleep: no longer in it");
  await quiet(CAROL, 5);
  const alone = await call(BOB, "room_ping", [room.id]);
  assert.deepEqual(alone.members.map((m) => m.name), ["bob"], "the one checking in stays");
});

/* ---------------- Rooms v2 (0008): perms, avatars, customization, vote-skip, isolation ---------------- */

test("0008: single room_create overload (no PGRST203) works with 0 args and custom options, and GRANT/REVOKE holds", async () => {
  const { db, as, call } = await database();
  const procs = (await db.query("select count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'room_create'")).rows;
  assert.equal(procs[0].n, 1, "only one room_create function exists (no 0-arg overload ambiguity)");

  const zeroArg = await call(ALICE, "room_create");
  assert.equal(zeroArg.defaultPerms, 15);
  assert.equal(zeroArg.maxMembers, 10);
  assert.equal(zeroArg.locked, false);

  const custom = await call(BOB, "room_create", ["Late Night Indie", "Chill vibes", 4, 8]);
  assert.equal(custom.title, "Late Night Indie");
  assert.equal(custom.mood, "Chill vibes");
  assert.equal(custom.defaultPerms, 4);
  assert.equal(custom.hostOnly, false);
  assert.equal(custom.maxMembers, 8);

  // Signed-out (anon) cannot execute any new RPC; signed-in cannot call internal helpers.
  for (const [fn, args] of [
    ["room_create", []],
    ["room_update_settings", [custom.id, "X", null, null, null, null, null, null, null]],
    ["room_set_member_perms", [custom.id, ALICE, "dj", null]],
    ["room_vote_skip", [custom.id]],
    ["room_social_topic_ok", [`room-social:${custom.id}`]],
  ]) {
    await assert.rejects(call(null, fn, args), /permission denied/, `anon blocked on ${fn}`);
  }
  for (const [helper, params] of [
    [`room_effective_perms($1::uuid, $2::uuid)`, [custom.id, BOB]],
    [`room_member_avatar($1::uuid)`, [BOB]],
    [`room_avatar_url_ok('https://lh3.googleusercontent.com/a/x=s96-c')`, []],
  ]) {
    await assert.rejects(as(BOB, `select public.${helper}`, params), /permission denied/, `authenticated blocked on ${helper}`);
  }
});

test("0008: granular bitmask permissions, queue-only append, per-member overrides, and natural song-end exception", async () => {
  const { db, call } = await database();
  // Preset: Queue-only (default_perms = 4 = PERM_QUEUE_ADD)
  let s = await call(ALICE, "room_create", ["Queue Free", null, 4, 10]);
  s = await call(BOB, "room_join", [s.code]);
  s = await call(ALICE, "room_update", [s.id, s.seq, song(YT(1)), 0, true, [song(YT(2))], true, "played Song 1"]);
  const origAnchor = s.anchorMs;

  // Bob can append a song to the queue (with his own addedBy) without touching playback anchor.
  const bobSong = { ...song(YT(3)), addedBy: { userId: BOB, name: "bob" } };
  s = await call(BOB, "room_update", [s.id, s.seq, s.track, 99999, true, [...s.queue, bobSong], false, "added Song 3"]);
  assert.equal(s.queue.length, 2);
  assert.equal(s.queue[1].addedBy.userId, BOB);
  assert.equal(s.anchorMs, origAnchor, "queue-only update preserves server playback anchor");

  // Bob cannot spoof Alice's attribution on a newly added track.
  const spoofed = { ...song(YT(4)), addedBy: { userId: ALICE, name: "alice" } };
  await assert.rejects(
    call(BOB, "room_update", [s.id, s.seq, s.track, 0, true, [...s.queue, spoofed], false, ""]),
    /Invalid track attribution/
  );

  // Bob cannot skip, pause, seek, or reorder/remove the queue.
  await assert.rejects(call(BOB, "room_update", [s.id, s.seq, song(YT(9)), 0, true, s.queue, true, ""]), /change tracks/);
  await assert.rejects(call(BOB, "room_update", [s.id, s.seq, s.track, 0, false, s.queue, false, "paused"]), /control playback/);
  await assert.rejects(call(BOB, "room_update", [s.id, s.seq, s.track, 50_000, true, s.queue, true, ""]), /control playback/);
  await assert.rejects(call(BOB, "room_update", [s.id, s.seq, s.track, 0, true, [s.queue[1], s.queue[0]], false, ""]), /edit the queue/);

  // Natural song-end exception: blocked while song just started, allowed once server clock passes track duration.
  await assert.rejects(
    call(BOB, "room_update", [s.id, s.seq, s.queue[0], 0, true, [s.queue[1]], false, ""]),
    /change tracks/,
    "cannot spoof natural song-end before track finishes"
  );
  await db.query(
    "update public.rooms set updated_at = now() - interval '205 seconds', anchor_ms = public.room_now_ms() - 205000 where id = $1",
    [s.id]
  );
  s = await call(BOB, "room_update", [s.id, s.seq, s.queue[0], 0, true, [s.queue[1]], false, ""]);
  assert.equal(s.track.id, YT(2), "natural song-end advances even without PERM_SKIP");

  // Promote Bob to DJ: now he can skip and edit queue.
  s = await call(ALICE, "room_set_member_perms", [s.id, BOB, "dj", null]);
  assert.equal(s.members.find((m) => m.userId === BOB).role, "dj");
  assert.equal(s.members.find((m) => m.userId === BOB).perms, 15);
  s = await call(BOB, "room_update", [s.id, s.seq, song(YT(5)), 0, true, [], true, "played Song 5"]);
  assert.equal(s.track.id, YT(5));

  // Granular override: playback-only (1) allows pause, blocks skip.
  s = await call(ALICE, "room_set_member_perms", [s.id, BOB, "member", 1]);
  assert.equal(s.members.find((m) => m.userId === BOB).perms, 1);
  s = await call(BOB, "room_update", [s.id, s.seq, s.track, 0, false, [], false, "paused"]);
  assert.equal(s.playing, false);
  await assert.rejects(call(BOB, "room_update", [s.id, s.seq, song(YT(6)), 0, true, [], true, ""]), /change tracks/);
});

test("0008: room settings, lock, DJ handover priority, and strict-majority vote-to-skip (2 vs 3 members)", async () => {
  const { call } = await database();
  let s = await call(ALICE, "room_create");
  s = await call(BOB, "room_join", [s.code]);
  await assert.rejects(call(BOB, "room_update_settings", [s.id, "Hack", null, null, null, null, null, null, null]), /Only the host/);

  // Update settings: title, custom theme, lock, enable vote-skip.
  s = await call(ALICE, "room_update_settings", [s.id, "Synthwave", "Night drive", 0, 5, true, "custom", "#8F9BF4", true]);
  assert.equal(s.title, "Synthwave");
  assert.equal(s.mood, "Night drive");
  assert.equal(s.hostOnly, true);
  assert.equal(s.locked, true);
  assert.equal(s.themeMode, "custom");
  assert.equal(s.accentColor, "#8F9BF4");
  assert.equal(s.voteSkipEnabled, true);

  // Locked room blocks Carol, allows existing member Bob.
  await assert.rejects(call(CAROL, "room_join", [s.code]), /locked/);
  const rejoined = await call(BOB, "room_join", [s.code]);
  assert.equal(rejoined.id, s.id);

  // Start a song + queue for vote-skip tests.
  s = await call(ALICE, "room_update", [s.id, s.seq, song(YT(1)), 0, true, [song(YT(2)), song(YT(3))], true, ""]);

  // 2 active members -> strict majority is floor(2/2)+1 = 2 (Bob alone CANNOT override host!).
  s = await call(BOB, "room_vote_skip", [s.id]);
  assert.equal(s.track.id, YT(1), "1 vote out of 2 does not skip");
  assert.deepEqual(s.skipVotes, [BOB]);
  s = await call(ALICE, "room_vote_skip", [s.id]);
  assert.equal(s.track.id, YT(2), "2 votes out of 2 skips to next song");
  assert.deepEqual(s.skipVotes, [], "skipVotes reset after skip");

  // Unlock and bring Carol in: 3 active members -> strict majority is floor(3/2)+1 = 2.
  s = await call(ALICE, "room_update_settings", [s.id, null, null, null, null, false, null, null, null]);
  s = await call(CAROL, "room_join", [s.code]);
  s = await call(BOB, "room_vote_skip", [s.id]);
  assert.equal(s.track.id, YT(2), "1 vote out of 3 does not skip");
  s = await call(CAROL, "room_vote_skip", [s.id]);
  assert.equal(s.track.id, YT(3), "2 votes out of 3 skips to next song");

  // Host handover prefers a DJ over an earlier-joined regular member.
  s = await call(ALICE, "room_set_member_perms", [s.id, CAROL, "dj", null]);
  await call(ALICE, "room_leave", [s.id]);
  s = await call(CAROL, "room_ping", [s.id]);
  assert.equal(s.hostId, CAROL, "DJ inherits host before regular member Bob");
});

test("0008: Google avatar URL checks, privacy toggle trigger (show_avatar=false), and social topic isolation", async () => {
  const { db, as, call } = await database();
  const googleUrl = "https://lh3.googleusercontent.com/a/ACg8ocTest123=s96-c";
  await db.query("update auth.users set raw_user_meta_data = $1::jsonb where id = $2", [JSON.stringify({ avatar_url: googleUrl }), ALICE]);

  // Reject bad avatar URLs in display_names & room_members.
  await assert.rejects(
    as(BOB, "insert into public.display_names (user_id, name, avatar_url) values ($1, 'Bob', 'https://evil.example/x.png')", [BOB]),
    /violates check constraint/
  );
  await as(BOB, "insert into public.display_names (user_id, name, avatar_url, show_avatar) values ($1, 'Bob', $2, true)", [BOB, googleUrl]);

  let s = await call(ALICE, "room_create");
  assert.equal(s.members[0].avatarUrl, googleUrl, "falls back to Google auth.users metadata when show_avatar is not false");
  s = await call(BOB, "room_join", [s.code]);
  assert.equal(s.members.find((m) => m.userId === BOB).avatarUrl, googleUrl);

  // Bob disables show_avatar -> trigger immediately updates room_members.avatar_url to null and broadcasts!
  await as(BOB, "update public.display_names set show_avatar = false where user_id = $1", [BOB]);
  const stateTopic = `room:${s.id}`;
  const [lastState] = await as(ALICE, "select payload from realtime.messages where topic = $1 order by id desc limit 1", [stateTopic], stateTopic);
  assert.equal(lastState.payload.members.find((m) => m.userId === BOB).avatarUrl, null, "privacy toggle hides avatar immediately");

  // Realtime isolation: member CANNOT insert into room:<id> (server-only state), CAN insert into room-social:<id>.
  await assert.rejects(
    as(BOB, "insert into realtime.messages (topic, extension, payload, event, private) values ($1, 'broadcast', '{}'::jsonb, 'state', true)", [stateTopic], stateTopic),
    /row-level security/,
    "members cannot spoof server state broadcasts on room:<id>"
  );
  const socialTopic = `room-social:${s.id}`;
  await as(BOB, "insert into realtime.messages (topic, extension, payload, event, private) values ($1, 'broadcast', '{\"emoji\":\"🔥\"}'::jsonb, 'reaction', true)", [socialTopic], socialTopic);
  const heardSocial = await as(ALICE, "select event, payload from realtime.messages where topic = $1", [socialTopic], socialTopic);
  assert.equal(heardSocial.length, 1);
  assert.equal(heardSocial[0].event, "reaction");
  assert.equal((await as(CAROL, "select id from realtime.messages where topic = $1", [socialTopic], socialTopic)).length, 0, "outsider cannot hear social topic");
  await assert.rejects(
    as(CAROL, "insert into realtime.messages (topic, extension, payload, event, private) values ($1, 'broadcast', '{}'::jsonb, 'reaction', true)", [socialTopic], socialTopic),
    /row-level security/,
    "outsider cannot post to social topic"
  );
});
