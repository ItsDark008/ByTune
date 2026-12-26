/**
 * The app is called Ritmo: the name of the project it was forked from stays out of every tracked file and
 * path, binaries included. Only the credits the GPL asks for keep it (NOTICE, and README's upstream lines).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const OLD = ["by", "tune"].join(""); // in two pieces, so this file passes its own check
const UPSTREAM = `rishiteja21/${OLD}`;

/** Whether a file's bytes hold the old name, as plain text or as UTF-16 (strings in a Windows program: a zero after each letter). */
const holdsOldName = (bytes) => bytes.toString("latin1").replaceAll("\0", "").toLowerCase().includes(OLD);

test("the old name is found in text and in UTF-16", () => {
  const name = OLD.toUpperCase();
  assert.ok(holdsOldName(Buffer.from(`x${name}x`)));
  assert.ok(holdsOldName(Buffer.from(name, "utf16le")));
  assert.ok(!holdsOldName(Buffer.from("Ritmo")));
});

test("no tracked file or path has the old name", () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 24 }).split("\0").filter(Boolean);
  assert.ok(tracked.length > 100, "git listed the repository");
  const left = tracked.filter((file) => {
    if (file.toLowerCase().includes(OLD)) return true;
    if (file === "NOTICE" || !existsSync(`${root}/${file}`)) return false;
    let bytes = readFileSync(`${root}/${file}`);
    if (file === "README.md") {
      const lines = bytes.toString("utf8").split("\n");
      bytes = Buffer.from(lines.filter((line) => !line.toLowerCase().includes(UPSTREAM)).join("\n"));
    }
    return holdsOldName(bytes);
  });
  assert.deepEqual(left, []);
});
