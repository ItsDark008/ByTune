/**
 * WebKitGTK's <audio> (Linux): a position set before the metadata is in would leave the song stuck, and a
 * song played again after its end would show as loading for ever. Elsewhere the element is left alone.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const { outputFiles } = await build({
  entryPoints: [`${root}src/lib/audio-driver-web.ts`],
  bundle: true,
  format: "esm",
  write: false,
});
const { createWebAudioDeckDriver } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);

function deckOn(platform) {
  const made = [];
  globalThis.window = { bytune: { platform } };
  globalThis.Audio = class extends EventTarget {
    src = "";
    readyState = 0;
    seeks = [];
    time = 0;
    constructor() {
      super();
      made.push(this);
    }
    get currentTime() {
      return this.time;
    }
    set currentTime(t) {
      this.time = t;
      this.seeks.push(t);
    }
    pause() {}
    removeAttribute() {}
    load() {}
    fire(type, time) {
      if (time !== undefined) this.time = time;
      this.dispatchEvent(new Event(type));
    }
  };
  const deck = createWebAudioDeckDriver().decks[0];
  return { deck, el: made[0] };
}

test("on Linux a position set before the metadata waits for it", () => {
  const { deck, el } = deckOn("linux");
  deck.src = "a.opus";
  deck.currentTime = 42;
  assert.deepEqual(el.seeks, []);
  assert.equal(deck.currentTime, 42, "the player already shows where it will resume");
  el.readyState = 1;
  el.fire("loadedmetadata");
  assert.deepEqual(el.seeks, [42]);
  deck.currentTime = 7;
  assert.deepEqual(el.seeks, [42, 7]);
});

test("a held position isn't carried to another song", () => {
  const { deck, el } = deckOn("linux");
  deck.src = "a.opus";
  deck.currentTime = 42;
  deck.src = "b.opus";
  assert.equal(deck.currentTime, 0);
  el.fire("loadedmetadata");
  assert.deepEqual(el.seeks, []);
});

test("on Linux a song that plays on after 'waiting' stops showing as loading", () => {
  const { deck, el } = deckOn("linux");
  let ready = 0;
  deck.on("canplay", () => ready++);
  el.fire("waiting", 0);
  el.fire("timeupdate", 0.1);
  assert.equal(ready, 0, "a real wait, where the clock stands still, stays one");
  el.fire("timeupdate", 0.4);
  el.fire("timeupdate", 0.7);
  assert.equal(ready, 1);
});

test("a seek during a wait doesn't count as playing on", () => {
  const { deck, el } = deckOn("linux");
  let ready = 0;
  deck.on("canplay", () => ready++);
  el.fire("waiting", 5);
  el.fire("seeking", 60);
  el.fire("timeupdate", 60);
  assert.equal(ready, 0);
});

test("on Windows the element gets the position at once and no extra events", () => {
  const { deck, el } = deckOn("win32");
  let ready = 0;
  deck.on("canplay", () => ready++);
  deck.currentTime = 42;
  assert.deepEqual(el.seeks, [42]);
  el.fire("waiting", 0);
  el.fire("timeupdate", 3);
  assert.equal(ready, 0);
});
