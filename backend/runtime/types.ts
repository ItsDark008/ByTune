/**
 * Cross-platform backend runtime abstraction (`PlatformRuntime`).
 *
 * Keeps `backend/services/*` decoupled from Node.js built-ins so the exact same
 * business logic runs inside:
 *   - Node 24 SEA sidecar on Desktop (Windows / macOS / Linux)
 *   - Dev preview server on PC (`scripts/dev-preview-server.mjs`)
 *   - In-process Web Worker + Rust/Swift bridge on iOS / iPadOS (Milestone 3)
 */

export type RuntimeTarget = "node" | "ios" | "ipados" | "android" | "web-preview";

export interface RuntimePaths {
  userData: string;
  appData: string;
  downloads: string;
  music: string;
  appPath: string;
}

export interface RuntimeCapabilities {
  target: RuntimeTarget;
  supportsSidecar: boolean;
  supportsLocalHttpOAuth: boolean;
  supportsDiscordRpc: boolean;
  preferMp4Audio: boolean;
}

export interface RuntimeStat {
  size: number;
  mtimeMs: number;
  isDirectory: boolean;
  isFile: boolean;
}

export interface RuntimeFs {
  existsSync(p: string): boolean;
  readFileSync(p: string): Uint8Array;
  readTextSync(p: string): string;
  writeFileSync(p: string, data: Uint8Array | string): void;
  readFile(p: string): Promise<Uint8Array>;
  readText(p: string): Promise<string>;
  writeFile(p: string, data: Uint8Array | string): Promise<void>;
  mkdirSync(p: string, recursive?: boolean): void;
  mkdir(p: string, recursive?: boolean): Promise<void>;
  readdirSync(p: string): string[];
  readdir?(p: string): Promise<string[]>;
  stat(p: string): Promise<RuntimeStat>;
  renameSync(from: string, to: string): void;
  rename(from: string, to: string): Promise<void>;
  copyFileSync(from: string, to: string): void;
  unlinkSync(p: string): void;
  unlink(p: string): Promise<void>;
  rm(p: string, opts?: { recursive?: boolean; force?: boolean }): Promise<void>;
  rmSync(p: string, opts?: { recursive?: boolean; force?: boolean }): void;
  truncate(p: string, len?: number): Promise<void>;
}

export interface RuntimeCrypto {
  sha1Hex(data: string | Uint8Array): string;
  sha256Hex?(data: string | Uint8Array): string;
  sha256Base64Url(data: string | Uint8Array): string;
  hmacSha256(key: string | Uint8Array, data: string | Uint8Array): Uint8Array;
  hmacSha1(key: string | Uint8Array, data: string | Uint8Array): Uint8Array;
  randomBytes(size: number): Uint8Array;
  randomUUID(): string;
  /** Authenticated encryption formatted as `[version=1 (1B)][iv (12B)][tag (16B)][ciphertext]`. */
  aesGcmSeal(key: Uint8Array, plaintext: string): Uint8Array;
  /** Authenticated decryption matching `aesGcmSeal`. */
  aesGcmOpen(key: Uint8Array, payload: Uint8Array): string;
}

export interface RuntimeCompression {
  gzipSync(data: Uint8Array): Uint8Array;
  gunzipSync(data: Uint8Array, maxOutputLength?: number): Uint8Array;
  gzip(data: Uint8Array): Promise<Uint8Array>;
  gunzip(data: Uint8Array, maxOutputLength?: number): Promise<Uint8Array>;
}

export interface RuntimeSecrets {
  isAvailable(): boolean;
  encryptString(plaintext: string): Uint8Array;
  decryptString(payload: Uint8Array): string;
}

export interface RuntimePoTokenProvider {
  mint(visitorData: string): Promise<string | null>;
  invalidate(): void;
}

export interface RuntimeOAuthProvider {
  authorize(params: {
    authUrl: (redirectUri: string) => string;
    state: string;
    redirectUri?: string;
  }): Promise<{ code: string; redirect: string }>;
  cancel(): void;
  isConfigured(): boolean;
  clientId(): string;
  clientSecret(): string;
}

export interface PlatformRuntime {
  readonly capabilities: RuntimeCapabilities;
  readonly fs: RuntimeFs;
  readonly crypto: RuntimeCrypto;
  readonly compression: RuntimeCompression;
  readonly secrets: RuntimeSecrets;
  readonly env?: Readonly<Record<string, string>>;
  readonly poToken?: RuntimePoTokenProvider;
  readonly oauth?: RuntimeOAuthProvider;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  flushPendingWrites?(): Promise<void>;
  getPaths(): RuntimePaths;
  getLocale(): string;
  getCountryCode(): string;
  getVersion(): string;
  isPackaged(): boolean;
  onInnerTubeSession?(ctx: { visitorData?: string; poToken?: string; gl: string; hl: string }): void;
  onStreamResolved?(
    videoId: string,
    maxKbps: number | undefined,
    stream: {
      url: string;
      mime: string;
      lufs: number | null;
      itag?: number;
      clen?: number;
      durationSec?: number;
      client?: string;
    }
  ): void;
}

let activeRuntime: PlatformRuntime | null = null;

export function setPlatformRuntime(rt: PlatformRuntime): void {
  activeRuntime = rt;
}

export function hasPlatformRuntime(): boolean {
  return activeRuntime !== null;
}

export function getPlatformRuntime(): PlatformRuntime {
  if (!activeRuntime) {
    throw new Error("PlatformRuntime has not been initialized.");
  }
  return activeRuntime;
}
