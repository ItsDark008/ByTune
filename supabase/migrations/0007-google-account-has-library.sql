-- ============================================================
-- Migration 0007 — does a Google account still have a library here?
-- ============================================================
-- Paste into Supabase → SQL Editor → Run. Safe to re-run. It adds one function, which answers only
-- yes or no; no row of data is read out or changed by it.
--
-- Why: libraries now live in each person's own Google Drive. When someone signs in with Google,
-- Ritmo first asks this: did this Google account make a Ritmo account here (the old "Continue with
-- Google") that still holds a library? Only on a yes does the app sign in to this server, bring that
-- library into the person's Drive and delete it here (migration 0006). On a no, which is every new
-- person, nothing here is touched: no account is made and no sign-in is counted.
--
-- It's asked before any sign-in, so signed-out requests (anon) may call it. It takes a Google account
-- id (the "sub" of a Google sign-in, which isn't public or guessable) and returns only true or false,
-- so it can't list accounts or show anything about them. It runs with its owner's rights (security
-- definer) only to read auth.identities, which signed-out requests can't see; search_path is empty
-- and every name is written out in full, so nothing can be slipped in under it.

create or replace function public.google_account_has_library(p_sub text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from auth.identities i
    join public.user_data d on d.user_id = i.user_id
    where i.provider = 'google' and i.provider_id = p_sub
  );
$$;

revoke all on function public.google_account_has_library(text) from public;
grant execute on function public.google_account_has_library(text) to anon, authenticated;
