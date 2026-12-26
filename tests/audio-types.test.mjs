/**
 * The one table of audio files Ritmo plays (electron/audio-types.ts), and the lists that must
 * repeat it outside the code: macOS's document types in package.json, the Windows installer's
 * "Open with" entries in build/installer.nsh and the Linux packages' MIME types. Also which launch
 * arguments are files to open.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { PLAYABLE_AUDIO, audioFilesIn, audioMime, isKnownAudio, isPlayableAudio, unplayableFormat } from "../.test-build/audio-types.mjs";

const playable = Object.keys(PLAYABLE_AUDIO).map((e) => e.slice(1)).sort();

test("what plays, and what is only recognised to say why it can't", () => {
  for (const f of ["a.mp3", "b.M4A", "c.flac", "d.opus", "e.webm", "f.wav", "g.ogg", "h.aac"]) assert.equal(isPlayableAudio(f), true, f);
  for (const f of ["a.wma", "b.aiff", "c.txt", "d", "e.mp4", "f.alac"]) assert.equal(isPlayableAudio(f), false, f);
  assert.equal(isKnownAudio("song.WMA"), true, "an unplayable format is still one the scan names");
  assert.equal(isKnownAudio("notes.txt"), false);
  assert.equal(audioMime("x.opus"), "audio/ogg");
  assert.equal(audioMime("x.m4a"), "audio/mp4");
});

test("unplayable formats are named by extension, and ALAC by its codec inside .m4a", () => {
  assert.equal(unplayableFormat("a.wma"), "WMA");
  assert.equal(unplayableFormat("a.aif"), "AIFF");
  assert.equal(unplayableFormat("a.aifc"), "AIFF");
  assert.equal(unplayableFormat("a.m4a", "alac"), "ALAC");
  assert.equal(unplayableFormat("a.m4a", "mpeg-4/aac"), null);
  assert.equal(unplayableFormat("a.mp3"), null);
});

test("Tauri bundle file associations list exactly the files Ritmo plays, as Viewer", () => {
  const conf = JSON.parse(fs.readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  const [docs] = conf.bundle.fileAssociations;
  assert.deepEqual([...docs.ext].sort(), playable);
  assert.equal(docs.role, "Viewer");
  // Windows keys the association by this name: a generic one would be shared with any other app that uses it.
  assert.equal(docs.name, "Ritmo.Audio");
});

test("Tauri deep-link plugin registers the ritmo:// scheme once", () => {
  const conf = JSON.parse(fs.readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  assert.deepEqual(conf.plugins["deep-link"].desktop.schemes, ["ritmo"]);
});

test("launch arguments: audio paths (Windows) and file:// URLs (Linux desktops) open; switches and links don't", () => {
  assert.deepEqual(
    audioFilesIn(["file:///home/me/Music/My%20Song.mp3", "--no-sandbox", "ritmo://room/ABC123", "file:///home/me/notes.txt", "/home/me/b.flac"], false),
    ["/home/me/Music/My Song.mp3", "/home/me/b.flac"]
  );
  assert.deepEqual(audioFilesIn(["C:\\Music\\a.mp3", "file:///C:/Music/B%C3%A9.m4a", "-flag"], true), ["C:\\Music\\a.mp3", "C:\\Music\\Bé.m4a"]);
  assert.deepEqual(audioFilesIn(["file://some-host/share/a.mp3"], false), [], "a file on another computer is no file here");
  assert.deepEqual(audioFilesIn(["song.WMA"], false), ["song.WMA"], "an unplayable format still opens, to say why it can't play");
});

test("the Windows installer offers Open with for exactly those files, without taking their default", () => {
  const nsh = fs.readFileSync(new URL("../build/installer.nsh", import.meta.url), "utf8");
  const listed = [...nsh.matchAll(/!insertmacro \$\{MACRO\} "([a-z0-9]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(listed, playable);
  // Only OpenWithProgids under each extension: writing the extension key's own default would take it over.
  assert.doesNotMatch(nsh, /Software\\Classes\\\.\$\{EXT\}" ""/);
});
