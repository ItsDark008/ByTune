/**
 * Multi-stage YouTube Music matching pipeline & resilient pagination (backend/services/spotify.ts):
 * - Stage 1 tries primary queries then extended queries (secondary artist, album, Latin-folded) on "songs";
 * - Stage 2 falls back to "all" and Stage 3 to "videos" (including "Artist - Title" video titles);
 * - `force = true` bypasses cached misses; transient search errors retry and never cache false misses;
 * - playlist pagination advances by raw item count (`read`) so episode-only middle pages never truncate a playlist.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));

function loadSpotify(dir, searchPageImpl, fetchImpl) {
  const modules = new Map();
  const electron = {
    app: { getPath: () => dir },
    safeStorage: { isEncryptionAvailable: () => false },
    session: { fromPartition: () => ({ clearStorageData: async () => {} }) },
    BrowserWindow: { getAllWindows: () => [] },
  };
  function get(file) {
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} };
    modules.set(file, module);
    const { code } = transformSync(fs.readFileSync(file, "utf8"), { loader: "ts", format: "cjs" });
    vm.runInNewContext(code, {
      module, exports: module.exports, console, Buffer, URL, URLSearchParams, setTimeout, clearTimeout,
      crypto: globalThis.crypto, TextEncoder, TextDecoder, AbortSignal,
      fetch: fetchImpl ?? globalThis.fetch,
      process: { env: {}, on() {} },
      require(name) {
        if (name === "../host") return { hostApp: electron.app, hostSafeStorage: electron.safeStorage, hostSession: electron.session };
        if (name === "#runtime-default") return get(path.join(root, "backend", "runtime", "node-runtime.ts"));
        if (name === "./music-service") return { searchPage: searchPageImpl };
        if (name.startsWith(".")) return get(path.resolve(path.dirname(file), `${name}.ts`));
        return require(name);
      },
    }, { filename: file });
    return module.exports;
  }
  const transition = get(path.join(root, "backend", "services", "data-transition.ts"));
  transition.initializeOwner();
  return {
    spotify: get(path.join(root, "backend", "services", "spotify.ts")),
    disk: get(path.join(root, "backend", "services", "persist.ts")),
  };
}

test("multi-stage matching finds tracks via secondary artist, video fallback, and force-retry bypasses cached misses", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bytune-spmatch-"));
  const seen = [];
  let allowRetrySong = false;
  const searchPage = async (q, filter) => {
    seen.push(`${filter}:${q}`);
    if (filter === "songs" && q === "Kesariya Arijit Singh") {
      return {
        rows: [{ kind: "track", song: { id: "vidKesariya", title: 'Kesariya (From "Brahmastra")', artist: "Arijit Singh", duration: 268, thumb: "" } }],
        continuation: null,
      };
    }
    if (filter === "videos" && q === "Rare Track Indie Band") {
      return {
        rows: [{ kind: "track", song: { id: "vidRare1234", title: "Indie Band - Rare Track (Official Music Video)", artist: "Indie Band Official", duration: 225, thumb: "" } }],
        continuation: null,
      };
    }
    if (filter === "songs" && q === "Later Track Some Artist" && allowRetrySong) {
      return {
        rows: [{ kind: "track", song: { id: "vidLater123", title: "Later Track", artist: "Some Artist", duration: 190, thumb: "" } }],
        continuation: null,
      };
    }
    return { rows: [], continuation: null };
  };

  const { spotify, disk } = loadSpotify(dir, searchPage);
  try {
    // 1. Extended query with secondary artist ("Pritam, Arijit Singh" → "Kesariya Arijit Singh")
    const kesariya = await spotify.matchSong({ title: 'Kesariya (From "Brahmastra")', artist: "Pritam, Arijit Singh", duration: 268 }, "");
    assert.equal(kesariya?.id, "vidKesariya");
    assert.ok(seen.includes("songs:Kesariya Arijit Singh"));

    // 2. Falls back to "videos" when "songs" and "all" have nothing, and parses "Artist - Title"
    const rare = await spotify.matchSong({ title: "Rare Track", artist: "Indie Band", duration: 200 }, "");
    assert.equal(rare?.id, "vidRare1234");
    assert.ok(seen.includes("videos:Rare Track Indie Band"));

    // 3. Cached miss is bypassed when force=true
    const miss = await spotify.matchSong({ title: "Later Track", artist: "Some Artist", duration: 190 }, "");
    assert.equal(miss, null);
    allowRetrySong = true;
    const stillCached = await spotify.matchSong({ title: "Later Track", artist: "Some Artist", duration: 190 }, "");
    assert.equal(stillCached, null, "normal lookup returns cached miss");
    const forced = await spotify.matchSong({ title: "Later Track", artist: "Some Artist", duration: 190 }, "", true);
    assert.equal(forced?.id, "vidLater123", "force=true bypasses cached miss");
  } finally {
    await disk.drainWrites();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("publicPlaylist paginates past 100 songs even when a page contains only non-track items", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bytune-sppage-"));
  const id = "37i9dQZF1DXcBWIGoYBM5M";
  const makeTrack = (n) => ({
    itemV2: {
      data: {
        __typename: "Track",
        uri: `spotify:track:${String(n).padStart(22, "0")}`,
        name: `Track ${n}`,
        artists: { items: [{ profile: { name: `Artist ${n}` } }] },
        trackDuration: { totalMilliseconds: 200_000 },
      },
    },
  });
  const makeEpisode = (n) => ({
    itemV2: { data: { __typename: "Episode", uri: `spotify:episode:${String(n).padStart(22, "0")}`, name: `Ep ${n}` } },
  });

  const offsets = [];
  const fakeFetch = async (url, init) => {
    if (String(url).includes("/embed/playlist/")) {
      const nextData = {
        props: {
          pageProps: {
            state: {
              data: { entity: { name: "Big Playlist", trackList: [{ title: "Track 0", subtitle: "Artist 0", uri: `spotify:track:${"0".repeat(22)}`, duration: 200_000 }] } },
              settings: { session: { accessToken: "anon-tok" } },
            },
          },
        },
      };
      return new Response(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script>`, { status: 200 });
    }
    const body = JSON.parse(init.body);
    const offset = body.variables.offset;
    offsets.push(offset);
    let items;
    if (offset === 0) items = Array.from({ length: 100 }, (_, i) => makeTrack(i));
    else if (offset === 100) items = Array.from({ length: 10 }, (_, i) => makeEpisode(i)); // 0 tracks, read=10!
    else items = Array.from({ length: 20 }, (_, i) => makeTrack(110 + i));
    return new Response(JSON.stringify({
      data: { playlistV2: { name: "Big Playlist", content: { totalCount: 130, items } } },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  const { spotify, disk } = loadSpotify(dir, async () => ({ rows: [], continuation: null }), fakeFetch);
  try {
    const pl = await spotify.publicPlaylist(`https://open.spotify.com/playlist/${id}`);
    assert.deepEqual(offsets, [0, 100, 110], "advanced by raw read count (100, then 10) instead of breaking on 0 tracks");
    assert.equal(pl.songs.length, 120, "all 120 tracks across all pages were collected");
    assert.equal(pl.songs[119].title, "Track 129");
  } finally {
    await disk.drainWrites();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("network errors during matching are rethrown (never cached as not found) and missing songs are capped at 4 searches", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bytune-sperr-"));
  let songsFail = true;
  let missingCalls = 0;
  const searchPage = async (q, filter) => {
    if (q.startsWith("Flaky Song")) {
      if (filter === "songs") {
        if (songsFail) throw new Error("network down");
        return {
          rows: [{ kind: "track", song: { id: "vidFlaky123", title: "Flaky Song", artist: "Flaky Artist", duration: 200, thumb: "" } }],
          continuation: null,
        };
      }
      // Even when fallback stages return empty instead of throwing, the earlier songs error must not be cached as a miss.
      return { rows: [], continuation: null };
    }
    missingCalls++;
    return { rows: [], continuation: null };
  };

  const { spotify, disk } = loadSpotify(dir, searchPage);
  try {
    await assert.rejects(
      () => spotify.matchSong({ title: "Flaky Song", artist: "Flaky Artist", duration: 200 }, ""),
      /network down/,
      "partial search failure throws instead of returning null",
    );
    songsFail = false;
    const recovered = await spotify.matchSong({ title: "Flaky Song", artist: "Flaky Artist", duration: 200 }, "");
    assert.equal(recovered?.id, "vidFlaky123", "not cached as a miss, so next call succeeds once network returns");

    // A genuinely missing song with multiple artists, album and diacritics must make at most 4 searches.
    const gone = await spotify.matchSong({ title: "Perché Mai", artist: "Guè, Marracash", album: "Madreperla", duration: 200 }, "");
    assert.equal(gone, null);
    assert.ok(missingCalls <= 4, `expected at most 4 searches for a missing song, got ${missingCalls}`);
  } finally {
    await disk.drainWrites();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("title-only search still runs within the 4-search cap even when album or second artist is present", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bytune-sptitle-"));
  const seen = [];
  const searchPage = async (q, filter) => {
    seen.push(`${filter}:${q}`);
    if (filter === "songs" && q === "Srivalli") {
      return {
        rows: [{ kind: "track", song: { id: "vidSrivalli", title: "Srivalli", artist: "Devi Sri Prasad", album: "Pushpa", duration: 224, thumb: "" } }],
        continuation: null,
      };
    }
    return { rows: [], continuation: null };
  };

  const { spotify, disk } = loadSpotify(dir, searchPage);
  try {
    const hit = await spotify.matchSong({ title: "Srivalli", artist: "Devi Sri Prasad", album: "Pushpa", duration: 224 }, "");
    assert.equal(hit?.id, "vidSrivalli", "finds song via title-only query even when an album is present");
    assert.deepEqual(seen, ["songs:Srivalli Devi Sri Prasad", "songs:Srivalli"], "found on the 2nd search, matching main");
  } finally {
    await disk.drainWrites();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
