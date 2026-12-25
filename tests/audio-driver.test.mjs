/**
 * Tests for the `AudioDeckDriver` abstraction and `src/lib/audio.ts` state
 * machine using a pure in-memory `MockAudioDeckDriver` (no DOM `Audio`).
 *
 * Covers:
 *   1. Crossfade equal-power curve & promotion without double-playing.
 *   2. Pause / resume mid-crossfade (freezes curve & shifts timeline on resume).
 *   3. LUFS loudness attenuation (loud track attenuated, quiet capped at 1.0).
 *   4. 10-band EQ & auto-headroom forwarding (`applyEq` / `applyHeadroom`).
 *   5. Error recovery (retry with `forceRotate` at `pendingSeek`, `AbortError`
 *      ignored, `NotAllowedError` clean pause, `MAX_SKIPS` cascade stop).
 *   6. Background pre-arming (`syncQueueWindow` / `preArmNext`), native remote
 *      commands, `route-unplug` pause, `background-advanced` reconciliation,
 *      and `normalizeIosStreamUrl` `&pcm=1` transcode routing.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `
      export {
        initAudioEngine,
        resetAudioEngineForTest,
        headroomDb,
        openNativeRoutePicker,
        EQ_BANDS,
      } from "./src/lib/audio";
      export { createIosAudioDeckDriver, normalizeIosStreamUrl } from "./src/lib/audio-driver-ios";
      export { usePlayer } from "./src/stores/player";
      export { useSettings } from "./src/stores/settings";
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

if (typeof globalThis.localStorage === "undefined") {
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
}

let virtualNow = 1000;
let timerSeq = 1;
const timers = new Map();

const origNow = performance.now.bind(performance);
Object.defineProperty(performance, "now", {
  configurable: true,
  value: () => virtualNow,
});

globalThis.window = {
  ...globalThis,
  addEventListener: () => {},
  removeEventListener: () => {},
  setTimeout: (fn, ms = 0) => {
    const id = timerSeq++;
    timers.set(id, { at: virtualNow + Math.max(0, ms), fn, interval: 0 });
    return id;
  },
  clearTimeout: (id) => timers.delete(id),
  setInterval: (fn, ms = 10) => {
    const id = timerSeq++;
    const step = Math.max(1, ms);
    timers.set(id, { at: virtualNow + step, fn, interval: step });
    return id;
  },
  clearInterval: (id) => timers.delete(id),
  bytune: undefined,
};

const flushMicrotasks = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
};

async function advanceClock(ms) {
  const target = virtualNow + ms;
  while (true) {
    let nextId = null;
    let nextAt = target + 1;
    for (const [id, entry] of timers) {
      if (entry.at <= target && entry.at < nextAt) {
        nextAt = entry.at;
        nextId = id;
      }
    }
    if (nextId === null) break;
    const entry = timers.get(nextId);
    virtualNow = Math.max(virtualNow, entry.at);
    if (entry.interval > 0) {
      entry.at = virtualNow + entry.interval;
    } else {
      timers.delete(nextId);
    }
    entry.fn();
    await flushMicrotasks(4);
  }
  virtualNow = target;
  await flushMicrotasks(6);
}

let streamCalls = [];
let lufsByTrack = {};
globalThis.fetch = async (url) => {
  const s = String(url);
  if (s.includes("meta=1")) {
    const m = /[?&]id=([^&]+)/.exec(s);
    const id = m ? m[1] : "";
    if (id in lufsByTrack) {
      return { ok: true, status: 200, json: async () => ({ lufs: lufsByTrack[id] }) };
    }
  }
  return { ok: false, status: 404, json: async () => ({}) };
};

function installBridge() {
  globalThis.window.bytune = {
    getStreamUrl: async (id, forceRotate = false) => {
      streamCalls.push({ id, forceRotate });
      return `http://127.0.0.1:45678/?id=${id}${forceRotate ? "&retry=1" : ""}`;
    },
    localTrackUrl: async (id) => `http://127.0.0.1:45678/?lid=${encodeURIComponent(id)}`,
    localGainDb: async () => null,
    playbackEvent: () => {},
    mediaSetMetadata: () => {},
    mediaSetPosition: () => {},
    onMediaAction: () => () => {},
    readData: async () => null,
    writeData: async () => {},
  };
}

function createMockDeck(id) {
  const listeners = new Map();
  let src = "";
  let volume = 1;
  let currentTime = 0;
  let duration = 10;
  let playbackRate = 1;
  let ended = false;
  let readyState = 4;
  let errorCode = null;
  let played = 0;
  const log = { plays: 0, pauses: 0, clears: 0, loads: [], seeks: [] };

  const emit = (ev) => {
    const set = listeners.get(ev);
    if (!set) return;
    for (const cb of [...set]) cb();
  };

  const handle = {
    id,
    playImpl: null,
    get src() {
      return src;
    },
    set src(url) {
      src = url;
      ended = false;
      errorCode = null;
      currentTime = 0;
      played = 0;
      if (url) log.loads.push(url);
    },
    get volume() {
      return volume;
    },
    set volume(v) {
      volume = v;
    },
    get currentTime() {
      return currentTime;
    },
    set currentTime(t) {
      currentTime = t;
      log.seeks.push(t);
    },
    get duration() {
      return duration;
    },
    set duration(d) {
      duration = d;
    },
    get playbackRate() {
      return playbackRate;
    },
    set playbackRate(r) {
      playbackRate = r;
    },
    get ended() {
      return ended;
    },
    set ended(e) {
      ended = e;
    },
    get readyState() {
      return readyState;
    },
    set readyState(r) {
      readyState = r;
    },
    get errorCode() {
      return errorCode;
    },
    set errorCode(c) {
      errorCode = c;
    },
    playedSeconds() {
      return played;
    },
    setPlayed(s) {
      played = s;
    },
    bufferedFraction() {
      return 0.5;
    },
    async play() {
      log.plays += 1;
      if (handle.playImpl) return handle.playImpl();
      emit("playing");
    },
    pause() {
      log.pauses += 1;
      emit("pause");
    },
    clearSource() {
      log.clears += 1;
      src = "";
      currentTime = 0;
      ended = false;
      errorCode = null;
    },
    on(ev, cb) {
      let set = listeners.get(ev);
      if (!set) {
        set = new Set();
        listeners.set(ev, set);
      }
      set.add(cb);
      return () => set.delete(cb);
    },
    once(ev, cb) {
      const off = handle.on(ev, () => {
        off();
        cb();
      });
      return off;
    },
    emit,
    log,
  };
  return handle;
}

function createMockDriver() {
  const decks = [createMockDeck(0), createMockDeck(1)];
  const actionCbs = new Set();
  const bgCbs = new Set();
  const eqCalls = [];
  const headroomCalls = [];
  const nowPlayingCalls = [];
  const preArmCalls = [];
  const queueWindowCalls = [];
  let routePickerCalls = 0;

  return {
    kind: "mock",
    decks,
    eqCalls,
    headroomCalls,
    nowPlayingCalls,
    preArmCalls,
    queueWindowCalls,
    get routePickerCalls() {
      return routePickerCalls;
    },
    applyEq(cfg) {
      eqCalls.push(cfg);
    },
    applyHeadroom(db, makeup) {
      headroomCalls.push({ db, makeup });
    },
    async applySink() {},
    resumeContext() {},
    updateNowPlaying(meta) {
      nowPlayingCalls.push(meta);
    },
    preArmNext(payload) {
      preArmCalls.push(payload);
    },
    syncQueueWindow(items, currentIndex) {
      queueWindowCalls.push({ items, currentIndex });
    },
    async openRoutePicker() {
      routePickerCalls += 1;
    },
    onNativeAction(cb) {
      actionCbs.add(cb);
      return () => actionCbs.delete(cb);
    },
    onBackgroundAdvanced(cb) {
      bgCbs.add(cb);
      return () => bgCbs.delete(cb);
    },
    emitAction(action) {
      for (const cb of [...actionCbs]) cb(action);
    },
    emitBackgroundAdvanced(ev) {
      for (const cb of [...bgCbs]) cb(ev);
    },
    dispose() {
      actionCbs.clear();
      bgCbs.clear();
    },
  };
}

const modUrl = `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`;
const {
  initAudioEngine,
  resetAudioEngineForTest,
  headroomDb,
  openNativeRoutePicker,
  EQ_BANDS,
  usePlayer,
  useSettings,
} = await import(modUrl);
const { normalizeIosStreamUrl } = await import(modUrl);

const mkTrack = (id, duration = 10) => ({
  id,
  title: `Track ${id}`,
  artist: "Test Artist",
  album: "Test Album",
  duration,
  thumb: "",
});

function resetAll(settingsPatch = {}) {
  resetAudioEngineForTest();
  timers.clear();
  virtualNow = 1000;
  streamCalls = [];
  lufsByTrack = {};
  installBridge();
  useSettings.setState({
    crossfadeSeconds: 2,
    smartFade: false,
    skipSilence: false,
    playbackSpeed: 1,
    loudnessLevel: "normal",
    eqEnabled: false,
    eqGains: Array(10).fill(0),
    eqAutoHeadroom: true,
    audioSinkId: "",
    ...settingsPatch,
  });
  usePlayer.setState({
    queue: [],
    index: 0,
    playing: false,
    position: 0,
    duration: 0,
    volume: 1,
    muted: false,
    repeat: "off",
    shuffle: false,
    error: null,
    buffering: false,
    blendInto: null,
  });
}

test.after(() => {
  resetAudioEngineForTest();
  Object.defineProperty(performance, "now", { configurable: true, value: origNow });
});

test("crossfade uses equal-power curve and promotes standby deck without double-play", async () => {
  resetAll({ crossfadeSeconds: 2, loudnessLevel: "off" });
  const driver = createMockDriver();
  initAudioEngine(driver);

  const a = mkTrack("aaaaaaaaaaa", 10);
  const b = mkTrack("bbbbbbbbbbb", 10);
  usePlayer.getState().playQueue([a, b], 0);
  await flushMicrotasks(12);
  assert.equal(driver.decks[0].log.plays, 1);

  // Move near fade arming point (remaining = 3.5s < 2s fade + 4s lead)
  driver.decks[0].currentTime = 6.5;
  driver.decks[0].emit("timeupdate");
  await advanceClock(200);
  assert.equal(driver.decks[1].src, "http://127.0.0.1:45678/?id=bbbbbbbbbbb");

  // Advance to fade start (8.0s) and midway (9.0s)
  driver.decks[0].currentTime = 8.0;
  await advanceClock(1600);
  assert.equal(driver.decks[1].log.plays, 1, "standby deck should start exactly once");

  // Advance past halfway (p >= 0.5)
  driver.decks[0].currentTime = 9.0;
  await advanceClock(950);
  const midMain = driver.decks[0].volume;
  const midStand = driver.decks[1].volume;
  const powerSum = midMain * midMain + midStand * midStand;
  assert.ok(Math.abs(powerSum - 1) < 0.08, `expected equal-power sum ≈ 1, got ${powerSum.toFixed(3)}`);
  assert.equal(usePlayer.getState().blendInto?.id, b.id, "UI should cross over to B midway");

  // Complete fade
  await advanceClock(1500);
  assert.equal(usePlayer.getState().queue[usePlayer.getState().index]?.id, b.id);
  assert.equal(driver.decks[1].log.plays, 1, "promoted deck must NOT be restarted");
  assert.equal(driver.decks[0].log.clears >= 1, true, "outgoing deck should be cleared");
});

test("pause mid-fade freezes blend timeline and resume shifts forward without jumping", async () => {
  resetAll({ crossfadeSeconds: 2, loudnessLevel: "off" });
  const driver = createMockDriver();
  initAudioEngine(driver);

  const a = mkTrack("aaaaaaaaaaa", 10);
  const b = mkTrack("bbbbbbbbbbb", 10);
  usePlayer.getState().playQueue([a, b], 0);
  await flushMicrotasks(12);

  driver.decks[0].currentTime = 8.0;
  driver.decks[0].emit("timeupdate");
  await advanceClock(700);
  const playsBeforePause = driver.decks[1].log.plays;
  assert.equal(playsBeforePause, 1);

  // Pause mid-fade
  usePlayer.getState().setPlaying(false);
  await flushMicrotasks(6);
  const pausedMainVol = driver.decks[0].volume;
  const pausedStandVol = driver.decks[1].volume;

  // Time passes while paused — volumes and active track MUST remain frozen
  await advanceClock(3000);
  assert.equal(usePlayer.getState().queue[usePlayer.getState().index]?.id, a.id, "must not promote while paused");
  assert.ok(Math.abs(driver.decks[0].volume - pausedMainVol) < 0.02);
  assert.ok(Math.abs(driver.decks[1].volume - pausedStandVol) < 0.02);

  // Resume mid-fade — continues smoothly and finishes
  usePlayer.getState().setPlaying(true);
  await advanceClock(2000);
  assert.equal(usePlayer.getState().queue[usePlayer.getState().index]?.id, b.id, "should complete after resume");
});

test("LUFS loudness normalization attenuates loud tracks and caps quiet tracks at 1.0", async () => {
  resetAll({ crossfadeSeconds: 0, loudnessLevel: "normal" });
  lufsByTrack = { loud1111111: -6, quiet222222: -22 };
  const driver = createMockDriver();
  initAudioEngine(driver);

  usePlayer.getState().playQueue([mkTrack("loud1111111", 60)], 0);
  await advanceClock(200);
  const expectedLoud = Math.pow(10, (-14 - -6) / 20); // ~0.398
  assert.ok(
    Math.abs(driver.decks[0].volume - expectedLoud) < 0.03,
    `expected loud gain ~${expectedLoud.toFixed(3)}, got ${driver.decks[0].volume.toFixed(3)}`
  );

  usePlayer.getState().playQueue([mkTrack("quiet222222", 60)], 0);
  await advanceClock(200);
  assert.ok(
    Math.abs(driver.decks[0].volume - 1.0) < 0.01,
    `quiet track must be attenuation-only (capped at 1.0), got ${driver.decks[0].volume.toFixed(3)}`
  );

  // Turning leveling off restores 1.0 even on loud track
  usePlayer.getState().playQueue([mkTrack("loud1111111", 60)], 0);
  await advanceClock(200);
  useSettings.getState().setLoudnessLevel("off");
  await flushMicrotasks(4);
  assert.ok(Math.abs(driver.decks[0].volume - 1.0) < 0.01);
});

test("10-band EQ forwards gains and auto-headroom calculation to driver", async () => {
  resetAll({ loudnessLevel: "off", eqEnabled: false, eqAutoHeadroom: true });
  const driver = createMockDriver();
  initAudioEngine(driver);

  const gains = [6, 4, 2, 0, -1, 0, 2, 4, 5, 3];
  useSettings.setState({ eqEnabled: true, eqGains: gains, eqAutoHeadroom: true });
  await flushMicrotasks(4);

  const lastEq = driver.eqCalls.at(-1);
  assert.ok(lastEq);
  assert.equal(lastEq.enabled, true);
  assert.equal(lastEq.gains.length, EQ_BANDS.length);
  assert.deepEqual(lastEq.gains, gains);
  assert.ok(Math.abs(lastEq.headroomDb - headroomDb(6, 1)) < 0.01);

  const lastHr = driver.headroomCalls.at(-1);
  assert.ok(lastHr);
  assert.ok(Math.abs(lastHr.db - 6) < 0.01);

  // Disabling EQ resets headroom to 0 and clears gains
  useSettings.setState({ eqEnabled: false });
  await flushMicrotasks(4);
  assert.equal(driver.eqCalls.at(-1).enabled, false);
  assert.equal(driver.headroomCalls.at(-1).db, 0);
});

test("error recovery retries with forceRotate, ignores AbortError, pauses on NotAllowedError, and stops after MAX_SKIPS", async () => {
  // 1) Retry with forceRotate preserving seek position
  resetAll({ crossfadeSeconds: 0 });
  const driver1 = createMockDriver();
  initAudioEngine(driver1);
  const t1 = mkTrack("retry111111", 120);
  usePlayer.getState().playQueue([t1], 0);
  await flushMicrotasks(12);
  driver1.decks[0].currentTime = 42;
  const retriesBefore = streamCalls.filter((c) => c.id === t1.id && c.forceRotate).length;
  driver1.decks[0].emit("error");
  await flushMicrotasks(12);
  const retriesAfter = streamCalls.filter((c) => c.id === t1.id && c.forceRotate).length;
  assert.equal(retriesAfter - retriesBefore, 1, "retry must fire exactly once with forceRotate=true");
  assert.ok(Math.abs(driver1.decks[0].currentTime - 42) < 0.5, "retry must resume at previous position");

  // 2) AbortError ignored
  resetAll({ crossfadeSeconds: 0 });
  const driver2 = createMockDriver();
  initAudioEngine(driver2);
  driver2.decks[0].playImpl = async () => {
    const err = new Error("aborted");
    err.name = "AbortError";
    throw err;
  };
  usePlayer.getState().playQueue([mkTrack("abort111111", 60)], 0);
  await flushMicrotasks(12);
  assert.equal(streamCalls.filter((c) => c.forceRotate).length, 0, "AbortError must never trigger retry");

  // 3) NotAllowedError pauses cleanly
  resetAll({ crossfadeSeconds: 0 });
  const driver3 = createMockDriver();
  initAudioEngine(driver3);
  driver3.decks[0].playImpl = async () => {
    const err = new Error("blocked");
    err.name = "NotAllowedError";
    throw err;
  };
  usePlayer.getState().playQueue([mkTrack("blocked1111", 60), mkTrack("next2222222", 60)], 0);
  await flushMicrotasks(12);
  assert.equal(usePlayer.getState().playing, false);
  assert.equal(usePlayer.getState().index, 0);

  // 4) Cascade stops after MAX_SKIPS (5)
  resetAll({ crossfadeSeconds: 0 });
  const driver4 = createMockDriver();
  initAudioEngine(driver4);
  driver4.decks[0].playImpl = async () => {
    throw new Error("boom");
  };
  const queue = Array.from({ length: 8 }, (_, i) => mkTrack(`fail000000${i}`, 60));
  usePlayer.getState().playQueue(queue, 0);
  await flushMicrotasks(80);
  assert.equal(usePlayer.getState().playing, false, "cascade must stop playing after MAX_SKIPS");
  assert.equal(usePlayer.getState().error, "Playback failed");
});

test("background pre-arming, remote commands, route-unplug, background-advanced, and route picker", async () => {
  resetAll({ crossfadeSeconds: 0 });
  const driver = createMockDriver();
  initAudioEngine(driver);

  const q = [mkTrack("trk00000001", 100), mkTrack("trk00000002", 110), mkTrack("trk00000003", 120)];
  usePlayer.getState().playQueue(q, 0);
  await advanceClock(100);

  // Queue window synced and next track pre-armed
  assert.ok(driver.queueWindowCalls.length >= 1, "should sync queue window");
  assert.equal(driver.queueWindowCalls.at(-1).items.length, 3);
  const armed = driver.preArmCalls.at(-1);
  assert.ok(armed, "should pre-arm next track");
  assert.equal(armed.trackId, "trk00000002");
  assert.equal(armed.deck, 1);

  // Native route-unplug pauses immediately
  driver.emitAction({ action: "route-unplug" });
  await flushMicrotasks(4);
  assert.equal(usePlayer.getState().playing, false);

  // Native remote commands drive store state
  driver.emitAction({ action: "play" });
  await flushMicrotasks(4);
  assert.equal(usePlayer.getState().playing, true);
  driver.emitAction({ action: "seek", seekTime: 33 });
  await flushMicrotasks(4);
  assert.equal(usePlayer.getState().position, 33);

  // Autonomous locked-screen advance reconciles store WITHOUT reloading the already-playing deck
  const loadsBefore = driver.decks[1].log.loads.length;
  driver.emitBackgroundAdvanced({ trackId: "trk00000002", index: 1, deck: 1 });
  await flushMicrotasks(8);
  assert.equal(usePlayer.getState().index, 1);
  assert.equal(usePlayer.getState().queue[1].id, "trk00000002");
  assert.equal(driver.decks[1].log.loads.length, loadsBefore, "must NOT reload the deck Swift already promoted");

  // Open AirPlay / route picker delegates to driver
  await openNativeRoutePicker();
  assert.equal(driver.routePickerCalls, 1);

  // Local OGG/Opus/WebM proxy URLs get &pcm=1 for Rust symphonia streaming
  assert.equal(
    normalizeIosStreamUrl("http://127.0.0.1:4567/?lid=local:song.opus"),
    "http://127.0.0.1:4567/?lid=local:song.opus&pcm=1"
  );
  assert.equal(
    normalizeIosStreamUrl("http://127.0.0.1:4567/?lid=local:song.ogg"),
    "http://127.0.0.1:4567/?lid=local:song.ogg&pcm=1"
  );
  assert.equal(
    normalizeIosStreamUrl("http://127.0.0.1:4567/?lid=local:song.m4a"),
    "http://127.0.0.1:4567/?lid=local:song.m4a"
  );
  assert.equal(
    normalizeIosStreamUrl("http://127.0.0.1:4567/?id=dQw4w9WgXcQ"),
    "http://127.0.0.1:4567/?id=dQw4w9WgXcQ"
  );
});

test("audio-duration sanitizes inflated fMP4 duration, clamps position, and warns once on mismatch", async () => {
  const {
    appendDurationHint,
    clampPlaybackPosition,
    readDurationHint,
    sanitizePlaybackDuration,
  } = await import("../.test-build/audio-duration.mjs");

  // 2x inflated YouTube fMP4 duration clamps back to authoritative track duration
  const inflated = sanitizePlaybackDuration(400, 200);
  assert.equal(inflated.duration, 200);
  assert.equal(inflated.inflated, true);
  assert.equal(inflated.mismatchSec, 200);

  // Small natural drift stays on stream duration
  const slight = sanitizePlaybackDuration(202.4, 200);
  assert.equal(slight.duration, 202.4);
  assert.equal(slight.inflated, false);

  // Non-finite / zero handling
  assert.equal(sanitizePlaybackDuration(NaN, 180).duration, 180);
  assert.equal(sanitizePlaybackDuration(Infinity, 180).duration, 180);
  assert.equal(sanitizePlaybackDuration(185, 0).duration, 185);
  assert.equal(sanitizePlaybackDuration(0, 0).duration, 0);

  // Position clamp
  assert.equal(clampPlaybackPosition(-4, 200), 0);
  assert.equal(clampPlaybackPosition(240, 200), 200);
  assert.equal(clampPlaybackPosition(NaN, 200), 0);
  assert.equal(clampPlaybackPosition(42, 0), 42);

  // URL duration hint round-trip
  const hinted = appendDurationHint("http://127.0.0.1:4567/?id=dQw4w9WgXcQ", 212.34);
  assert.equal(hinted, "http://127.0.0.1:4567/?id=dQw4w9WgXcQ&dur=212.3");
  assert.equal(readDurationHint(hinted), 212.3);
  assert.equal(appendDurationHint(hinted, 999), hinted, "must not overwrite existing dur hint");

  // AudioEngine clamps inflated stream duration and emits numeric diagnostic warning once
  resetAll({ crossfadeSeconds: 0 });
  const driver = createMockDriver();
  initAudioEngine(driver);
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    usePlayer.getState().playQueue([mkTrack("dur00000001", 180)], 0);
    await flushMicrotasks(20);
    driver.decks[0].duration = 360; // simulated 2x YouTube fMP4 report
    driver.decks[0].currentTime = 210;
    driver.decks[0].emit("timeupdate");
    driver.decks[0].emit("timeupdate");
    await flushMicrotasks(8);

    assert.equal(usePlayer.getState().duration, 180, "inflated 2x duration must clamp to metadata duration");
    assert.equal(usePlayer.getState().position, 180, "position past clamped duration must clamp to 180");
    const durWarns = warnings.filter((w) => w.includes("[audio-duration] mismatch"));
    assert.equal(durWarns.length, 1, "mismatch diagnostic warning must log once per track");
    assert.match(durWarns[0], /metaDuration=180/);
    assert.match(durWarns[0], /playerDuration=360/);
    assert.match(durWarns[0], /effectiveDuration=180/);
  } finally {
    console.warn = origWarn;
  }
});

test("IosPlaybackClock interpolates smoothly between native ticks, clamps, pauses, and changes rate without jumps", async () => {
  const { createIosPlaybackClock } = await import("../.test-build/audio-duration.mjs");
  const clock = createIosPlaybackClock();

  clock.reset(120, 1000);
  assert.equal(clock.positionAt(1200), 0, "must stay at 0 while paused");

  clock.setPlaying(true, 1000);
  assert.equal(clock.positionAt(1100), 0.1, "interpolates 100ms at 1x");
  assert.ok(Math.abs(clock.positionAt(1250) - 0.25) < 1e-9, "interpolates 250ms at 1x");

  // Rate change preserves position at the exact moment of change
  clock.setRate(1.5, 1200);
  assert.ok(Math.abs(clock.positionAt(1200) - 0.2) < 1e-9, "no jump at setRate moment");
  assert.ok(Math.abs(clock.positionAt(1300) - 0.35) < 1e-9, "advances at 1.5x after setRate");

  // Sync re-anchors to authoritative native tick
  clock.sync(10, 120, 2000);
  assert.equal(clock.positionAt(2000), 10);
  assert.ok(Math.abs(clock.positionAt(2100) - 10.15) < 1e-9);

  // Pause freezes immediately at interpolated position
  clock.setPlaying(false, 2200);
  const frozen = clock.positionAt(2200);
  assert.ok(Math.abs(frozen - 10.3) < 1e-9);
  assert.equal(clock.positionAt(5000), frozen, "must remain frozen while paused/waiting/stalled/ended");

  // Seek updates position immediately and re-anchors
  clock.seek(119.5, 6000);
  assert.equal(clock.positionAt(6000), 119.5);
  clock.setRate(1, 6000);
  clock.setPlaying(true, 6000);
  assert.equal(clock.positionAt(7500), 120, "must clamp to duration");

  // Reset clears playing state and position
  clock.reset(180, 8000);
  assert.equal(clock.positionAt(9000), 0);
});

test("the native driver sends a play only once the load before it has been answered", async () => {
  const { createIosAudioDeckDriver } = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
  );
  const calls = [];
  const before = globalThis.window.__TAURI_INTERNALS__;
  globalThis.window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    invoke: async (cmd) => {
      if (!cmd.startsWith("plugin:bytune-audio|")) return 1;
      const name = cmd.split("|")[1];
      calls.push(`${name} sent`);
      // A slow load, as when the requests cross on their way to the plugin.
      if (name === "load_deck") for (let i = 0; i < 20; i += 1) await null;
      calls.push(`${name} done`);
    },
  };
  try {
    const [deck] = createIosAudioDeckDriver().decks;
    deck.src = "http://127.0.0.1:1/?id=a";
    await deck.play();
    assert.ok(calls.includes("load_deck done"));
    assert.ok(calls.indexOf("load_deck done") < calls.indexOf("play_deck sent"), calls.join(", "));
  } finally {
    globalThis.window.__TAURI_INTERNALS__ = before;
  }
});
