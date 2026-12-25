import test from "node:test";
import assert from "node:assert/strict";
import { checkRooms } from "../.test-build/ios-diagnostics.mjs";

const fake = (t, { status = 200, body = { external: { google: true } }, opens = true, fetchImpl } = {}) => {
  const seen = { sockets: [], requests: [] };
  const { fetch, WebSocket } = globalThis;
  globalThis.fetch = fetchImpl ?? (async (url, init) => (seen.requests.push([url, init]), new Response(JSON.stringify(body), { status })));
  globalThis.WebSocket = class {
    constructor(url) {
      seen.sockets.push(this);
      this.url = url;
      setTimeout(() => (opens ? this.onopen?.() : this.onerror?.()), 0);
    }
    close() {
      this.closed = true;
    }
  };
  t.after(() => Object.assign(globalThis, { fetch, WebSocket }));
  return seen;
};

test("Rooms check passes when the server, Google and Realtime all answer, and changes nothing", async (t) => {
  const seen = fake(t);
  const result = await checkRooms("https://rooms.test", "public-key");
  assert.deepEqual([result.name, result.ok], ["Rooms auth/config", true]);
  assert.equal(seen.requests.length, 1);
  assert.equal(seen.requests[0][1]?.method, undefined, "a plain GET");
  assert.ok(seen.sockets[0].url.startsWith("wss://rooms.test/realtime/"));
  assert.equal(seen.sockets[0].closed, true);
  assert.ok(!result.detail.includes("public-key"), "the key stays out of the report");
});

test("Rooms check says which part is down", async (t) => {
  fake(t, { body: { external: { google: false } }, opens: false });
  assert.deepEqual(await checkRooms("https://rooms.test", "k"), {
    name: "Rooms auth/config",
    ok: false,
    detail: "HTTP 200 google=false realtime=false",
  });
});

test("Rooms check reports missing config and network errors instead of throwing", async (t) => {
  fake(t, { fetchImpl: async () => { throw new Error("offline"); } });
  assert.match((await checkRooms("", "")).detail, /missing/);
  assert.deepEqual(await checkRooms("https://rooms.test", "k"), { name: "Rooms auth/config", ok: false, detail: "offline" });
});
