-- ============================================================
-- Migration 0010 — username accounts move to Ritmo's address
-- ============================================================
-- A username signs in as `<username>@users.ritmo.local` (syntheticEmail in
-- src/lib/config.ts). Accounts made before the app was called Ritmo still have
-- the old domain, so their owners can't sign in until this has run.
--
-- Copies of the app from before the rename can't sign in to these accounts
-- afterwards: run it when Ritmo is released, not earlier.
--
-- Paste into Supabase → SQL Editor → Run. Safe to re-run. All or nothing: if two
-- accounts would end up with the same address, it stops and changes nothing.

begin;

update auth.identities
set identity_data = jsonb_set(identity_data, '{email}',
  to_jsonb(regexp_replace(identity_data ->> 'email', '@users\.[a-z]+\.local$', '@users.ritmo.local')))
where identity_data ->> 'email' ~ '@users\.[a-z]+\.local$';

update auth.users
set raw_user_meta_data = jsonb_set(raw_user_meta_data, '{email}',
  to_jsonb(regexp_replace(raw_user_meta_data ->> 'email', '@users\.[a-z]+\.local$', '@users.ritmo.local')))
where raw_user_meta_data ->> 'email' ~ '@users\.[a-z]+\.local$';

update auth.users
set email = regexp_replace(email, '@users\.[a-z]+\.local$', '@users.ritmo.local')
where email ~ '@users\.[a-z]+\.local$';

commit;
