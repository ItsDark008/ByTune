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
    "--z-banner",
    "--z-fullscreen",
    "--z-context",
    "--z-drop",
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
});
