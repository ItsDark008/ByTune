/**
 * Browser / iOS Web Worker default runtime resolver (`#runtime-default`).
 * Zero `node:*` imports.
 */
import { getPlatformRuntime, type PlatformRuntime, type RuntimePaths } from "./types";

export function defaultHostPaths(): RuntimePaths {
  return {
    userData: "/data",
    appData: "/data",
    downloads: "/data/downloads",
    music: "/data/music",
    appPath: "/app",
  };
}

export function ensureDefaultRuntime(): PlatformRuntime {
  return getPlatformRuntime();
}
