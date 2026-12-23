-- ============================================================
-- Migration 0009 — Rooms Hardening (OCC locks, natural end, away eviction, TTL)
-- ============================================================
-- Safe to re-run (idempotent) and 100% backward-compatible with existing RPC
-- signatures from 0002 / 0004 / 0008.
--
-- What this migration fixes:
--   1. Row-level locking (FOR UPDATE) + strict seq check on room_update,
--      room_vote_skip, room_join, and room_drop to prevent concurrent clobbering,
--      lost skip votes, and max_members races.
--   2. Dedicated `playback_updated_at` column updated ONLY on playback changes
--      (not joins/drops/queue-appends/settings/votes) so `v_natural_end` no
--      longer breaks when any room event occurs mid-song.
--   3. `room_vote_skip` ignores stale votes from away members (> 75 s inactive).
--   4. `room_join` evicts away/zombie members (`room_drop_away`) before checking
--      `max_members`, preventing ghost-host lockups and false "room full" errors.
--   5. `room_ping` extends `rooms.expires_at` by 6 hours so active/paused rooms
--      are never deleted mid-session.
--   6. Adds `idx_rooms_expires_at` and hardens `search_path = ''` / `(select auth.uid())`
--      on legacy room helper functions.

-- ---------------------------------------------------------------
-- 1. Schema & Index additions (idempotent)
-- ---------------------------------------------------------------
alter table public.rooms
  add column if not exists playback_updated_at timestamptz not null default now();

update public.rooms
set playback_updated_at = updated_at
where playback_updated_at is null;

create index if not exists idx_rooms_expires_at on public.rooms (expires_at);

-- ---------------------------------------------------------------
-- 2. Helper hardening (strict search_path & initplan auth.uid())
-- ---------------------------------------------------------------
create or replace function public.room_topic_ok(p_topic text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.room_members m
    where m.user_id = (select auth.uid()) and 'room:' || m.room_id::text = p_topic
  );
$$;

create or replace function public.room_drop_away(p_room uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  gone uuid;
begin
  for gone in
    select user_id from public.room_members
    where room_id = p_room and last_seen < now() - interval '3 minutes'
    order by joined_at
  loop
    perform public.room_drop(p_room, gone, public.room_member_name(gone) || ' left');
  end loop;
end $$;

-- ---------------------------------------------------------------
-- 3. room_drop — lock room row before mutating membership / host
-- ---------------------------------------------------------------
create or replace function public.room_drop(p_room uuid, p_user uuid, p_why text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r public.rooms;
  next_host uuid;
begin
  select * into r from public.rooms where id = p_room for update;
  if not found then return; end if;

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

  update public.rooms
  set skip_votes = coalesce(
    (select jsonb_agg(v) from jsonb_array_elements(skip_votes) v where v #>> '{}' <> p_user::text),
    '[]'::jsonb
  )
  where id = p_room;

  perform public.room_note(p_room, p_why);
  if r.host_id = p_user then
    update public.rooms set host_id = next_host where id = p_room;
    update public.room_members set role = 'member', perms_override = null where room_id = p_room and user_id = next_host;
    perform public.room_note(p_room, public.room_member_name(next_host) || ' is the host now');
  end if;
  update public.rooms set seq = seq + 1, updated_at = now() where id = p_room;
  perform public.room_broadcast(p_room);
end $$;

-- ---------------------------------------------------------------
-- 4. room_ping — extend room TTL + evict away members
-- ---------------------------------------------------------------
create or replace function public.room_ping(p_room uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  update public.room_members set last_seen = now() where room_id = p_room and user_id = (select auth.uid());
  if not found then raise exception 'You''re not in this room'; end if;
  update public.rooms set expires_at = now() + interval '6 hours' where id = p_room;
  perform public.room_drop_away(p_room);
  return public.room_state(p_room);
end $$;

-- ---------------------------------------------------------------
-- 5. room_join — FOR UPDATE lock + evict away/zombie members first
-- ---------------------------------------------------------------
create or replace function public.room_join(p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  r public.rooms;
  old record;
begin
  if me is null then raise exception 'Sign in to join a room'; end if;
  select * into r from public.rooms where code = upper(trim(p_code)) and expires_at > now() for update;
  if not found then raise exception 'No room with that code'; end if;

  -- Evict stale/crashed members (and ghost hosts) before checking room capacity.
  perform public.room_drop_away(r.id);
  select * into r from public.rooms where id = r.id for update;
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
    update public.rooms set seq = seq + 1, updated_at = now(), expires_at = now() + interval '6 hours' where id = r.id;
    perform public.room_broadcast(r.id);
  end if;
  return public.room_state(r.id);
end $$;

-- ---------------------------------------------------------------
-- 6. room_update — FOR UPDATE + seq guard + playback_updated_at for v_natural_end
-- ---------------------------------------------------------------
create or replace function public.room_update(
  p_room uuid, p_seq bigint, p_track jsonb, p_position_ms bigint, p_playing boolean,
  p_queue jsonb, p_lead boolean, p_note text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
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
  select * into r from public.rooms where id = p_room for update;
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

  -- Server-verified natural song end using playback_updated_at (never disturbed
  -- by joins, leaves, queue appends, settings updates, or vote skips).
  if not coalesce(p_lead, false)
     and coalesce(trim(p_note), '') = ''
     and r.playing
     and r.track is not null
     and coalesce(r.track->>'duration', '') ~ '^[0-9]+(\.[0-9]+)?$'
  then
    v_duration_ms := (r.track->>'duration')::numeric * 1000;
    if v_duration_ms > 0 then
      v_elapsed_wall_ms := extract(epoch from (clock_timestamp() - coalesce(r.playback_updated_at, r.updated_at))) * 1000;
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
        if not v_track_changed then
          v_needed := v_needed | 8; -- PERM_QUEUE_EDIT
        elsif v_perms <> 15 and (v_perms & 8) = 0 then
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
    playback_updated_at = case when v_is_queue_only then r.playback_updated_at else now() end,
    seq = seq + 1,
    updated_at = now(),
    expires_at = now() + interval '6 hours'
  where id = p_room and seq = p_seq;

  if not found then
    return public.room_state(p_room) || '{"stale": true}'::jsonb;
  end if;

  if coalesce(trim(p_note), '') <> '' then
    perform public.room_note(p_room, me_name || ' ' || p_note);
  end if;
  perform public.room_broadcast(p_room);
  return public.room_state(p_room);
end $$;

-- ---------------------------------------------------------------
-- 7. room_vote_skip — FOR UPDATE lock + active-member vote filter
-- ---------------------------------------------------------------
create or replace function public.room_vote_skip(p_room uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  r public.rooms;
  v_active int;
  v_threshold int;
  v_votes jsonb;
  v_vote_count int;
  v_next jsonb;
  v_rest jsonb;
begin
  select * into r from public.rooms where id = p_room for update;
  if not found or not exists (select 1 from public.room_members where room_id = p_room and user_id = me) then
    raise exception 'You''re not in this room';
  end if;
  if not r.vote_skip_enabled then
    raise exception 'Vote-to-skip is turned off in this room';
  end if;
  if r.track is null then
    raise exception 'Nothing is playing to skip';
  end if;

  update public.room_members set last_seen = now() where room_id = p_room and user_id = me;

  -- Keep only votes from ACTIVE current members (last_seen within 75 s), then add me.
  select coalesce(jsonb_agg(distinct uid), '[]'::jsonb) into v_votes
  from (
    select v #>> '{}' as uid
    from jsonb_array_elements(r.skip_votes) v
    where exists (
      select 1 from public.room_members m
      where m.room_id = p_room
        and m.user_id::text = (v #>> '{}')
        and m.last_seen >= now() - interval '75 seconds'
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
        playback_updated_at = now(),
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
        playback_updated_at = now(),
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
-- 8. Permissions (preserve exact grants from 0004 / 0008)
-- ---------------------------------------------------------------
revoke all on function public.room_drop(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.room_drop_away(uuid) from public, anon, authenticated;
revoke all on function public.room_topic_ok(text) from public, anon;
revoke all on function public.room_ping(uuid) from public, anon;
revoke all on function public.room_join(text) from public, anon;
revoke all on function public.room_update(uuid, bigint, jsonb, bigint, boolean, jsonb, boolean, text) from public, anon;
revoke all on function public.room_vote_skip(uuid) from public, anon;

grant execute on function public.room_topic_ok(text) to authenticated;
grant execute on function public.room_ping(uuid) to authenticated;
grant execute on function public.room_join(text) to authenticated;
grant execute on function public.room_update(uuid, bigint, jsonb, bigint, boolean, jsonb, boolean, text) to authenticated;
grant execute on function public.room_vote_skip(uuid) to authenticated;
