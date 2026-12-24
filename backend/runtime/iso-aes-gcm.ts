/**
 * Pure synchronous AES-256-GCM (NIST FIPS 197 + SP 800-38D), zero `node:crypto`.
 *
 * Wire format matches BOTH Node (`node-runtime.ts`) and Rust (`mobile_bridge.rs`):
 *   `[version=1 (1B)][iv (12B)][tag (16B)][ciphertext]`
 */
import { bytesEqual, utf8Decode, utf8Encode } from "./iso";
import { randomBytes } from "./iso-crypto";

/* ------------------------------------------------------------------ */
/* AES-256 Block Cipher (FIPS 197)                                    */
/* ------------------------------------------------------------------ */

const SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]);

const RCON = new Uint8Array([0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40]);

function xtime(x: number): number {
  return ((x << 1) ^ ((x & 0x80) ? 0x1b : 0)) & 0xff;
}

function expandKey256(key: Uint8Array): Uint8Array {
  const rk = new Uint8Array(240); // 15 round keys * 16 bytes
  rk.set(key, 0);
  const t = new Uint8Array(4);
  for (let i = 8; i < 60; i++) {
    t[0] = rk[(i - 1) * 4];
    t[1] = rk[(i - 1) * 4 + 1];
    t[2] = rk[(i - 1) * 4 + 2];
    t[3] = rk[(i - 1) * 4 + 3];
    if (i % 8 === 0) {
      const tmp = t[0];
      t[0] = SBOX[t[1]] ^ RCON[i / 8 - 1];
      t[1] = SBOX[t[2]];
      t[2] = SBOX[t[3]];
      t[3] = SBOX[tmp];
    } else if (i % 8 === 4) {
      t[0] = SBOX[t[0]];
      t[1] = SBOX[t[1]];
      t[2] = SBOX[t[2]];
      t[3] = SBOX[t[3]];
    }
    for (let j = 0; j < 4; j++) {
      rk[i * 4 + j] = rk[(i - 8) * 4 + j] ^ t[j];
    }
  }
  return rk;
}

function aes256EncryptBlock(rk: Uint8Array, input: Uint8Array, out: Uint8Array): void {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] = input[i] ^ rk[i];

  for (let round = 1; round <= 14; round++) {
    // SubBytes
    for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]];
    // ShiftRows
    let t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
    t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
    // MixColumns (skip on final round)
    if (round < 14) {
      for (let c = 0; c < 16; c += 4) {
        const a0 = s[c], a1 = s[c + 1], a2 = s[c + 2], a3 = s[c + 3];
        const u = a0 ^ a1 ^ a2 ^ a3;
        s[c] ^= u ^ xtime(a0 ^ a1);
        s[c + 1] ^= u ^ xtime(a1 ^ a2);
        s[c + 2] ^= u ^ xtime(a2 ^ a3);
        s[c + 3] ^= u ^ xtime(a3 ^ a0);
      }
    }
    // AddRoundKey
    const off = round * 16;
    for (let i = 0; i < 16; i++) s[i] ^= rk[off + i];
  }
  out.set(s, 0);
}

/* ------------------------------------------------------------------ */
/* GHASH in GF(2^128) (NIST SP 800-38D)                               */
/* ------------------------------------------------------------------ */

function gfMul128(x: Uint8Array, y: Uint8Array, out: Uint8Array): void {
  const z = new Uint8Array(16);
  const v = new Uint8Array(y);
  for (let i = 0; i < 16; i++) {
    const xb = x[i];
    for (let bit = 7; bit >= 0; bit--) {
      if ((xb >> bit) & 1) {
        for (let k = 0; k < 16; k++) z[k] ^= v[k];
      }
      const lsb = v[15] & 1;
      for (let k = 15; k > 0; k--) {
        v[k] = (v[k] >>> 1) | ((v[k - 1] & 1) << 7);
      }
      v[0] = v[0] >>> 1;
      if (lsb) v[0] ^= 0xe1;
    }
  }
  out.set(z, 0);
}

function ghash(h: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const acc = new Uint8Array(16);
  const tmp = new Uint8Array(16);
  for (let off = 0; off < ciphertext.byteLength; off += 16) {
    const blockEnd = Math.min(off + 16, ciphertext.byteLength);
    for (let i = 0; i < blockEnd - off; i++) acc[i] ^= ciphertext[off + i];
    gfMul128(acc, h, tmp);
    acc.set(tmp);
  }
  // Length block: [aad_bits (64b BE = 0)][ct_bits (64b BE)]
  const lenBlock = new Uint8Array(16);
  const dv = new DataView(lenBlock.buffer);
  dv.setBigUint64(8, BigInt(ciphertext.byteLength) * 8n, false);
  for (let i = 0; i < 16; i++) acc[i] ^= lenBlock[i];
  gfMul128(acc, h, tmp);
  return tmp;
}

function inc32(counter: Uint8Array): void {
  for (let i = 15; i >= 12; i--) {
    counter[i] = (counter[i] + 1) & 0xff;
    if (counter[i] !== 0) break;
  }
}

function gctr(rk: Uint8Array, icb: Uint8Array, input: Uint8Array): Uint8Array {
  const out = new Uint8Array(input.byteLength);
  const cb = new Uint8Array(icb);
  const block = new Uint8Array(16);
  for (let off = 0; off < input.byteLength; off += 16) {
    aes256EncryptBlock(rk, cb, block);
    const end = Math.min(off + 16, input.byteLength);
    for (let i = off; i < end; i++) out[i] = input[i] ^ block[i - off];
    inc32(cb);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Public Seal / Open API                                             */
/* ------------------------------------------------------------------ */

export function aesGcmSeal(key: Uint8Array, plaintext: string, ivOverride?: Uint8Array): Uint8Array {
  if (key.byteLength !== 32) throw new Error("AES-256-GCM key must be 32 bytes");
  const iv = ivOverride ?? randomBytes(12);
  if (iv.byteLength !== 12) throw new Error("AES-256-GCM IV must be 12 bytes");
  const rk = expandKey256(key);
  const h = new Uint8Array(16);
  aes256EncryptBlock(rk, new Uint8Array(16), h);

  const j0 = new Uint8Array(16);
  j0.set(iv, 0);
  j0[15] = 1;

  const icb = new Uint8Array(j0);
  inc32(icb);
  const ciphertext = gctr(rk, icb, utf8Encode(plaintext));

  const s = ghash(h, ciphertext);
  const tag = gctr(rk, j0, s);

  // Format: [version=1 (1B)][iv (12B)][tag (16B)][ciphertext]
  const out = new Uint8Array(1 + 12 + 16 + ciphertext.byteLength);
  out[0] = 1;
  out.set(iv, 1);
  out.set(tag, 13);
  out.set(ciphertext, 29);
  return out;
}

export function aesGcmOpen(key: Uint8Array, payload: Uint8Array): string {
  if (key.byteLength !== 32) throw new Error("AES-256-GCM key must be 32 bytes");
  if (payload.byteLength < 1 + 12 + 16 || payload[0] !== 1) {
    throw new Error("Unsupported secret format");
  }
  const iv = payload.subarray(1, 13);
  const tag = payload.subarray(13, 29);
  const ciphertext = payload.subarray(29);

  const rk = expandKey256(key);
  const h = new Uint8Array(16);
  aes256EncryptBlock(rk, new Uint8Array(16), h);

  const j0 = new Uint8Array(16);
  j0.set(iv, 0);
  j0[15] = 1;

  const s = ghash(h, ciphertext);
  const expectedTag = gctr(rk, j0, s);
  if (!bytesEqual(expectedTag, tag)) {
    throw new Error("AES-256-GCM authentication failed");
  }

  const icb = new Uint8Array(j0);
  inc32(icb);
  const plaintext = gctr(rk, icb, ciphertext);
  return utf8Decode(plaintext);
}
