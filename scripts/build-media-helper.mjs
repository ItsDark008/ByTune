/**
 * Verifies / builds the Windows media-session helper (scripts/media-helper.cs)
 * into build/ByTuneMedia.exe. No-op elsewhere: the helper is Windows only
 * (src-tauri/src/media.rs).
 *
 * It's compiled with the C# compiler that ships with every Windows 10/11
 * (.NET Framework 4.x) — no SDK or Visual Studio needed — but that compiler
 * writes a different file every time, and antivirus reputation checks treat a
 * file they haven't seen as suspect (1.2.1's was flagged, issue #34). So the
 * helper that shipped in 1.2.1 is kept in build/ByTuneMedia.exe and reused for
 * as long as media-helper.cs is the source it was built from. When the source
 * changes, a fresh one is compiled; pin that one here before releasing.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** SHA-256 of build/ByTuneMedia.exe, and of the media-helper.cs it was compiled from (with LF line endings). */
const PINNED_EXE = "53ef5e54e690fbc7b186e0e364b3c90391bb9a26d9e56da3153f860730b07eda";
const PINNED_SOURCE = "25a1dfe5d8ef354bfa4160c24854e17aeba82205a0df438299c1c43f0452b1c9";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

if (process.platform === "win32") {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const out = path.join(root, "build", "ByTuneMedia.exe");
  const source = path.join(root, "scripts", "media-helper.cs");
  fs.mkdirSync(path.dirname(out), { recursive: true });

  if (sha256(fs.readFileSync(source, "utf8").replace(/\r\n/g, "\n")) === PINNED_SOURCE) {
    const exe = fs.readFileSync(out);
    // A pinned binary that doesn't match its hash is never shipped.
    if (sha256(exe) !== PINNED_EXE) throw new Error("build/ByTuneMedia.exe doesn't match its pinned SHA-256");
  } else {
    console.warn(
      "media-helper.cs changed, so ByTuneMedia.exe is compiled fresh. Before releasing, copy it to build/ and update both hashes in scripts/build-media-helper.mjs."
    );
    const windir = process.env.WINDIR || "C:\\Windows";
    const framework = path.join(windir, "Microsoft.NET", "Framework64", "v4.0.30319");
    const winmd = path.join(windir, "System32", "WinMetadata");
    execFileSync(
      path.join(framework, "csc.exe"),
      [
        "/nologo",
        "/target:winexe",
        "/optimize+",
        `/out:${out}`,
        ...["Windows.Foundation.winmd", "Windows.Media.winmd", "Windows.Storage.winmd"].map((f) => `/reference:${path.join(winmd, f)}`),
        ...["System.Runtime.dll", "System.Runtime.InteropServices.WindowsRuntime.dll", "System.Web.Extensions.dll"].map(
          (f) => `/reference:${path.join(framework, f)}`
        ),
        source,
      ],
      { stdio: "inherit" }
    );
  }
}
