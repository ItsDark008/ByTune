/**
 * Platform-agnostic dual-deck audio driver contract.
 *
 * `src/lib/audio.ts` owns the playback state machine (crossfade, Automix,
 * LUFS leveling, skip silence, sleep timer, error recovery, retry cascade,
 * room sync, and MediaSession coordination). A concrete `AudioDeckDriver`
 * performs the actual audio I/O:
 *   - `audio-driver-web.ts`  — dual `HTMLAudioElement` + Web Audio 10-band EQ
 *                              (Desktop Windows / PC live preview / tests).
 *   - `audio-driver-ios.ts`  — Tauri v2 Swift `AVAudioEngine` plugin
 *                              (`plugin:bytune-audio|*`) on iOS / iPadOS.
 *   - `MockAudioDeckDriver`  — in-memory fake driver in `tests/audio-driver.test.mjs`.
 */

export type AudioDeckEvent =
  | "ended"
  | "error"
  | "playing"
  | "waiting"
  | "stalled"
  | "timeupdate"
  | "progress"
  | "durationchange"
  | "canplay"
  | "loadedmetadata"
  | "pause";

export interface NativeMediaAction {
  action:
    | "play"
    | "pause"
    | "toggle"
    | "stop"
    | "next"
    | "previous"
    | "seek"
    | "route-unplug"
    | "interruption-began"
    | "interruption-ended";
  seekTime?: number;
  shouldResume?: boolean;
}

export interface BackgroundAdvancedEvent {
  trackId: string;
  index?: number;
  deck: 0 | 1;
}

export interface EqConfig {
  enabled: boolean;
  gains: number[];
  autoHeadroom: boolean;
  headroomDb: number;
  makeupCancelDb: number;
}

export interface NowPlayingMetadata {
  title: string;
  artist: string;
  album: string;
  thumb: string;
  duration: number;
  position: number;
  rate: number;
  playing: boolean;
}

export interface PreArmPayload {
  deck: 0 | 1;
  url: string;
  trackId: string;
  title: string;
  artist: string;
  album: string;
  thumb: string;
  duration: number;
  lufs?: number | null;
  seekSec?: number;
}

export interface QueueWindowItem {
  id: string;
  title: string;
  artist: string;
  album?: string;
  thumb?: string;
  duration: number;
  url: string;
}

export interface AudioDeckHandle {
  readonly id: 0 | 1;
  src: string;
  volume: number;
  currentTime: number;
  readonly duration: number;
  playbackRate: number;
  readonly ended: boolean;
  readonly readyState: number;
  readonly errorCode: number | null;
  playedSeconds(): number;
  bufferedFraction(): number;
  play(): Promise<void>;
  pause(): void;
  clearSource(): void;
  on(event: AudioDeckEvent, cb: () => void): () => void;
  once(event: AudioDeckEvent, cb: () => void): () => void;
}

export interface AudioDeckDriver {
  readonly kind: "web" | "ios" | "mock";
  readonly decks: readonly [AudioDeckHandle, AudioDeckHandle];
  applyEq(cfg: EqConfig): void;
  applyHeadroom(headroomDbValue: number, makeupCancelDb: number): void;
  applySink(sinkId: string): Promise<void>;
  resumeContext(): void;
  computeEqPeakDb?(gains: number[]): number;
  updateNowPlaying?(meta: NowPlayingMetadata | null): void;
  preArmNext?(payload: PreArmPayload | null): void;
  syncQueueWindow?(items: QueueWindowItem[], currentIndex: number): void;
  openRoutePicker?(): Promise<void>;
  onNativeAction?(cb: (a: NativeMediaAction) => void): () => void;
  onBackgroundAdvanced?(cb: (ev: BackgroundAdvancedEvent) => void): () => void;
  dispose?(): void;
}
