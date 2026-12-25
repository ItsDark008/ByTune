import test from "node:test";
import assert from "node:assert/strict";
import { parsePodcastEpisodes, parseSearchPage, parseSearchSuggestions } from "../.test-build/ytm.mjs";

const ARTIST_PAGE = { browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType: "MUSIC_PAGE_TYPE_ARTIST" } } };
const col = (runs) => ({ musicResponsiveListItemFlexColumnRenderer: { text: { runs } } });
const row = (videoId, columns) => ({ musicResponsiveListItemRenderer: { playlistItemData: { videoId }, flexColumns: columns } });

test("songs under an artist card are credited to that artist", () => {
  // The "All" tab's artist card lists top songs whose rows print only "Song • 3:35".
  const response = {
    contents: [
      {
        musicCardShelfRenderer: {
          title: { runs: [{ text: "Arijit Singh" }] },
          subtitle: { runs: [{ text: "Artist • 658M monthly audience" }] },
          onTap: { browseEndpoint: { browseId: "UCarijit", ...ARTIST_PAGE } },
          contents: [row("haareya0001", [col([{ text: "Haareya" }]), col([{ text: "Song • 3:35" }]), col([{ text: "93M plays" }])])],
        },
      },
      {
        musicShelfRenderer: {
          contents: [
            row("weekend0001", [
              col([{ text: "Weekend (feat. Miguel)" }]),
              col([
                { text: "Song • " },
                { text: "Mac Miller", navigationEndpoint: { browseEndpoint: { browseId: "UCmac", ...ARTIST_PAGE } } },
                { text: " • 3:30" },
              ]),
            ]),
          ],
        },
      },
    ],
  };
  const songs = parseSearchPage(response, "all").rows.filter((r) => r.kind === "track").map((r) => r.song);
  assert.deepEqual(
    songs.map((s) => [s.title, s.artist, s.artistId, s.duration]),
    [
      ["Haareya", "Arijit Singh", "UCarijit", 215],
      ["Weekend (feat. Miguel)", "Mac Miller", "UCmac", 210],
    ],
  );
});

test("a localized kind word is never the artist", () => {
  // Rows as YouTube Music sends them for hl=it: the All tab leads with "Brano", the Songs filter doesn't.
  const link = (name, id, pageType) => ({
    text: name,
    navigationEndpoint: { browseEndpoint: { browseId: id, browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType } } } },
  });
  const daftPunk = link("Daft Punk", "UCdaft", "MUSIC_PAGE_TYPE_ARTIST");
  const dot = { text: " • " };
  const brano = { text: "Brano" };
  const songsOf = (contents, filter) =>
    parseSearchPage({ contents }, filter).rows
      .filter((r) => r.kind !== "browse")
      .map(({ kind, song }) => [kind, song.title, song.artist, song.artistId]);

  assert.deepEqual(songsOf([
    { musicCardShelfRenderer: {
      title: { runs: [{ text: "Daft Punk" }] },
      subtitle: { runs: [{ text: "Artista" }, dot, { text: "72,4 Mln ascoltatori mensili" }] },
      onTap: daftPunk.navigationEndpoint,
      contents: [row("underCard01", [col([{ text: "Technologic" }]), col([brano, dot, { text: "4:45" }]), col([{ text: "109 Mln riproduzioni" }])])],
    } },
    { musicShelfRenderer: { contents: [
      row("linked00001", [col([{ text: "Within" }]), col([brano, dot, daftPunk]), col([{ text: "42 Mln riproduzioni" }])]),
      row("linked00002", [col([{ text: "Instant Crush" }]), col([brano, dot, daftPunk, { text: " e " }, link("Julian Casablancas", "UCjulian", "MUSIC_PAGE_TYPE_ARTIST")])]),
      row("unlinked001", [col([{ text: "Get Lucky" }]), col([brano, dot, { text: "Various Artists" }])]),
    ] } },
  ], "all"), [
    ["track", "Technologic", "Daft Punk", "UCdaft"],
    ["track", "Within", "Daft Punk", "UCdaft"],
    ["track", "Instant Crush", "Daft Punk e Julian Casablancas", "UCdaft"],
    ["track", "Get Lucky", "Various Artists", undefined],
  ]);

  // A song as the top result, its artist without a page; the rows under such a card open with the artist.
  assert.deepEqual(songsOf([{ musicCardShelfRenderer: {
    title: { runs: [{ text: "Get Lucky" }] },
    subtitle: { runs: [brano, dot, { text: "Briar Finch" }, dot, { text: "2:33" }] },
    onTap: { watchEndpoint: { videoId: "cardsong001" } },
    contents: [row("underSong01", [col([{ text: "Get Lucky (Live)" }]), col([daftPunk, dot, { text: "324 Mln di visualizzazioni" }, dot, { text: "2:45" }])])],
  } }], "all"), [
    ["top", "Get Lucky", "Briar Finch", undefined],
    ["track", "Get Lucky (Live)", "Daft Punk", "UCdaft"],
  ]);

  assert.deepEqual(songsOf([{ musicShelfRenderer: { contents: [
    row("filter00001", [col([{ text: "Da Funk" }]), col([daftPunk, dot, link("Homework", "MPREb_home", "MUSIC_PAGE_TYPE_ALBUM"), dot, { text: "5:29" }])]),
    row("filter00002", [col([{ text: "Get Lucky" }]), col([{ text: "Briar Finch" }, dot, { text: "Pulse Circuit" }, dot, { text: "2:33" }])]),
  ] } }], "songs"), [
    ["track", "Da Funk", "Daft Punk", "UCdaft"],
    ["track", "Get Lucky", "Briar Finch", undefined],
  ]);

  const [suggested] = parseSearchSuggestions({ contents: [
    row("suggest0001", [col([{ text: "Veridis Quo" }]), col([brano, dot, daftPunk, dot, { text: "116 Mln riproduzioni" }])]),
  ] }, "daft punk");
  assert.equal(suggested.track.artist, "Daft Punk");
});

test("podcast shows come back as podcasts, and their episodes play flagged as episodes", () => {
  const PODCAST_PAGE = { browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType: "MUSIC_PAGE_TYPE_PODCAST_SHOW_DETAIL_PAGE" } } };
  const results = parseSearchPage({
    contents: [{
      musicShelfRenderer: { contents: [{ musicResponsiveListItemRenderer: {
        navigationEndpoint: { browseEndpoint: { browseId: "MPSPPLabcdefghij", ...PODCAST_PAGE } },
        flexColumns: [col([{ text: "Huberman Lab" }]), col([{ text: "Andrew Huberman" }])],
      } }] },
    }],
  }, "podcasts");
  assert.deepEqual(results.rows.map((r) => [r.kind, r.item?.type, r.item?.title]), [["browse", "podcast", "Huberman Lab"]]);

  const page = {
    contents: [{ musicMultiRowListItemRenderer: {
      title: { runs: [{ text: "Episode one" }] },
      subtitle: { runs: [{ text: "84K views" }, { text: " • " }, { text: "2d ago" }] },
      description: { runs: [{ text: "We talk about sleep." }] },
      onTap: { watchEndpoint: { videoId: "arMMF0ISRRM" } },
    } }],
  };
  const { episodes } = parsePodcastEpisodes(page, { title: "Huberman Lab", author: "Andrew Huberman", thumb: "https://x/show.jpg" });
  assert.deepEqual(episodes.map((e) => [e.id, e.title, e.artist, e.album, e.episode, e.published, e.description, e.thumb]), [
    ["arMMF0ISRRM", "Episode one", "Andrew Huberman", "Huberman Lab", true, "2d ago", "We talk about sleep.", "https://x/show.jpg"],
  ]);
});
