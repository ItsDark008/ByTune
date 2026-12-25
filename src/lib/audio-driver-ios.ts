/**
 * iOS / iPadOS / Android `AudioDeckDriver` bridging `src/lib/audio.ts` to the native
 * Tauri v2 plugin `tauri-plugin-bytune-audio` (`AVAudioEngine`, `AudioFileStream`,
 * `AVAudioUnitEQ`, `MPNowPlayingInfoCenter`, `MPRemoteCommandCenter`, `AVRoutePickerView`).
 *
 * Also appends `&pcm=1` for local `.ogg` / `.opus` / `.webm` tracks routed through
 * the loopback proxy so Rust `symphonia` streams progressive PCM WAV directly to
 * `AVAudioEngine` (iOS `AudioToolbox` cannot natively decode Vorbis/Opus/WebM). On Android the
 * plugin is Kotlin over Media3, which plays those formats as they are.
 */
import { invoke as rawInvoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  clampPlaybackPosition,
  createIosPlaybackClock,
  readDurationHint,
  sanitizePlaybackDuration,
  type IosPlaybackClock,
} from "./audio-duration";
import type {
  AudioDeckDriver,
  AudioDeckEvent,
  AudioDeckHandle,
  BackgroundAdvancedEvent,
  EqConfig,
  NativeMediaAction,
  NowPlayingMetadata,
  PreArmPayload,
  QueueWindowItem,
} from "./audio-driver";

const PLUGIN_PREFIX = "plugin:bytune-audio|";
const PCM_FALLBACK_EXTS = /\.(ogg|oga|opus|webm)(\?|&|$)/i;

/** Commands reach the plugin side by side: sent one at a time, a play can't overtake the load before it. */
let lastCommand: Promise<unknown> = Promise.resolve();

function invokeAudio<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const result = lastCommand.then(() => rawInvoke<T>(`${PLUGIN_PREFIX}${cmd}`, args));
  lastCommand = result.catch(() => undefined);
  return result;
}

/**
 * Local loopback URLs (`/?lid=...`) for formats iOS AudioToolbox doesn't decode
 * natively receive `&pcm=1` so Rust `symphonia` streams progressive WAV PCM.
 */
export function normalizeIosStreamUrl(url: string, localExtHint?: string): string {
  if (!url) return "";
  if (url.includes("pcm=1") || window.__BYTUNE_RUNTIME__?.platform === "android") return url;
  const isLocalProxy = /[?&]lid=/.test(url);
  if (!isLocalProxy) return url;
  const needsPcm =
    (localExtHint && PCM_FALLBACK_EXTS.test(`.${localExtHint.replace(/^\./, "")}`)) ||
    PCM_FALLBACK_EXTS.test(url);
  if (!needsPcm) return url;
  return `${url}${url.includes("?") ? "&" : "?"}pcm=1`;
}

const nowPerf = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());

interface DeckMirrorState {
  src: string;
  volume: number;
  currentTime: number;
  duration: number;
  expectedDuration: number;
  playbackRate: number;
  ended: boolean;
  readyState: number;
  errorCode: number | null;
  playedAccSec: number;
  lastReportedTime: number;
  bufferedFrac: number;
  metaFired: boolean;
  canPlayFired: boolean;
  clock: IosPlaybackClock;
  listeners: Map<AudioDeckEvent, Set<() => void>>;
}

function createMirror(id: 0 | 1): { state: DeckMirrorState; emit: (ev: AudioDeckEvent) => void; handle: AudioDeckHandle } {
  const state: DeckMirrorState = {
    src: "",
    volume: 1,
    currentTime: 0,
    duration: 0,
    expectedDuration: 0,
    playbackRate: 1,
    ended: false,
    readyState: 0,
    errorCode: null,
    playedAccSec: 0,
    lastReportedTime: 0,
    bufferedFrac: -1,
    metaFired: false,
    canPlayFired: false,
    clock: createIosPlaybackClock(),
    listeners: new Map(),
  };

  const emit = (ev: AudioDeckEvent): void => {
    const set = state.listeners.get(ev);
    if (!set || set.size === 0) return;
    for (const cb of [...set]) cb();
  };

  const handle: AudioDeckHandle = {
    id,
    get src(): string {
      return state.src;
    },
    set src(rawUrl: string) {
      const url = normalizeIosStreamUrl(rawUrl);
      state.src = url;
      state.ended = false;
      state.errorCode = null;
      state.currentTime = 0;
      state.expectedDuration = readDurationHint(url);
      state.duration = state.expectedDuration;
      state.clock.reset(state.duration, nowPerf());
      state.playedAccSec = 0;
      state.lastReportedTime = 0;
      state.bufferedFrac = -1;
      state.readyState = 0;
      state.metaFired = false;
      state.canPlayFired = false;
      if (!url) {
        void invokeAudio("clear_deck", { deck: id }).catch(() => undefined);
      } else {
        void invokeAudio("load_deck", { deck: id, url }).catch((err) => {
          state.errorCode = 2;
          console.warn(`[audio-driver-ios] load_deck(${id}) failed:`, err);
          emit("error");
        });
      }
    },
    get volume(): number {
      return state.volume;
    },
    set volume(v: number) {
      const clamped = Math.min(1, Math.max(0, Number.isFinite(v) ? v : 1));
      if (Math.abs(clamped - state.volume) < 0.0005) return;
      state.volume = clamped;
      void invokeAudio("set_deck_volume", { deck: id, volume: clamped }).catch(() => undefined);
    },
    get currentTime(): number {
      return state.clock.positionAt(nowPerf());
    },
    set currentTime(t: number) {
      const pos = Math.max(0, Number.isFinite(t) ? t : 0);
      state.currentTime = pos;
      state.lastReportedTime = pos;
      state.ended = false;
      state.clock.seek(pos, nowPerf());
      void invokeAudio("seek_deck", { deck: id, position: pos }).catch(() => undefined);
    },
    get duration(): number {
      return state.duration;
    },
    get playbackRate(): number {
      return state.playbackRate;
    },
    set playbackRate(rate: number) {
      const clamped = Math.min(2, Math.max(0.5, Number.isFinite(rate) ? rate : 1));
      if (Math.abs(clamped - state.playbackRate) < 0.001) return;
      state.playbackRate = clamped;
      state.clock.setRate(clamped, nowPerf());
      void invokeAudio("set_deck_rate", { deck: id, rate: clamped }).catch(() => undefined);
    },
    get ended(): boolean {
      return state.ended;
    },
    get readyState(): number {
      return state.readyState;
    },
    get errorCode(): number | null {
      return state.errorCode;
    },
    playedSeconds(): number {
      return state.playedAccSec;
    },
    bufferedFraction(): number {
      return state.bufferedFrac;
    },
    async play(): Promise<void> {
      state.ended = false;
      await invokeAudio("play_deck", { deck: id });
    },
    pause(): void {
      state.clock.setPlaying(false, nowPerf());
      state.currentTime = state.clock.positionAt(nowPerf());
      void invokeAudio("pause_deck", { deck: id }).catch(() => undefined);
    },
    clearSource(): void {
      state.src = "";
      state.ended = false;
      state.errorCode = null;
      state.currentTime = 0;
      state.expectedDuration = 0;
      state.duration = 0;
      state.clock.reset(0, nowPerf());
      state.readyState = 0;
      state.playedAccSec = 0;
      state.lastReportedTime = 0;
      state.bufferedFrac = -1;
      state.metaFired = false;
      state.canPlayFired = false;
      void invokeAudio("clear_deck", { deck: id }).catch(() => undefined);
    },
    on(event: AudioDeckEvent, cb: () => void): () => void {
      let set = state.listeners.get(event);
      if (!set) {
        set = new Set();
        state.listeners.set(event, set);
      }
      set.add(cb);
      return () => {
        set?.delete(cb);
      };
    },
    once(event: AudioDeckEvent, cb: () => void): () => void {
      const off = handle.on(event, () => {
        off();
        cb();
      });
      return off;
    },
  };

  return { state, emit, handle };
}

export function createIosAudioDeckDriver(): AudioDeckDriver {
  const m0 = createMirror(0);
  const m1 = createMirror(1);
  const mirrors: [typeof m0, typeof m1] = [m0, m1];

  const actionListeners = new Set<(a: NativeMediaAction) => void>();
  const bgAdvanceListeners = new Set<(ev: BackgroundAdvancedEvent) => void>();
  const unlisteners: UnlistenFn[] = [];
  let disposed = false;

  const trackUnlisten = (p: Promise<UnlistenFn>): void => {
    void p
      .then((fn) => {
        if (disposed) fn();
        else unlisteners.push(fn);
      })
      .catch(() => undefined);
  };

  const getMirror = (deck: number): typeof m0 => (deck === 1 ? mirrors[1] : mirrors[0]);

  trackUnlisten(
    listen<{ deck: number; currentTime: number; duration: number; bufferedFraction?: number }>(
      "bytune-audio://timeupdate",
      ({ payload }) => {
        if (!payload) return;
        const m = getMirror(payload.deck);
        const rawDur = Number.isFinite(payload.duration) && payload.duration > 0 ? payload.duration : 0;
        const sanitized = sanitizePlaybackDuration(
          rawDur > 0 ? rawDur : m.state.duration,
          m.state.expectedDuration
        );
        const dur = sanitized.duration > 0 ? sanitized.duration : m.state.duration;
        const rawCt = Number.isFinite(payload.currentTime) ? Math.max(0, payload.currentTime) : m.state.currentTime;
        const ct = clampPlaybackPosition(rawCt, dur);
        const delta = ct - m.state.lastReportedTime;
        if (delta > 0 && delta < 2.5) {
          m.state.playedAccSec += delta;
        }
        m.state.lastReportedTime = ct;
        m.state.currentTime = ct;
        const durChanged = dur !== m.state.duration && dur > 0;
        m.state.duration = dur;
        m.state.clock.sync(ct, dur, nowPerf());
        if (typeof payload.bufferedFraction === "number" && Number.isFinite(payload.bufferedFraction)) {
          m.state.bufferedFrac = Math.min(1, Math.max(0, payload.bufferedFraction));
          m.emit("progress");
        }
        if (durChanged) {
          if (m.state.readyState < 1) m.state.readyState = 1;
          m.emit("durationchange");
          if (!m.state.metaFired) {
            m.state.metaFired = true;
            m.emit("loadedmetadata");
          }
        }
        if (!m.state.canPlayFired && m.state.readyState >= 3) {
          m.state.canPlayFired = true;
          m.emit("canplay");
        }
        m.emit("timeupdate");
      }
    )
  );

  trackUnlisten(
    listen<{ deck: number; state: "playing" | "waiting" | "stalled" | "paused" | "ended" | "ready" }>(
      "bytune-audio://state",
      ({ payload }) => {
        if (!payload) return;
        const m = getMirror(payload.deck);
        switch (payload.state) {
          case "ready":
            m.state.readyState = 4;
            if (!m.state.canPlayFired) {
              m.state.canPlayFired = true;
              m.emit("canplay");
            }
            break;
          case "playing":
            m.state.readyState = 4;
            m.state.ended = false;
            m.state.clock.setPlaying(true, nowPerf());
            m.emit("playing");
            break;
          case "waiting":
            m.state.clock.setPlaying(false, nowPerf());
            m.state.currentTime = m.state.clock.positionAt(nowPerf());
            m.emit("waiting");
            break;
          case "stalled":
            m.state.clock.setPlaying(false, nowPerf());
            m.state.currentTime = m.state.clock.positionAt(nowPerf());
            m.emit("stalled");
            break;
          case "paused":
            m.state.clock.setPlaying(false, nowPerf());
            m.state.currentTime = m.state.clock.positionAt(nowPerf());
            m.emit("pause");
            break;
          case "ended":
            m.state.ended = true;
            m.state.clock.setPlaying(false, nowPerf());
            m.state.currentTime = m.state.clock.positionAt(nowPerf());
            m.emit("ended");
            break;
        }
      }
    )
  );

  trackUnlisten(
    listen<{ deck: number; code?: number; message?: string }>("bytune-audio://error", ({ payload }) => {
      if (!payload) return;
      console.warn(
        `[audio-driver-ios] deck ${payload.deck} error (code=${payload.code ?? 2}): ${payload.message ?? "unknown"}`
      );
      const m = getMirror(payload.deck);
      m.state.clock.setPlaying(false, nowPerf());
      m.state.currentTime = m.state.clock.positionAt(nowPerf());
      m.state.errorCode = typeof payload.code === "number" ? payload.code : 2;
      m.emit("error");
    })
  );

  trackUnlisten(
    listen<{ action: NativeMediaAction["action"]; seekTime?: number }>(
      "bytune-audio://remote-command",
      ({ payload }) => {
        if (!payload?.action) return;
        const ev: NativeMediaAction = { action: payload.action, seekTime: payload.seekTime };
        for (const cb of [...actionListeners]) cb(ev);
      }
    )
  );

  trackUnlisten(
    listen("bytune-audio://route-unplug", () => {
      const ev: NativeMediaAction = { action: "route-unplug" };
      for (const cb of [...actionListeners]) cb(ev);
    })
  );

  trackUnlisten(
    listen<{ phase: "began" | "ended"; shouldResume?: boolean }>("bytune-audio://interruption", ({ payload }) => {
      if (!payload) return;
      const ev: NativeMediaAction =
        payload.phase === "began"
          ? { action: "interruption-began" }
          : { action: "interruption-ended", shouldResume: payload.shouldResume === true };
      for (const cb of [...actionListeners]) cb(ev);
    })
  );

  trackUnlisten(
    listen<BackgroundAdvancedEvent>("bytune-audio://background-advanced", ({ payload }) => {
      if (!payload?.trackId) return;
      for (const cb of [...bgAdvanceListeners]) cb(payload);
    })
  );

  let lastHeadroomDb = 0;

  return {
    kind: "ios",
    decks: [m0.handle, m1.handle],

    applyEq(cfg: EqConfig): void {
      lastHeadroomDb = cfg.autoHeadroom ? cfg.headroomDb : 0;
      void invokeAudio("set_eq", {
        enabled: cfg.enabled,
        gains: cfg.gains,
        headroomDb: cfg.headroomDb,
        autoHeadroom: cfg.autoHeadroom,
      }).catch(() => undefined);
    },

    applyHeadroom(headroomDbValue: number): void {
      if (Math.abs(headroomDbValue - lastHeadroomDb) < 0.05) return;
      lastHeadroomDb = headroomDbValue;
      void invokeAudio("set_headroom", { headroomDb: headroomDbValue }).catch(() => undefined);
    },

    async applySink(): Promise<void> {
      // Output routing on iOS is managed natively by AVAudioSession / AVRoutePickerView.
    },

    resumeContext(): void {
      // AVAudioEngine stays active under AVAudioSession(.playback).
    },

    updateNowPlaying(meta: NowPlayingMetadata | null): void {
      void invokeAudio("set_now_playing", { meta }).catch(() => undefined);
    },

    preArmNext(payload: PreArmPayload | null): void {
      const normalized = payload
        ? { ...payload, url: normalizeIosStreamUrl(payload.url) }
        : null;
      void invokeAudio("pre_arm_next", { next: normalized }).catch(() => undefined);
    },

    syncQueueWindow(items: QueueWindowItem[], currentIndex: number): void {
      const normalized = items.map((it) => ({
        ...it,
        url: normalizeIosStreamUrl(it.url),
      }));
      void invokeAudio("set_queue_window", { items: normalized, currentIndex }).catch(() => undefined);
      void rawInvoke("mobile_queue_sync", {
        tracks: items.map((it) => ({
          id: it.id,
          title: it.title,
          artist: it.artist,
          duration: it.duration || 0,
        })),
        currentIndex,
      }).catch(() => undefined);
    },

    async openRoutePicker(): Promise<void> {
      await invokeAudio("open_route_picker");
    },

    onNativeAction(cb: (a: NativeMediaAction) => void): () => void {
      actionListeners.add(cb);
      return () => {
        actionListeners.delete(cb);
      };
    },

    onBackgroundAdvanced(cb: (ev: BackgroundAdvancedEvent) => void): () => void {
      bgAdvanceListeners.add(cb);
      return () => {
        bgAdvanceListeners.delete(cb);
      };
    },

    dispose(): void {
      disposed = true;
      for (const unlisten of unlisteners) unlisten();
      unlisteners.length = 0;
      actionListeners.clear();
      bgAdvanceListeners.clear();
      m0.handle.clearSource();
      m1.handle.clearSource();
    },
  };
}
