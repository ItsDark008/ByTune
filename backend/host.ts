/**
 * Host RPC bridge for the ByTune Node sidecar.
 *
 * Rust (src-tauri) owns all OS/window/dialog/keyring/WebView primitives and
 * launches this sidecar with NDJSON-RPC over stdin/stdout. This module holds
 * the boot configuration and provides reverse-RPC helpers back to Rust.
 */
import * as crypto from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";

export interface HostPaths {
  userData: string;
  appData: string;
  downloads: string;
  music: string;
  appPath: string;
}

export interface HostConfig {
  paths: HostPaths;
  isPackaged: boolean;
  version: string;
  locale: string;
  countryCode: string;
  /** Hex-encoded 32-byte AES-256-GCM key protected by OS keyring in Rust. */
  masterKeyHex?: string;
}

export interface HostTransport {
  callHost: (method: string, params: unknown[]) => Promise<unknown>;
  emitEvent: (event: string, payload?: unknown) => void;
}

function defaultPaths(): HostPaths {
  const home = os.homedir();
  const appData =
    process.platform === "win32"
      ? process.env.APPDATA || path.join(home, "AppData", "Roaming")
      : process.platform === "darwin"
        ? path.join(home, "Library", "Application Support")
        : process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
  const userData = path.join(appData, "ByTune");
  return {
    userData,
    appData,
    downloads: path.join(home, "Downloads"),
    music: path.join(home, "Music"),
    appPath: process.cwd(),
  };
}

let config: HostConfig = {
  paths: defaultPaths(),
  isPackaged: false,
  version: "1.4.5",
  locale: Intl.DateTimeFormat().resolvedOptions().locale || "en-US",
  countryCode: "",
};

let masterKey: Buffer | null = null;
let transport: HostTransport = {
  callHost: async (method) => {
    throw new Error(`Host transport not ready for ${method}`);
  },
  emitEvent: () => undefined,
};

export function configureHost(next: Partial<HostConfig>, nextTransport?: HostTransport): void {
  if (next.paths) config = { ...config, paths: { ...config.paths, ...next.paths } };
  if (typeof next.isPackaged === "boolean") config.isPackaged = next.isPackaged;
  if (typeof next.version === "string" && next.version) config.version = next.version;
  if (typeof next.locale === "string" && next.locale) config.locale = next.locale;
  if (typeof next.countryCode === "string") config.countryCode = next.countryCode;
  if (typeof next.masterKeyHex === "string" && /^[0-9a-f]{64}$/i.test(next.masterKeyHex)) {
    masterKey = Buffer.from(next.masterKeyHex, "hex");
  }
  if (nextTransport) transport = nextTransport;
}

export function hostConfig(): HostConfig {
  return config;
}

export function getHostPath(name: string): string {
  switch (name) {
    case "userData":
      return config.paths.userData;
    case "appData":
      return config.paths.appData;
    case "downloads":
      return config.paths.downloads;
    case "music":
      return config.paths.music;
    default:
      return config.paths.userData;
  }
}

export function isEncryptionAvailable(): boolean {
  return masterKey !== null;
}

/** Synchronous authenticated encryption using the OS-keyring-protected master key. */
export function encryptBuffer(plaintext: string): Buffer {
  if (!masterKey) throw new Error("Master key unavailable");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", masterKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Format: [version=1 (1B)][iv (12B)][tag (16B)][ciphertext]
  return Buffer.concat([Buffer.from([1]), iv, tag, ciphertext]);
}

/** Synchronous authenticated decryption matching `encryptBuffer`. */
export function decryptBuffer(payload: Buffer): string {
  if (!masterKey) throw new Error("Master key unavailable");
  if (payload.length < 1 + 12 + 16 || payload[0] !== 1) {
    throw new Error("Unsupported secret format");
  }
  const iv = payload.subarray(1, 13);
  const tag = payload.subarray(13, 29);
  const ciphertext = payload.subarray(29);
  const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export function callHost<T = unknown>(method: string, ...params: unknown[]): Promise<T> {
  return transport.callHost(method, params) as Promise<T>;
}

export function emitEvent(event: string, payload?: unknown): void {
  transport.emitEvent(event, payload);
}

/* ------------------------------------------------------------------ */
/* Host facades used by backend/services/*                            */
/* ------------------------------------------------------------------ */

export const hostApp = {
  getPath: (name: string): string => getHostPath(name),
  getAppPath: (): string => hostConfig().paths.appPath,
  get isPackaged(): boolean {
    return hostConfig().isPackaged;
  },
  getLocale: (): string => hostConfig().locale,
  getLocaleCountryCode: (): string => hostConfig().countryCode,
  getVersion: (): string => hostConfig().version,
  setAsDefaultProtocolClient: (..._args: unknown[]): boolean => true,
};

export const hostSafeStorage = {
  isEncryptionAvailable: (): boolean => isEncryptionAvailable(),
  encryptString: (plaintext: string): Buffer => encryptBuffer(plaintext),
  decryptString: (encrypted: Buffer): string => decryptBuffer(encrypted),
};

export const hostShell = {
  openExternal: (url: string): Promise<void> => callHost<void>("host:openExternal", url),
  showItemInFolder: (p: string): Promise<void> => callHost<void>("host:revealPath", p),
  openPath: (p: string): Promise<string> => callHost<string>("host:openPath", p),
};

export const hostDialog = {
  showSaveDialog: async (
    parentOrOpts: unknown,
    maybeOpts?: unknown
  ): Promise<{ canceled: boolean; filePath?: string }> => {
    const opts = maybeOpts ?? parentOrOpts;
    return callHost<{ canceled: boolean; filePath?: string }>("host:showSaveDialog", opts);
  },
  showOpenDialog: async (
    parentOrOpts: unknown,
    maybeOpts?: unknown
  ): Promise<{ canceled: boolean; filePaths: string[] }> => {
    const opts = maybeOpts ?? parentOrOpts;
    return callHost<{ canceled: boolean; filePaths: string[] }>("host:showOpenDialog", opts);
  },
};

export const hostNativeImage = {
  createFromBuffer: (_buf: Buffer) => ({
    isEmpty: () => true,
    getSize: () => ({ width: 0, height: 0 }),
    resize: (_opts?: unknown) => ({ toJPEG: (_quality?: number) => Buffer.alloc(0) }),
    toJPEG: (_quality?: number) => Buffer.alloc(0),
  }),
};

export const hostSession = {
  fromPartition: (partition: string) => ({
    clearStorageData: async (): Promise<void> => {
      await callHost("host:clearAuthStorage", partition).catch(() => undefined);
    },
  }),
};
