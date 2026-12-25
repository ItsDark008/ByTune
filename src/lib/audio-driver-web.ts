/**
 * Web / Desktop `AudioDeckDriver` backed by two `HTMLAudioElement`s and the
 * Web Audio 10-band graphic EQ + auto-headroom + hard limiter graph.
 *
 * Extracted directly from `src/lib/audio.ts` with identical DOM/event semantics
 * so Windows Desktop behavior and every existing fake-`Audio` unit test remain
 * 100% unchanged.
 */
import type { AudioDeckDriver, AudioDeckEvent, AudioDeckHandle, EqConfig } from "./audio-driver";

const DEFAULT_EQ_BANDS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const LIMIT_THRESHOLD_DB = -0.5;
const LIMIT_RATIO = 20;

function calcPeakDb(ctx: BaseAudioContext, bands: readonly number[], gains: number[]): number {
  if (!gains.some((g) => g > 0)) return 0;
  const freqs = new Float32Array(96);
  // Below Nyquist: a 16/24 kHz context (Bluetooth hands-free) answers NaN above it.
  const top = Math.min(20000, ctx.sampleRate / 2 - 1);
  for (let i = 0; i < freqs.length; i++) freqs[i] = 20 * Math.pow(top / 20, i / (freqs.length - 1));
  const total = new Float32Array(freqs.length);
  const mag = new Float32Array(freqs.length);
  const phase = new Float32Array(freqs.length);
  bands.forEach((freq, i) => {
    const f = ctx.createBiquadFilter();
    f.type = i === 0 ? "lowshelf" : i === bands.length - 1 ? "highshelf" : "peaking";
    f.frequency.value = freq;
    f.Q.value = 1.41;
    f.gain.value = gains[i] ?? 0;
    f.getFrequencyResponse(freqs, mag, phase);
    for (let k = 0; k < freqs.length; k++) total[k] += 20 * Math.log10(Math.max(1e-6, mag[k]));
  });
  const peak = Math.max(0, ...total);
  return Number.isFinite(peak) ? peak : 0;
}

/**
 * Two faults of WebKitGTK's player (Linux), both reproducible with a bare <audio> element:
 * - A position set before the file's metadata is in leaves mp3 and opus stuck there: "playing", clock
 *   still, no sound. So it's held back until the metadata arrives.
 * - Played again after its end, an element fires "waiting" and never "canplay", though it plays. So once
 *   the clock moves on by itself, it gets its "canplay".
 */
function steadyWebKitGtk(el: HTMLAudioElement): { at(): number | null; drop(): void; seek(t: number): void } {
  let held: number | null = null;
  let waitingAt: number | null = null;
  el.addEventListener("loadedmetadata", () => {
    if (held === null) return;
    const t = held;
    held = null;
    el.currentTime = t;
  });
  const settled = (): void => {
    waitingAt = null;
  };
  el.addEventListener("emptied", settled);
  el.addEventListener("canplay", settled);
  el.addEventListener("playing", settled);
  const waiting = (): void => {
    waitingAt = el.currentTime;
  };
  el.addEventListener("waiting", waiting);
  el.addEventListener("seeking", () => {
    if (waitingAt !== null) waiting();
  });
  el.addEventListener("timeupdate", () => {
    if (waitingAt !== null && el.currentTime > waitingAt + 0.2) el.dispatchEvent(new Event("canplay"));
  });
  return {
    at: () => held,
    drop() {
      held = null;
    },
    seek(t) {
      if (el.readyState < 1) held = t;
      else {
        held = null;
        el.currentTime = t;
      }
    },
  };
}

function wrapElement(id: 0 | 1, el: HTMLAudioElement): AudioDeckHandle {
  const gtk = typeof window !== "undefined" && window.bytune?.platform === "linux" ? steadyWebKitGtk(el) : null;
  return {
    id,
    get src(): string {
      return el.src;
    },
    set src(url: string) {
      // A position held for the last file isn't this one's.
      gtk?.drop();
      el.src = url;
    },
    get volume(): number {
      return el.volume;
    },
    set volume(v: number) {
      el.volume = v;
    },
    get currentTime(): number {
      return gtk?.at() ?? el.currentTime;
    },
    set currentTime(t: number) {
      if (gtk) gtk.seek(t);
      else el.currentTime = t;
    },
    get duration(): number {
      return el.duration;
    },
    get playbackRate(): number {
      return el.playbackRate;
    },
    set playbackRate(rate: number) {
      try {
        el.playbackRate = rate;
        // Chromium honours pitch preservation separately; keep speech/music natural.
        (el as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
      } catch {
        /* ignore */
      }
    },
    get ended(): boolean {
      return el.ended;
    },
    get readyState(): number {
      return el.readyState;
    },
    get errorCode(): number | null {
      return el.error?.code ?? null;
    },
    playedSeconds(): number {
      let s = 0;
      const played = el.played;
      if (!played) return 0;
      for (let i = 0; i < played.length; i++) s += played.end(i) - played.start(i);
      return s;
    },
    bufferedFraction(): number {
      try {
        if (el.buffered.length > 0 && Number.isFinite(el.duration) && el.duration > 0) {
          return el.buffered.end(el.buffered.length - 1) / el.duration;
        }
      } catch {
        /* ignore */
      }
      return -1;
    },
    play(): Promise<void> {
      return el.play();
    },
    pause(): void {
      el.pause();
    },
    clearSource(): void {
      gtk?.drop();
      try {
        el.pause();
        el.removeAttribute("src");
        el.load();
      } catch {
        /* ignore */
      }
    },
    on(event: AudioDeckEvent, cb: () => void): () => void {
      el.addEventListener(event, cb);
      return () => el.removeEventListener(event, cb);
    },
    once(event: AudioDeckEvent, cb: () => void): () => void {
      el.addEventListener(event, cb, { once: true });
      return () => el.removeEventListener(event, cb);
    },
  };
}

export function createWebAudioDeckDriver(opts?: { eqBands?: readonly number[] }): AudioDeckDriver {
  const eqBands = opts?.eqBands ?? DEFAULT_EQ_BANDS;

  const mk = (): HTMLAudioElement => {
    const a = new Audio();
    a.preload = "auto";
    // CORS mode, so the EQ graph can read the proxy's audio: a no-cors
    // cross-origin source feeds Web Audio silence. The proxy answers
    // Access-Control-Allow-Origin: * on every route.
    a.crossOrigin = "anonymous";
    return a;
  };
  const elements: [HTMLAudioElement, HTMLAudioElement] = [mk(), mk()];
  const decks: [AudioDeckHandle, AudioDeckHandle] = [wrapElement(0, elements[0]), wrapElement(1, elements[1])];

  let eqCtx: AudioContext | null = null;
  let eqFilters: BiquadFilterNode[] = [];
  let eqLimiter: DynamicsCompressorNode | null = null;
  let eqPreGain: GainNode | null = null;
  let lastSinkId = "";
  let currentPeakDb = 0;

  const applySinkInternal = async (sinkId: string): Promise<void> => {
    const target = sinkId || "";
    lastSinkId = target;
    // Once the EQ graph owns the decks, the element sinks are bypassed: the
    // context's own sink is the one that reaches the speakers.
    if (eqCtx) {
      const ctx = eqCtx as AudioContext & { sinkId?: string; setSinkId?: (id: string) => Promise<void> };
      if (typeof ctx.setSinkId === "function" && ctx.sinkId !== target) {
        ctx.setSinkId(target).catch(() => {
          if (!target) return;
          window.setTimeout(() => {
            ctx.setSinkId!(target).catch(() => ctx.setSinkId!("").catch(() => undefined));
          }, 300);
        });
      }
      return;
    }
    for (const e of elements) {
      // setSinkId is Chromium-only; test harnesses and exotic embeds mock plain
      // elements — degrade to the default rather than throw.
      if (typeof e.setSinkId !== "function") continue;
      const current = (e as HTMLAudioElement & { readonly sinkId: string }).sinkId;
      if (current === target) continue;
      e.setSinkId(target).catch(() => {
        if (!target) return;
        // Windows re-issues endpoint ids around device switches, so a just-set
        // sink can reject transiently. Retry once the enumeration settles;
        // only then fall back to the default.
        window.setTimeout(() => {
          e.setSinkId(target).catch(() => e.setSinkId("").catch(() => undefined));
        }, 300);
      });
    }
  };

  return {
    kind: "web",
    decks,

    applyEq(cfg: EqConfig): void {
      if (!eqCtx) {
        if (!cfg.enabled) return;
        const ctx = new AudioContext();
        eqCtx = ctx;
        // A limiter instead of a fixed preamp: a preamp pulled the whole signal
        // down by the largest boost, so every boost made playback quieter. Auto
        // headroom only lowers the level when a boost would clip at this volume.
        eqLimiter = ctx.createDynamicsCompressor();
        eqLimiter.threshold.value = LIMIT_THRESHOLD_DB;
        eqLimiter.knee.value = 0;
        eqLimiter.ratio.value = LIMIT_RATIO;
        eqLimiter.attack.value = 0.002;
        eqLimiter.release.value = 0.15;
        const makeup = ctx.createGain();
        makeup.gain.value = Math.pow(10, -cfg.makeupCancelDb / 20);
        eqPreGain = ctx.createGain();
        eqFilters = eqBands.map((freq, i) => {
          const f = ctx.createBiquadFilter();
          f.type = i === 0 ? "lowshelf" : i === eqBands.length - 1 ? "highshelf" : "peaking";
          f.frequency.value = freq;
          f.Q.value = 1.41; // one-octave bands
          return f;
        });
        for (const e of elements) ctx.createMediaElementSource(e).connect(eqFilters[0]);
        for (let i = 1; i < eqFilters.length; i++) eqFilters[i - 1].connect(eqFilters[i]);
        eqFilters[eqFilters.length - 1].connect(eqPreGain);
        eqPreGain.connect(eqLimiter);
        eqLimiter.connect(makeup);
        makeup.connect(ctx.destination);
        void applySinkInternal(lastSinkId);
      }
      const gains = cfg.enabled ? cfg.gains : [];
      const t = eqCtx.currentTime;
      eqFilters.forEach((f, i) => f.gain.setTargetAtTime(gains[i] ?? 0, t, 0.02));
      currentPeakDb = calcPeakDb(eqCtx, eqBands, gains);
      if (eqPreGain) {
        const db = cfg.autoHeadroom ? cfg.headroomDb : 0;
        eqPreGain.gain.setTargetAtTime(Math.pow(10, -db / 20), t, 0.05);
      }
      if (eqCtx.state === "suspended") void eqCtx.resume();
    },

    computeEqPeakDb(gains: number[]): number {
      if (!eqCtx) return 0;
      currentPeakDb = calcPeakDb(eqCtx, eqBands, gains);
      return currentPeakDb;
    },

    applyHeadroom(headroomDbValue: number): void {
      if (!eqCtx || !eqPreGain) return;
      eqPreGain.gain.setTargetAtTime(Math.pow(10, -headroomDbValue / 20), eqCtx.currentTime, 0.05);
    },

    applySink(sinkId: string): Promise<void> {
      return applySinkInternal(sinkId);
    },

    resumeContext(): void {
      if (eqCtx?.state === "suspended") void eqCtx.resume();
    },

    dispose(): void {
      for (const d of decks) d.clearSource();
      if (eqCtx) {
        void eqCtx.close().catch(() => undefined);
        eqCtx = null;
        eqFilters = [];
        eqLimiter = null;
        eqPreGain = null;
      }
    },
  };
}
