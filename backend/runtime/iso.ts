/**
 * Pure Web/JS isomorphic primitives shared by Desktop (Node sidecar),
 * PC Live Preview, and iOS/iPadOS Web Worker (`ios-worker.ts`).
 *
 * ZERO `node:*` imports, ZERO `Buffer` dependency.
 */
import { getPlatformRuntime, hasPlatformRuntime } from "./types";

let cachedEncoder: TextEncoder | null | undefined;
let cachedDecoder: TextDecoder | null | undefined;

function getEncoder(): TextEncoder | null {
  if (cachedEncoder === undefined) {
    cachedEncoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
  }
  return cachedEncoder;
}

function getDecoder(): TextDecoder | null {
  if (cachedDecoder === undefined) {
    cachedDecoder = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8", { fatal: false }) : null;
  }
  return cachedDecoder;
}

function pureUtf8Encode(str: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return new Uint8Array(out);
}

function pureUtf8Decode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; ) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.byteLength) {
      const b1 = bytes[i++] & 0x3f;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | b1);
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.byteLength) {
      const b1 = bytes[i++] & 0x3f;
      const b2 = bytes[i++] & 0x3f;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | (b1 << 6) | b2);
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.byteLength) {
      const b1 = bytes[i++] & 0x3f;
      const b2 = bytes[i++] & 0x3f;
      const b3 = bytes[i++] & 0x3f;
      const cp = ((b0 & 0x07) << 18) | (b1 << 12) | (b2 << 6) | b3;
      const adj = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff));
    } else {
      out += "\ufffd";
    }
  }
  return out;
}

export function utf8Encode(str: string): Uint8Array {
  const enc = getEncoder();
  return enc ? enc.encode(str) : pureUtf8Encode(str);
}

export function utf8Decode(bytes: Uint8Array): string {
  const dec = getDecoder();
  return dec ? dec.decode(bytes) : pureUtf8Decode(bytes);
}

export function utf8ByteLength(str: string): number {
  const enc = getEncoder();
  if (enc) return enc.encode(str).byteLength;
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
        continue;
      }
    }
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else bytes += 3;
  }
  return bytes;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.byteLength;
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i];
    const b = i + 1 < len ? bytes[i + 1] : 0;
    const c = i + 2 < len ? bytes[i + 2] : 0;
    const triplet = (a << 16) | (b << 8) | c;
    out += B64_CHARS[(triplet >> 18) & 0x3f];
    out += B64_CHARS[(triplet >> 12) & 0x3f];
    out += i + 1 < len ? B64_CHARS[(triplet >> 6) & 0x3f] : "=";
    out += i + 2 < len ? B64_CHARS[triplet & 0x3f] : "=";
  }
  return out;
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/[\r\n\s]+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!clean) return new Uint8Array(0);
  const padded = clean.length % 4 === 0 ? clean : clean + "=".repeat(4 - (clean.length % 4));
  let pad = 0;
  if (padded.endsWith("==")) pad = 2;
  else if (padded.endsWith("=")) pad = 1;
  const outLen = Math.floor((padded.length * 3) / 4) - pad;
  const out = new Uint8Array(outLen);
  let j = 0;
  for (let i = 0; i < padded.length; i += 4) {
    const c0 = b64Index(padded.charCodeAt(i));
    const c1 = b64Index(padded.charCodeAt(i + 1));
    const c2 = padded.charCodeAt(i + 2) === 61 ? 0 : b64Index(padded.charCodeAt(i + 2));
    const c3 = padded.charCodeAt(i + 3) === 61 ? 0 : b64Index(padded.charCodeAt(i + 3));
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (j < outLen) out[j++] = (n >> 16) & 0xff;
    if (j < outLen) out[j++] = (n >> 8) & 0xff;
    if (j < outLen) out[j++] = n & 0xff;
  }
  return out;
}

function b64Index(code: number): number {
  if (code >= 65 && code <= 90) return code - 65; // A-Z
  if (code >= 97 && code <= 122) return code - 71; // a-z
  if (code >= 48 && code <= 57) return code + 4; // 0-9
  if (code === 43) return 62; // +
  if (code === 47) return 63; // /
  return 0;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(b64url: string): Uint8Array {
  return base64ToBytes(b64url);
}

export function base64ToUtf8(b64: string): string {
  return utf8Decode(base64ToBytes(b64));
}

export function base64UrlToUtf8(b64url: string): string {
  return utf8Decode(base64UrlToBytes(b64url));
}

/* ------------------------------------------------------------------ */
/* Pure cross-platform path helpers (zero `node:path`)                */
/* ------------------------------------------------------------------ */

function detectSep(sample: string): "/" | "\\" {
  return sample.includes("\\") && !sample.includes("/") ? "\\" : "/";
}

export function pathNormalize(p: string): string {
  if (!p) return "";
  const isWinDrive = /^[a-zA-Z]:[\\/]/.test(p);
  const sep = isWinDrive ? "\\" : detectSep(p);
  let normalized = p.replace(/[\\/]+/g, "/");
  let prefix = "";
  if (isWinDrive) {
    prefix = normalized.slice(0, 2);
    normalized = normalized.slice(2);
  } else if (normalized.startsWith("//")) {
    prefix = "//";
    normalized = normalized.slice(2);
  } else if (normalized.startsWith("/")) {
    prefix = "/";
    normalized = normalized.slice(1);
  }
  const parts = normalized.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
      else if (!prefix) stack.push("..");
    } else {
      stack.push(part);
    }
  }
  const joined = prefix + (prefix === "/" || prefix === "//" ? "" : isWinDrive ? "/" : "") + stack.join("/");
  const result = joined || (prefix ? prefix : ".");
  return sep === "\\" ? result.replace(/\//g, "\\") : result;
}

export function pathJoin(...segments: string[]): string {
  const nonEmpty = segments.filter((s) => s.length > 0);
  if (nonEmpty.length === 0) return ".";
  const first = nonEmpty[0];
  const sep = detectSep(first);
  const joined = nonEmpty
    .map((seg, i) => {
      let s = seg.replace(/[\\/]+/g, "/");
      if (i > 0) s = s.replace(/^\/+/, "");
      if (i < nonEmpty.length - 1) s = s.replace(/\/+$/, "");
      return s;
    })
    .filter(Boolean)
    .join("/");
  const norm = pathNormalize(joined);
  return sep === "\\" ? norm.replace(/\//g, "\\") : norm;
}

export function pathDirname(p: string): string {
  if (!p) return ".";
  const sep = detectSep(p);
  const unified = p.replace(/[\\/]+/g, "/");
  const trimmed = unified.length > 1 ? unified.replace(/\/+$/, "") : unified;
  const idx = trimmed.lastIndexOf("/");
  if (idx === -1) return ".";
  if (idx === 0) return "/";
  if (/^[a-zA-Z]:$/.test(trimmed.slice(0, idx))) {
    return `${trimmed.slice(0, idx)}${sep}`;
  }
  const out = trimmed.slice(0, idx);
  return sep === "\\" ? out.replace(/\//g, "\\") : out;
}

export function pathBasename(p: string): string {
  if (!p) return "";
  const unified = p.replace(/[\\/]+/g, "/").replace(/\/+$/, "");
  const idx = unified.lastIndexOf("/");
  return idx === -1 ? unified : unified.slice(idx + 1);
}

export function pathExtname(p: string): string {
  const base = pathBasename(p);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot);
}

/* ------------------------------------------------------------------ */
/* Safe environment & fetch helpers                                   */
/* ------------------------------------------------------------------ */

export function envVar(name: string): string | undefined {
  if (hasPlatformRuntime()) {
    const val = getPlatformRuntime().env?.[name];
    if (typeof val === "string") return val;
  }
  if (typeof process !== "undefined" && process.env) {
    return process.env[name];
  }
  return undefined;
}

export function runtimeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (hasPlatformRuntime()) {
    return getPlatformRuntime().fetch(input, init);
  }
  return globalThis.fetch(input, init);
}
