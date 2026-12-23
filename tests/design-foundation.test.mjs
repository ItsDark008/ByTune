import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `export { useUI, hasBlockingOverlay } from "./src/stores/ui";`,
    resolveDir: root,
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  logLevel: "silent",
});
const uiUrl = `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`;
const { useUI, hasBlockingOverlay } = await import(uiUrl);

test("useUI.pushModal tracks stacked modals with idempotent release", () => {
  useUI.setState({ activeModals: 0, dialog: null, contextMenu: null, playlistPicker: null });
  assert.equal(hasBlockingOverlay(useUI.getState()), false);

  const releaseA = useUI.getState().pushModal();
  assert.equal(useUI.getState().activeModals, 1);
  assert.equal(hasBlockingOverlay(useUI.getState()), true);

  const releaseB = useUI.getState().pushModal();
  assert.equal(useUI.getState().activeModals, 2);

  // Calling releaseA twice must only decrement once.
  releaseA();
  releaseA();
  assert.equal(useUI.getState().activeModals, 1);
  assert.equal(hasBlockingOverlay(useUI.getState()), true);

  releaseB();
  assert.equal(useUI.getState().activeModals, 0);
  assert.equal(hasBlockingOverlay(useUI.getState()), false);
});

test("z-index token scale in tokens.css is strictly ascending without collisions", () => {
  const css = readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");
  const keys = [
    "--z-chrome",
    "--z-player",
    "--z-dropdown",
    "--z-popover",
    "--z-fullscreen",
    "--z-context",
    "--z-drop",
    "--z-banner",
    "--z-modal",
    "--z-toast",
    "--z-tooltip",
  ];
  const values = keys.map((key) => {
    const m = new RegExp(`${key}:\\s*(\\d+);`).exec(css);
    assert.ok(m, `Missing z-index token ${key}`);
    return Number(m[1]);
  });
  for (let i = 1; i < values.length; i++) {
    assert.ok(values[i] > values[i - 1], `${keys[i]} (${values[i]}) must be > ${keys[i - 1]} (${values[i - 1]})`);
  }
});

test("Balanced Native Glass invariants: opaque sheets have no backdrop-filter and menu-list keeps webkit scrollbars", () => {
  const surfaces = readFileSync(new URL("../src/styles/surfaces.css", import.meta.url), "utf8");
  const sheetBlock = /\.surface-sheet,\s*\.glass-strong\s*\{([^}]+)\}/.exec(surfaces);
  assert.ok(sheetBlock, "Missing .surface-sheet / .glass-strong rule");
  assert.equal(/backdrop-filter/i.test(sheetBlock[1]), false, "Opaque sheets must not declare backdrop-filter");
  assert.match(surfaces, /html\[data-visual-visible="false"\][^}]*\[class\*="backdrop-blur"\]/);
  assert.match(surfaces, /html\.reduce-blur[^}]*\[class\*="backdrop-blur"\]/);

  const indexCss = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
  const menuListBlock = /\.menu-list\s*\{([^}]+)\}/.exec(indexCss);
  assert.ok(menuListBlock, "Missing .menu-list rule");
  assert.equal(/scrollbar-width/i.test(menuListBlock[1]), false, ".menu-list must not set scrollbar-width in Chromium");

  const toastDrop = /@keyframes\s+toast-drop\s*\{([\s\S]*?)\n\}/.exec(indexCss);
  const toastLift = /@keyframes\s+toast-lift\s*\{([\s\S]*?)\n\}/.exec(indexCss);
  assert.ok(toastDrop && toastLift, "Missing toast keyframes");
  assert.equal(/blur\(/i.test(toastDrop[1]), false, "toast-drop must not animate filter: blur()");
  assert.equal(/blur\(/i.test(toastLift[1]), false, "toast-lift must not animate filter: blur()");
});

test("Phase 2 shell invariants: unified Modal migration, CoverGlow room skip, and NowPlaying layering", () => {
  const modalFiles = [
    "../src/components/primitives.tsx",
    "../src/components/ImageCrop.tsx",
    "../src/components/PlaylistPicker.tsx",
    "../src/components/MoveToDrive.tsx",
    "../src/components/AccountModals.tsx",
  ];
  for (const rel of modalFiles) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.equal(/backdrop-blur-\[3px\]/.test(src), false, `${rel} must not use nested backdrop-blur-[3px] scrim`);
    assert.match(src, /<Modal\b/, `${rel} should render through unified Modal primitive`);
  }

  const coverGlow = readFileSync(new URL("../src/components/CoverGlow.tsx", import.meta.url), "utf8");
  assert.match(coverGlow, /viewName === "room"/, "CoverGlow must skip RoomView");

  const nowPlaying = readFileSync(new URL("../src/components/NowPlaying.tsx", import.meta.url), "utf8");
  assert.match(nowPlaying, /z-fullscreen/, "NowPlaying must use z-fullscreen token");
  assert.match(nowPlaying, /<PlayerBar\s+embedded\s*\/>/, "NowPlaying must pass embedded to PlayerBar");
  assert.match(nowPlaying, /<LyricsTiming\b/, "NowPlaying must expose LyricsTiming control");
});

test("Phase 3 core view invariants: unified TrackRow adoption, monochrome PiP, and Replay/Settings alignment", () => {
  const trackRowUsers = [
    "../src/components/TrackList.tsx",
    "../src/views/PlaylistView.tsx",
    "../src/views/MatchedPlaylistView.tsx",
    "../src/views/DownloadsView.tsx",
    "../src/views/AlbumView.tsx",
    "../src/views/RemotePlaylistView.tsx",
    "../src/views/ArtistView.tsx",
    "../src/views/SearchView.tsx",
  ];
  for (const rel of trackRowUsers) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.match(src, /<TrackRow\b/, `${rel} should render tracks via unified TrackRow`);
    assert.equal(/MoreVertical/.test(src), false, `${rel} should use MoreHorizontal consistently`);
  }

  const pip = readFileSync(new URL("../src/pip/PipApp.tsx", import.meta.url), "utf8");
  assert.equal(/#1ed760|#169c46/i.test(pip), false, "PipApp must not hardcode Spotify green hexes");
  assert.match(pip, /reduce-motion/, "PipApp must sync appearance classes");

  const replay = readFileSync(new URL("../src/views/ReplayView.tsx", import.meta.url), "utf8");
  assert.match(replay, /<Modal\b/, "ReplayView ShareSheet must use unified Modal");
  assert.match(replay, /<SegmentedControl\b/, "ReplayView PeriodSwitch must use SegmentedControl");

  const settings = readFileSync(new URL("../src/views/SettingsView.tsx", import.meta.url), "utf8");
  assert.match(settings, /<SegmentedControl\b/, "SettingsView Choice must use SegmentedControl");
});

test("Phase 5 & 6 invariants: unified Rooms primitives, shared room clock, zero dead CSS, and motion/visibility guards", () => {
  const roomView = readFileSync(new URL("../src/views/RoomView.tsx", import.meta.url), "utf8");
  assert.match(roomView, /<TrackRow\b/, "RoomView queue must use unified TrackRow");
  assert.match(roomView, /<Modal\b/, "RoomView HostSettingsModal must use unified Modal");
  assert.match(roomView, /<SegmentedControl\b/, "RoomView social tabs must use SegmentedControl");
  assert.match(roomView, /useRoomClock/, "RoomView must use shared useRoomClock ticker");

  const roomInvite = readFileSync(new URL("../src/components/RoomInviteModal.tsx", import.meta.url), "utf8");
  assert.match(roomInvite, /<Modal\b/, "RoomInviteModal must use unified Modal");

  const roomPerms = readFileSync(new URL("../src/components/RoomPermissionsPopover.tsx", import.meta.url), "utf8");
  assert.match(roomPerms, /<Popover\b/, "RoomPermissionsPopover must use unified Popover");

  const discordModal = readFileSync(new URL("../src/components/DiscordJoinModal.tsx", import.meta.url), "utf8");
  assert.match(discordModal, /<Modal\b/, "DiscordJoinModal must use unified Modal");

  const discordBanner = readFileSync(new URL("../src/components/DiscordJoinRequestBanner.tsx", import.meta.url), "utf8");
  assert.match(discordBanner, /z-banner/, "DiscordJoinRequestBanner must use z-banner token");
  assert.match(discordBanner, /surface-sheet/, "DiscordJoinRequestBanner must use opaque surface-sheet");

  const indexCss = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
  const surfacesCss = readFileSync(new URL("../src/styles/surfaces.css", import.meta.url), "utf8");
  const animationsCss = readFileSync(new URL("../src/styles/animations.css", import.meta.url), "utf8");
  for (const dead of [".player-glass", ".glass-strong-solid", ".top-fade"]) {
    assert.equal(indexCss.includes(dead), false, `Dead class ${dead} must not exist in src/index.css`);
    assert.equal(surfacesCss.includes(dead), false, `Dead class ${dead} must not exist in src/styles/surfaces.css`);
  }
  assert.match(animationsCss, /prefers-reduced-motion/, "animations.css must honor prefers-reduced-motion");
  assert.match(animationsCss, /reduce-motion/, "animations.css must honor html.reduce-motion");
});
