/**
 * Unit tests for src/lib/qrSvg.ts, src/lib/roomPresets.ts, and the bounded failed-avatar FIFO cache
 * in src/lib/avatar.ts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const bundle = (rel) =>
  build({
    entryPoints: [fileURLToPath(new URL(rel, import.meta.url))],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  }).then((r) => import(`data:text/javascript;base64,${Buffer.from(r.outputFiles[0].text).toString("base64")}`));

const qrMod = bundle("../src/lib/qrSvg.ts");
const avMod = bundle("../src/lib/avatar.ts");
const presetsMod = bundle("../src/lib/roomPresets.ts");

test("qrSvg encodes room invite links into valid ISO/IEC 18004 matrices (finder, timing, dark module, quiet zone)", async () => {
  const { encodeQrMatrix, qrSvgPath } = await qrMod;

  // bytune://room/ABC234 is 20 bytes -> Version 2 (25x25)
  const m = encodeQrMatrix("bytune://room/ABC234");
  assert.equal(m.version, 2);
  assert.equal(m.size, 25);
  assert.equal(m.modules.length, 25 * 25);

  const at = (r, c) => m.modules[r * m.size + c];
  // Top-left 7x7 finder pattern outer ring & 3x3 center
  for (let i = 0; i < 7; i++) {
    assert.equal(at(0, i), 1, `top finder row 0 col ${i}`);
    assert.equal(at(6, i), 1, `top finder row 6 col ${i}`);
    assert.equal(at(i, 0), 1, `top finder row ${i} col 0`);
    assert.equal(at(i, 6), 1, `top finder row ${i} col 6`);
  }
  assert.equal(at(3, 3), 1, "top-left finder center");
  // Fixed dark module at (4*version + 9, 8) = (17, 8)
  assert.equal(at(4 * m.version + 9, 8), 1, "fixed dark module");
  // Timing pattern on row 6 (col 8..16 alternating dark/light)
  assert.equal(at(6, 8), 1);
  assert.equal(at(6, 9), 0);
  assert.equal(at(6, 10), 1);

  // SVG path output is deterministic and includes quiet zone
  const svg1 = qrSvgPath("bytune://room/ABC234", 2);
  const svg2 = qrSvgPath("bytune://room/ABC234", 2);
  assert.equal(svg1.viewBoxSize, 29);
  assert.equal(svg1.path, svg2.path);
  assert.match(svg1.path, /^M\d+,\d+h\d+v1h-\d+z/);

  // Shorter payload fits Version 1 (21x21); longer payload up to 78 bytes fits Version 4 (33x33); >78 throws
  assert.equal(encodeQrMatrix("ABC234").version, 1);
  assert.equal(encodeQrMatrix("x".repeat(78)).version, 4);
  assert.throws(() => encodeQrMatrix("x".repeat(79)), /too long/);
});

test("failed avatar URL cache enforces 64-entry FIFO eviction and deterministic gradient style", async () => {
  const {
    MAX_FAILED_AVATAR_URLS,
    rememberFailedAvatarUrl,
    isFailedAvatarUrl,
    clearFailedAvatarUrls,
    failedAvatarCacheSize,
    roomAvatarStyle,
  } = await avMod;

  clearFailedAvatarUrls();
  assert.equal(MAX_FAILED_AVATAR_URLS, 64);

  for (let i = 0; i < 70; i++) {
    rememberFailedAvatarUrl(`https://lh3.googleusercontent.com/a/u${i}=s96-c`);
  }
  assert.equal(failedAvatarCacheSize(), 64, "capped at 64 entries");
  assert.equal(isFailedAvatarUrl("https://lh3.googleusercontent.com/a/u0=s96-c"), false, "oldest evicted FIFO");
  assert.equal(isFailedAvatarUrl("https://lh3.googleusercontent.com/a/u5=s96-c"), false, "first 6 evicted");
  assert.equal(isFailedAvatarUrl("https://lh3.googleusercontent.com/a/u6=s96-c"), true, "6th kept");
  assert.equal(isFailedAvatarUrl("https://lh3.googleusercontent.com/a/u69=s96-c"), true, "newest kept");

  const a = roomAvatarStyle("user-1", "Alice");
  const b = roomAvatarStyle("user-1", "Alice Renamed");
  assert.equal(a.background, b.background, "gradient stays stable per userId");
  assert.equal(a.letter, "A");
  clearFailedAvatarUrls();
});

test("roomPresets resolves presets, role labels, and custom hex accent palettes", async () => {
  const { roomPresetFor, memberRoleLabel, customAccentPalette } = await presetsMod;

  assert.equal(roomPresetFor(15, false).label, "Everyone is DJ");
  assert.equal(roomPresetFor(13, false).label, "Collaborative");
  assert.equal(roomPresetFor(4, false).label, "Open queue");
  assert.equal(roomPresetFor(0, true).label, "Host only");
  assert.equal(roomPresetFor(3, false).label, "Custom");

  const room = { hostId: "u-host" };
  assert.equal(memberRoleLabel({ userId: "u-host", name: "A", lastSeenMs: 0 }, room, false), "Host");
  assert.equal(memberRoleLabel({ userId: "u-host", name: "A", lastSeenMs: 0 }, room, true), "Host · Away");
  assert.equal(memberRoleLabel({ userId: "u-2", name: "B", lastSeenMs: 0, role: "dj" }, room, false), "DJ");
  assert.equal(memberRoleLabel({ userId: "u-2", name: "B", lastSeenMs: 0, role: "listener" }, room, true), "Listener · Away");
  assert.equal(memberRoleLabel({ userId: "u-2", name: "B", lastSeenMs: 0, role: "member", permsOverride: 5 }, room, false), "Custom");

  const pal = customAccentPalette("#8F9BF4");
  assert.ok(pal && pal.background.split(" ").length === 3 && pal.accent.split(" ").length === 3);
  assert.equal(customAccentPalette("not-a-color"), null);
  assert.equal(customAccentPalette(null), null);
});
