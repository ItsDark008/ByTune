/**
 * Node.js implementation of `PlatformRuntime` for Desktop Tauri sidecar
 * (Windows / macOS / Linux) and the local PC dev preview server.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import {
  decryptBuffer,
  encryptBuffer,
  hostConfig,
  isEncryptionAvailable,
} from "../host";
import {
  getPlatformRuntime,
  hasPlatformRuntime,
  setPlatformRuntime,
  type PlatformRuntime,
  type RuntimeCompression,
  type RuntimeCrypto,
  type RuntimeFs,
  type RuntimePaths,
  type RuntimeSecrets,
} from "./types";

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

function toBuffer(data: string | Uint8Array): Buffer {
  return typeof data === "string"
    ? Buffer.from(data, "utf8")
    : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function toBase64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function createNodeFs(): RuntimeFs {
  return {
    existsSync: (p) => fs.existsSync(p),
    readFileSync: (p) => fs.readFileSync(p),
    readTextSync: (p) => fs.readFileSync(p, "utf8"),
    writeFileSync: (p, data) => {
      if (typeof data === "string") fs.writeFileSync(p, data, "utf8");
      else fs.writeFileSync(p, data);
    },
    readFile: async (p) => fs.promises.readFile(p),
    readText: (p) => fs.promises.readFile(p, "utf8"),
    writeFile: async (p, data) => {
      if (typeof data === "string") await fs.promises.writeFile(p, data, "utf8");
      else await fs.promises.writeFile(p, data);
    },
    mkdirSync: (p, recursive = true) => {
      fs.mkdirSync(p, { recursive });
    },
    mkdir: async (p, recursive = true) => {
      await fs.promises.mkdir(p, { recursive });
    },
    readdirSync: (p) => fs.readdirSync(p),
    readdir: (p) => fs.promises.readdir(p),
    stat: async (p) => {
      const s = await fs.promises.stat(p);
      return {
        size: s.size,
        mtimeMs: s.mtimeMs,
        isDirectory: s.isDirectory(),
        isFile: s.isFile(),
      };
    },
    renameSync: (from, to) => fs.renameSync(from, to),
    rename: (from, to) => fs.promises.rename(from, to),
    copyFileSync: (from, to) => fs.copyFileSync(from, to),
    unlinkSync: (p) => fs.unlinkSync(p),
    unlink: (p) => fs.promises.unlink(p),
    rm: (p, opts) => fs.promises.rm(p, opts),
    rmSync: (p, opts) => fs.rmSync(p, opts),
    truncate: (p, len = 0) => fs.promises.truncate(p, len),
  };
}

function createNodeCrypto(): RuntimeCrypto {
  return {
    sha1Hex: (data) => crypto.createHash("sha1").update(toBuffer(data)).digest("hex"),
    sha256Hex: (data) => crypto.createHash("sha256").update(toBuffer(data)).digest("hex"),
    sha256Base64Url: (data) =>
      toBase64Url(crypto.createHash("sha256").update(toBuffer(data)).digest()),
    hmacSha256: (key, data) =>
      crypto.createHmac("sha256", toBuffer(key)).update(toBuffer(data)).digest(),
    hmacSha1: (key, data) =>
      crypto.createHmac("sha1", toBuffer(key)).update(toBuffer(data)).digest(),
    randomBytes: (size) => crypto.randomBytes(size),
    randomUUID: () => crypto.randomUUID(),
    aesGcmSeal: (key, plaintext) => {
      const keyBuf = toBuffer(key);
      if (keyBuf.length !== 32) {
        throw new Error("AES-256-GCM key must be 32 bytes");
      }
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", keyBuf, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      // Format: [version=1 (1B)][iv (12B)][tag (16B)][ciphertext]
      return Buffer.concat([Buffer.from([1]), iv, tag, ciphertext]);
    },
    aesGcmOpen: (key, payload) => {
      const keyBuf = toBuffer(key);
      if (keyBuf.length !== 32) {
        throw new Error("AES-256-GCM key must be 32 bytes");
      }
      const buf = toBuffer(payload);
      if (buf.length < 1 + 12 + 16 || buf[0] !== 1) {
        throw new Error("Unsupported secret format");
      }
      const iv = buf.subarray(1, 13);
      const tag = buf.subarray(13, 29);
      const ciphertext = buf.subarray(29);
      const decipher = crypto.createDecipheriv("aes-256-gcm", keyBuf, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    },
  };
}

function createNodeCompression(): RuntimeCompression {
  return {
    gzipSync: (data) => zlib.gzipSync(toBuffer(data)),
    gunzipSync: (data, maxOutputLength) =>
      zlib.gunzipSync(
        toBuffer(data),
        maxOutputLength !== undefined ? { maxOutputLength } : undefined
      ),
    gzip: async (data) => (await gzipAsync(toBuffer(data))) as Uint8Array,
    gunzip: async (data, maxOutputLength) =>
      (await gunzipAsync(
        toBuffer(data),
        maxOutputLength !== undefined ? { maxOutputLength } : undefined
      )) as Uint8Array,
  };
}

function createNodeSecrets(): RuntimeSecrets {
  return {
    isAvailable: () => isEncryptionAvailable(),
    encryptString: (plaintext) => encryptBuffer(plaintext),
    decryptString: (payload) => decryptBuffer(toBuffer(payload)),
  };
}

export function createNodeRuntime(): PlatformRuntime {
  return {
    capabilities: {
      target: "node",
      supportsSidecar: true,
      supportsLocalHttpOAuth: true,
      supportsDiscordRpc: true,
      preferMp4Audio: false,
    },
    fs: createNodeFs(),
    crypto: createNodeCrypto(),
    compression: createNodeCompression(),
    secrets: createNodeSecrets(),
    fetch: (input, init) => globalThis.fetch(input, init),
    getPaths: () => ({ ...hostConfig().paths }),
    getLocale: () => hostConfig().locale,
    getCountryCode: () => hostConfig().countryCode,
    getVersion: () => hostConfig().version,
    isPackaged: () => hostConfig().isPackaged,
  };
}

export function defaultHostPaths(): RuntimePaths {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const userData = path.join(appData, "ByTune");
  return {
    userData,
    appData,
    downloads: path.join(home, "Downloads"),
    music: path.join(home, "Music"),
    appPath: process.cwd(),
  };
}

export function ensureNodeRuntime(): PlatformRuntime {
  if (!hasPlatformRuntime()) {
    const rt = createNodeRuntime();
    setPlatformRuntime(rt);
    return rt;
  }
  return getPlatformRuntime();
}

export function ensureDefaultRuntime(): PlatformRuntime {
  return ensureNodeRuntime();
}
