/**
 * Electron-free compatibility adapter used when bundling business-logic modules
 * into the Tauri Node sidecar (Phases 2-3, before `electron/` is removed in
 * Phase 4). Zero Electron runtime dependency: every API delegates to `host.ts`
 * (Rust reverse-RPC and OS-keyring master key).
 */
import {
  callHost,
  decryptBuffer,
  encryptBuffer,
  getHostPath,
  hostConfig,
  isEncryptionAvailable,
} from "./host";

export const app = {
  getPath: (name: string): string => getHostPath(name),
  getAppPath: (): string => hostConfig().paths.appPath,
  get isPackaged(): boolean {
    return hostConfig().isPackaged;
  },
  getLocale: (): string => hostConfig().locale,
  getLocaleCountryCode: (): string => hostConfig().countryCode,
  getVersion: (): string => hostConfig().version,
  setAsDefaultProtocolClient: (): boolean => true,
};

export const safeStorage = {
  isEncryptionAvailable: (): boolean => isEncryptionAvailable(),
  encryptString: (plaintext: string): Buffer => encryptBuffer(plaintext),
  decryptString: (encrypted: Buffer): string => decryptBuffer(encrypted),
};

export const shell = {
  openExternal: (url: string): Promise<void> => callHost<void>("host:openExternal", url),
  showItemInFolder: (p: string): Promise<void> => callHost<void>("host:revealPath", p),
  openPath: (p: string): Promise<string> => callHost<string>("host:openPath", p),
};

export const dialog = {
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

/**
 * Local-art cover resizing fallback: `local-library.ts` falls back cleanly to
 * keeping JPEG/PNG covers up to KEEP_AS_IS_BYTES when `nativeImage` returns
 * empty, and Phase 3 can optionally delegate oversized cover resizing to Rust.
 */
export const nativeImage = {
  createFromBuffer: (_buf: Buffer) => ({
    isEmpty: () => true,
    getSize: () => ({ width: 0, height: 0 }),
    resize: () => ({ toJPEG: () => Buffer.alloc(0) }),
    toJPEG: () => Buffer.alloc(0),
  }),
};

/**
 * Stubs for `BrowserWindow` / `session` in `spotify.ts` & `apple-music.ts`
 * during Phase 2; Phase 3 replaces the sign-in flow with `auth_window.rs`
 * using Tauri's native WebView cookie APIs (`HttpOnly` safe).
 */
export const session = {
  fromPartition: (_partition: string) => ({
    clearStorageData: async (): Promise<void> => {
      await callHost("host:clearAuthStorage", _partition).catch(() => undefined);
    },
  }),
};

export class BrowserWindow {
  static getAllWindows(): BrowserWindow[] {
    return [];
  }
}

export default {
  app,
  safeStorage,
  shell,
  dialog,
  nativeImage,
  session,
  BrowserWindow,
};
