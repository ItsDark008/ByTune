/**
 * Starts the ByTune PC Live Preview environment (`npm run preview:ios`):
 *   1. Bundles the dev sidecar (`dist-sidecar/sidecar.cjs`).
 *   2. Launches `scripts/dev-preview-server.mjs` and waits for `/health` ready.
 *   3. Launches Vite HMR dev server (optionally bound to 0.0.0.0 with `--lan`).
 */
import { execFileSync, spawn } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lan = process.argv.includes("--lan");
const previewPort = Number(process.env.BYTUNE_PREVIEW_PORT || 5174);
const vitePort = 5173;

function getLanIPv4() {
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const info of entries || []) {
      if (info.family === "IPv4" && !info.internal) return info.address;
    }
  }
  return null;
}

async function waitForHealth(timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${previewPort}/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.ready) return true;
      }
    } catch {
      /* retrying */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

console.log("[preview-ios] bundling dev sidecar...");
execFileSync(process.execPath, [path.join(root, "scripts", "build-sidecar.mjs"), "--bundle-only"], {
  cwd: root,
  stdio: "inherit",
});

const children = [];
let exiting = false;

function stopAll(exitCode = 0) {
  if (exiting) return;
  exiting = true;
  for (const child of children) {
    try {
      child.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  setTimeout(() => process.exit(exitCode), 500).unref();
}

process.on("SIGINT", () => stopAll(0));
process.on("SIGTERM", () => stopAll(0));

const backend = spawn(process.execPath, [path.join(root, "scripts", "dev-preview-server.mjs")], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, BYTUNE_PREVIEW_PORT: String(previewPort) },
});
children.push(backend);
backend.on("exit", (code) => {
  if (!exiting) stopAll(code || 1);
});

const ready = await waitForHealth();
if (!ready) {
  console.error("[preview-ios] preview backend did not become ready in time.");
  stopAll(1);
}

const viteCli = path.join(root, "node_modules", "vite", "bin", "vite.js");
const viteArgs = [viteCli];
if (lan) viteArgs.push("--host", "0.0.0.0");
viteArgs.push("--port", String(vitePort), "--strictPort");

const vite = spawn(process.execPath, viteArgs, {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, BYTUNE_PREVIEW_PORT: String(previewPort) },
});
children.push(vite);
vite.on("exit", (code) => {
  if (!exiting) stopAll(code || 0);
});

console.log("");
console.log("  ByTune iOS/iPadOS Live Preview Workbench:");
console.log(`  PC Workbench:  http://127.0.0.1:${vitePort}/?preview=ios`);
console.log(`  App Direct:    http://127.0.0.1:${vitePort}/?preview-app=1&platform=ios`);
if (lan) {
  const ip = getLanIPv4();
  if (ip) {
    console.log(`  iPhone/iPad:   http://${ip}:${vitePort}/`);
  }
}
console.log("");
