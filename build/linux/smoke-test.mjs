/**
 * Linux package smoke test, run by CI (.github/workflows/build-linux.yml) on each package: starts
 * a packaged Ritmo on a throwaway profile under a virtual display and passes when
 *   - the main process is up (the stream proxy prints its port),
 *   - the window's page has loaded with the app's bridge, says it runs on Linux and has drawn the
 *     first screen (a fresh profile opens on the ways in), and
 *   - nothing crashed meanwhile.
 * Chromium's sandbox is left as the package sets it up: the AppImage's launcher keeps it on unless the
 * system refuses user namespaces; the deb relies on its AppArmor profile on Ubuntu 24.04 and newer.
 * With SMOKE_EXPECT_SANDBOX=1 the test also fails when Ritmo runs without it.
 *
 *   xvfb-run -a node build/linux/smoke-test.mjs <Ritmo binary or AppImage> [arguments…]
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const [exe, ...extra] = process.argv.slice(2);
if (!exe) {
  console.error("usage: smoke-test.mjs <executable> [arguments…]");
  process.exit(2);
}

const PORT = 9339;
const WAIT_MS = 90_000;
const FAILURES = [
  "A JavaScript error occurred in the main process",
  "[ritmo] uncaught exception",
  "[ritmo] unhandled rejection",
  "Cannot find module",
  "The SUID sandbox helper binary was found, but is not configured correctly",
  "No usable sandbox",
];

const profile = mkdtempSync(path.join(os.tmpdir(), "ritmo-smoke-"));
const child = spawn(exe, [`--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, ...extra], {
  env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1" },
  stdio: ["ignore", "pipe", "pipe"],
  // Its own process group, so the whole tree (AppImage runtime, Chromium's helpers) goes at the end.
  detached: true,
});
let out = "";
let exited = null;
child.stdout.on("data", (d) => (out += d));
child.stderr.on("data", (d) => (out += d));
child.on("exit", (code, signal) => (exited = code ?? signal ?? "unknown"));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const failure = () => FAILURES.find((f) => out.includes(f));

function finish(code, why) {
  console.log(`[smoke] ${code === 0 ? "PASS" : "FAIL"}: ${why}`);
  console.log(`[smoke] Ritmo's output, last 60 lines:\n${out.split(/\r?\n/).slice(-60).join("\n")}`);
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* gone */
    }
    rmSync(profile, { recursive: true, force: true });
    process.exit(code);
  }, 3000);
}

/** Polls `probe` until it returns something truthy; Ritmo exiting or printing a failure ends the wait. */
async function waitFor(what, probe) {
  const until = Date.now() + WAIT_MS;
  while (Date.now() < until) {
    if (exited !== null) throw new Error(`Ritmo exited (${exited}) while waiting for ${what}`);
    if (failure()) throw new Error(`"${failure()}" while waiting for ${what}`);
    const value = await probe().catch(() => null);
    if (value) return value;
    await sleep(500);
  }
  throw new Error(`no ${what} within ${WAIT_MS / 1000} s`);
}

/** Evaluates `expression` in the page over the DevTools protocol. */
async function evaluate(socketUrl, expression) {
  const ws = new WebSocket(socketUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("DevTools socket error"));
  });
  try {
    return await new Promise((resolve, reject) => {
      ws.onmessage = (event) => {
        const msg = JSON.parse(event.data);
        if (msg.id !== 1) return;
        if (msg.error || msg.result?.exceptionDetails) reject(new Error(JSON.stringify(msg.error ?? msg.result.exceptionDetails)));
        else resolve(msg.result.result.value);
      };
      ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
    });
  } finally {
    ws.close();
  }
}

/** The command lines of Ritmo's processes (its process group). */
function commandLines() {
  const lines = [];
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
    try {
      // /proc/<pid>/stat: "pid (comm) state ppid pgrp …", comm may hold spaces and parentheses.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const pgrp = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
      if (pgrp === child.pid) lines.push(readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" "));
    } catch {
      /* the process ended */
    }
  }
  return lines;
}

try {
  await waitFor("main process", async () => out.includes("[ritmo] stream proxy on 127.0.0.1:"));
  const page = await waitFor("window", async () => {
    const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    return targets.find((t) => t.type === "page" && /\/dist\/index\.html/.test(t.url) && !/window=pip/.test(t.url));
  });
  const screen = await waitFor("first screen", async () => {
    const s = await evaluate(
      page.webSocketDebuggerUrl,
      `({ bridge: !!window.ritmo, platform: window.ritmo?.platform, text: document.body?.innerText ?? "" })`
    );
    return s.bridge && /Continue with Google|Continue as guest/.test(s.text) ? s : null;
  });
  if (screen.platform !== "linux") throw new Error(`the app's bridge says it runs on ${screen.platform}`);
  await sleep(5000);
  if (exited !== null) throw new Error(`Ritmo exited (${exited}) after it started`);
  if (failure()) throw new Error(failure());
  const processes = commandLines();
  const sandboxed = processes.length > 0 && !processes.some((cmd) => cmd.includes("--no-sandbox"));
  console.log(`[smoke] ${processes.length} processes, Chromium's sandbox ${sandboxed ? "on" : "off"}`);
  if (process.env.SMOKE_EXPECT_SANDBOX === "1" && !sandboxed) throw new Error("Ritmo runs without Chromium's sandbox");
  finish(0, "Ritmo started on Linux and drew its first screen");
} catch (err) {
  finish(1, err instanceof Error ? err.message : String(err));
}
