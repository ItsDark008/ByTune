/**
 * Dev-only interactive iPhone / iPad Preview Workbench (`?preview=ios`).
 *
 * Renders the real ByTune app inside an exact-dimension iframe with:
 *   - iPhone SE / 16 Pro / 16 Pro Max and iPad Mini / Air 11" / Pro 13" presets
 *   - Portrait / Landscape rotation
 *   - iPad multitasking simulation (Full, Split 1/2, Split 1/3, Slide Over 320px)
 *   - Safe Area / Dynamic Island / Home Indicator overlay guides
 *   - Live simulated iOS Lockscreen / Control Center media widget
 *   - Live backend health indicator (`/__bytune_preview/health`)
 *
 * Completely excluded from production builds via `import.meta.env.DEV` gating in `src/main.tsx`.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ExternalLink,
  Eye,
  EyeOff,
  Pause,
  Play,
  RotateCw,
  SkipBack,
  SkipForward,
  Smartphone,
  Tablet,
} from "lucide-react";

type DeviceKind = "ios" | "ipados";
type BezelKind = "classic" | "dynamic-island" | "ipad";
type MultitaskMode = "full" | "split-half" | "split-third" | "slide-over";

interface DevicePreset {
  id: string;
  label: string;
  kind: DeviceKind;
  width: number;
  height: number;
  safeTop: number;
  safeBottom: number;
  safeLeft: number;
  safeRight: number;
  bezel: BezelKind;
  radius: number;
}

const PRESETS: DevicePreset[] = [
  {
    id: "iphone-se",
    label: "iPhone SE",
    kind: "ios",
    width: 375,
    height: 667,
    safeTop: 20,
    safeBottom: 0,
    safeLeft: 0,
    safeRight: 0,
    bezel: "classic",
    radius: 0,
  },
  {
    id: "iphone-16-pro",
    label: "iPhone 16 Pro",
    kind: "ios",
    width: 393,
    height: 852,
    safeTop: 59,
    safeBottom: 34,
    safeLeft: 0,
    safeRight: 0,
    bezel: "dynamic-island",
    radius: 52,
  },
  {
    id: "iphone-16-pro-max",
    label: "iPhone 16 Pro Max",
    kind: "ios",
    width: 440,
    height: 956,
    safeTop: 59,
    safeBottom: 34,
    safeLeft: 0,
    safeRight: 0,
    bezel: "dynamic-island",
    radius: 55,
  },
  {
    id: "ipad-mini",
    label: "iPad Mini",
    kind: "ipados",
    width: 744,
    height: 1133,
    safeTop: 24,
    safeBottom: 20,
    safeLeft: 0,
    safeRight: 0,
    bezel: "ipad",
    radius: 18,
  },
  {
    id: "ipad-air-11",
    label: "iPad Air 11\"",
    kind: "ipados",
    width: 820,
    height: 1180,
    safeTop: 24,
    safeBottom: 20,
    safeLeft: 0,
    safeRight: 0,
    bezel: "ipad",
    radius: 18,
  },
  {
    id: "ipad-pro-13",
    label: "iPad Pro 13\"",
    kind: "ipados",
    width: 1032,
    height: 1376,
    safeTop: 24,
    safeBottom: 20,
    safeLeft: 0,
    safeRight: 0,
    bezel: "ipad",
    radius: 20,
  },
];

interface LockscreenTrack {
  title: string;
  artist: string;
  album: string;
  thumb: string;
}

function fmtSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export default function DevicePreviewShell() {
  const [presetId, setPresetId] = useState<string>("iphone-16-pro");
  const [landscape, setLandscape] = useState(false);
  const [multitask, setMultitask] = useState<MultitaskMode>("full");
  const [autoFit, setAutoFit] = useState(true);
  const [showGuides, setShowGuides] = useState(true);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [backendReady, setBackendReady] = useState<"checking" | "ready" | "offline">("checking");

  const [track, setTrack] = useState<LockscreenTrack | null>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [stageSize, setStageSize] = useState({ w: 1000, h: 800 });

  const preset = useMemo(
    () => PRESETS.find((p) => p.id === presetId) ?? PRESETS[1],
    [presetId]
  );

  const baseW = landscape ? preset.height : preset.width;
  const baseH = landscape ? preset.width : preset.height;

  const viewportW = useMemo(() => {
    if (preset.kind !== "ipados" || multitask === "full") return baseW;
    if (multitask === "slide-over") return 320;
    if (multitask === "split-third") return Math.max(320, Math.round(baseW / 3));
    return Math.max(375, Math.round(baseW / 2) - 5);
  }, [preset.kind, multitask, baseW]);

  const safeInsets = useMemo(() => {
    if (landscape && preset.bezel === "dynamic-island") {
      return { top: 0, bottom: 21, left: 59, right: 59 };
    }
    return {
      top: preset.safeTop,
      bottom: preset.safeBottom,
      left: preset.safeLeft,
      right: preset.safeRight,
    };
  }, [landscape, preset]);

  const iframeSrc = useMemo(() => {
    const q = new URLSearchParams({
      "preview-app": "1",
      platform: preset.kind,
      safeTop: String(safeInsets.top),
      safeBottom: String(safeInsets.bottom),
      safeLeft: String(safeInsets.left),
      safeRight: String(safeInsets.right),
    });
    return `/?${q.toString()}`;
  }, [preset.kind, safeInsets]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => setStageSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch("/__bytune_preview/health", { signal: AbortSignal.timeout(2000) });
        const data = (await res.json()) as { ready?: boolean };
        if (!cancelled) setBackendReady(data?.ready ? "ready" : "checking");
      } catch {
        if (!cancelled) setBackendReady("offline");
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 4000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const onMessage = (evt: MessageEvent) => {
      if (evt.origin !== window.location.origin) return;
      const msg = evt.data as {
        type?: string;
        kind?: string;
        track?: LockscreenTrack | null;
        playing?: boolean;
        position?: number;
        duration?: number;
      } | null;
      if (msg?.type !== "bytune:preview:media") return;
      if (msg.kind === "metadata") setTrack(msg.track ?? null);
      else if (msg.kind === "status" && typeof msg.playing === "boolean") setPlaying(msg.playing);
      else if (msg.kind === "position") {
        if (typeof msg.position === "number") setPosition(msg.position);
        if (typeof msg.duration === "number") setDuration(msg.duration);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const sendMediaAction = (action: string, seekTime?: number) => {
    iframeRef.current?.contentWindow?.postMessage(
      { type: "bytune:preview:media-action", action, seekTime },
      window.location.origin
    );
  };

  const scale = useMemo(() => {
    if (!autoFit) return 1;
    const padX = 56;
    const padY = 56;
    const sx = (stageSize.w - padX) / (viewportW + 24);
    const sy = (stageSize.h - padY) / (baseH + 24);
    return Math.max(0.35, Math.min(1, sx, sy));
  }, [autoFit, stageSize, viewportW, baseH]);

  const statusColor =
    backendReady === "ready" ? "#34d399" : backendReady === "checking" ? "#fbbf24" : "#f87171";

  return (
    <div className="h-screen w-screen flex flex-col bg-[#09090b] text-white overflow-hidden select-none font-sans">
      {/* Top Workbench Toolbar */}
      <header className="shrink-0 h-14 px-4 border-b border-white/10 bg-[#111114] flex items-center gap-3 overflow-x-auto">
        <div className="flex items-center gap-2 pr-3 border-r border-white/10 shrink-0">
          <span
            className="h-2.5 w-2.5 rounded-full"
            style={{ backgroundColor: statusColor }}
            title={`Preview backend: ${backendReady}`}
          />
          <span className="text-sm font-semibold tracking-tight">ByTune iOS Preview</span>
          <span className="text-[11px] px-1.5 py-0.5 rounded bg-white/10 text-white/70">
            {backendReady === "ready" ? "Live" : backendReady === "checking" ? "Booting" : "Offline"}
          </span>
        </div>

        {/* Device selector */}
        <div className="flex items-center gap-1 shrink-0">
          {PRESETS.map((p) => {
            const active = p.id === presetId;
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => {
                  setPresetId(p.id);
                  if (p.kind !== "ipados") setMultitask("full");
                }}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                  active ? "bg-white text-black" : "bg-white/5 text-white/75 hover:bg-white/10 hover:text-white"
                }`}
              >
                {p.kind === "ios" ? <Smartphone className="w-3.5 h-3.5" /> : <Tablet className="w-3.5 h-3.5" />}
                <span>{p.label}</span>
              </button>
            );
          })}
        </div>

        <div className="h-5 w-px bg-white/10 shrink-0" />

        {/* Rotation & Multitasking */}
        <button
          type="button"
          onClick={() => setLandscape((v) => !v)}
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs bg-white/5 hover:bg-white/10 text-white/80 shrink-0"
          title="Rotate device"
        >
          <RotateCw className="w-3.5 h-3.5" />
          <span>{landscape ? "Landscape" : "Portrait"}</span>
        </button>

        {preset.kind === "ipados" && (
          <select
            value={multitask}
            onChange={(e) => setMultitask(e.target.value as MultitaskMode)}
            className="px-2.5 py-1.5 rounded-lg text-xs bg-white/5 border border-white/10 text-white/90 outline-none shrink-0"
            aria-label="iPad multitasking mode"
          >
            <option value="full" className="bg-[#18181b]">Full Screen</option>
            <option value="split-half" className="bg-[#18181b]">Split View 1/2</option>
            <option value="split-third" className="bg-[#18181b]">Split View 1/3</option>
            <option value="slide-over" className="bg-[#18181b]">Slide Over (320px)</option>
          </select>
        )}

        <div className="flex-1" />

        {/* Guides, scale & reload */}
        <span className="text-[11px] text-white/50 tabular-nums shrink-0">
          {viewportW}×{baseH} · {Math.round(scale * 100)}%
        </span>

        <button
          type="button"
          onClick={() => setAutoFit((v) => !v)}
          className={`px-2.5 py-1.5 rounded-lg text-xs shrink-0 ${
            autoFit ? "bg-white/15 text-white" : "bg-white/5 text-white/70 hover:bg-white/10"
          }`}
        >
          {autoFit ? "Fit" : "100%"}
        </button>

        <button
          type="button"
          onClick={() => setShowGuides((v) => !v)}
          className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs shrink-0 ${
            showGuides ? "bg-white/15 text-white" : "bg-white/5 text-white/70 hover:bg-white/10"
          }`}
          title="Toggle Safe Area & Dynamic Island guides"
        >
          {showGuides ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
          <span>Safe Area</span>
        </button>

        <button
          type="button"
          onClick={() => setReloadNonce((n) => n + 1)}
          className="px-2.5 py-1.5 rounded-lg text-xs bg-white/5 hover:bg-white/10 text-white/80 shrink-0"
          title="Reload preview iframe"
        >
          Reload
        </button>

        <a
          href={iframeSrc}
          target="_blank"
          rel="noreferrer"
          className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs bg-white/5 hover:bg-white/10 text-white/80 shrink-0"
          title="Open standalone app"
        >
          <ExternalLink className="w-3.5 h-3.5" />
        </a>
      </header>

      {/* Main Preview Workspace */}
      <div className="flex-1 min-h-0 flex">
        {/* Device Stage */}
        <div
          ref={stageRef}
          className="flex-1 min-w-0 flex items-center justify-center overflow-auto relative"
          style={{
            backgroundImage:
              "radial-gradient(circle at 1px 1px, rgba(255,255,255,0.06) 1px, transparent 0)",
            backgroundSize: "24px 24px",
          }}
        >
          <div
            style={{
              width: (viewportW + 20) * scale,
              height: (baseH + 20) * scale,
              position: "relative",
              flexShrink: 0,
            }}
          >
            <div
              style={{
                width: viewportW + 20,
                height: baseH + 20,
                padding: 10,
                borderRadius: preset.radius ? preset.radius + 8 : 16,
                background: "linear-gradient(145deg, #27272a, #111114)",
                boxShadow: "0 30px 90px rgba(0,0,0,0.75), inset 0 0 0 1px rgba(255,255,255,0.14)",
                transform: `scale(${scale})`,
                transformOrigin: "top left",
                position: "relative",
              }}
            >
              <div
                style={{
                  width: viewportW,
                  height: baseH,
                  borderRadius: preset.radius,
                  overflow: "hidden",
                  position: "relative",
                  background: "#0a0a0a",
                }}
              >
                <iframe
                  key={`${preset.id}:${landscape}:${multitask}:${reloadNonce}`}
                  ref={iframeRef}
                  src={iframeSrc}
                  title="ByTune iOS Device Preview"
                  style={{ width: viewportW, height: baseH, border: "none", display: "block" }}
                  allow="autoplay; clipboard-write"
                />

                {/* Safe Area & Hardware Overlay Guides (click-through) */}
                {showGuides && (
                  <div className="pointer-events-none absolute inset-0 z-50">
                    {safeInsets.top > 0 && (
                      <div
                        className="absolute inset-x-0 top-0 border-b border-dashed border-cyan-400/50 bg-cyan-400/[0.06]"
                        style={{ height: safeInsets.top }}
                      />
                    )}
                    {safeInsets.bottom > 0 && (
                      <div
                        className="absolute inset-x-0 bottom-0 border-t border-dashed border-rose-400/50 bg-rose-400/[0.06]"
                        style={{ height: safeInsets.bottom }}
                      />
                    )}
                    {safeInsets.left > 0 && (
                      <div
                        className="absolute inset-y-0 left-0 border-r border-dashed border-cyan-400/40 bg-cyan-400/[0.05]"
                        style={{ width: safeInsets.left }}
                      />
                    )}
                    {safeInsets.right > 0 && (
                      <div
                        className="absolute inset-y-0 right-0 border-l border-dashed border-cyan-400/40 bg-cyan-400/[0.05]"
                        style={{ width: safeInsets.right }}
                      />
                    )}

                    {/* Dynamic Island */}
                    {preset.bezel === "dynamic-island" && !landscape && (
                      <div
                        className="absolute left-1/2 -translate-x-1/2 rounded-full bg-black ring-1 ring-white/10"
                        style={{ top: 11, width: 126, height: 37 }}
                      />
                    )}
                    {preset.bezel === "dynamic-island" && landscape && (
                      <div
                        className="absolute top-1/2 -translate-y-1/2 rounded-full bg-black ring-1 ring-white/10"
                        style={{ left: 11, width: 37, height: 126 }}
                      />
                    )}

                    {/* Home Indicator */}
                    {safeInsets.bottom >= 20 && (
                      <div
                        className="absolute left-1/2 -translate-x-1/2 rounded-full bg-white/75"
                        style={{
                          bottom: 8,
                          width: preset.kind === "ipados" ? 200 : 134,
                          height: 5,
                        }}
                      />
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Right Companion Panel — Simulated iOS Lockscreen Widget */}
        <aside className="hidden lg:flex w-80 shrink-0 border-l border-white/10 bg-[#0d0d10] p-4 flex-col gap-5 overflow-y-auto">
          <div>
            <h2 className="text-xs font-semibold uppercase tracking-wider text-white/50 mb-3">
              Lockscreen / Control Center
            </h2>
            <div className="rounded-3xl p-4 bg-white/[0.07] border border-white/10 backdrop-blur-xl shadow-2xl">
              <div className="flex items-center gap-3">
                {track?.thumb ? (
                  <img
                    src={track.thumb}
                    alt=""
                    className="w-12 h-12 rounded-xl object-cover bg-white/10 shrink-0"
                  />
                ) : (
                  <div className="w-12 h-12 rounded-xl bg-white/10 shrink-0" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold truncate">
                    {track?.title || "Not Playing"}
                  </div>
                  <div className="text-xs text-white/60 truncate">
                    {track?.artist || "Start playback in the preview"}
                  </div>
                </div>
              </div>

              <div className="mt-4">
                <input
                  type="range"
                  min={0}
                  max={duration > 0 ? duration : 1}
                  step={0.5}
                  value={Math.min(position, duration > 0 ? duration : 1)}
                  onChange={(e) => sendMediaAction("seekto", Number(e.target.value))}
                  className="w-full accent-white h-1 cursor-pointer"
                  aria-label="Simulated Lockscreen seek"
                />
                <div className="flex justify-between text-[11px] text-white/50 tabular-nums mt-1">
                  <span>{fmtSec(position)}</span>
                  <span>{fmtSec(duration)}</span>
                </div>
              </div>

              <div className="mt-3 flex items-center justify-center gap-6">
                <button
                  type="button"
                  onClick={() => sendMediaAction("previoustrack")}
                  className="p-2 rounded-full hover:bg-white/10 text-white/85"
                  aria-label="Previous track"
                >
                  <SkipBack className="w-5 h-5" />
                </button>
                <button
                  type="button"
                  onClick={() => sendMediaAction(playing ? "pause" : "play")}
                  className="p-2.5 rounded-full bg-white text-black hover:bg-white/90"
                  aria-label={playing ? "Pause" : "Play"}
                >
                  {playing ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5" />}
                </button>
                <button
                  type="button"
                  onClick={() => sendMediaAction("nexttrack")}
                  className="p-2 rounded-full hover:bg-white/10 text-white/85"
                  aria-label="Next track"
                >
                  <SkipForward className="w-5 h-5" />
                </button>
              </div>
            </div>
          </div>

          <div className="text-xs text-white/60 space-y-2 border-t border-white/10 pt-4">
            <h3 className="font-semibold uppercase tracking-wider text-white/50">Viewport Telemetry</h3>
            <div className="grid grid-cols-2 gap-y-1.5 text-[11px] tabular-nums">
              <span className="text-white/45">Platform</span>
              <span className="text-right font-mono">{preset.kind}</span>
              <span className="text-white/45">Logical size</span>
              <span className="text-right font-mono">{viewportW}×{baseH}</span>
              <span className="text-white/45">Safe Area T/B</span>
              <span className="text-right font-mono">{safeInsets.top} / {safeInsets.bottom}px</span>
              <span className="text-white/45">Safe Area L/R</span>
              <span className="text-right font-mono">{safeInsets.left} / {safeInsets.right}px</span>
            </div>
            <p className="text-[11px] text-white/40 pt-2 leading-relaxed">
              This workbench runs the real ByTune backend via{" "}
              <code className="text-white/60">dev-preview-server.mjs</code> and Vite HMR.
            </p>
          </div>
        </aside>
      </div>
    </div>
  );
}
