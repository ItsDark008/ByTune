/**
 * Audio engine — dual-deck playback state machine wired to the player store
 * through the platform-agnostic `AudioDeckDriver` abstraction.
 *
 * The store holds pure state; this module owns all playback side effects:
 * stream resolution (via the bridge), play/pause/seek application, error
 * recovery with client rotation, history logging, MediaSession integration
 * (Windows SMTC / iOS MPNowPlayingInfoCenter, headset double-press, and
 * pause-on-output-loss), background queue pre-arming, and transitions.
 *
 * Drivers:
 *   - `audio-driver-web.ts`: dual `HTMLAudioElement` + Web Audio 10-band EQ
 *     (Desktop Windows / PC Live Preview / existing fake-`Audio` tests).
 *   - `audio-driver-ios.ts`: native Swift `AVAudioEngine` Tauri v2 plugin
 *     (`plugin:bytune-audio|*`) on iOS / iPadOS.
 */
import { useLibrary } from "../stores/library";
import { upNext, usePlayer } from "../stores/player";
import { useSettings } from "../stores/settings";
import { useUI } from "../stores/ui";
import { isEarlyExit, useListening } from "../stores/listening";
import { useJournal } from "../stores/journal";
import type { Track } from "../types";
import { requireBridge } from "./bridge";
import { emitPlayEvent } from "./playEvents";
import { analyseTrack, peekAnalysis, type TrackAnalysis } from "./analysis";
import { upgradeArtwork } from "./artwork";
import { shortTitle } from "./format";
import { createMediaKeyTap } from "./media-key-tap";
import { useSleepTimer } from "./sleepTimer";
import { inRoom, stopHere, useRoom } from "../stores/room";
import { roomPosition } from "./roomSync";
import type {
  AudioDeckDriver,
  AudioDeckHandle,
  BackgroundAdvancedEvent,
  NativeMediaAction,
  QueueWindowItem,
} from "./audio-driver";
import { createWebAudioDeckDriver } from "./audio-driver-web";
import { createIosAudioDeckDriver } from "./audio-driver-ios";
import {
  clampPlaybackPosition,
  DURATION_MISMATCH_WARN_SEC,
  sanitizePlaybackDuration,
} from "./audio-duration";
import {
  deviceChoices,
  outputChangeAction,
  snapshotOutputs,
  type OutputDeviceChoice,
  type OutputSnapshot,
} from "./audio-output";

let driver: AudioDeckDriver | null = null;
/** which deck is the session player right now */
let mainIdx: 0 | 1 = 0;
let loadedId: string | null = null;
let pendingSeek = 0;
/** retries (with client rotation) for the current track */
let retryCount = 0;
/** Where the song was when it was last retried: one that plays on for 30 s may retry again. */
let retriedAt = -Infinity;
/** consecutive tracks that failed to play — stops auto-skipping eventually */
let consecutiveFailures = 0;
/** True only while handleFailure itself is calling state.next(false) to auto-skip. */
let autoSkipping = false;
/** Prevents both deck "error" and play() rejection from calling handleFailure twice for one load. */
let failedLoadSeq = -1;
/** the unlinked-local-folder explainer fires once per failing streak, not per skip */
let localMissingToasted = false;
let historyForId: string | null = null;
/** track id the engine itself is advancing to via crossfade or native background advance — suppresses reload */
let advancingToId: string | null = null;

/** Cleanup callbacks registered by `initAudioEngine` (cleared by `resetAudioEngineForTest`). */
let engineDisposers: Array<() => void> = [];
let mediaPositionTimer: number | null = null;

const MAX_SKIPS = 5;
const LOCAL_MISSING = "Local file is missing on disk";
const QUEUE_WINDOW_SIZE = 6; // current + next 5 tracks for locked-screen background playback

interface FadeState {
  /** ids, to detect the fade's own completion vs an interrupting change */
  fromId: string;
  toId: string;
  /** the incoming song, shown from the crossover on */
  to: Track;
  /** the screen has switched to the incoming song (half way, where it becomes the louder one) */
  crossed?: boolean;
  startTs: number;
  durMs: number;
  /** performance.now() when playback paused mid-fade; null while playing.
      The blend freezes with playback — see the pause branch and driveFade. */
  pausedAt: number | null;
}
let fade: FadeState | null = null;
let fadeTimer: number | null = null;
/** arming window: resolve/start the next track this long before the fade point */
const ARM_LEAD_MS = 4000;
let armed: { toId: string } | null = null;
/** A blend whose incoming song failed. It isn't retried while the same song
 *  plays: that song plays out and the normal end path loads the next one. */
let failedBlend: { fromId: string | null; toId: string } | null = null;
let transitionToken = 0;
/** True while a completion is promoting a deck — makes completion idempotent. */
let settling = false;

/** Derived phase, for callers that must not fight an in-flight transition. */
function transitioning(): boolean {
  return fade !== null || armed !== null;
}

function playbackSettings(): { smartFade: boolean; skipSilence: boolean; crossfadeSeconds: number; playbackSpeed: number } {
  return inRoom() ? { smartFade: false, skipSilence: false, crossfadeSeconds: 0, playbackSpeed: 1 } : useSettings.getState();
}

function silenceEdges(trackId: string | undefined): TrackAnalysis | null {
  return trackId && playbackSettings().skipSilence ? peekAnalysis(trackId) : null;
}

const needsMeasuring = new Set<string>();

function el(): AudioDeckHandle {
  return driver!.decks[mainIdx];
}

/** Live deck clock for consumers needing sub-`timeupdate` resolution (lyrics sweep). */
export function getPlaybackPosition(): number {
  return driver ? el().currentTime : 0;
}

function standbyEl(): AudioDeckHandle {
  return driver!.decks[mainIdx === 0 ? 1 : 0];
}

function isAbortError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { name?: string }).name === "AbortError";
}

function isNotAllowedError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { name?: string }).name === "NotAllowedError";
}

/** Opens the native iOS/iPadOS AirPlay & Bluetooth route picker when supported by the active driver. */
export async function openNativeRoutePicker(): Promise<void> {
  if (driver?.openRoutePicker) {
    await driver.openRoutePicker();
  }
}

/* ============================ loudness normalisation ============================ */

const LOUDNESS_TARGETS: Record<string, number> = { quiet: -19, normal: -14, loud: -11 };
const FALLBACK_LUFS = -9;

const loudnessLufs = new Map<string, number>();
const GAINS_MAX = 600;

function gainForLufs(lufs: number, target: number): number {
  return Math.min(1, Math.max(0.05, Math.pow(10, (target - lufs) / 20)));
}

function rememberLufs(trackId: string, lufs: number): void {
  loudnessLufs.delete(trackId);
  loudnessLufs.set(trackId, lufs);
  while (loudnessLufs.size > GAINS_MAX) {
    const first = loudnessLufs.keys().next().value;
    if (first === undefined) break;
    loudnessLufs.delete(first);
  }
}

function gainForTrack(trackId: string | null): number {
  const known = trackId ? loudnessLufs.get(trackId) : undefined;
  const target = LOUDNESS_TARGETS[useSettings.getState().loudnessLevel];
  if (target === undefined) return MASTER_TRIM;
  return gainForLufs(known ?? FALLBACK_LUFS, target) * MASTER_TRIM;
}

const LEVEL_GLIDE_MS = 2000;
const glides = new Map<string, { from: number; at: number }>();
let glideTimer: number | null = null;

function levelOf(trackId: string | null): number {
  const target = gainForTrack(trackId);
  const g = trackId ? glides.get(trackId) : undefined;
  if (!g) return target;
  const p = Math.min(1, (performance.now() - g.at) / LEVEL_GLIDE_MS);
  return g.from + ((target - g.from) * (1 - Math.cos(Math.PI * p))) / 2;
}

function tickGlides(): void {
  const now = performance.now();
  for (const [id, g] of glides) if (now - g.at >= LEVEL_GLIDE_MS) glides.delete(id);
  refreshVolumes();
  if (!glides.size && glideTimer != null) {
    window.clearInterval(glideTimer);
    glideTimer = null;
  }
}

function setLoudness(trackId: string, lufs: number): void {
  if (loudnessLufs.get(trackId) === lufs) {
    rememberLufs(trackId, lufs);
    return;
  }
  const st = usePlayer.getState();
  const current = st.queue[st.index]?.id === trackId;
  const blending = fade?.toId === trackId || fade?.fromId === trackId;
  const from = levelOf(trackId);
  rememberLufs(trackId, lufs);
  const heard = blending || (current && st.playing && loadedId === trackId && driver !== null && el().playedSeconds() > 0);
  if (heard && Math.abs(gainForTrack(trackId) - from) > 1e-4) {
    glides.set(trackId, { from, at: performance.now() });
    if (glideTimer == null) glideTimer = window.setInterval(tickGlides, 25);
  } else {
    glides.delete(trackId);
  }
  if (current || blending) refreshVolumes();
}

async function fetchLoudness(proxyUrl: string, track: Track): Promise<void> {
  const trackId = track.id;
  try {
    const res = await fetch(`${proxyUrl}&meta=1`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return;
    const data = (await res.json()) as { lufs?: unknown };
    const lufs = typeof data?.lufs === "number" && Number.isFinite(data.lufs) ? data.lufs : null;
    if (lufs === null) {
      needsMeasuring.add(trackId);
      analyse(track);
      return;
    }
    needsMeasuring.delete(trackId);
    setLoudness(trackId, lufs);
  } catch {
    /* metadata is best-effort */
  }
}

function resolveTrackSource(track: Track): Promise<string | null> {
  const local = !!track.localPath || track.id.startsWith("local:");
  return local
    ? requireBridge().localTrackUrl(track.id)
    : requireBridge().getStreamUrl(track.id, false, useSettings.getState().streamingQuality);
}

/**
 * Syncs the upcoming queue window (`current + next 5`) and pre-arms the
 * immediate next track on drivers that support autonomous locked-screen
 * playback (iOS `AVAudioEngine` / mock driver).
 */
let lastPreArmSig = "";
async function syncBackgroundPreArm(track: Track | null): Promise<void> {
  if (!driver || (!driver.preArmNext && !driver.syncQueueWindow)) return;
  const st = usePlayer.getState();
  if (!track || st.queue.length === 0 || useSleepTimer.getState().endOfSong) {
    lastPreArmSig = "";
    driver.preArmNext?.(null);
    return;
  }

  const nextTrack = upNext(st);
  const windowTracks: Track[] = [];
  for (let offset = 0; offset < QUEUE_WINDOW_SIZE; offset++) {
    const idx = st.index + offset;
    if (idx < 0 || idx >= st.queue.length) break;
    windowTracks.push(st.queue[idx]);
  }
  const sig = `${track.id}|${nextTrack?.id ?? ""}|${windowTracks.map((t) => t.id).join(",")}`;
  if (sig === lastPreArmSig) return;
  lastPreArmSig = sig;

  const activeDriver = driver;
  const items: QueueWindowItem[] = [];
  let nextUrl: string | null = null;
  for (const wt of windowTracks) {
    try {
      const url = await resolveTrackSource(wt);
      if (!url) continue;
      items.push({
        id: wt.id,
        title: wt.title,
        artist: wt.artist,
        album: wt.album || "ByTune",
        thumb: wt.thumb,
        duration: wt.duration || 0,
        url,
      });
      if (nextTrack && wt.id === nextTrack.id) nextUrl = url;
    } catch {
      /* best-effort pre-resolve */
    }
  }

  if (driver !== activeDriver || usePlayer.getState().queue[usePlayer.getState().index]?.id !== track.id) return;

  if (activeDriver.syncQueueWindow && items.length > 0) {
    activeDriver.syncQueueWindow(items, 0);
  }
  if (activeDriver.preArmNext) {
    if (nextTrack && nextUrl) {
      activeDriver.preArmNext({
        deck: mainIdx === 0 ? 1 : 0,
        url: nextUrl,
        trackId: nextTrack.id,
        title: nextTrack.title,
        artist: nextTrack.artist,
        album: nextTrack.album || "ByTune",
        thumb: nextTrack.thumb,
        duration: nextTrack.duration || 0,
        lufs: loudnessLufs.get(nextTrack.id) ?? null,
        seekSec: silenceEdges(nextTrack.id)?.head ?? 0,
      });
    } else {
      activeDriver.preArmNext(null);
    }
  }
}

function prefetchLoudness(track: Track | null): void {
  if (!track) return;
  analyse(track);
  if (track.localPath || track.id.startsWith("local:")) {
    levelLocal(track);
    return;
  }
  void (async () => {
    const url = await requireBridge().getStreamUrl(track.id, false, useSettings.getState().streamingQuality);
    if (url) await fetchLoudness(url, track);
  })().catch(() => undefined);
}

function levelLocal(track: Track): void {
  if (loudnessLufs.has(track.id)) return;
  void (async () => {
    const gainDb = await requireBridge().localGainDb(track.id);
    if (typeof gainDb === "number") {
      setLoudness(track.id, -18 - gainDb);
      return;
    }
    needsMeasuring.add(track.id);
    analyse(track);
  })().catch(() => undefined);
}

function analyse(track: Track): void {
  const s = playbackSettings();
  if (!s.smartFade && !s.skipSilence && !needsMeasuring.has(track.id)) return;
  const duration = track.duration || (loadedId === track.id && driver && Number.isFinite(el().duration) ? el().duration : 0);
  if (!duration) return;
  void analyseTrack({ ...track, duration })
    .then((a) => {
      if (needsMeasuring.has(track.id)) {
        needsMeasuring.delete(track.id);
        if (a?.lufs != null) setLoudness(track.id, a.lufs);
      }
      const edges = silenceEdges(track.id);
      const st = usePlayer.getState();
      if (!edges || st.queue[st.index]?.id !== track.id || loadedId !== track.id || !driver) return;
      const a0 = el();
      if (edges.head > 0.05 && a0.currentTime < Math.max(0.6, edges.head)) {
        try {
          a0.currentTime = edges.head;
        } catch {
          /* ignore */
        }
      }
      if (edges.tail > 0.05 && st.playing) armSilenceTail(edges.tail);
    })
    .catch(() => undefined);
}

const MASTER_TRIM = 1.0;

function userVolume(): number {
  const s = usePlayer.getState();
  return s.muted ? 0 : s.volume;
}

/* ------------------- play/pause volume ramp ------------------- */

const PP_RAMP_MS = 150;

let ppRamp: { dir: 0 | 1; from: number; startTs: number; timer: number } | null = null;

function stopPpRamp(): void {
  if (ppRamp) {
    window.clearInterval(ppRamp.timer);
    ppRamp = null;
  }
}

function ppRampGain(): number {
  if (!ppRamp) return 1;
  const p = Math.min(1, Math.max(0, (performance.now() - ppRamp.startTs) / PP_RAMP_MS));
  const eased = (1 - Math.cos(Math.PI * p)) / 2;
  return ppRamp.dir === 0 ? ppRamp.from * (1 - eased) : ppRamp.from + (1 - ppRamp.from) * eased;
}

function startPpRamp(dir: 0 | 1): void {
  const from = ppRamp ? ppRampGain() : dir === 1 ? 0 : 1;
  stopPpRamp();
  if (!driver) return;
  ppRamp = { dir, from, startTs: performance.now(), timer: 0 };
  ppRamp.timer = window.setInterval(() => {
    if (!ppRamp || !driver) {
      stopPpRamp();
      return;
    }
    if (fade) {
      stopPpRamp();
      return;
    }
    const d = ppRamp.dir;
    if ((d === 0 && ppRampGain() <= 0) || (d === 1 && ppRampGain() >= 1)) {
      stopPpRamp();
      if (d === 0 && !usePlayer.getState().playing) el().pause();
      refreshVolumes();
      return;
    }
    refreshVolumes();
  }, 25);
}

function refreshVolumes(): void {
  if (fade) {
    const clock = fade.pausedAt ?? performance.now();
    const p = Math.min(1, Math.max(0, (clock - fade.startTs) / fade.durMs));
    const theta = p * (Math.PI / 2);
    applyElementVolumes(Math.cos(theta), Math.sin(theta));
  } else {
    applyElementVolumes(ppRampGain(), 0);
  }
}

function applyElementVolumes(mainGain: number, standbyGain: number): void {
  if (!driver) return;
  const v = userVolume() * useSleepTimer.getState().level;
  const state = usePlayer.getState();
  const mainId = state.queue[state.index]?.id ?? null;
  const standbyId = fade?.toId ?? null;
  const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));
  const mainLevel = levelOf(mainId);
  driver.decks[mainIdx].volume = clamp01(v * mainGain * mainLevel);
  applyHeadroom(clamp01(mainLevel));
  driver.decks[mainIdx === 0 ? 1 : 0].volume = clamp01(v * standbyGain * levelOf(standbyId));
}

function applySpeed(): void {
  if (!driver) return;
  const rate = playbackSettings().playbackSpeed || 1;
  for (const d of driver.decks) {
    d.playbackRate = rate;
  }
}

function applySink(): void {
  if (!driver) return;
  void driver.applySink(useSettings.getState().audioSinkId || "");
}

/* ============================ equalizer ============================ */

/** Band centres (Hz) of the 10-band graphic EQ; settings.eqGains maps 1:1. */
export const EQ_BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

let eqPeakDb = 0;

const LIMIT_THRESHOLD_DB = -0.5;
const LIMIT_RATIO = 20;

export function compressorMakeupDb(thresholdDb: number, ratio: number): number {
  const fullRangeDb = thresholdDb + (0 - thresholdDb) / ratio;
  return -0.6 * fullRangeDb;
}

export function headroomDb(peakDb: number, level: number): number {
  if (!(level > 0) || !Number.isFinite(peakDb) || peakDb <= 0) return 0;
  return Math.max(0, peakDb + 20 * Math.log10(Math.min(1, level)));
}

function applyHeadroom(level: number): void {
  if (!driver) return;
  const db = useSettings.getState().eqAutoHeadroom ? headroomDb(eqPeakDb, level) : 0;
  driver.applyHeadroom(db, compressorMakeupDb(LIMIT_THRESHOLD_DB, LIMIT_RATIO));
}

function applyEq(): void {
  if (!driver) return;
  const { eqEnabled, eqGains, eqAutoHeadroom } = useSettings.getState();
  const gains = eqEnabled ? [...eqGains] : [];
  const state = usePlayer.getState();
  const mainLevel = Math.min(1, Math.max(0, levelOf(state.queue[state.index]?.id ?? null)));
  const fallbackPeak = gains.some((g) => g > 0) ? Math.max(0, ...gains) : 0;
  const makeupCancelDb = compressorMakeupDb(LIMIT_THRESHOLD_DB, LIMIT_RATIO);

  // First let the driver build/update its graph (web AudioContext measures exact biquad peak).
  const initialHeadroom = eqAutoHeadroom ? headroomDb(fallbackPeak, mainLevel) : 0;
  driver.applyEq({
    enabled: eqEnabled,
    gains,
    autoHeadroom: eqAutoHeadroom,
    headroomDb: initialHeadroom,
    makeupCancelDb,
  });

  eqPeakDb = driver.computeEqPeakDb ? driver.computeEqPeakDb(gains) : fallbackPeak;
  refreshVolumes();
}

let labelsUnlocked = false;

function needsLabelUnlock(devices: readonly MediaDeviceInfo[]): boolean {
  return devices.some((d) => d.kind === "audiooutput" && (!d.deviceId || !d.label));
}

export async function listOutputDevices(): Promise<OutputDeviceChoice[]> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices) return [];
  let devices = await navigator.mediaDevices.enumerateDevices();
  if (!labelsUnlocked && needsLabelUnlock(devices)) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      devices = await navigator.mediaDevices.enumerateDevices();
      labelsUnlocked = !needsLabelUnlock(devices);
    } catch {
      /* keep whatever labels we have; retry on the next open */
    }
  }
  return deviceChoices(devices);
}

function updateBuffered(): void {
  if (!driver) return;
  const frac = el().bufferedFraction();
  if (frac >= 0) {
    usePlayer.getState()._setBuffered(frac);
  }
}

function onTimeUpdate(): void {
  if (!driver) return;
  const a = el();
  const cur = usePlayer.getState().queue[usePlayer.getState().index];
  const expected = cur?.duration ?? 0;
  const sanitized = sanitizePlaybackDuration(a.duration, expected);
  const effectiveDuration = sanitized.duration;
  const clampedPos = clampPlaybackPosition(a.currentTime, effectiveDuration);
  if (
    cur &&
    a.duration > 0 &&
    expected > 0 &&
    sanitized.mismatchSec > DURATION_MISMATCH_WARN_SEC &&
    durationWarnedForId !== cur.id
  ) {
    durationWarnedForId = cur.id;
    console.warn(
      `[audio-duration] mismatch track=${cur.id} metaDuration=${expected} playerDuration=${Number(a.duration.toFixed(2))} effectiveDuration=${Number(effectiveDuration.toFixed(2))} rate=${a.playbackRate}`
    );
  }
  usePlayer.getState()._setTime(clampedPos, effectiveDuration);
  updateBuffered();
  if (cur) accumulate(cur.id, clampedPos);
  maybeArmTransition();
}

/* ============================ transitions ============================ */

function fadeMsForNext(): number {
  const s = playbackSettings();
  const fallback = s.smartFade ? 6 : 0;
  return Math.max(0, Math.round((s.crossfadeSeconds || fallback) * 1000));
}

export function planBlend(
  out: TrackAnalysis | null,
  outDuration: number,
  inc: TrackAnalysis | null,
  blendSec: number,
  edges: boolean,
  beats: boolean
): { outAt: number; inAt: number } {
  const inAt = edges ? (inc?.head ?? 0) : 0;
  let outAt = outDuration - (edges ? (out?.tail ?? 0) : 0) - blendSec;
  const outro = beats ? out?.outro : null;
  const intro = beats ? inc?.intro : null;
  if (outro && outro.bpm > 0) {
    const beat = 60 / outro.bpm;
    let lands = inAt;
    if (intro && intro.bpm > 0 && Math.abs(intro.bpm - outro.bpm) / outro.bpm <= 0.04) {
      const ib = 60 / intro.bpm;
      lands = intro.at + Math.max(0, Math.round((inAt + blendSec / 2 - intro.at) / ib)) * ib;
    }
    const slip = (((outAt + lands - inAt - outro.at) % beat) + beat) % beat;
    outAt -= slip;
  }
  return { outAt: Math.max(0, outAt), inAt };
}

const blendEdges = (): boolean => {
  const s = playbackSettings();
  return s.smartFade || s.skipSilence;
};

function maybeArmTransition(): void {
  if (fade || armed || !driver) return;
  if (useSleepTimer.getState().endOfSong) return;
  const fadeMs = fadeMsForNext();
  if (fadeMs < 500) return;
  const state = usePlayer.getState();
  const nextTrack = upNext(state);
  if (!nextTrack) return;
  const a = el();
  const duration = Number.isFinite(a.duration) ? a.duration : 0;
  if (!duration || !state.playing) return;
  const tail = blendEdges() ? (peekAnalysis(state.queue[state.index].id)?.tail ?? 0) : 0;
  const remainingMs = (duration - tail - a.currentTime) * 1000;
  if (remainingMs > fadeMs + ARM_LEAD_MS || remainingMs <= 250) return;

  if (nextTrack.id === state.queue[state.index].id) return;
  if (failedBlend?.fromId !== loadedId) failedBlend = null;
  if (failedBlend?.toId === nextTrack.id) return;
  armed = { toId: nextTrack.id };
  void beginFade(nextTrack, fadeMs);
}

async function beginFade(nextTrack: Track, fadeMs: number): Promise<void> {
  if (!driver) return;
  const stand = standbyEl();
  const token = ++transitionToken;
  const stale = (): boolean => token !== transitionToken || !driver;
  try {
    const local = !!nextTrack.localPath || nextTrack.id.startsWith("local:");
    const url = local
      ? await requireBridge().localTrackUrl(nextTrack.id)
      : await requireBridge().getStreamUrl(nextTrack.id, false, useSettings.getState().streamingQuality);
    if (!url) throw new Error("next track has no source");
    if (local) levelLocal(nextTrack);
    else void fetchLoudness(url, nextTrack);
    const cur = usePlayer.getState().queue[usePlayer.getState().index];
    if (stale() || !armed || armed.toId !== nextTrack.id || fade || cur?.id === nextTrack.id) {
      armed = null;
      return;
    }
    const edges = blendEdges();
    if (edges) {
      await Promise.race([
        analyseTrack(nextTrack).catch(() => null),
        new Promise<void>((r) => window.setTimeout(r, 2200)),
      ]);
    }
    if (stale() || !armed || armed.toId !== nextTrack.id || fade) {
      armed = null;
      return;
    }
    const outgoing = el();
    const plan = planBlend(
      peekAnalysis(usePlayer.getState().queue[usePlayer.getState().index]?.id ?? ""),
      Number.isFinite(outgoing.duration) ? outgoing.duration : 0,
      peekAnalysis(nextTrack.id),
      fadeMs / 1000,
      edges,
      playbackSettings().smartFade
    );
    stand.src = url;
    stand.currentTime = plan.inAt;
    applySpeed();
    const waitMs = ((plan.outAt - outgoing.currentTime) * 1000) / (outgoing.playbackRate || 1);
    if (waitMs > 30) await new Promise<void>((r) => window.setTimeout(r, waitMs));
    if (stale() || fade) return;
    const s2 = usePlayer.getState();
    if (upNext(s2)?.id !== nextTrack.id) {
      abortFade(false);
      return;
    }
    const main = el();
    if (!s2.playing) {
      armed = null;
      try {
        stand.pause();
      } catch {
        /* ignore */
      }
      return;
    }
    const late = main.currentTime - plan.outAt;
    if (late > 0.03) {
      try {
        stand.currentTime = plan.inAt + late;
      } catch {
        /* ignore */
      }
    }
    armed = null;
    fade = {
      fromId: s2.queue[s2.index].id,
      toId: nextTrack.id,
      to: nextTrack,
      startTs: performance.now(),
      durMs: fadeMs,
      pausedAt: null,
    };
    stand.play().catch((err: unknown) => {
      if (isAbortError(err) || fade?.toId !== nextTrack.id) return;
      failedBlend = { fromId: loadedId, toId: nextTrack.id };
      abortFade(false);
    });
    stopPpRamp();
    applyElementVolumes(1, 0);
    driveFade();
  } catch {
    armed = null;
  }
}

function driveFade(): void {
  if (fadeTimer != null) return;
  fadeTimer = window.setInterval(() => {
    if (!fade || !driver) {
      stopFadeTimer();
      return;
    }
    const state = usePlayer.getState();
    const cur = state.queue[state.index];
    if (!cur || cur.id !== fade.fromId) {
      abortFade(false);
      return;
    }
    if (standbyEl().ended) {
      completeTransition("incoming-ended");
      return;
    }
    const clock = fade.pausedAt ?? performance.now();
    const p = Math.min(1, Math.max(0, (clock - fade.startTs) / fade.durMs));
    const theta = p * (Math.PI / 2);
    applyElementVolumes(Math.cos(theta), Math.sin(theta));
    if (p >= 0.5 && !fade.crossed) {
      fade.crossed = true;
      usePlayer.setState({ blendInto: fade.to });
    }
    if (p >= 1) {
      if (!state.playing) return;
      completeTransition("blend-complete");
    }
  }, 25);
}

function stopFadeTimer(): void {
  if (fadeTimer != null) {
    window.clearInterval(fadeTimer);
    fadeTimer = null;
  }
}

function completeTransition(
  reason: "blend-complete" | "outgoing-ended" | "incoming-ended",
  knownIndex?: number
): void {
  if (settling || !driver) return;
  const f = fade;
  if (!f) return;
  settling = true;
  fade = null;
  armed = null;
  stopFadeTimer();
  try {
    const state = usePlayer.getState();
    const known = knownIndex !== undefined && state.queue[knownIndex]?.id === f.toId;
    const follows = !known && upNext(state)?.id === f.toId;
    const ni = known ? knownIndex : state.queue.findIndex((t) => t.id === f.toId);
    if (ni < 0) {
      standbyEl().clearSource();
      applyElementVolumes(1, 0);
      if (usePlayer.getState().blendInto) usePlayer.setState({ blendInto: null });
      if (reason === "outgoing-ended") usePlayer.getState().next(false);
      return;
    }
    const oldMain = el();
    mainIdx = mainIdx === 0 ? 1 : 0;
    loadedId = f.toId;
    historyForId = f.toId;
    oldMain.clearSource();
    const stand = el();
    const raw = stand.currentTime;
    const dur = Number.isFinite(stand.duration) ? stand.duration : Infinity;
    const pos = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), Number.isFinite(dur) ? dur : Math.max(raw, 0)) : 0;
    flushAccum("stop");
    accum = { id: f.toId, playedMs: 0, pendingMs: 0, lastPos: pos };
    emitPlayEvent("start", f.to, pos, 0, 0);
    useLibrary.getState().pushHistory(f.to);
    advancingToId = f.toId;
    if (follows) usePlayer.getState().finishBlend(f.toId, pos);
    else usePlayer.setState({ index: ni, position: pos, playing: true, error: null, blendInto: null });
    advancingToId = null;
    applyElementVolumes(1, 0);
    updateMediaSession(f.to);
    const nextState = usePlayer.getState();
    prefetchLoudness(upNext(nextState));
    void syncBackgroundPreArm(f.to);
    if (!f.to.duration) analyse(f.to);
    const edges = silenceEdges(f.toId);
    if (edges && edges.tail > 0.05) armSilenceTail(edges.tail);
  } finally {
    settling = false;
    transitionToken += 1;
  }
  if (reason === "incoming-ended") onTrackEnded();
}

function abortFade(keepRoles: boolean): void {
  const f = fade;
  const wasArmed = armed;
  fade = null;
  armed = null;
  stopFadeTimer();
  transitionToken += 1;
  if (usePlayer.getState().blendInto) usePlayer.setState({ blendInto: null });
  if ((!f && !wasArmed) || !driver) return;
  standbyEl().clearSource();
  if (!keepRoles) applyElementVolumes(1, 0);
}

/* ============================ skip silence ============================ */

let silenceTailTimer: number | null = null;

/* -------- listening telemetry (feeds stats, scrobblers, Discord) -------- */
const PROGRESS_EVERY_MS = 5000;
interface Accum {
  id: string;
  playedMs: number;
  pendingMs: number;
  lastPos: number;
}
let accum: Accum | null = null;

function accumulate(trackId: string, nowPos: number): void {
  const state = usePlayer.getState();
  if (!state.playing) return;
  const track = state.queue[state.index];
  if (!track || track.id !== trackId) return;
  if (!accum || accum.id !== trackId) accum = { id: trackId, playedMs: 0, pendingMs: 0, lastPos: nowPos };
  const delta = nowPos - accum.lastPos;
  if (delta > 0 && delta < 2.5) {
    accum.playedMs += delta * 1000;
    accum.pendingMs += delta * 1000;
  }
  accum.lastPos = nowPos;
  if (accum.pendingMs >= PROGRESS_EVERY_MS) {
    emitPlayEvent("progress", track, nowPos, accum.playedMs / 1000, Math.round(accum.pendingMs));
    accum.pendingMs = 0;
  }
}

function flushAccum(type: "stop" | "pause"): void {
  if (!accum) return;
  const track = usePlayer.getState().queue.find((t) => t.id === accum!.id) ?? null;
  if (track && accum.pendingMs >= 500) {
    emitPlayEvent(type, track, accum.lastPos, accum.playedMs / 1000, Math.round(accum.pendingMs));
    accum.pendingMs = 0;
  }
  if (type === "stop") {
    if (track && isEarlyExit(accum.playedMs / 1000, track.duration)) {
      useListening.getState().recordSkip(track);
    }
    if (track) useJournal.getState().record(track, accum.playedMs / 1000);
    accum = null;
  }
}

function armSilenceTail(tailSec: number): void {
  disarmSilenceTail();
  const check = (): void => {
    if (!usePlayer.getState().playing || !driver) return;
    if (transitioning()) return;
    const cur = el();
    if (!Number.isFinite(cur.duration)) return;
    if (cur.currentTime >= cur.duration - tailSec - 0.05) onTrackEnded();
  };
  silenceTailTimer = window.setInterval(check, 500);
  void check();
}

function disarmSilenceTail(): void {
  if (silenceTailTimer != null) {
    window.clearInterval(silenceTailTimer);
    silenceTailTimer = null;
  }
}

export function getHeadTrim(trackId: string): number {
  return silenceEdges(trackId)?.head ?? 0;
}

/* ============================ background advancement ============================ */

function handleBackgroundAdvanced(ev: BackgroundAdvancedEvent): void {
  if (!driver) return;
  const state = usePlayer.getState();
  const targetIndex =
    typeof ev.index === "number" && state.queue[ev.index]?.id === ev.trackId
      ? ev.index
      : state.queue.findIndex((t, idx) => idx >= state.index && t.id === ev.trackId);
  const resolvedIndex = targetIndex >= 0 ? targetIndex : state.queue.findIndex((t) => t.id === ev.trackId);
  if (resolvedIndex < 0) return;

  const track = state.queue[resolvedIndex];
  mainIdx = ev.deck === 1 ? 1 : 0;
  loadedId = track.id;
  historyForId = track.id;
  flushAccum("stop");
  const pos = Math.max(0, el().currentTime || 0);
  accum = { id: track.id, playedMs: 0, pendingMs: 0, lastPos: pos };
  emitPlayEvent("start", track, pos, 0, 0);
  useLibrary.getState().pushHistory(track);

  advancingToId = track.id;
  usePlayer.setState({
    index: resolvedIndex,
    position: pos,
    duration: track.duration || el().duration || 0,
    playing: true,
    error: null,
    blendInto: null,
  });
  advancingToId = null;
  applyElementVolumes(1, 0);
  updateMediaSession(track);
  prefetchLoudness(upNext(usePlayer.getState()));
  void syncBackgroundPreArm(track);
}

function handleNativeMediaAction(a: NativeMediaAction): void {
  const s = usePlayer.getState();
  switch (a.action) {
    case "play":
      s.setPlaying(true);
      break;
    case "pause":
    case "stop":
      s.setPlaying(false);
      break;
    case "toggle":
      s.setPlaying(!s.playing);
      break;
    case "next":
      s.next(true);
      break;
    case "previous":
      s.prev();
      break;
    case "seek":
      if (typeof a.seekTime === "number" && Number.isFinite(a.seekTime)) s.seek(a.seekTime);
      break;
    case "route-unplug":
      stopHere({ until: "play" }, () => usePlayer.getState().setPlaying(false));
      break;
    case "interruption-began":
      s.setPlaying(false);
      break;
    case "interruption-ended":
      if (a.shouldResume) s.setPlaying(true);
      break;
  }
}

/* ============================ engine boot ============================ */

function isMobileRuntime(): boolean {
  if (typeof window === "undefined") return false;
  const plat = window.bytune?.platform || window.__BYTUNE_RUNTIME__?.platform || "";
  if (plat === "ios" || plat === "ipados" || plat === "android") return true;
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /iPhone|iPod|iPad|Android/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function selectDefaultDriver(): AudioDeckDriver {
  const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  if (isMobileRuntime() && inTauri) {
    return createIosAudioDeckDriver();
  }
  return createWebAudioDeckDriver({ eqBands: EQ_BANDS });
}

export function initAudioEngine(driverOverride?: AudioDeckDriver): void {
  if (driver) return;
  driver = driverOverride ?? selectDefaultDriver();
  applyElementVolumes(1, 0);
  applySpeed();
  applySink();

  for (let i = 0; i < 2; i++) {
    const d = driver.decks[i];
    engineDisposers.push(
      d.on("timeupdate", () => {
        if (i === mainIdx) onTimeUpdate();
      }),
      d.on("progress", () => {
        if (i === mainIdx) updateBuffered();
      }),
      d.on("waiting", () => {
        if (i === mainIdx) usePlayer.getState()._setBuffering(true);
      }),
      d.on("canplay", () => {
        if (i === mainIdx) usePlayer.getState()._setBuffering(false);
      }),
      d.on("playing", () => {
        driver?.resumeContext();
        if (i !== mainIdx) return;
        usePlayer.getState()._setBuffering(false);
        consecutiveFailures = 0;
        localMissingToasted = false;
        const cur = usePlayer.getState().queue[usePlayer.getState().index];
        if (cur && historyForId !== cur.id) {
          historyForId = cur.id;
          useLibrary.getState().pushHistory(cur);
          accum = { id: cur.id, playedMs: 0, pendingMs: 0, lastPos: el().currentTime };
          emitPlayEvent("start", cur, el().currentTime, 0, 0);
        } else if (cur) {
          emitPlayEvent("resume", cur, el().currentTime, (accum?.playedMs ?? 0) / 1000, 0);
        }
      }),
      d.on("error", () => {
        if (i !== mainIdx) {
          const toId = fade?.toId ?? armed?.toId;
          if (toId) {
            failedBlend = { fromId: loadedId, toId };
            abortFade(false);
          }
          return;
        }
        const cur = usePlayer.getState().queue[usePlayer.getState().index];
        if (!cur || loadedId !== cur.id) return;
        handleFailure(cur);
      }),
      d.on("ended", () => {
        if (i !== mainIdx) return;
        onTrackEnded();
      }),
      d.on("durationchange", () => {
        const cur = usePlayer.getState().queue[usePlayer.getState().index];
        if (i === mainIdx && cur && !cur.duration && loadedId === cur.id) analyse(cur);
      })
    );
  }

  if (driver.onNativeAction) {
    engineDisposers.push(driver.onNativeAction(handleNativeMediaAction));
  }
  if (driver.onBackgroundAdvanced) {
    engineDisposers.push(driver.onBackgroundAdvanced(handleBackgroundAdvanced));
  }

  engineDisposers.push(
    usePlayer.subscribe((state, prev) => {
      if (!driver) return;
      const cur = state.queue[state.index] ?? null;
      const prevCur = prev.queue[prev.index] ?? null;

      if (cur?.id !== prevCur?.id || (state.queue === prev.queue && state.index !== prev.index)) {
        if (advancingToId && cur && advancingToId === cur.id) {
          return;
        }
        if (fade && cur && cur.id === fade.toId) {
          completeTransition("outgoing-ended", state.index);
          return;
        }
        abortFade(false);
        stopPpRamp();
        flushAccum("stop");
        if (!autoSkipping) {
          consecutiveFailures = 0;
          localMissingToasted = false;
        }
        void loadTrack(cur, state.playing);
        return;
      }

      const blendTo = fade?.toId ?? armed?.toId;
      if (blendTo) {
        if (state.seekNonce !== prev.seekNonce || upNext(state)?.id !== blendTo) {
          abortFade(false);
        }
      }

      if (state.queue !== prev.queue && cur && cur.id === prevCur?.id && state.position === 0 && prev.position > 3) {
        try {
          el().currentTime = 0;
        } catch {
          /* ignore */
        }
      }

      if (state.queue !== prev.queue && cur && loadedId === cur.id) {
        const following = upNext(state);
        if (following && following.id !== upNext(prev)?.id) prefetchLoudness(following);
        void syncBackgroundPreArm(cur);
      }

      if (state.playing !== prev.playing) {
        if (state.playing) {
          const f = fade;
          if (f && f.pausedAt != null) {
            fade = { ...f, startTs: f.startTs + (performance.now() - f.pausedAt), pausedAt: null };
            const stand = standbyEl();
            if (stand.src) void stand.play().catch(() => undefined);
          }
          if (loadedId === cur?.id && el().src) {
            el().play().catch((err: unknown) => {
              if (isAbortError(err)) return;
              handleFailure(cur, err);
            });
            if (!fade) startPpRamp(1);
          } else if (cur) {
            stopPpRamp();
            void loadTrack(cur, true);
          }
        } else {
          flushAccum("pause");
          const f = fade;
          if (f) {
            stopPpRamp();
            el().pause();
            f.pausedAt = performance.now();
            standbyEl().pause();
            const t = Math.min(1, Math.max(0, (f.pausedAt - f.startTs) / f.durMs));
            const theta = t * (Math.PI / 2);
            applyElementVolumes(Math.cos(theta), Math.sin(theta));
          } else {
            startPpRamp(0);
          }
          if (state.position === 0 && state.duration === 0) disarmSilenceTail();
        }
        if (cur) updateNowPlayingDriver(cur, state.playing);
      }

      refreshVolumes();

      if (state.seekNonce !== prev.seekNonce) {
        disarmSilenceTail();
        try {
          el().currentTime = state.position;
        } catch {
          /* ignore */
        }
        const edges = silenceEdges(cur?.id);
        if (edges && edges.tail > 0.05 && state.playing) armSilenceTail(edges.tail);
        if (cur) updateNowPlayingDriver(cur, state.playing);
      }
    })
  );

  engineDisposers.push(useSettings.subscribe(() => applySpeed()));
  engineDisposers.push(
    useRoom.subscribe((s, prev) => {
      if (!s.view.state === !prev.view.state) return;
      applySpeed();
      if (s.view.state && (fade || armed)) abortFade(false);
    })
  );
  engineDisposers.push(useSettings.subscribe(() => applySink()));
  applyEq();
  engineDisposers.push(
    useSettings.subscribe((st, prev) => {
      if (st.eqEnabled !== prev.eqEnabled || st.eqGains !== prev.eqGains || st.eqAutoHeadroom !== prev.eqAutoHeadroom) {
        applyEq();
      }
    })
  );
  engineDisposers.push(
    useSettings.subscribe((st, prev) => {
      if (st.loudnessLevel !== prev.loudnessLevel) {
        glides.clear();
        refreshVolumes();
      }
    })
  );
  engineDisposers.push(
    useSleepTimer.subscribe((s, prev) => {
      if (s.level !== prev.level) refreshVolumes();
      if (s.endOfSong && !prev.endOfSong && (fade || armed)) abortFade(false);
    })
  );

  setupMediaSession();
  setupAudioOutputWatch();
}

/**
 * Tears down the active audio engine cleanly so isolated unit tests can boot
 * fresh instances with different `AudioDeckDriver` mocks.
 */
export function resetAudioEngineForTest(): void {
  stopFadeTimer();
  stopPpRamp();
  disarmSilenceTail();
  if (glideTimer != null) {
    window.clearInterval(glideTimer);
    glideTimer = null;
  }
  if (mediaPositionTimer != null) {
    window.clearInterval(mediaPositionTimer);
    mediaPositionTimer = null;
  }
  for (const dispose of engineDisposers) dispose();
  engineDisposers = [];
  driver?.dispose?.();
  driver = null;
  mainIdx = 0;
  loadedId = null;
  pendingSeek = 0;
  retryCount = 0;
  retriedAt = -Infinity;
  consecutiveFailures = 0;
  autoSkipping = false;
  failedLoadSeq = -1;
  localMissingToasted = false;
  historyForId = null;
  advancingToId = null;
  fade = null;
  armed = null;
  failedBlend = null;
  transitionToken += 1;
  settling = false;
  accum = null;
  glides.clear();
  loudnessLufs.clear();
  needsMeasuring.clear();
  eqPeakDb = 0;
  lastPositionState = 0;
  durationWarnedForId = null;
  lastPreArmSig = "";
  loadSeq += 1;
}

function sleepStopsHere(): boolean {
  const sleep = useSleepTimer.getState();
  if (!sleep.endOfSong) return false;
  sleep.cancel();
  stopHere({ until: "play" }, () => usePlayer.getState().setPlaying(false));
  return true;
}

function onTrackEnded(): void {
  const state = usePlayer.getState();
  const current = state.queue[state.index] ?? null;
  if (!current || loadedId !== current.id) return;
  if (fade && fade.fromId === current.id) {
    completeTransition("outgoing-ended");
    return;
  }
  if (sleepStopsHere()) return;
  if (state.repeat === "one" || (state.repeat === "all" && state.queue.length === 1)) {
    const a = el();
    a.currentTime = 0;
    void a.play().catch(() => undefined);
    return;
  }
  state.next(false);
}

export function engineBoot(): void {
  initAudioEngine();
  const state = usePlayer.getState();
  const cur = state.queue[state.index] ?? null;
  if (cur) void loadTrack(cur, false);
}

async function loadTrack(track: Track | null, autoplay: boolean): Promise<void> {
  if (!driver) return;
  disarmSilenceTail();
  transitionToken += 1;
  armed = null;
  if (!track) {
    loadedId = null;
    historyForId = null;
    lastPreArmSig = "";
    el().clearSource();
    driver.preArmNext?.(null);
    usePlayer.setState({ position: 0, duration: 0, buffered: 0, buffering: false, error: null });
    updateMediaSession(null);
    return;
  }
  loadedId = null;
  historyForId = null;
  durationWarnedForId = null;
  glides.clear();
  retryCount = 0;
  retriedAt = -Infinity;
  pendingSeek = usePlayer.getState().position;
  usePlayer.setState({
    buffering: true,
    error: null,
    duration: track.duration || 0,
  });
  analyse(track);
  await loadUrl(track, autoplay, false);
  const st = usePlayer.getState();
  if (st.queue[st.index]?.id === track.id) {
    prefetchLoudness(upNext(st));
    void syncBackgroundPreArm(track);
  }
}

let loadSeq = 0;

async function loadUrl(track: Track, autoplay: boolean, forceRotate: boolean): Promise<void> {
  if (!driver) return;
  const seq = ++loadSeq;
  try {
    if (track.localPath || track.id.startsWith("local:")) {
      const a = el();
      const src = await requireBridge().localTrackUrl(track.id);
      if (seq !== loadSeq || !driver) return;
      if (!src) throw new Error(LOCAL_MISSING);
      levelLocal(track);
      refreshVolumes();
      a.src = src;
      loadedId = track.id;
      if (pendingSeek > 0) {
        try {
          a.currentTime = pendingSeek;
        } catch {
          /* ignore */
        }
        pendingSeek = 0;
      }
      applySpeed();
      updateMediaSession(track);
      if (autoplay || usePlayer.getState().playing) {
        await a.play();
      } else {
        usePlayer.setState({ buffering: false });
      }
      return;
    }
    const url = await requireBridge().getStreamUrl(track.id, forceRotate, useSettings.getState().streamingQuality);
    const cur = usePlayer.getState().queue[usePlayer.getState().index];
    if (cur?.id !== track.id || seq !== loadSeq || !driver) return;
    void fetchLoudness(url, track);
    const a = el();
    a.src = url;
    refreshVolumes();
    loadedId = track.id;
    const trim = silenceEdges(track.id);
    if (pendingSeek > 0) {
      const targetSec = pendingSeek;
      const applyPendingSeek = (): void => {
        if (loadedId !== track.id || !driver) return;
        let seekTo = targetSec;
        if (inRoom()) {
          const rv = useRoom.getState().view;
          if (rv.state?.track?.id === track.id) {
            seekTo = roomPosition(rv.state, Date.now() + rv.offsetMs).ms / 1000;
          }
        }
        try {
          a.currentTime = seekTo;
        } catch {
          /* ignore */
        }
      };
      applyPendingSeek();
      if (a.readyState < 1) {
        a.once("loadedmetadata", applyPendingSeek);
      }
      pendingSeek = 0;
    } else if (trim && trim.head > 0.05) {
      try {
        a.currentTime = trim.head;
      } catch {
        /* ignore */
      }
    }
    applySpeed();
    updateMediaSession(track);
    if (autoplay || usePlayer.getState().playing) {
      await a.play();
    } else {
      usePlayer.setState({ buffering: false });
    }
    if (trim && trim.tail > 0.05 && usePlayer.getState().playing) armSilenceTail(trim.tail);
  } catch (err) {
    if (isAbortError(err)) return;
    const cur = usePlayer.getState().queue[usePlayer.getState().index];
    if (cur?.id !== track.id || seq !== loadSeq) return;
    handleFailure(track, err, seq);
  }
}

function handleFailure(track: Track, err?: unknown, seq = loadSeq): void {
  if (seq === failedLoadSeq) return;
  failedLoadSeq = seq;
  const state = usePlayer.getState();
  if (state.queue[state.index]?.id !== track.id || !driver) return;
  usePlayer.setState({ buffering: false });
  if (isNotAllowedError(err)) {
    usePlayer.setState({ playing: false });
    return;
  }
  if (!state.playing) return;
  const deckAt = el().currentTime;
  const at = deckAt > 1 ? deckAt : usePlayer.getState().position;
  if (retryCount < 1 || at - retriedAt > 30) {
    retryCount += 1;
    retriedAt = at;
    pendingSeek = at;
    void loadUrl(track, true, true);
    return;
  }
  if (inRoom()) {
    console.warn(`[bytune] playback failed for ${track.id} (in a room, mediaErr=${el().errorCode ?? "none"})`, err);
    useUI.getState().toast(`Couldn't play "${shortTitle(track.title)}" on this computer. The room plays on.`, "error");
    stopHere({ until: "next song", song: track.id }, () => usePlayer.getState().setPlaying(false));
    return;
  }
  consecutiveFailures += 1;
  const isLocal = !!track.localPath || track.id.startsWith("local:");
  const unreadable = isLocal && !(err instanceof Error && err.message === LOCAL_MISSING);
  const localGoneMsg = unreadable
    ? `Couldn't play "${shortTitle(track.title)}": ByTune can't play this file's format.`
    : `Couldn't play "${track.title}" — its local file can't be reached on this device. Re-add the folder in Local Music to relink your songs.`;
  if (state.playing && consecutiveFailures <= MAX_SKIPS) {
    console.warn(`[bytune] playback failed for ${track.id} (mediaErr=${el().errorCode ?? "none"}, streak=${consecutiveFailures})`, err);
    if (isLocal) {
      if (!localMissingToasted) {
        localMissingToasted = true;
        useUI.getState().toast(localGoneMsg, "warning", 7000);
      }
    } else {
      useUI.getState().toast(`Couldn't play "${shortTitle(track.title)}" — skipping`, "error");
    }
    autoSkipping = true;
    try {
      state.next(false);
    } finally {
      autoSkipping = false;
    }
  } else {
    usePlayer.setState({ playing: false, error: "Playback failed" });
    if (isLocal) {
      localMissingToasted = false;
      useUI.getState().toast(localGoneMsg, "warning", 7000);
    } else {
      useUI.getState().toast(`Couldn't play "${shortTitle(track.title)}"`, "error");
    }
  }
}

/* ------------------------- MediaSession ------------------------- */

let lastPositionState = 0;
let durationWarnedForId: string | null = null;

function updateNowPlayingDriver(track: Track | null, playing: boolean): void {
  if (!driver?.updateNowPlaying) return;
  if (!track) {
    driver.updateNowPlaying(null);
    return;
  }
  const a = el();
  const dur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : track.duration || 0;
  driver.updateNowPlaying({
    title: track.title,
    artist: track.artist,
    album: track.album || "ByTune",
    thumb: upgradeArtwork(track.thumb),
    duration: dur,
    position: Math.max(0, Math.min(a.currentTime || 0, dur || Number.MAX_SAFE_INTEGER)),
    rate: a.playbackRate || 1,
    playing,
  });
}

function updateMediaSession(track: Track | null): void {
  updateNowPlayingDriver(track, usePlayer.getState().playing);
  window.bytune?.mediaSetMetadata(
    track ? { title: track.title, artist: track.artist, album: track.album || "ByTune", thumb: track.thumb } : null
  );
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
  if (!track) {
    navigator.mediaSession.metadata = null;
    return;
  }
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist,
      album: track.album || "ByTune",
      artwork: [96, 192, 512].map((size) => ({
        src: upgradeArtwork(track.thumb),
        sizes: `${size}x${size}`,
        type: "image/jpeg",
      })),
    });
  } catch {
    /* ignore */
  }
}

function syncPlaybackState(hasTrack: boolean, playing: boolean): void {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
  try {
    navigator.mediaSession.playbackState = hasTrack ? (playing ? "playing" : "paused") : "none";
  } catch {
    /* an older Chromium without playbackState */
  }
}

function syncPositionState(): void {
  if (!driver) return;
  const a = el();
  if (!Number.isFinite(a.duration) || a.duration <= 0) return;
  if (Math.abs(a.currentTime - lastPositionState) < 0.75) return;
  lastPositionState = a.currentTime;
  const st = usePlayer.getState();
  const cur = st.queue[st.index] ?? null;
  if (cur) updateNowPlayingDriver(cur, st.playing);
  window.bytune?.mediaSetPosition?.(Math.min(a.currentTime, a.duration), a.duration);
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: a.duration,
      playbackRate: a.playbackRate || 1,
      position: Math.min(a.currentTime, a.duration),
    });
  } catch {
    /* ignore */
  }
}

function setupMediaSession(): void {
  if (mediaPositionTimer != null) {
    window.clearInterval(mediaPositionTimer);
    mediaPositionTimer = null;
  }
  if (driver?.updateNowPlaying || (typeof navigator !== "undefined" && "mediaSession" in navigator)) {
    mediaPositionTimer = window.setInterval(() => {
      if (usePlayer.getState().playing) syncPositionState();
    }, 1000);
  }

  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
  const ms = navigator.mediaSession;
  const actions = new Map<string, MediaSessionActionHandler>();
  const set = (name: MediaSessionAction, fn: MediaSessionActionHandler): void => {
    actions.set(name, fn);
    try {
      ms.setActionHandler(name, fn);
    } catch {
      /* unsupported action */
    }
  };
  const tap = createMediaKeyTap(
    {
      schedule: (fn, msDelay) => {
        const id = window.setTimeout(fn, msDelay);
        return () => window.clearTimeout(id);
      },
    },
    {
      single: (kind) => usePlayer.getState().setPlaying(kind === "play"),
      multi: () => usePlayer.getState().next(true),
    }
  );
  const press = (kind: "play" | "pause"): void => {
    tap.press(kind);
  };
  set("play", () => press("play"));
  set("pause", () => press("pause"));
  set("stop", () => {
    tap.cancelPending();
    usePlayer.getState().setPlaying(false);
  });
  set("previoustrack", () => {
    tap.cancelPending();
    usePlayer.getState().prev();
  });
  set("nexttrack", () => {
    tap.cancelPending();
    usePlayer.getState().next(true);
  });
  set("seekbackward", () => {
    tap.cancelPending();
    const s = usePlayer.getState();
    s.seek(Math.max(0, s.position - 10));
  });
  set("seekforward", () => {
    tap.cancelPending();
    const s = usePlayer.getState();
    s.seek(s.position + 10);
  });
  set("seekto", (details) => {
    tap.cancelPending();
    if (details.seekTime != null) usePlayer.getState().seek(details.seekTime);
  });
  const offMediaAction = window.bytune?.onMediaAction((a) =>
    actions.get(a.action)?.({ action: a.action, seekTime: a.seekTime } as MediaSessionActionDetails)
  );
  if (typeof offMediaAction === "function") engineDisposers.push(offMediaAction);

  const now = usePlayer.getState();
  syncPlaybackState(!!now.queue[now.index], now.playing);
  engineDisposers.push(
    usePlayer.subscribe((s, p) => {
      const cur = s.queue[s.index] ?? null;
      if (s.playing !== p.playing || cur?.id !== (p.queue[p.index] ?? null)?.id) syncPlaybackState(!!cur, s.playing);
    })
  );
}

function setupAudioOutputWatch(): void {
  if (typeof navigator === "undefined" || !navigator.mediaDevices) return;
  const md = navigator.mediaDevices;
  let prev: OutputSnapshot | null = null;
  let running = false;
  let rerun = false;
  const refresh = async (): Promise<void> => {
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    try {
      do {
        rerun = false;
        const sink = useSettings.getState().audioSinkId;
        const snap = snapshotOutputs(await md.enumerateDevices(), sink);
        if (outputChangeAction(prev, snap, usePlayer.getState().playing, sink) === "pause") {
          stopHere({ until: "play" }, () => usePlayer.getState().setPlaying(false));
          if (sink) {
            useSettings.getState().setAudioSinkId("");
          }
        }
        applySink();
        prev = snap;
      } while (rerun);
    } catch {
      /* enumeration is best-effort; keep the last snapshot */
    } finally {
      running = false;
    }
  };
  const onChange = (): void => {
    void refresh();
  };
  md.addEventListener("devicechange", onChange);
  engineDisposers.push(() => md.removeEventListener("devicechange", onChange));
  void refresh();
}
