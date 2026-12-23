import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `
      export { pickAudio } from "./backend/services/audio-format";
      export { initAudioEngine } from "./src/lib/audio";
      export { usePlayer } from "./src/stores/player";
    `,
    resolveDir: root,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  logLevel: "silent",
});

// Minimal browser/DOM globals for audio.ts unit testing.
const decks = [];
class FakeAudio extends EventTarget {
  src = "";
  volume = 1;
  currentTime = 0;
  duration = 180;
  playbackRate = 1;
  readyState = 4;
  paused = true;
  error = null;
  played = { length: 0, start: () => 0, end: () => 0 };
  buffered = { length: 0, start: () => 0, end: () => 0 };
  preload = "auto";
  crossOrigin = null;
  playImpl = async () => {
    this.paused = false;
  };
  constructor() {
    super();
    decks.push(this);
  }
  play() {
    return this.playImpl();
  }
  pause() {
    this.paused = true;
  }
  load() {}
  removeAttribute(name) {
    if (name === "src") this.src = "";
  }
}

globalThis.Audio = FakeAudio;
globalThis.window = {
  ...globalThis,
  addEventListener: () => {},
  removeEventListener: () => {},
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout,
  setInterval: (fn, ms) => {
    const t = setInterval(fn, ms);
    t.unref?.();
    return t;
  },
  clearInterval,
};
if (typeof globalThis.localStorage === "undefined") {
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
}
let streamCalls = [];
globalThis.window.bytune = {
  getStreamUrl: async (id, forceRotate) => {
    streamCalls.push({ id, forceRotate });
    return `http://127.0.0.1:45678/?id=${id}${forceRotate ? "&retry=1" : ""}`;
  },
  mediaSetMetadata: () => {},
  mediaSetPosition: () => {},
  onMediaAction: () => () => {},
  playbackEvent: () => {},
  readData: async () => null,
  writeData: async () => {},
};
globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });

const modUrl = `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`;
const { pickAudio, initAudioEngine, usePlayer } = await import(modUrl);

const trackA = { id: "aaaaaaaaaaa", title: "Track A", artist: "Artist", duration: 180, thumb: "" };
const trackB = { id: "bbbbbbbbbbb", title: "Track B", artist: "Artist", duration: 180, thumb: "" };
const trackC = { id: "ccccccccccc", title: "Track C", artist: "Artist", duration: 180, thumb: "" };

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test("pickAudio falls through to the next ranked format when top candidate fails decipher", async () => {
  const info = {
    streaming_data: {
      adaptive_formats: [
        {
          itag: 251,
          bitrate: 160000,
          has_audio: true,
          has_video: false,
          mime_type: 'audio/webm; codecs="opus"',
          decipher: async () => {
            throw new Error("decipher failed");
          },
        },
        {
          itag: 140,
          bitrate: 128000,
          has_audio: true,
          has_video: false,
          mime_type: 'audio/mp4; codecs="mp4a.40.2"',
          url: "https://example.invalid/audio-140.m4a",
        },
      ],
    },
  };
  const picked = await pickAudio(info, { session: { player: {} } });
  assert.ok(picked);
  assert.equal(picked.itag, 140);
  assert.equal(picked.url, "https://example.invalid/audio-140.m4a");
});

test("NotAllowedError pauses cleanly instead of cascade-skipping the queue", async () => {
  initAudioEngine();
  streamCalls = [];
  decks[0].playImpl = async () => {
    const err = new Error("Autoplay blocked");
    err.name = "NotAllowedError";
    throw err;
  };
  usePlayer.getState().playQueue([trackA, trackB, trackC], 0);
  await tick(40);
  const forA = streamCalls.filter((c) => c.id === trackA.id);
  assert.equal(usePlayer.getState().index, 0, "must stay on Track A instead of skipping");
  assert.equal(usePlayer.getState().playing, false, "must pause cleanly on NotAllowedError");
  assert.equal(forA.length, 1, "must not burn a retry on NotAllowedError");
});

test("AbortError during loadUrl does not trigger retry or skip", async () => {
  initAudioEngine();
  streamCalls = [];
  decks[0].playImpl = async () => {
    const err = new Error("The play() request was interrupted");
    err.name = "AbortError";
    throw err;
  };
  usePlayer.getState().playQueue([trackB, trackC], 0);
  await tick(40);
  const forB = streamCalls.filter((c) => c.id === trackB.id);
  assert.equal(usePlayer.getState().index, 0, "AbortError must not skip to next track");
  assert.equal(forB.length, 1, "AbortError must not trigger forceRotate retry");
});

test("concurrent <audio> error + play() rejection for one load only burns a single retry", async () => {
  initAudioEngine();
  streamCalls = [];
  let attempt = 0;
  decks[0].playImpl = async () => {
    attempt += 1;
    if (attempt === 1) {
      decks[0].dispatchEvent(new Event("error"));
      throw new Error("MEDIA_ERR_SRC_NOT_SUPPORTED");
    }
    decks[0].paused = false;
  };
  usePlayer.getState().playQueue([trackC, trackA], 0);
  await tick(50);
  const forC = streamCalls.filter((c) => c.id === trackC.id);
  assert.equal(usePlayer.getState().index, 0, "must stay on Track C after single retry succeeds");
  assert.equal(forC.length, 2, "initial load + 1 forceRotate retry");
  assert.equal(forC[1].forceRotate, true);
});
