/**
 * Builds the ByTune Node sidecar (Option B1):
 *   - `--bundle-only` (dev mode): bundles `backend/entry.ts` into `dist-sidecar/sidecar.cjs`
 *     in <1s so Tauri dev runs it directly with `node`.
 *   - default / `--sea` (production): produces a Node 24 Single Executable Application
 *     at `src-tauri/binaries/bytune-sidecar-<target-triple>[.exe]`, inlining jsdom's internal
 *     assets (`default-stylesheet.css`) and stubbing `xhr-sync-worker.js` so `youtubei.js`,
 *     `jsdom` and `bgutils-js` run cleanly inside the standalone executable.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bundleOnly = process.argv.includes("--bundle-only");

try {
  process.loadEnvFile(path.join(root, ".env"));
} catch {
  /* no .env: guest-only or CI secrets */
}

const normalizeSupabaseUrl = (raw) =>
  String(raw ?? "").trim().replace(/\/+$/, "").replace(/\/rest\/v1$/i, "").replace(/\/+$/, "");

const supabaseUrl = normalizeSupabaseUrl(process.env.BYTUNE_SUPABASE_URL);
const supabaseKey = (process.env.BYTUNE_SUPABASE_KEY ?? "").trim();
const googleId = (process.env.BYTUNE_GOOGLE_CLIENT_ID ?? "").trim();
const googleSecret = (process.env.BYTUNE_GOOGLE_CLIENT_SECRET ?? "").trim();

if (!supabaseUrl || !supabaseKey) {
  if (process.env.BYTUNE_RELEASE === "1") {
    console.error("Release build without BYTUNE_SUPABASE_URL / BYTUNE_SUPABASE_KEY.");
    process.exit(1);
  }
  console.warn("[build-sidecar] No Supabase project set (.env): this build runs guest-only.");
}
if (!googleId || !googleSecret) {
  if (process.env.BYTUNE_RELEASE === "1") {
    console.error("Release build without BYTUNE_GOOGLE_CLIENT_ID / BYTUNE_GOOGLE_CLIENT_SECRET.");
    process.exit(1);
  }
  console.warn("[build-sidecar] No Google sign-in set (.env): Drive sync is off in this build.");
}

/**
 * esbuild plugin that:
 *  1. Stubs optional native `canvas` bindings probed dynamically by jsdom.
 *  2. Inlines jsdom's `default-stylesheet.css` so single-file/SEA bundles never need disk CSS.
 *  3. Replaces jsdom's `require.resolve("./xhr-sync-worker.js")` so SEA never probes for worker files.
 */
const sidecarPlugin = {
  name: "bytune-sidecar-sea",
  setup(b) {
    // Optional native canvas binding that jsdom probes dynamically.
    b.onResolve({ filter: /^canvas$/ }, () => ({ path: "canvas-stub", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "module.exports = {};", loader: "js" }));

    b.onLoad({ filter: /jsdom[\\/]lib[\\/]jsdom[\\/]living[\\/]css[\\/]helpers[\\/]computed-style\.js$/ }, (args) => {
      let src = fs.readFileSync(args.path, "utf8");
      const cssPath = path.resolve(path.dirname(args.path), "../../../browser/default-stylesheet.css");
      const css = fs.readFileSync(cssPath, "utf8");
      src = src.replace(
        /fs\.readFileSync\(\s*path\.resolve\(__dirname,\s*["']\.\.\/\.\.\/\.\.\/browser\/default-stylesheet\.css["']\)\s*,\s*\{\s*encoding:\s*["']utf-8["']\s*\}\s*\)/,
        JSON.stringify(css)
      );
      return { contents: src, loader: "js" };
    });

    b.onLoad({ filter: /jsdom[\\/]lib[\\/]jsdom[\\/]living[\\/]xhr[\\/]XMLHttpRequest-impl\.js$/ }, (args) => {
      let src = fs.readFileSync(args.path, "utf8");
      src = src.replace(/require\.resolve\(["']\.\/xhr-sync-worker\.js["']\)/g, '""');
      return { contents: src, loader: "js" };
    });

    // css-tree uses `createRequire(import.meta.url)` to load static JSON files,
    // which breaks in CJS/SEA bundles where `import.meta.url` is undefined.
    // Rewrite those to static ES imports so esbuild inlines the JSON directly.
    b.onLoad({ filter: /css-tree[\\/]lib[\\/](data-patch|data|version)\.js$/ }, (args) => {
      let src = fs.readFileSync(args.path, "utf8");
      if (src.includes("createRequire")) {
        src = src
          .replace(/import\s*\{\s*createRequire\s*\}\s*from\s*['"]module['"];?\s*/g, "")
          .replace(/const\s+require\s*=\s*createRequire\(import\.meta\.url\);?\s*/g, "")
          .replace(/const\s+(\w+)\s*=\s*require\((['"][^'"]+\.json['"])\);?/g, "import $1 from $2;")
          .replace(/export\s+const\s*\{\s*version\s*\}\s*=\s*require\((['"][^'"]+\.json['"])\);?/g, "import _pkg from $1;\nexport const { version } = _pkg;");
      }
      return { contents: src, loader: "js" };
    });
  },
};

function targetTriple() {
  const targetFlagIdx = process.argv.indexOf("--target");
  if (targetFlagIdx !== -1 && process.argv[targetFlagIdx + 1]) return process.argv[targetFlagIdx + 1];
  if (process.env.TAURI_ENV_TARGET_TRIPLE) return process.env.TAURI_ENV_TARGET_TRIPLE;
  if (process.env.CARGO_BUILD_TARGET) return process.env.CARGO_BUILD_TARGET;
  const archMap = { x64: "x86_64", arm64: "aarch64", ia32: "i686" };
  const arch = archMap[process.arch] ?? process.arch;
  if (process.platform === "win32") return `${arch}-pc-windows-msvc`;
  if (process.platform === "darwin") return `${arch}-apple-darwin`;
  return `${arch}-unknown-linux-gnu`;
}

const outDir = path.join(root, "dist-sidecar");
fs.mkdirSync(outDir, { recursive: true });
const bundlePath = path.join(outDir, "sidecar.cjs");

await build({
  entryPoints: [path.join(root, "backend", "entry.ts")],
  bundle: true,
  platform: "node",
  target: "node24",
  format: "cjs",
  outfile: bundlePath,
  plugins: [sidecarPlugin],
  define: {
    "process.env.BYTUNE_SUPABASE_URL": JSON.stringify(supabaseUrl),
    "process.env.BYTUNE_SUPABASE_KEY": JSON.stringify(supabaseKey),
    "process.env.BYTUNE_GOOGLE_CLIENT_ID": JSON.stringify(googleId),
    "process.env.BYTUNE_GOOGLE_CLIENT_SECRET": JSON.stringify(googleSecret),
  },
  logLevel: "warning",
});

const bundleSizeMb = (fs.statSync(bundlePath).size / (1024 * 1024)).toFixed(2);
console.log(`[build-sidecar] bundled ${path.relative(root, bundlePath)} (${bundleSizeMb} MB)`);

if (bundleOnly) process.exit(0);

// Build Node 24 Single Executable Application (SEA)
const seaConfigPath = path.join(outDir, "sea-config.json");
const blobPath = path.join(outDir, "sea-prep.blob");
fs.writeFileSync(
  seaConfigPath,
  JSON.stringify(
    {
      main: bundlePath,
      output: blobPath,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
      execArgv: ["--max-old-space-size=256"],
      execArgvExtension: "none",
    },
    null,
    2
  ),
  "utf8"
);

execFileSync(process.execPath, ["--experimental-sea-config", seaConfigPath], {
  cwd: root,
  stdio: "inherit",
});

const binariesDir = path.join(root, "src-tauri", "binaries");
fs.mkdirSync(binariesDir, { recursive: true });
const ext = process.platform === "win32" ? ".exe" : "";
const triple = targetTriple();
const targetExe = path.join(binariesDir, `bytune-sidecar-${triple}${ext}`);

fs.copyFileSync(process.execPath, targetExe);

if (process.platform !== "win32") {
  fs.chmodSync(targetExe, 0o755);
}

if (process.platform === "darwin") {
  try {
    execFileSync("codesign", ["--remove-signature", targetExe], { stdio: "inherit" });
  } catch {
    /* unsigned node binary */
  }
}

// Inject SEA blob using postject
const postjectBin = path.join(
  root,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "postject.cmd" : "postject"
);
const postjectArgs = [
  targetExe,
  "NODE_SEA_BLOB",
  blobPath,
  "--sentinel-fuse",
  "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
  ...(process.platform === "darwin" ? ["--macho-segment-name", "NODE_SEA"] : []),
];

if (process.platform === "win32") {
  // On Windows invoke node on postject's CLI entry directly (avoids .cmd quoting pitfalls).
  const postjectCli = path.join(root, "node_modules", "postject", "dist", "cli.js");
  execFileSync(process.execPath, [postjectCli, ...postjectArgs], { cwd: root, stdio: "inherit" });
} else {
  execFileSync(postjectBin, postjectArgs, { cwd: root, stdio: "inherit" });
}

if (process.platform !== "win32") {
  fs.chmodSync(targetExe, 0o755);
}

if (process.platform === "darwin") {
  try {
    execFileSync("codesign", ["--sign", "-", targetExe], { stdio: "inherit" });
  } catch {
    /* ad-hoc sign optional */
  }
}

const exeSizeMb = (fs.statSync(targetExe).size / (1024 * 1024)).toFixed(2);
console.log(`[build-sidecar] SEA ready: ${path.relative(root, targetExe)} (${exeSizeMb} MB)`);
