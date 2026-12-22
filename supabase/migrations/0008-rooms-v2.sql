-- ============================================================
-- Migration 0008 — Rooms v2: granular permissions, avatars, customization
-- ============================================================
-- Paste into Supabase → SQL Editor → Run, after 0002..0007. Safe to re-run.
--
-- What it adds:
--   1. Room customization & entry rules: title, mood, theme_mode, accent_color,
--      locked, default_perms (bitmask 0..15), vote_skip_enabled, skip_votes,
--      updated_at.
--   2. Per-member roles & permission overrides (role: member|dj|listener,
--      perms_override: 0..15) and Google avatar URL (with strict host/length check).
--   3. Avatar URL + privacy toggle (show_avatar) on public.display_names, synced
--      live to active rooms via trigger.
--   4. Server-enforced granular bitmask permissions inside room_update()
--      (1=playback, 2=skip, 4=queue_add, 8=queue_edit) with server-clock-verified
--      natural song-end exception and anti-spoofing on track addedBy.
--   5. New RPCs: room_update_settings, room_set_member_perms, room_vote_skip,
--      and unified room_create(p_title, p_mood, p_default_perms, p_max_members)
--      with defaults (dropping the old 0-arg overload to prevent PGRST203).
--   6. Dedicated private Realtime topic "room-social:<id>" for client ephemeral
--      broadcasts (reaction, chat, control_request), keeping "room:<id>" strictly
--      server-write-only so members can never spoof authoritative room state.
--   7. Explicit GRANT / REVOKE statements (auto-grant is disabled on this project).

-- ---------------------------------------------------------------
-- 1. Schema extensions (idempotent)
-- ---------------------------------------------------------------
alter table public.rooms
  add column if not exists title text,
  add column if not exists mood text,
  add column if not exists theme_mode text not null default 'artwork',
  add column if not exists accent_color text,
  add column if not exists locked boolean not null default false,
  add column if not exists default_perms smallint not null default 15,
  add column if not exists vote_skip_enabled boolean not null default false,
  add column if not exists skip_votes jsonb not null default '[]'::jsonb,
  add column if not exists updated_at timestamptz not null default now();

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'room_title_ok' and conrelid = 'public.rooms'::regclass) then
    alter table public.rooms add constraint room_title_ok
      check (title is null or (char_length(title) between 1 and 40 and title = btrim(title) and title !~ '[[:cntrl:]]'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'room_mood_ok' and conrelid = 'public.rooms'::regclass) then
    alter table public.rooms add constraint room_mood_ok
      check (mood is null or (char_length(mood) between 1 and 80 and mood = btrim(mood) and mood !~ '[[:cntrl:]]'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'room_theme_mode_ok' and conrelid = 'public.rooms'::regclass) then
    alter table public.rooms add constraint room_theme_mode_ok
      check (theme_mode in ('artwork', 'custom'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'room_accent_color_ok' and conrelid = 'public.rooms'::regclass) then
    alter table public.rooms add constraint room_accent_color_ok
      check (accent_color is null or accent_color ~ '^#[0-9A-Fa-f]{6}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'room_default_perms_ok' and conrelid = 'public.rooms'::regclass) then
    alter table public.rooms add constraint room_default_perms_ok
      check (default_perms between 0 and 15);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'room_skip_votes_ok' and conrelid = 'public.rooms'::regclass) then
    alter table public.rooms add constraint room_skip_votes_ok
      check (jsonb_typeof(skip_votes) = 'array');
  end if;
end $$;

-- Keep legacy host_only rooms coherent with default_perms.
update public.rooms set default_perms = 0 where host_only = true and default_perms = 15;

alter table public.room_members
  add column if not exists role text not null default 'member',
  add column if not exists perms_override smallint,
  add column if not exists avatar_url text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'room_member_role_ok' and conrelid = 'public.room_members'::regclass) then
    alter table public.room_members add constraint room_member_role_ok
      check (role in ('member', 'dj', 'listener'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'room_member_perms_ok' and conrelid = 'public.room_members'::regclass) then
    alter table public.room_members add constraint room_member_perms_ok
      check (perms_override is null or perms_override between 0 and 15);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'room_member_avatar_url_ok' and conrelid = 'public.room_members'::regclass) then
    alter table public.room_members add constraint room_member_avatar_url_ok
      check (
        avatar_url is null or (
          char_length(avatar_url) <= 512
          and avatar_url ~ '^https://lh[0-9]+\.googleusercontent\.com/'
        )
      );
  end if;
end $$;

alter table public.display_names
  add column if not exists avatar_url text,
  add column if not exists show_avatar boolean not null default true;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'display_avatar_url_ok' and conrelid = 'public.display_names'::regclass) then
    alter table public.display_names add constraint display_avatar_url_ok
      check (
        avatar_url is null or (
          char_length(avatar_url) <= 512
          and avatar_url ~ '^https://lh[0-9]+\.googleusercontent\.com/'
        )
      );
  end if;
end $$;

-- ---------------------------------------------------------------
-- 2. Internal helpers (SECURITY DEFINER, strict search_path, revoked from all)
-- ---------------------------------------------------------------

-- Validates a Google avatar URL strictly before exposing or storing it.
create or replace function public.room_avatar_url_ok(p_url text) returns boolean
language sql immutable set search_path = '' as $$
  select p_url is not null
     and char_length(p_url) <= 512
     and p_url ~ '^https://lh[0-9]+\.googleusercontent\.com/';
$$;

-- Resolves a user's visible room avatar, honoring display_names.show_avatar.
-- Falls back to auth.users metadata only when show_avatar is not false and the URL
-- passes the strict Google host/length check.
create or replace function public.room_member_avatar(p_user uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  v_show boolean;
  v_url text;
  v_meta text;
begin
  select dn.show_avatar, dn.avatar_url
    into v_show, v_url
  from public.display_names dn
  where dn.user_id = p_user;

  if v_show is false then
    return null;
  end if;
  if public.room_avatar_url_ok(v_url) then
    return v_url;
  end if;

  begin
    execute $q$
      select coalesce(raw_user_meta_data->>'avatar_url', raw_user_meta_data->>'picture')
      from auth.users
      where id = $1
    $q$ into v_meta using p_user;
  exception when undefined_column or undefined_table then
    v_meta := null;
  end;

  if public.room_avatar_url_ok(v_meta) then
    return v_meta;
  end if;
  return null;
end $$;

-- Effective bitmask (0..15) for a member in a room:
--   1 = playback (play/pause/seek)
--   2 = skip / track change
--   4 = queue_add (append)
--   8 = queue_edit (reorder/remove)
create or replace function public.room_effective_perms(p_room uuid, p_user uuid) returns smallint
language sql stable security definer set search_path = '' as $$
  select case
    when r.host_id = p_user then 15::smallint
    when m.user_id is null then 0::smallint
    when m.perms_override is not null then m.perms_override
    when m.role = 'dj' then 15::smallint
    when m.role = 'listener' then 0::smallint
    else r.default_perms
  end
  from public.rooms r
  left join public.room_members m
    on m.room_id = r.id and m.user_id = p_user
  where r.id = p_room;
$$;

-- A JSON song as the app sends it: an object with an 11-character YouTube id,
-- optionally carrying a validated addedBy object ({ userId, name }).
create or replace function public.room_song_ok(p_song jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select jsonb_typeof(p_song) = 'object'
     and coalesce(p_song->>'id', '') ~ '^[A-Za-z0-9_-]{11}$'
     and octet_length(p_song::text) <= 4096
     and (
       not (p_song ? 'addedBy')
       or (
         jsonb_typeof(p_song->'addedBy') = 'object'
         and coalesce(p_song->'addedBy'->>'userId', '') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
         and char_length(coalesce(p_song->'addedBy'->>'name', '')) between 1 and 30
         and (p_song->'addedBy'->>'name') = btrim(p_song->'addedBy'->>'name')
         and (p_song->'addedBy'->>'name') !~ '[[:cntrl:]]'
         and ((p_song->'addedBy') - 'userId'::text - 'name'::text) = '{}'::jsonb
       )
     );
$$;

-- Full room snapshot (additive fields keep 0004 clients compatible).
create or replace function public.room_state(p_room uuid) returns jsonb
language sql volatile security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', r.id,
    'code', r.code,
    'hostId', r.host_id,
    'hostOnly', r.host_only,
    'defaultPerms', r.default_perms,
    'maxMembers', r.max_members,
    'title', r.title,
    'mood', r.mood,
    'themeMode', r.theme_mode,
    'accentColor', r.accent_color,
    'locked', r.locked,
    'voteSkipEnabled', r.vote_skip_enabled,
    'skipVotes', r.skip_votes,
    'track', r.track,
    'positionMs', r.position_ms,
    'anchorMs', r.anchor_ms,
    'playing', r.playing,
    'queue', r.queue,
    'activity', r.activity,
    'seq', r.seq,
    'members', coalesce((
      select jsonb_agg(jsonb_build_object(
        'userId', m.user_id,
        'name', m.name,
        'lastSeenMs', (extract(epoch from m.last_seen) * 1000)::bigint,
        'role', m.role,
        'permsOverride', m.perms_override,
        'perms', case
          when r.host_id = m.user_id then 15
          when m.perms_override is not null then m.perms_override
          when m.role = 'dj' then 15
          when m.role = 'listener' then 0
          else r.default_perms
        end,
        'avatarUrl', m.avatar_url
      ) order by m.joined_at)
      from public.room_members m where m.room_id = r.id), '[]'::jsonb),
    'serverMs', public.room_now_ms()
  )
  from public.rooms r where r.id = p_room;
$$;

-- Takes a member out. Last one out closes the room; a leaving host hands over
-- to the earliest-joined DJ if any, otherwise whoever joined first.
create or replace function public.room_drop(p_room uuid, p_user uuid, p_why text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  next_host uuid;
begin
  delete from public.room_members where room_id = p_room and user_id = p_user;
  if not found then return; end if;

  select m.user_id into next_host
  from public.room_members m
  where m.room_id = p_room
  order by (case when m.role = 'dj' then 0 else 1 end), m.joined_at
  limit 1;

  if next_host is null then
    delete from public.rooms where id = p_room;
    return;
  end if;

  -- Prune leaving member from active skip_votes.
  update public.rooms
  set skip_votes = coalesce(
    (select jsonb_agg(v) from jsonb_array_elements(skip_votes) v where v #>> '{}' <> p_user::text),
    '[]'::jsonb
  )
  where id = p_room;

  perform public.room_note(p_room, p_why);
  if (select host_id from public.rooms where id = p_room) = p_user then
    update public.rooms set host_id = next_host where id = p_room;
    update public.room_members set role = 'member', perms_override = null where room_id = p_room and user_id = next_host;
    perform public.room_note(p_room, public.room_member_name(next_host) || ' is the host now');
  end if;
  update public.rooms set seq = seq + 1, updated_at = now() where id = p_room;
  perform public.room_broadcast(p_room);
end $$;

-- Sync display_names (name, avatar_url, show_avatar) changes live to active rooms.
create or replace function public.display_name_to_rooms() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  changed uuid;
  v_avatar text := public.room_member_avatar(new.user_id);
begin
  for changed in
    update public.room_members
    set name = new.name,
        avatar_url = v_avatar
    where user_id = new.user_id
    returning room_id
  loop
    perform public.room_broadcast(changed);
  end loop;
  return new;
end $$;

drop trigger if exists display_name_to_rooms on public.display_names;
create trigger display_name_to_rooms
  after insert or update of name, avatar_url, show_avatar on public.display_names
  for each row execute function public.display_name_to_rooms();

-- ---------------------------------------------------------------
-- 3. Public RPCs (SECURITY DEFINER, strict search_path)
-- ---------------------------------------------------------------

-- Drop legacy 0-arg overload so PostgREST never hits PGRST203 ambiguity.
drop function if exists public.room_create();
drop function if exists public.room_create(text, text, smallint, int);

create or replace function public.room_create(
  p_title text default null,
  p_mood text default null,
  p_default_perms smallint default 15,
  p_max_members int default 10
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
  alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  new_code text;
  new_id uuid;
  bytes bytea;
  old record;
  v_title text := nullif(btrim(coalesce(p_title, '')), '');
  v_mood text := nullif(btrim(coalesce(p_mood, '')), '');
  v_perms smallint := coalesce(p_default_perms, 15);
  v_max int := coalesce(p_max_members, 10);
begin
  if me is null then raise exception 'Sign in to start a room'; end if;
  if v_title is not null and (char_length(v_title) > 40 or v_title ~ '[[:cntrl:]]') then
    raise exception 'Room name must be 1 to 40 characters';
  end if;
  if v_mood is not null and (char_length(v_mood) > 80 or v_mood ~ '[[:cntrl:]]') then
    raise exception 'Room description must be 1 to 80 characters';
  end if;
  if v_perms < 0 or v_perms > 15 then
    raise exception 'Invalid room permissions';
  end if;
  if v_max < 2 or v_max > 50 then
    raise exception 'Room limit must be between 2 and 50';
  end if;

  for old in select room_id from public.room_members where user_id = me loop
    perform public.room_drop(old.room_id, me, public.room_member_name(me) || ' left');
  end loop;
  delete from public.rooms where expires_at < now();

  loop
    bytes := uuid_send(gen_random_uuid());
    new_code := '';
    for i in 0..5 loop
      new_code := new_code || substr(alphabet, 1 + get_byte(bytes, i) % length(alphabet), 1);
    end loop;
    begin
      insert into public.rooms (code, host_id, title, mood, default_perms, host_only, max_members, updated_at)
      values (new_code, me, v_title, v_mood, v_perms, (v_perms = 0), v_max, now())
      returning id into new_id;
      exit;
    exception when unique_violation then
      -- that code is in use: draw another
    end;
  end loop;

  insert into public.room_members (room_id, user_id, name, avatar_url)
  values (new_id, me, public.room_member_name(me), public.room_member_avatar(me));
  perform public.room_note(new_id, public.room_member_name(me) || ' started the room');
  return public.room_state(new_id);
end $$;

-- Joins the room with this code (leaving any other room). Rejects locked rooms for non-members.
create or replace function public.room_join(p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
  r public.rooms;
  old record;
begin
  if me is null then raise exception 'Sign in to join a room'; end if;
  select * into r from public.rooms where code = upper(trim(p_code)) and expires_at > now();
  if not found then raise exception 'No room with that code'; end if;
  if not exists (select 1 from public.room_members where room_id = r.id and user_id = me) then
    if r.locked then
      raise exception 'This room is locked';
    end if;
    if (select count(*) from public.room_members where room_id = r.id) >= r.max_members then
      raise exception 'That room is full';
    end if;
    for old in select room_id from public.room_members where user_id = me loop
      perform public.room_drop(old.room_id, me, public.room_member_name(me) || ' left');
    end loop;
    insert into public.room_members (room_id, user_id, name, avatar_url)
    values (r.id, me, public.room_member_name(me), public.room_member_avatar(me));
    perform public.room_note(r.id, public.room_member_name(me) || ' joined');
    update public.rooms set seq = seq + 1, updated_at = now() where id = r.id;
    perform public.room_broadcast(r.id);
  end if;
  return public.room_state(r.id);
end $$;

-- Playback & queue update with server-enforced granular bitmask permissions,
-- server-clock-verified natural song-end exception, and anti-spoofing on addedBy.
create or replace function public.room_update(
  p_room uuid, p_seq bigint, p_track jsonb, p_position_ms bigint, p_playing boolean,
  p_queue jsonb, p_lead boolean, p_note text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
  me_name text;
  r public.rooms;
  v_perms smallint;
  v_needed smallint := 0;
  v_playing boolean := coalesce(p_playing, false);
  v_track_changed boolean;
  v_queue_changed boolean;
  v_old_len int;
  v_new_len int;
  v_is_pure_append boolean := false;
  v_is_queue_only boolean := false;
  v_natural_end boolean := false;
  v_duration_ms numeric;
  v_now_ms bigint;
  v_expected_pos_ms bigint;
  v_elapsed_wall_ms numeric;
  v_clean_track jsonb;
  v_clean_queue jsonb;
  v_exists_before boolean;
  v_has_bad_attr boolean;
begin
  select * into r from public.rooms where id = p_room;
  if not found or not exists (select 1 from public.room_members where room_id = p_room and user_id = me) then
    raise exception 'You''re not in this room';
  end if;
  if p_seq <> r.seq then return public.room_state(p_room) || '{"stale": true}'::jsonb; end if;

  if p_track is not null and not public.room_song_ok(p_track) then raise exception 'Not a song'; end if;
  if jsonb_typeof(p_queue) <> 'array' or jsonb_array_length(p_queue) > 100 or octet_length(p_queue::text) > 131072
     or exists (select 1 from jsonb_array_elements(p_queue) s where not public.room_song_ok(s)) then
    raise exception 'Not a queue';
  end if;
  if p_position_ms is null or p_position_ms < 0 or p_position_ms > 86400000 then raise exception 'Not a position'; end if;

  v_perms := public.room_effective_perms(p_room, me);
  v_now_ms := public.room_now_ms();
  v_track_changed := coalesce(p_track->>'id', '') <> coalesce(r.track->>'id', '');
  v_queue_changed := (p_queue <> r.queue);
  v_old_len := jsonb_array_length(r.queue);
  v_new_len := jsonb_array_length(p_queue);

  -- Check server-verified natural song end:
  -- Only applies when currently playing a track with known positive duration,
  -- lead is false, note is empty, and server wall clock confirms track reached its end
  -- (within a 3 s grace window against both r.updated_at and r.anchor_ms).
  if not coalesce(p_lead, false)
     and coalesce(trim(p_note), '') = ''
     and r.playing
     and r.track is not null
     and coalesce(r.track->>'duration', '') ~ '^[0-9]+(\.[0-9]+)?$'
  then
    v_duration_ms := (r.track->>'duration')::numeric * 1000;
    if v_duration_ms > 0 then
      v_elapsed_wall_ms := extract(epoch from (clock_timestamp() - r.updated_at)) * 1000;
      if (v_elapsed_wall_ms + r.position_ms) >= (v_duration_ms - 3000)
         and ((v_now_ms - r.anchor_ms) + r.position_ms) >= (v_duration_ms - 3000)
      then
        if v_old_len > 0
           and coalesce(p_track->>'id', '') = coalesce(r.queue->0->>'id', '')
           and p_queue = (r.queue - 0)
           and p_position_ms = 0
           and v_playing = true
        then
          v_natural_end := true;
        elsif v_old_len = 0
           and not v_track_changed
           and v_new_len = 0
           and v_playing = false
        then
          v_natural_end := true;
        end if;
      end if;
    end if;
  end if;

  -- Compute required permission bitmask unless this is a verified natural song end.
  v_is_queue_only := (not v_track_changed) and (v_playing = r.playing) and (not coalesce(p_lead, false)) and v_queue_changed;

  if not v_natural_end then
    if v_track_changed then
      v_needed := v_needed | 2; -- PERM_SKIP
    elsif not v_is_queue_only then
      if v_playing <> r.playing then
        v_needed := v_needed | 1; -- PERM_PLAYBACK
      elsif r.track is not null then
        v_expected_pos_ms := case
          when r.playing then r.position_ms + greatest(0, v_now_ms - r.anchor_ms)
          else r.position_ms
        end;
        if coalesce(p_lead, false) or abs(p_position_ms - v_expected_pos_ms) > 2500 then
          v_needed := v_needed | 1; -- PERM_PLAYBACK (seek)
        end if;
      end if;
    end if;

    if v_queue_changed then
      if v_new_len > v_old_len then
        select not exists (
          select 1
          from generate_series(0, v_old_len - 1) as i
          where (p_queue->i) <> (r.queue->i)
        ) into v_is_pure_append;
      end if;
      if v_is_pure_append then
        v_needed := v_needed | 4; -- PERM_QUEUE_ADD
      else
        -- Jumping to a queued song consumes queue items; require SKIP (already set) or QUEUE_EDIT
        if not v_track_changed then
          v_needed := v_needed | 8; -- PERM_QUEUE_EDIT
        elsif v_perms <> 15 and (v_perms & 8) = 0 then
          -- Playing a track from the queue without QUEUE_EDIT is allowed only if the remaining queue is a suffix of r.queue
          if not (v_new_len = v_old_len - 1 and p_queue = (r.queue - 0)) then
            v_needed := v_needed | 8; -- PERM_QUEUE_EDIT
          end if;
        end if;
      end if;
    end if;

    if (v_perms & v_needed) <> v_needed then
      if r.host_only and r.host_id <> me and v_perms = 0 then
        raise exception 'Only the host can control this room';
      elsif (v_needed & 2) <> 0 and (v_perms & 2) = 0 then
        raise exception 'Only the host or DJs can change tracks in this room';
      elsif (v_needed & 1) <> 0 and (v_perms & 1) = 0 then
        raise exception 'Only the host or DJs can control playback in this room';
      elsif (v_needed & 8) <> 0 and (v_perms & 8) = 0 then
        raise exception 'Only the host or DJs can edit the queue in this room';
      else
        raise exception 'Only the host or DJs can add songs to the queue in this room';
      end if;
    end if;
  end if;

  -- Anti-spoofing & normalization of addedBy on newly introduced tracks.
  me_name := public.room_member_name(me);

  v_clean_track := p_track;
  if v_clean_track is not null and (v_clean_track ? 'addedBy') then
    v_exists_before := (r.track is not null and v_clean_track = r.track)
      or exists (select 1 from jsonb_array_elements(r.queue) q where q = v_clean_track);
    if not v_exists_before then
      if (v_clean_track->'addedBy'->>'userId') <> me::text then
        raise exception 'Invalid track attribution';
      end if;
      v_clean_track := jsonb_set(v_clean_track, '{addedBy}', jsonb_build_object('userId', me::text, 'name', me_name));
    end if;
  end if;

  if exists (select 1 from jsonb_array_elements(p_queue) q where q ? 'addedBy') then
    select exists (
      select 1
      from jsonb_array_elements(p_queue) q
      where q ? 'addedBy'
        and not (
          (r.track is not null and q = r.track)
          or exists (select 1 from jsonb_array_elements(r.queue) o where o = q)
        )
        and (q->'addedBy'->>'userId') <> me::text
    ) into v_has_bad_attr;
    if v_has_bad_attr then
      raise exception 'Invalid track attribution';
    end if;

    select coalesce(
      jsonb_agg(
        case
          when q ? 'addedBy'
            and not (
              (r.track is not null and q = r.track)
              or exists (select 1 from jsonb_array_elements(r.queue) o where o = q)
            )
          then jsonb_set(q, '{addedBy}', jsonb_build_object('userId', me::text, 'name', me_name))
          else q
        end
        order by ord
      ),
      '[]'::jsonb
    )
    into v_clean_queue
    from jsonb_array_elements(p_queue) with ordinality as t(q, ord);
  else
    v_clean_queue := p_queue;
  end if;

  update public.rooms set
    track = v_clean_track,
    position_ms = case when v_is_queue_only then r.position_ms else p_position_ms end,
    playing = v_playing,
    queue = v_clean_queue,
    skip_votes = case when v_track_changed then '[]'::jsonb else skip_votes end,
    anchor_ms = case when v_is_queue_only then r.anchor_ms else public.room_now_ms() + (case when p_lead then 600 else 0 end) end,
    seq = seq + 1,
    updated_at = now(),
    expires_at = now() + interval '6 hours'
  where id = p_room;

  if coalesce(trim(p_note), '') <> '' then
    perform public.room_note(p_room, me_name || ' ' || p_note);
  end if;
  perform public.room_broadcast(p_room);
  return public.room_state(p_room);
end $$;

-- Host: legacy toggle kept compatible with default_perms (0 vs 15).
create or replace function public.room_set_host_only(p_room uuid, p_on boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_on boolean := coalesce(p_on, false);
begin
  if not exists (select 1 from public.rooms where id = p_room and host_id = auth.uid()) then
    raise exception 'Only the host can do that';
  end if;
  update public.rooms
  set host_only = v_on,
      default_perms = case when v_on then 0 else 15 end,
      seq = seq + 1,
      updated_at = now()
  where id = p_room;
  perform public.room_note(p_room, case when v_on then 'Only the host controls the music now' else 'Everyone can control the music now' end);
  perform public.room_broadcast(p_room);
  return public.room_state(p_room);
end $$;

-- Host: update room customization, permissions preset, lock state, max members, vote-skip.
create or replace function public.room_update_settings(
  p_room uuid,
  p_title text default null,
  p_mood text default null,
  p_default_perms smallint default null,
  p_max_members int default null,
  p_locked boolean default null,
  p_theme_mode text default null,
  p_accent_color text default null,
  p_vote_skip boolean default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.rooms;
  v_title text;
  v_mood text;
  v_perms smallint;
  v_max int;
  v_locked boolean;
  v_theme text;
  v_accent text;
  v_vote boolean;
  v_members int;
begin
  select * into r from public.rooms where id = p_room and host_id = auth.uid();
  if not found then
    raise exception 'Only the host can do that';
  end if;

  -- Empty string clears optional text fields; NULL leaves them unchanged.
  v_title := case when p_title is null then r.title else nullif(btrim(p_title), '') end;
  v_mood := case when p_mood is null then r.mood else nullif(btrim(p_mood), '') end;
  v_perms := coalesce(p_default_perms, r.default_perms);
  v_max := coalesce(p_max_members, r.max_members);
  v_locked := coalesce(p_locked, r.locked);
  v_theme := coalesce(p_theme_mode, r.theme_mode);
  v_accent := case when p_accent_color is null then r.accent_color else nullif(btrim(p_accent_color), '') end;
  v_vote := coalesce(p_vote_skip, r.vote_skip_enabled);

  if v_title is not null and (char_length(v_title) > 40 or v_title ~ '[[:cntrl:]]') then
    raise exception 'Room name must be 1 to 40 characters';
  end if;
  if v_mood is not null and (char_length(v_mood) > 80 or v_mood ~ '[[:cntrl:]]') then
    raise exception 'Room description must be 1 to 80 characters';
  end if;
  if v_perms < 0 or v_perms > 15 then
    raise exception 'Invalid room permissions';
  end if;
  if v_max < 2 or v_max > 50 then
    raise exception 'Room limit must be between 2 and 50';
  end if;
  select count(*) into v_members from public.room_members where room_id = p_room;
  if v_max < v_members then
    raise exception 'Room limit cannot be lower than current members';
  end if;
  if v_theme not in ('artwork', 'custom') then
    raise exception 'Invalid theme mode';
  end if;
  if v_accent is not null and v_accent !~ '^#[0-9A-Fa-f]{6}$' then
    raise exception 'Invalid accent color';
  end if;

  update public.rooms set
    title = v_title,
    mood = v_mood,
    default_perms = v_perms,
    host_only = (v_perms = 0),
    max_members = v_max,
    locked = v_locked,
    theme_mode = v_theme,
    accent_color = v_accent,
    vote_skip_enabled = v_vote,
    skip_votes = case when not v_vote then '[]'::jsonb else skip_votes end,
    seq = seq + 1,
    updated_at = now()
  where id = p_room;

  if p_locked is not null and p_locked <> r.locked then
    perform public.room_note(p_room, case when v_locked then 'Room locked' else 'Room unlocked' end);
  elsif p_default_perms is not null and p_default_perms <> r.default_perms then
    perform public.room_note(p_room, case
      when v_perms = 0 then 'Only the host controls the music now'
      when v_perms = 15 then 'Everyone can control the music now'
      else 'Room permissions updated'
    end);
  end if;

  perform public.room_broadcast(p_room);
  return public.room_state(p_room);
end $$;

-- Host: assign a member role ('member' | 'dj' | 'listener') and/or granular bitmask override (0..15).
create or replace function public.room_set_member_perms(
  p_room uuid,
  p_user uuid,
  p_role text,
  p_perms_override smallint default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_name text;
begin
  if not exists (select 1 from public.rooms where id = p_room and host_id = auth.uid()) then
    raise exception 'Only the host can do that';
  end if;
  if p_user = auth.uid() then
    raise exception 'Host already has all permissions';
  end if;
  if p_role not in ('member', 'dj', 'listener') then
    raise exception 'Invalid role';
  end if;
  if p_perms_override is not null and (p_perms_override < 0 or p_perms_override > 15) then
    raise exception 'Invalid member permissions';
  end if;

  update public.room_members
  set role = p_role,
      perms_override = p_perms_override
  where room_id = p_room and user_id = p_user
  returning name into v_name;

  if not found then
    raise exception 'They aren''t in this room';
  end if;

  update public.rooms set seq = seq + 1, updated_at = now() where id = p_room;
  perform public.room_note(p_room, case
    when p_perms_override is not null then 'Updated permissions for ' || v_name
    when p_role = 'dj' then v_name || ' is now a DJ'
    when p_role = 'listener' then v_name || ' is now listening only'
    else v_name || ' now follows room permissions'
  end);
  perform public.room_broadcast(p_room);
  return public.room_state(p_room);
end $$;

-- Host: hand the room to another member (resets new host's override cleanly).
create or replace function public.room_make_host(p_room uuid, p_user uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.rooms where id = p_room and host_id = auth.uid()) then
    raise exception 'Only the host can do that';
  end if;
  if not exists (select 1 from public.room_members where room_id = p_room and user_id = p_user) then
    raise exception 'They aren''t in this room';
  end if;
  update public.rooms set host_id = p_user, seq = seq + 1, updated_at = now() where id = p_room;
  update public.room_members set role = 'member', perms_override = null where room_id = p_room and user_id = p_user;
  perform public.room_note(p_room, public.room_member_name(p_user) || ' is the host now');
  perform public.room_broadcast(p_room);
  return public.room_state(p_room);
end $$;

-- Member: vote to skip the current track when vote_skip_enabled is on.
-- Strict majority: floor(active_members / 2) + 1 (2 -> 2, 3 -> 2, 4 -> 3),
-- so in a 2-person room one listener can never override the host alone.
create or replace function public.room_vote_skip(p_room uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
  r public.rooms;
  v_active int;
  v_threshold int;
  v_votes jsonb;
  v_vote_count int;
  v_next jsonb;
  v_rest jsonb;
begin
  select * into r from public.rooms where id = p_room;
  if not found or not exists (select 1 from public.room_members where room_id = p_room and user_id = me) then
    raise exception 'You''re not in this room';
  end if;
  if not r.vote_skip_enabled then
    raise exception 'Vote-to-skip is turned off in this room';
  end if;
  if r.track is null then
    raise exception 'Nothing is playing to skip';
  end if;

  -- Refresh voter's last_seen so they count as active.
  update public.room_members set last_seen = now() where room_id = p_room and user_id = me;

  -- Keep only votes from current members, then add me (idempotent).
  select coalesce(jsonb_agg(distinct uid), '[]'::jsonb) into v_votes
  from (
    select v #>> '{}' as uid
    from jsonb_array_elements(r.skip_votes) v
    where exists (
      select 1 from public.room_members m
      where m.room_id = p_room and m.user_id::text = (v #>> '{}')
    )
    union
    select me::text as uid
  ) u;

  select greatest(1, count(*)::int) into v_active
  from public.room_members
  where room_id = p_room and last_seen >= now() - interval '75 seconds';

  v_threshold := floor(v_active / 2.0)::int + 1;
  v_vote_count := jsonb_array_length(v_votes);

  if v_vote_count >= v_threshold then
    if jsonb_array_length(r.queue) > 0 then
      v_next := r.queue->0;
      v_rest := r.queue - 0;
      update public.rooms set
        track = v_next,
        queue = v_rest,
        position_ms = 0,
        playing = true,
        anchor_ms = public.room_now_ms() + 600,
        skip_votes = '[]'::jsonb,
        seq = seq + 1,
        updated_at = now(),
        expires_at = now() + interval '6 hours'
      where id = p_room;
    else
      update public.rooms set
        position_ms = 0,
        playing = false,
        anchor_ms = public.room_now_ms(),
        skip_votes = '[]'::jsonb,
        seq = seq + 1,
        updated_at = now(),
        expires_at = now() + interval '6 hours'
      where id = p_room;
    end if;
    perform public.room_note(p_room, 'Skipped by vote');
  else
    update public.rooms set
      skip_votes = v_votes,
      seq = seq + 1,
      updated_at = now()
    where id = p_room;
  end if;

  perform public.room_broadcast(p_room);
  return public.room_state(p_room);
end $$;

-- ---------------------------------------------------------------
-- 4. Realtime private channel isolation:
--    - "room:<id>"        -> SELECT only (server emits 'state' via realtime.send)
--    - "room-social:<id>" -> SELECT + INSERT for room members (ephemeral reaction/chat/control_request)
-- ---------------------------------------------------------------
create or replace function public.room_social_topic_ok(p_topic text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.room_members m
    where m.user_id = (select auth.uid()) and 'room-social:' || m.room_id::text = p_topic
  );
$$;

drop policy if exists "room members hear their room" on realtime.messages;
create policy "room members hear their room" on realtime.messages
  for select to authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and (
      public.room_topic_ok(realtime.topic())
      or public.room_social_topic_ok(realtime.topic())
    )
  );

drop policy if exists "room members send ephemeral broadcasts" on realtime.messages;
create policy "room members send ephemeral broadcasts" on realtime.messages
  for insert to authenticated
  with check (
    realtime.messages.extension = 'broadcast'
    and public.room_social_topic_ok(realtime.topic())
  );

-- ---------------------------------------------------------------
-- 5. Explicit GRANTs & REVOKEs (auto-grant is disabled on this project)
-- ---------------------------------------------------------------
grant usage on schema public to authenticated;
grant select, insert, update on public.display_names to authenticated;

-- Internal helpers: callable by no one directly.
revoke all on function public.room_avatar_url_ok(text) from public, anon, authenticated;
revoke all on function public.room_member_avatar(uuid) from public, anon, authenticated;
revoke all on function public.room_effective_perms(uuid, uuid) from public, anon, authenticated;
revoke all on function public.room_song_ok(jsonb) from public, anon, authenticated;
revoke all on function public.room_state(uuid) from public, anon, authenticated;
revoke all on function public.room_drop(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.display_name_to_rooms() from public, anon, authenticated;

-- App RPCs & Realtime topic checks: authenticated only.
revoke all on function public.room_create(text, text, smallint, int) from public, anon;
revoke all on function public.room_join(text) from public, anon;
revoke all on function public.room_update(uuid, bigint, jsonb, bigint, boolean, jsonb, boolean, text) from public, anon;
revoke all on function public.room_set_host_only(uuid, boolean) from public, anon;
revoke all on function public.room_update_settings(uuid, text, text, smallint, int, boolean, text, text, boolean) from public, anon;
revoke all on function public.room_set_member_perms(uuid, uuid, text, smallint) from public, anon;
revoke all on function public.room_make_host(uuid, uuid) from public, anon;
revoke all on function public.room_vote_skip(uuid) from public, anon;
revoke all on function public.room_social_topic_ok(text) from public, anon;

grant execute on function public.room_create(text, text, smallint, int) to authenticated;
grant execute on function public.room_join(text) to authenticated;
grant execute on function public.room_update(uuid, bigint, jsonb, bigint, boolean, jsonb, boolean, text) to authenticated;
grant execute on function public.room_set_host_only(uuid, boolean) to authenticated;
grant execute on function public.room_update_settings(uuid, text, text, smallint, int, boolean, text, text, boolean) to authenticated;
grant execute on function public.room_set_member_perms(uuid, uuid, text, smallint) to authenticated;
grant execute on function public.room_make_host(uuid, uuid) to authenticated;
grant execute on function public.room_vote_skip(uuid) to authenticated;
grant execute on function public.room_topic_ok(text) to authenticated;
grant execute on function public.room_social_topic_ok(text) to authenticated;
