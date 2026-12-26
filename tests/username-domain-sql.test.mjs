/**
 * supabase/migrations/0010-username-domain.sql on real Postgres (PGlite), with stand-ins for the
 * parts of Supabase's auth schema it changes: username accounts move to the address Ritmo signs in with.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { syntheticEmail } from "../.test-build/config.mjs";

const MOVE = readFileSync(new URL("../supabase/migrations/0010-username-domain.sql", import.meta.url), "utf8");
// auth.identities.email is generated from identity_data, as it is on Supabase.
const SUPABASE = `
  create schema auth;
  create table auth.users (id int primary key, email text unique, raw_user_meta_data jsonb);
  create table auth.identities (
    user_id int references auth.users (id),
    provider text,
    identity_data jsonb not null,
    email text generated always as (lower(identity_data ->> 'email')) stored
  );
`;
const OLD = "@users.before.local";

async function database() {
  const db = new PGlite();
  await db.exec(SUPABASE);
  const user = async (id, provider, email, meta) => {
    await db.query("insert into auth.users values ($1, $2, $3)", [id, email, meta]);
    await db.query("insert into auth.identities values ($1, $2, $3)", [id, provider, { sub: String(id), email, ...meta }]);
  };
  await user(1, "email", `mario${OLD}`, { sub: "1", email: `mario${OLD}`, avatar_url: "a.png", picture: "p.png", name: "Mario" });
  await user(2, "email", `r--i${OLD}`, null); // no metadata at all
  await user(3, "email", `anna${OLD}`, { name: "Anna" }); // metadata without an address
  await user(4, "google", "real.person@gmail.com", { email: "real.person@gmail.com", name: "Real" });
  await user(5, "google", "x@users.before.local.example.com", { email: "x@users.before.local.example.com" });
  const all = async () => ({
    users: (await db.query("select * from auth.users order by id")).rows,
    identities: (await db.query("select * from auth.identities order by user_id")).rows,
  });
  return { db, all };
}

test("a username account gets the address the app signs in with, everywhere it's written", async () => {
  const { db, all } = await database();
  await db.exec(MOVE);
  const { users, identities } = await all();
  const mario = syntheticEmail("mario");
  assert.equal(users[0].email, mario);
  assert.equal(users[0].raw_user_meta_data.email, mario);
  assert.equal(identities[0].identity_data.email, mario);
  assert.equal(identities[0].email, mario);
  assert.equal(users[1].email, syntheticEmail("r@i"));
  assert.equal(users[2].email, syntheticEmail("anna"));
});

test("nothing else changes: other details, missing metadata, real addresses", async () => {
  const { db, all } = await database();
  const before = await all();
  await db.exec(MOVE);
  const { users, identities } = await all();
  const { email: _, ...rest } = users[0].raw_user_meta_data;
  assert.deepEqual(rest, { sub: "1", avatar_url: "a.png", picture: "p.png", name: "Mario" });
  assert.equal(users[1].raw_user_meta_data, null);
  assert.deepEqual(users[2].raw_user_meta_data, { name: "Anna" });
  assert.deepEqual(users.slice(3), before.users.slice(3));
  assert.deepEqual(identities.slice(3), before.identities.slice(3));
});

test("safe to run twice", async () => {
  const { db, all } = await database();
  await db.exec(MOVE);
  const once = await all();
  await db.exec(MOVE);
  assert.deepEqual(await all(), once);
});
