import test from "node:test";
import assert from "node:assert/strict";
import { parsePlaylistFile, parsePlaylistFileAll, playlistToCsv, playlistToJson, playlistToM3u8, youtubePlaylistLink } from "../.test-build/playlist-share.mjs";

const songs = [
  { id: "dQw4w9WgXcQ", title: "Never", artist: "Rick", duration: 213, thumb: "", album: "Whenever" },
  { id: "local:abc", title: "Mine", artist: "Me", duration: 100, thumb: "", localPath: "C:\\Users\\me\\a.mp3" },
  { id: "9bZkp7q19f0", title: "Gangnam\nStyle", artist: "PSY", duration: 0, thumb: "" },
];

test("a playlist exported as M3U8 or JSON imports back the same songs, never local paths", () => {
  const m3u = playlistToM3u8("Road Trip", songs);
  assert.ok(!m3u.includes("local:") && !m3u.includes("C:\\"), "local files stay out");
  const fromM3u = parsePlaylistFile(m3u, "fallback");
  assert.equal(fromM3u.name, "Road Trip");
  assert.deepEqual(fromM3u.tracks.map((t) => [t.id, t.artist, t.title, t.duration]), [
    ["dQw4w9WgXcQ", "Rick", "Never", 213],
    ["9bZkp7q19f0", "PSY", "Gangnam Style", 0],
  ]);
  const json = playlistToJson("Road Trip", songs);
  assert.ok(!json.includes("localPath") && !json.includes("local:"));
  const fromJson = parsePlaylistFile(json, "fallback");
  assert.equal(fromJson.name, "Road Trip");
  assert.deepEqual(fromJson.tracks.map((t) => [t.id, t.album ?? null]), [
    ["dQw4w9WgXcQ", "Whenever"],
    ["9bZkp7q19f0", null],
  ]);
});

test("other players' playlists import their YouTube links and count the rest", () => {
  const foreign = [
    "#EXTM3U",
    "#EXTINF:180,Someone - Song",
    "https://youtu.be/dQw4w9WgXcQ",
    "#EXTINF:200,Local Thing",
    "C:\\Music\\track.mp3",
    "https://www.youtube.com/watch?v=9bZkp7q19f0&list=x",
  ].join("\r\n");
  const out = parsePlaylistFile(foreign, "My File");
  assert.equal(out.name, "My File");
  assert.deepEqual(out.tracks.map((t) => t.id), ["dQw4w9WgXcQ", "9bZkp7q19f0"]);
  assert.equal(out.skipped, 1);
  assert.deepEqual(parsePlaylistFile("{not json", "x").tracks, []);
  assert.equal(youtubePlaylistLink("VLPLabc"), "https://music.youtube.com/playlist?list=PLabc");
});

test("a shared file can't flood the library: 5000 songs at most, sane text and lengths", () => {
  const ids = Array.from({ length: 5001 }, (_, i) => `id${String(i).padStart(9, "0")}`);
  const big = JSON.stringify({ format: "bytune-playlist", name: "Huge", tracks: ids.map((id) => ({ id, title: "t", artist: "a", duration: 1e999 })) });
  const out = parsePlaylistFile(big, "x");
  assert.equal(out.tracks.length, 5000);
  assert.equal(out.skipped, 1);
  assert.equal(out.tracks[0].duration, 0, "Infinity is not a length");
  const long = parsePlaylistFile(`#EXTM3U\n#EXTINF:100,${"A".repeat(20000)} - Song\nhttps://youtu.be/dQw4w9WgXcQ\n`, "x");
  assert.equal(long.tracks[0].artist.length, 300);
});

test("JSON and CSV exports preserve rich metadata and missing songs while still excluding local files", () => {
  const rich = [
    { id: "dQw4w9WgXcQ", title: "Never, Ever", artist: "Rick", duration: 213, thumb: "https://lh3.googleusercontent.com/cover", album: 'Album "1"', explicit: true, artistId: "UC123" },
    { id: "local:abc", title: "Local File", artist: "Me", duration: 100, thumb: "localart://deadbeef12345678.jpg", localPath: "C:\\Music\\a.mp3" },
  ];
  const missing = [{ title: "Unreleased Track", artist: "Indie Artist", album: "Demo", duration: 190, spotifyId: "7bxaFZ1O3cHkgLKMsdC3xR" }];

  const json = playlistToJson("Complete", rich, missing);
  assert.ok(!json.includes("local:") && !json.includes("localPath") && !json.includes("localart://"));
  const parsedJson = parsePlaylistFile(json, "fallback");
  assert.equal(parsedJson.name, "Complete");
  assert.equal(parsedJson.tracks.length, 1);
  assert.equal(parsedJson.tracks[0].thumb, "https://lh3.googleusercontent.com/cover");
  assert.equal(parsedJson.tracks[0].explicit, true);
  assert.equal(parsedJson.tracks[0].artistId, "UC123");
  assert.deepEqual(parsedJson.missing, missing);

  const csv = playlistToCsv("Complete", rich, missing);
  assert.ok(!csv.includes("local:") && !csv.includes("C:\\"));
  assert.match(csv, /^Track Name,Artist Name\(s\),Album Name,Duration \(ms\),YouTube ID,YouTube URL,Status\n/);
  assert.ok(csv.includes('"Never, Ever",Rick,"Album ""1""",213000,dQw4w9WgXcQ,https://music.youtube.com/watch?v=dQw4w9WgXcQ,matched'));
  assert.ok(csv.includes("Unreleased Track,Indie Artist,Demo,190000,,,unmatched"));
});

test("non-YouTube M3U8 entries and generic/Spotify GDPR JSON files become unmatched songs instead of being lost", () => {
  const vlcM3u = [
    "#EXTM3U",
    "#PLAYLIST:Mixed Tape",
    "#EXTINF:266,Coldplay - Yellow",
    "https://open.spotify.com/track/3AJwUDP919kvQ9QcozQPxg",
    "#EXTINF:213,Rick - Never",
    "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
  ].join("\n");
  const fromM3u = parsePlaylistFile(vlcM3u, "fallback");
  assert.equal(fromM3u.name, "Mixed Tape");
  assert.deepEqual(fromM3u.tracks.map((t) => t.id), ["dQw4w9WgXcQ"]);
  assert.equal(fromM3u.skipped, 1);
  assert.deepEqual(fromM3u.unmatched, [
    { title: "Yellow", artist: "Coldplay", duration: 266, spotifyId: "3AJwUDP919kvQ9QcozQPxg" },
  ]);

  const gdprJson = JSON.stringify({
    playlists: [{
      name: "Spotify Backup",
      items: [{
        track: { trackName: "Blinding Lights", artistName: "The Weeknd", albumName: "After Hours", trackUri: "spotify:track:0VjIjW4GlUZAMYd2vXMi3b" },
      }],
    }],
  });
  const fromGdpr = parsePlaylistFile(gdprJson, "fallback");
  assert.equal(fromGdpr.name, "Spotify Backup");
  assert.deepEqual(fromGdpr.unmatched, [
    { title: "Blinding Lights", artist: "The Weeknd", album: "After Hours", duration: 0, spotifyId: "0VjIjW4GlUZAMYd2vXMi3b" },
  ]);
});

test("mixed M3U8 and generic JSON preserve exact file order in entries", () => {
  const m3u = [
    "#EXTM3U",
    "#PLAYLIST:Exact Order",
    "#EXTINF:200,Artist One - Song One",
    "C:\\Music\\one.mp3",
    "#EXTINF:213,Artist Two - Song Two",
    "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
    "#EXTINF:180,Artist Three - Song Three",
    "https://open.spotify.com/track/3AJwUDP919kvQ9QcozQPxg",
  ].join("\n");
  const fromM3u = parsePlaylistFile(m3u, "fallback");
  assert.deepEqual(fromM3u.entries.map((e) => [e.title, e.matchedTrack?.id ?? null]), [
    ["Song One", null],
    ["Song Two", "dQw4w9WgXcQ"],
    ["Song Three", null],
  ]);

  const mixedJson = JSON.stringify({
    name: "JSON Order",
    tracks: [
      { title: "First Unmatched", artist: "A" },
      { id: "dQw4w9WgXcQ", title: "Second Matched", artist: "B" },
      { title: "Third Unmatched", artist: "C" },
    ],
  });
  const fromJson = parsePlaylistFile(mixedJson, "fallback");
  assert.deepEqual(fromJson.entries.map((e) => [e.title, e.matchedTrack?.id ?? null]), [
    ["First Unmatched", null],
    ["Second Matched", "dQw4w9WgXcQ"],
    ["Third Unmatched", null],
  ]);
});

test("Spotify GDPR Playlist1.json with multiple playlists parses every playlist instead of dropping the rest", () => {
  const multi = JSON.stringify({
    playlists: [
      { name: "Playlist A", items: [{ track: { trackName: "Song A", artistName: "Artist A" } }] },
      { name: "Playlist B", items: [{ track: { trackName: "Song B1", artistName: "Artist B" } }, { track: { trackName: "Song B2", artistName: "Artist B" } }] },
    ],
  });
  const all = parsePlaylistFileAll(multi, "fallback");
  assert.equal(all.length, 2);
  assert.equal(all[0].name, "Playlist A");
  assert.deepEqual(all[0].entries.map((e) => e.title), ["Song A"]);
  assert.equal(all[1].name, "Playlist B");
  assert.deepEqual(all[1].entries.map((e) => e.title), ["Song B1", "Song B2"]);
});
