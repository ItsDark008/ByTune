/**
 * Cross-platform surface for the renderer (Windows, iOS, iPadOS, Android, macOS, Linux).
 *
 * Keeps `platform` and `isWindows` exports backward compatible with existing
 * components while adding pure, testable platform & capability detection and
 * safe-area preview overrides.
 */
export type AppPlatform = "win32" | "ios" | "ipados" | "android" | "darwin" | "linux";

export interface PlatformCapabilities {
  supportsWindowControls: boolean;
  supportsPipWindow: boolean;
  supportsTray: boolean;
  supportsDiscordRpc: boolean;
  supportsLocalFileDrop: boolean;
  supportsSystemOutputPicker: boolean;
  usesNativeRoutePicker: boolean;
}

export interface PlatformInfo {
  platform: AppPlatform;
  isWindows: boolean;
  isMac: boolean;
  isLinux: boolean;
  isIOS: boolean;
  isIPad: boolean;
  isAndroid: boolean;
  isMobile: boolean;
  isDesktop: boolean;
  isTouch: boolean;
  capabilities: PlatformCapabilities;
}

export interface ResolvePlatformOptions {
  runtimePlatform?: string | null;
  queryPlatform?: string | null;
  userAgent?: string;
  maxTouchPoints?: number;
  coarsePointer?: boolean;
}

function normalizePlatform(raw: string | null | undefined): AppPlatform | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase();
  switch (v) {
    case "win32":
    case "windows":
      return "win32";
    case "ios":
    case "iphone":
    case "ipod":
      return "ios";
    case "ipados":
    case "ipad":
      return "ipados";
    case "android":
      return "android";
    case "darwin":
    case "mac":
    case "macos":
      return "darwin";
    case "linux":
      return "linux";
    default:
      return null;
  }
}

function detectPlatformFromUA(userAgent: string, maxTouchPoints: number): AppPlatform | null {
  if (!userAgent) return null;
  if (/\b(iPhone|iPod)\b/i.test(userAgent)) return "ios";
  if (/\biPad\b/i.test(userAgent)) return "ipados";
  // iPadOS 13+ Safari reports a desktop Macintosh UA with multi-touch support.
  if (/\bMacintosh\b/i.test(userAgent) && maxTouchPoints > 1) return "ipados";
  if (/\bMac OS X\b|\bMacintosh\b/i.test(userAgent)) return "darwin";
  if (/\bWindows\b/i.test(userAgent)) return "win32";
  if (/\bAndroid\b/i.test(userAgent)) return "android";
  if (/\bLinux\b/i.test(userAgent)) return "linux";
  return null;
}

export function resolvePlatformInfo(opts: ResolvePlatformOptions = {}): PlatformInfo {
  const fromQuery = normalizePlatform(opts.queryPlatform);
  const fromRuntime = normalizePlatform(opts.runtimePlatform);
  const maxTouchPoints = opts.maxTouchPoints ?? 0;
  const fromUA = detectPlatformFromUA(opts.userAgent ?? "", maxTouchPoints);

  // The native side says "ios" on iPads too; only the web view tells them apart.
  const native = fromRuntime === "ios" && fromUA === "ipados" ? fromUA : fromRuntime;
  const resolved: AppPlatform = fromQuery ?? native ?? fromUA ?? "win32";

  const isWindows = resolved === "win32";
  const isMac = resolved === "darwin";
  const isLinux = resolved === "linux";
  const isIOS = resolved === "ios";
  const isIPad = resolved === "ipados";
  const isAndroid = resolved === "android";
  const isMobile = isIOS || isIPad || isAndroid;
  const isDesktop = !isMobile;
  const isTouch = isMobile || Boolean(opts.coarsePointer) || maxTouchPoints > 1;

  const capabilities: PlatformCapabilities = {
    supportsWindowControls: isWindows || isLinux,
    supportsPipWindow: isDesktop,
    supportsTray: isWindows || isLinux,
    supportsDiscordRpc: isDesktop,
    supportsLocalFileDrop: isDesktop,
    supportsSystemOutputPicker: isDesktop,
    usesNativeRoutePicker: isMobile,
  };

  return {
    platform: resolved,
    isWindows,
    isMac,
    isLinux,
    isIOS,
    isIPad,
    isAndroid,
    isMobile,
    isDesktop,
    isTouch,
    capabilities,
  };
}

function readBrowserPlatformOptions(): ResolvePlatformOptions {
  if (typeof window === "undefined") return {};
  const params = new URLSearchParams(window.location.search);
  const queryPlatform = params.get("platform");
  const injected = (window as { __BYTUNE_RUNTIME__?: { platform?: string } }).__BYTUNE_RUNTIME__;
  const bridge = (window as { bytune?: { platform?: string } }).bytune;
  const coarsePointer =
    typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  return {
    queryPlatform,
    runtimePlatform: injected?.platform ?? bridge?.platform ?? null,
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
    maxTouchPoints: typeof navigator !== "undefined" ? navigator.maxTouchPoints || 0 : 0,
    coarsePointer,
  };
}

const info = resolvePlatformInfo(readBrowserPlatformOptions());

export const platform: AppPlatform = info.platform;
export const isWindows: boolean = info.isWindows;
export const isMac: boolean = info.isMac;
export const isLinux: boolean = info.isLinux;
export const isIOS: boolean = info.isIOS;
export const isIPad: boolean = info.isIPad;
export const isAndroid: boolean = info.isAndroid;
export const isMobile: boolean = info.isMobile;
export const isDesktop: boolean = info.isDesktop;
export const isTouch: boolean = info.isTouch;
export const capabilities: PlatformCapabilities = info.capabilities;

function applySafeAreaPreviewOverrides(): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const params = new URLSearchParams(window.location.search);
  const rootStyle = document.documentElement.style;
  const map: Array<[string, string]> = [
    ["safeTop", "--safe-top"],
    ["safeBottom", "--safe-bottom"],
    ["safeLeft", "--safe-left"],
    ["safeRight", "--safe-right"],
  ];
  for (const [param, cssVar] of map) {
    const raw = params.get(param);
    if (raw === null) continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0 && n <= 120) {
      rootStyle.setProperty(cssVar, `${Math.round(n)}px`);
    }
  }
}

/** Android tells the page what its bars cover (MainActivity.kt). */
function followAndroidInsets(): void {
  const native = (window as { ByTuneInsets?: { get(): string } }).ByTuneInsets;
  if (!native) return;
  const apply = (): void => {
    const [top, right, bottom, left] = JSON.parse(native.get()) as number[];
    const style = document.documentElement.style;
    style.setProperty("--safe-top", `${top}px`);
    style.setProperty("--safe-right", `${right}px`);
    style.setProperty("--safe-bottom", `${bottom}px`);
    style.setProperty("--safe-left", `${left}px`);
  };
  window.addEventListener("bytune-insets", apply);
  apply();
}

if (typeof document !== "undefined") {
  const root = document.documentElement;
  const classMap: Record<AppPlatform, string> = {
    win32: "platform-windows",
    darwin: "platform-darwin",
    linux: "platform-linux",
    ios: "platform-ios",
    ipados: "platform-ipados",
    android: "platform-android",
  };
  root.classList.add(classMap[platform]);
  if (isMobile) root.classList.add("platform-mobile");
  if (isTouch) root.classList.add("platform-touch");
  applySafeAreaPreviewOverrides();
  if (isAndroid) followAndroidInsets();
}
