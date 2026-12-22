/**
 * Pure, zero-dependency QR Code (ISO/IEC 18004) SVG path encoder for short room invite URLs
 * (e.g. `bytune://room/ABC234`). Supports Versions 1–4 (single-block EC: V1-M, V2-M, V3-M, V4-L),
 * covering up to 78 UTF-8 bytes with a single compact SVG `<path>` element (zero extra DOM bloat).
 */

interface VersionSpec {
  version: number;
  size: number;
  maxBytes: number;
  dataCodewords: number;
  ecCodewords: number;
  /** Format info EC level bits: L = 0b01, M = 0b00 */
  ecLevelBits: number;
  alignCenter: number | null;
}

const VERSIONS: readonly VersionSpec[] = [
  { version: 1, size: 21, maxBytes: 14, dataCodewords: 16, ecCodewords: 10, ecLevelBits: 0b00, alignCenter: null },
  { version: 2, size: 25, maxBytes: 26, dataCodewords: 28, ecCodewords: 16, ecLevelBits: 0b00, alignCenter: 18 },
  { version: 3, size: 29, maxBytes: 42, dataCodewords: 44, ecCodewords: 26, ecLevelBits: 0b00, alignCenter: 22 },
  { version: 4, size: 33, maxBytes: 78, dataCodewords: 80, ecCodewords: 20, ecLevelBits: 0b01, alignCenter: 26 },
];

/* ---------------- GF(256) Reed-Solomon ---------------- */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

/* ---------------- Bit buffer & codewords ---------------- */

function buildCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  // Mode indicator: Byte (0100) + 8-bit length
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

  const capBits = spec.dataCodewords * 8;
  const term = Math.min(4, capBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(spec.dataCodewords);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data[byteIdx++] = b;
  }
  const pads = [0xec, 0x11];
  for (let p = 0; byteIdx < spec.dataCodewords; p++) {
    data[byteIdx++] = pads[p & 1];
  }

  const ec = rsRemainder(data, spec.ecCodewords);
  const all = new Uint8Array(data.length + ec.length);
  all.set(data, 0);
  all.set(ec, data.length);
  return all;
}

/* ---------------- Matrix construction & masking ---------------- */

function formatInfoBits(ecLevelBits: number, mask: number): number {
  const data = (ecLevelBits << 3) | mask;
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if ((rem >>> (i + 10)) & 1) rem ^= 0x537 << i;
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return ((r + c) & 1) === 0;
    case 1: return (r & 1) === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (((r >> 1) + Math.floor(c / 3)) & 1) === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0;
    default: return ((((r + c) % 2) + ((r * c) % 3)) & 1) === 0;
  }
}

function penaltyScore(grid: Uint8Array, size: number): number {
  let score = 0;
  // Rule 1: runs of >= 5 identical modules in rows & cols
  for (let r = 0; r < size; r++) {
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (grid[r * size + c] === grid[r * size + c - 1]) {
        runLen++;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        runLen = 1;
      }
    }
  }
  for (let c = 0; c < size; c++) {
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (grid[r * size + c] === grid[(r - 1) * size + c]) {
        runLen++;
        if (runLen === 5) score += 3;
        else if (runLen > 5) score += 1;
      } else {
        runLen = 1;
      }
    }
  }
  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = grid[r * size + c];
      if (v === grid[r * size + c + 1] && v === grid[(r + 1) * size + c] && v === grid[(r + 1) * size + c + 1]) {
        score += 3;
      }
    }
  }
  // Rule 4: dark/light balance
  let dark = 0;
  for (let i = 0; i < grid.length; i++) dark += grid[i];
  const pct = (dark * 100) / grid.length;
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

function drawFormat(grid: Uint8Array, size: number, fmt: number): void {
  for (let i = 0; i <= 5; i++) {
    const bit = (fmt >>> i) & 1;
    grid[8 * size + (size - 1 - i)] = bit;
    grid[i * size + 8] = bit;
  }
  grid[8 * size + (size - 7)] = (fmt >>> 6) & 1;
  grid[7 * size + 8] = (fmt >>> 6) & 1;
  grid[8 * size + (size - 8)] = (fmt >>> 7) & 1;
  grid[8 * size + 8] = (fmt >>> 7) & 1;
  grid[8 * size + 7] = (fmt >>> 8) & 1;
  grid[(size - 7) * size + 8] = (fmt >>> 8) & 1;
  for (let i = 9; i < 15; i++) {
    const bit = (fmt >>> i) & 1;
    grid[8 * size + (14 - i)] = bit;
    grid[(size - 15 + i) * size + 8] = bit;
  }
}

export interface QrMatrix {
  version: number;
  size: number;
  /** Row-major array of length `size * size` (1 = dark module, 0 = light module). */
  modules: Uint8Array;
}

/** Encodes a short string (up to 78 UTF-8 bytes) into a standard QR matrix. */
export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSIONS.find((v) => bytes.length <= v.maxBytes);
  if (!spec) throw new Error("QR payload is too long.");

  const { size, version, alignCenter, ecLevelBits } = spec;
  const base = new Uint8Array(size * size);
  const isFn = new Uint8Array(size * size);

  const setFn = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    base[r * size + c] = dark ? 1 : 0;
    isFn[r * size + c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (top: number, left: number): void => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFn(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, (i & 1) === 0);
    setFn(i, 6, (i & 1) === 0);
  }

  // Alignment pattern (Versions 2..4)
  if (alignCenter !== null) {
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        setFn(alignCenter + dr, alignCenter + dc, dist !== 1);
      }
    }
  }

  // Reserve format info strips + fixed dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) setFn(8, size - 1 - i, false);
  for (let i = 0; i < 7; i++) setFn(size - 1 - i, 8, false);
  setFn(4 * version + 9, 8, true);

  // Place codewords in standard zigzag
  const codewords = buildCodewords(bytes, spec);
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const r = upward ? size - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (isFn[r * size + c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        base[r * size + c] = bit;
      }
    }
    upward = !upward;
  }

  // Pick lowest-penalty mask among 0..7
  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = base;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = new Uint8Array(base);
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const idx = r * size + c;
        if (!isFn[idx] && maskBit(mask, r, c)) candidate[idx] ^= 1;
      }
    }
    drawFormat(candidate, size, formatInfoBits(ecLevelBits, mask));
    const score = penaltyScore(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestGrid = candidate;
    }
  }
  // Ensure format bits match winning mask
  drawFormat(bestGrid, size, formatInfoBits(ecLevelBits, bestMask));
  return { version, size, modules: bestGrid };
}

/**
 * Returns a single compact SVG path string (`d`) and square viewBox size (including quiet zone)
 * for rendering the QR code with minimal DOM overhead.
 */
export function qrSvgPath(text: string, quietZone = 2): { viewBoxSize: number; path: string; size: number } {
  const { size, modules } = encodeQrMatrix(text);
  const parts: string[] = [];
  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (!modules[r * size + c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < size && modules[r * size + c]) c++;
      const run = c - start;
      parts.push(`M${start + quietZone},${r + quietZone}h${run}v1h-${run}z`);
    }
  }
  return {
    size,
    viewBoxSize: size + quietZone * 2,
    path: parts.join(""),
  };
}
