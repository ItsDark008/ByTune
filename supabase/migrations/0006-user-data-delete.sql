-- ============================================================
-- Migration 0006 — an account may delete its own synced copy
-- ============================================================
-- Paste into Supabase → SQL Editor → Run. Safe to re-run. It adds one
-- permission and one policy; no row of data is read or changed by it.
--
-- Why: Ritmo's library sync is moving to each person's own Google Drive.
-- When an account moves, the app copies its library into the person's Drive
-- and then deletes that account's rows here, so the database shrinks as
-- people move. Until now public.user_data had no DELETE policy: an account's
-- rows only went away when the account itself was deleted (on delete
-- cascade), so the app's delete simply removed nothing.
--
-- Who may delete what: a signed-in account, only its own rows. Signed-out
-- requests (anon) and other accounts' rows stay out of reach, exactly like
-- the existing read/insert/update policies.

grant delete on public.user_data to authenticated;

drop policy if exists "delete own data" on public.user_data;
create policy "delete own data"
  on public.user_data for delete
  to authenticated
  using ((select auth.uid()) = user_id);
