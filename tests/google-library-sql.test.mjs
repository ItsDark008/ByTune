/**
 * supabase/migrations/0007-google-account-has-library.sql on real Postgres (PGlite), after the base
 * schema, with stand-ins for what Supabase provides (the anon/authenticated roles, auth.users and
 * auth.identities). Asked as a signed-out request, the way Ritmo asks it before any sign-in.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

const SCHEMA = readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8");
const CHECK = readFileSync(new URL("../supabase/migrations/0007-google-account-has-library.sql", import.meta.url), "utf8");
const SUPABASE = `
  create role anon nologin;
  create role authenticated nologin;
  grant usage on schema public to anon, authenticated;
  create schema auth;
  create table auth.users (id uuid primary key);
  create table auth.identities (user_id uuid references auth.users (id), provider text, provider_id text);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated;
`;
const WITH_LIBRARY = "00000000-0000-4000-8000-00000000000a";
const EMPTY = "00000000-0000-4000-8000-00000000000b";
const BY_PASSWORD = "00000000-0000-4000-8000-00000000000c";

async function database() {
  const db = new PGlite();
  await db.exec(SUPABASE);
  await db.exec(SCHEMA);
  // What the live project has: the tables granted to both roles, row-level security deciding what they see.
  await db.exec("grant select, insert, update on public.user_data to anon, authenticated;");
  await db.exec(CHECK);
  await db.exec(CHECK); // safe to re-run
  const user = async (id, provider, providerId, stores) => {
    await db.query("insert into auth.users (id) values ($1)", [id]);
    await db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, $2, $3)", [id, provider, providerId]);
    for (const store of stores) {
      await db.query("insert into public.user_data (user_id, store_name, payload) values ($1, $2, '{}'::jsonb)", [id, store]);
    }
  };
  await user(WITH_LIBRARY, "google", "1001", ["library", "settings"]);
  await user(EMPTY, "google", "1002", []);
  await user(BY_PASSWORD, "email", "1003", ["library"]);
  /** A signed-out request (the anon role), as Ritmo makes it before signing in. */
  const signedOut = async (sql, params = []) => {
    await db.exec("set role anon");
    try {
      return await db.query(sql, params);
    } finally {
      await db.exec("reset role");
    }
  };
  const ask = async (sub) => (await signedOut("select public.google_account_has_library($1) as yes", [sub])).rows[0].yes;
  return { ask, signedOut };
}

test("a Google account with a library here: yes", async () => {
  const { ask } = await database();
  assert.equal(await ask("1001"), true);
});

test("a Google account with nothing here, or no account at all: no", async () => {
  const { ask } = await database();
  assert.equal(await ask("1002"), false, "an account without a library");
  assert.equal(await ask("9999"), false, "no account");
  assert.equal(await ask(""), false);
});

test("only Google sign-ins count, not other kinds of account", async () => {
  const { ask } = await database();
  assert.equal(await ask("1003"), false);
});

test("signed-out requests still can't read the accounts themselves", async () => {
  const { signedOut } = await database();
  await assert.rejects(signedOut("select * from auth.identities"), /permission denied/);
  assert.equal((await signedOut("select * from public.user_data")).rows.length, 0, "row-level security shows them nothing");
});
