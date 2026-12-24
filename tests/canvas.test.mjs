/**
 * The canvas lookup (electron/canvas.ts): how Apple's search hits are scored, and how an
 * Apple motion clip's HLS playlists lead to the one MP4 file a <video> can play.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { srcModule } from "./helpers/src-module.mjs";

const require = createRequire(import.meta.url);

/** canvas.ts with its relative imports (music-service, spotify) stubbed out: they pull in the app. */
async function load() {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../backend/services/canvas.ts", import.meta.url))],
    bundle: true, platform: "node", format: "cjs", write: false,
    plugins: [{ name: "stub", setup(b) {
      b.onResolve({ filter: /^\.\.?\// }, (a) => (a.path.includes("runtime/iso") ? undefined : { path: a.path, namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "exports.evictOldest = () => {};", loader: "js" }));
    } }],
  });
  fs.mkdirSync(".test-build", { recursive: true });
  const outfile = path.resolve(".test-build", "canvas.cjs");
  fs.writeFileSync(outfile, outputFiles[0].text);
  return require(outfile);
}
const { appleScore, hlsVariant, hlsSingleFile, artistArtworkFor } = await load();

test("Apple: the artist is a gate, the title and album score, compilations are out", () => {
  const hit = (name, artistName, albumName) => ({ name, artistName, albumName });
  const want = ["Blinding Lights", "The Weeknd", "After Hours"];
  assert.equal(appleScore(hit("Blinding Lights", "The Weeknd", "After Hours (Deluxe)"), ...want), 45);
  assert.equal(appleScore(hit("Blinding Lights", "The Weeknd", "After Hours"), "Blinding Lights", "The Weeknd"), 25, "no album known");
  assert.equal(appleScore(hit("Blinding Lights", "Someone Else", "After Hours"), ...want), null, "another artist's");
  assert.equal(appleScore(hit("Blinding Lights", "The Weeknd", "Today's Hits (DJ Mix)"), ...want), null, "a mix");
  assert.equal(appleScore(hit("Blinding Lights (Mixed)", "The Weeknd", "After Hours"), ...want), null);
  assert.ok(appleScore(hit("Blinding Lights (Remix)", "The Weeknd", "After Hours"), ...want) < 45, "a remix ranks below the original");
  assert.equal(appleScore(hit("Save Your Tears", "The Weeknd", "After Hours"), ...want), 20, "same album, another song: the title check stops it later");
  assert.equal(appleScore(hit("Daylight", "David Kushner", "Daylight - Single"), "Daylight", "David Kushner", "Daylight"), 45, "Apple's ' - Single'");
  assert.equal(
    appleScore(hit("Señorita", "Shawn Mendes & Camila Cabello", "Señorita - Single"), "Senorita", "Camila Cabello, Shawn Mendes", "Senorita"),
    45,
    "accents, and credits in any order"
  );
});

const MASTER = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=2615203,CODECS="avc1.640020",RESOLUTION=1080x1080,URI="https://cdn.example/iframes.m3u8"
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=2125654,BANDWIDTH=2499558,CODECS="avc1.64001f",RESOLUTION=768x768
https://cdn.example/a/clip_768.m3u8
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=1859556,BANDWIDTH=2177387,CODECS="hvc1.2.20000000.L123.B0",RESOLUTION=1080x1080
https://cdn.example/a/clip_hevc_1080.m3u8
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=6622443,BANDWIDTH=8385793,CODECS="avc1.640020",RESOLUTION=1080x1080
https://cdn.example/a/clip_1080_high.m3u8
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=3897254,BANDWIDTH=4635000,CODECS="avc1.640020",RESOLUTION=1080x1080
clip_1080_low.m3u8
`;

test("artist thumbnails use static editorial or profile artwork without fetching video playlists", async (t) => {
  const artist = "Motion Artist";
  const profileOnlyArtist = "Profile Only Artist";
  const image = (name) => ({ url: `https://is1-ssl.mzstatic.com/${name}/{w}x{h}bb.jpg`, width: 1200, height: 675 });
  const host = "https://a.itunes.apple.com";
  const masterUrl = `${host}/a/master.m3u8`;
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(url);
    if (url === "https://music.apple.com/us/browse") return new Response("/assets/index-demo.js");
    if (url === "https://music.apple.com/assets/index-demo.js") return new Response(`eyJ9.${payload}.signature`);
    const request = new URL(url);
    if (request.pathname.endsWith("/search")) {
      const name = request.searchParams.get("term");
      const id = name === artist ? "42" : "43";
      return Response.json({ results: { artists: { data: [{ id, attributes: { name, artwork: image("profile") } }] } } });
    }
    if (/\/artists\/(42|43)$/.test(request.pathname)) {
      return Response.json({ data: [{ attributes: {
        editorialArtwork: request.pathname.endsWith("/42") ? { centeredFullscreenBackground: image("background") } : undefined,
        editorialVideo: { motionArtistWide16x9: { video: masterUrl, previewFrame: image("preview") } },
      } }] });
    }
    if (url === masterUrl) return new Response(MASTER.replaceAll("https://cdn.example", host));
    if (url === `${host}/a/clip_768.m3u8`) {
      return new Response('#EXTM3U\n#EXT-X-MAP:URI="clip.mp4",BYTERANGE="40@0"\n#EXTINF:4\n#EXT-X-BYTERANGE:80@40\nclip.mp4');
    }
    return new Response(null, { status: 404 });
  });

  const still = await artistArtworkFor(artist, false);
  assert.equal(still.still, image("background").url.replace("{w}x{h}", "1200x675"));
  const profile = await artistArtworkFor(profileOnlyArtist, false);
  assert.equal(profile.still, image("profile").url.replace("{w}x{h}", "1200x675"));
  assert.equal(still.motion, null);
  assert.equal(requests.some((url) => url.endsWith(".m3u8")), false);

  const [header, thumbnail] = await Promise.all([artistArtworkFor(artist, true), artistArtworkFor(artist, false)]);
  assert.equal(header.still, still.still);
  assert.equal(header.motion, `${host}/a/clip.mp4`);
  assert.deepEqual(thumbnail, still);
  assert.equal(requests.filter((url) => new URL(url).pathname.endsWith("/artists/42")).length, 1);
});

test("Apple's HLS: the H.264 rendition with the most pixels, at its lowest rate", () => {
  assert.equal(hlsVariant(MASTER, "https://cdn.example/a/master.m3u8"), "https://cdn.example/a/clip_1080_low.m3u8");
  assert.equal(hlsVariant(MASTER, "https://cdn.example/a/master.m3u8", 1280 * 720), "https://cdn.example/a/clip_768.m3u8");
  assert.equal(hlsVariant(MASTER.replace(/avc1/g, "hvc1"), "https://cdn.example/a/master.m3u8"), null, "HEVC only");
  assert.equal(hlsVariant("#EXTM3U\n", "https://cdn.example/m.m3u8"), null);
});

test("Apple's HLS: one fragmented MP4 in byte ranges is the file a <video> plays", () => {
  const media = `#EXTM3U
#EXT-X-TARGETDURATION:5
#EXT-X-MAP:URI="clip_1080-.mp4",BYTERANGE="896@0"
#EXTINF:4.56667,
#EXT-X-BYTERANGE:1383327@896
clip_1080-.mp4
#EXTINF:3.86667,
#EXT-X-BYTERANGE:1038188@1384223
clip_1080-.mp4
#EXT-X-ENDLIST
`;
  const base = "https://cdn.example/a/clip_1080_low.m3u8";
  assert.equal(hlsSingleFile(media, base), "https://cdn.example/a/clip_1080-.mp4");
  assert.equal(hlsSingleFile(media.replace(/^clip_1080-\.mp4$/m, "seg1.m4s"), base), null, "separate segment files");
  assert.equal(hlsSingleFile(media.replace(/#EXT-X-MAP.*\n/, ""), base), null, "no init segment");
  assert.equal(hlsSingleFile(media, "http://cdn.example/a/x.m3u8"), null, "https only");
});

test("Motion clips on an iPhone, where MediaSource doesn't exist", (t) => {
  const { playFragmented } = srcModule("../src/lib/canvas");
  const video = () => Object.assign(new EventTarget(), { buffered: { length: 0 }, src: "" });
  const saved = { MediaSource: globalThis.MediaSource, ManagedMediaSource: globalThis.ManagedMediaSource };
  t.after(() => Object.assign(globalThis, saved));
  t.mock.method(URL, "createObjectURL", () => "blob:clip");
  t.mock.method(URL, "revokeObjectURL", () => undefined);
  delete globalThis.MediaSource;
  delete globalThis.ManagedMediaSource;

  const still = video();
  playFragmented(still, "https://cdn.example/clip.mp4")();
  assert.equal(still.src, "", "neither kind: no clip, and no crash");

  globalThis.ManagedMediaSource = class extends EventTarget {};
  const managed = video();
  playFragmented(managed, "https://cdn.example/clip.mp4")();
  assert.equal(managed.src, "blob:clip");
  assert.equal(managed.disableRemotePlayback, true, "a managed source never opens without it");

  globalThis.MediaSource = class extends EventTarget {};
  const desktop = video();
  playFragmented(desktop, "https://cdn.example/clip.mp4")();
  assert.equal(desktop.disableRemotePlayback, undefined, "desktop is unchanged");
});
