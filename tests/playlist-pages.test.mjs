import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { parseArtistPage, parsePlaylistContinuation, parsePlaylistShelf, parseRemotePlaylistPage, playlistBrowseId } from "../.test-build/ytm.mjs";

const row = (n) => ({
  musicResponsiveListItemRenderer: {
    playlistItemData: { videoId: `vid${String(n).padStart(8, "0")}` },
    flexColumns: [
      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: `Song ${n}` }] } } },
      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: `Artist ${n} • 3:30` }] } } },
    ],
  },
});
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i));

test("the artist's top songs preview carries the full playlist browse endpoint", () => {
  const browseEndpoint = { browseId: "VLOLAK5uy_artistSongs", params: "ggMCCAI%3D" };
  const shelf = { contents: range(1, 5), bottomEndpoint: { browseEndpoint } };
  const artistPage = (musicShelfRenderer) => ({
    contents: { singleColumnBrowseResultsRenderer: { tabs: [{
      tabRenderer: { content: { sectionListRenderer: { contents: [{ musicShelfRenderer }] } } },
    }] } },
  });
  const page = parseArtistPage(artistPage(shelf));
  assert.equal(page.songs.length, 5);
  assert.deepEqual(page.topSongsBrowse, { id: browseEndpoint.browseId, params: browseEndpoint.params });
  assert.equal(parseArtistPage(artistPage({ contents: shelf.contents })).topSongsBrowse, null);

  const playlist = { contents: { singleColumnBrowseResultsRenderer: { tabs: [{
    tabRenderer: { content: { sectionListRenderer: { contents: [
      { musicPlaylistShelfRenderer: { contents: range(1, 100) } },
      { musicShelfRenderer: { contents: [row(101)] } },
    ] } } },
  }] } } };
  assert.equal(parsePlaylistShelf(playlist)?.songs.length, 100);
  assert.equal(parsePlaylistShelf(playlist)?.songs.at(-1)?.title, "Song 100");
});

test("playlistBrowseId prefixes bare PL, OLAK5uy and RDCLAK5uy ids with VL without double-prefixing", () => {
  assert.equal(playlistBrowseId("PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf"), "VLPLrAXtmErZgOeiKm4sgNOknGvNjby9efdf");
  assert.equal(playlistBrowseId("OLAK5uy_k1234567890"), "VLOLAK5uy_k1234567890");
  assert.equal(playlistBrowseId("RDCLAK5uy_abc123"), "VLRDCLAK5uy_abc123");
  assert.equal(playlistBrowseId("VLPLrAXtmErZgOeiKm4sgNOknGvNjby9efdf"), "VLPLrAXtmErZgOeiKm4sgNOknGvNjby9efdf");
});

test("the artist's recent release comes from the discography and can be a single or album", () => {
  const release = (id, title, subtitle) => ({ musicTwoRowItemRenderer: {
    title: { runs: [{ text: title }] }, subtitle: { runs: [{ text: subtitle }] },
    navigationEndpoint: { browseEndpoint: { browseId: id } },
  } });
  const carousel = (title, ...contents) => ({ musicCarouselShelfRenderer: {
    header: { musicCarouselShelfBasicHeaderRenderer: { title: { runs: [{ text: title }] } } }, contents,
  } });
  const page = (...contents) => parseArtistPage({
    contents: { singleColumnBrowseResultsRenderer: { tabs: [{
      tabRenderer: { content: { sectionListRenderer: { contents } } },
    }] } },
  });
  const singles = carousel("Singles & EPs", release("MPREb_single", "New Single", "Single • 2026"));
  const unrelated = carousel("Featured on", release("MPREb_feature", "Compilation", "Album • 2027"));
  const older = carousel("Albums", release("MPREb_older", "Older Album", "2025"));
  const newer = carousel("Albums", release("MPREb_album", "New Album", "2026"));
  const summary = ({ recentReleases: [recentRelease] }) => [recentRelease?.id, recentRelease?.releaseType, recentRelease?.year];
  assert.deepEqual(summary(page(older, singles, unrelated)), ["MPREb_single", "Single", "2026"]);
  assert.deepEqual(summary(page(singles, newer, unrelated)), ["MPREb_album", "Album", "2026"]);
  assert.deepEqual(page(singles, newer).recentReleases.map((release) => release.id), ["MPREb_album", "MPREb_single"]);
  assert.deepEqual(page(unrelated).recentReleases, []);
});

test("a later same-year single wins by exact release date and keeps its YouTube browse ID", async (t) => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../backend/services/artist-release.ts", import.meta.url))],
    bundle: true, platform: "node", format: "cjs", write: false,
  });
  const module = { exports: {} };
  new Function("module", "exports", outputFiles[0].text)(module, module.exports);
  const release = (id, title, releaseType) => ({ id, title, releaseType, artist: "Test Artist", year: "2026", thumb: "" });
  const album = release("MPREb_album", "Spring", "Album");
  const single = release("MPREb_single", "Autumn", "Single");
  const fetch = t.mock.method(globalThis, "fetch", async (input) => {
    const term = new URL(input).searchParams.get("term");
    const results = term.endsWith("Spring") ? [
      { collectionName: "Spring", artistName: "Test Artist", releaseDate: "2026-03-06T08:00:00Z" },
    ] : term.endsWith("Autumn") ? [
      { collectionName: "Autumn", artistName: "Test Artist", releaseDate: "2026-01-06T08:00:00Z" },
      { collectionName: "Autumn - Single", artistName: "Different Artist", releaseDate: "2026-01-06T08:00:00Z" },
      { collectionName: "Autumn - Single", artistName: "Test Artist", releaseDate: "2026-10-09T07:00:00Z" },
    ] : [];
    return new Response(JSON.stringify({ results }));
  });
  const pick = (candidates) => module.exports.resolveRecentRelease(candidates, "IN");
  assert.equal((await pick([album, single])).id, single.id);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal((await pick([album, { ...single, year: "2025" }])).id, album.id);
  assert.equal(fetch.mock.callCount(), 2, "different years need no lookup");
  const undated = release("MPREb_unknown", "Undated", "Single");
  assert.equal((await pick([album, undated])).id, album.id);

  const description = [
    "Provided to YouTube by Test Label", "Track · Test Artist", "Undated - Single",
    "Released on: 2026-11-27", "Auto-generated by YouTube.",
  ].join("\n");
  const youtubeDate = module.exports.youtubeReleaseDate;
  assert.equal(youtubeDate(description, album), null, "another release's metadata cannot date the album");
  assert.equal(youtubeDate(description.replace("Released on:", "Published:"), undated), null);
  assert.equal((await module.exports.resolveRecentRelease([album, undated], "IN", async (candidate) =>
    youtubeDate(description, candidate))).id, undated.id);
});

test("a playlist's later pages parse from both shapes YouTube sends", () => {
  const legacy = {
    continuationContents: {
      musicPlaylistShelfContinuation: {
        contents: range(101, 200),
        continuations: [{ nextContinuationData: { continuation: "TOKEN-3" } }],
      },
    },
  };
  const page2 = parsePlaylistContinuation(legacy);
  assert.equal(page2.songs.length, 100);
  assert.equal(page2.songs[0].title, "Song 101");
  assert.equal(page2.continuation, "TOKEN-3");

  const modern = {
    onResponseReceivedActions: [
      {
        appendContinuationItemsAction: {
          continuationItems: [
            ...range(201, 250),
            { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: "TOKEN-4" } } } },
          ],
        },
      },
    ],
  };
  const page3 = parsePlaylistContinuation(modern);
  assert.equal(page3.songs.length, 50);
  assert.equal(page3.songs[49].title, "Song 250");
  assert.equal(page3.continuation, "TOKEN-4");

  const last = parsePlaylistContinuation({ onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: range(251, 260) } }] });
  assert.equal(last.continuation, null, "the final page ends the loop");
});

test("songs on a later album page keep the album's artist", () => {
  // Album rows print no artist; a later page has no header to borrow it from.
  const bare = (n) => ({
    musicResponsiveListItemRenderer: {
      playlistItemData: { videoId: `trk${String(n).padStart(8, "0")}` },
      flexColumns: [{ musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: `Track ${n}` }] } } }],
    },
  });
  const page = parsePlaylistContinuation(
    { continuationContents: { musicPlaylistShelfContinuation: { contents: [bare(101), bare(102)] } } },
    { artistId: "UCband", artistName: "The Band", albumId: "MPREb_album", albumName: "Big Album" },
  );
  assert.deepEqual(
    page.songs.map((s) => [s.title, s.artist, s.artistId, s.albumId]),
    [
      ["Track 101", "The Band", "UCband", "MPREb_album"],
      ["Track 102", "The Band", "UCband", "MPREb_album"],
    ],
  );
});

test("a playlist page counts and lists every page, not just the first 100", () => {
  const first = {
    header: {
      musicResponsiveHeaderRenderer: {
        title: { runs: [{ text: "Big Mix" }] },
        subtitle: { runs: [{ text: "Playlist • 2024" }] },
      },
    },
    contents: {
      twoColumnBrowseResultsRenderer: {
        secondaryContents: {
          sectionListRenderer: {
            contents: [
              {
                musicPlaylistShelfRenderer: {
                  contents: [...range(1, 100), { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: "TOKEN-2" } } } }],
                },
              },
            ],
          },
        },
      },
    },
  };
  assert.equal(parsePlaylistShelf(first).continuation, "TOKEN-2", "the first page hands over the next token");
  const more = parsePlaylistContinuation({
    continuationContents: { musicPlaylistShelfContinuation: { contents: [row(100), ...range(101, 180)] } },
  }).songs;
  const page = parseRemotePlaylistPage(first, "VLbig", more);
  assert.equal(page.tracks.length, 180, "the repeated row 100 is kept once");
  assert.equal(page.tracks[179].title, "Song 180");
  assert.match(page.meta, /180 TRACKS/);
});
