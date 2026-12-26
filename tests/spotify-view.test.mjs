/**
 * The Spotify pages (src/views/SpotifyView.tsx, MatchedPlaylistView.tsx) in jsdom with the real stores
 * and a mocked bridge, after their redesign into ByTune's collection pages:
 * - connected, the page leads with Spotify's own mark and a light of its green, names the account,
 *   and shows the playlists as stacks of their covers, Liked Songs first on a sleeve of its own; a stack
 *   opens its playlist, and its menu (and the header's) reach Spotify and the connection;
 * - not connected, it offers to connect;
 * - a Spotify playlist's page has its name before its songs arrive, then its songs' covers on the wall,
 *   lit rows with what YouTube Music had, the matching in the header, and Open in Spotify;
 * - an imported list keeps its own, unbranded look.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import React, { act } from "react";

// React DOM reads the environment when first loaded.
const environment = new JSDOM("<div></div>", { url: "http://localhost" });
globalThis.window = environment.window;
globalThis.document = environment.window.document;
globalThis.bytune = { readData: async () => null, writeData: async () => undefined };
const { createRoot } = await import("react-dom/client");

const require = createRequire(import.meta.url);
const { outputFiles } = await build({
  stdin: {
    contents: [
      `export { SpotifyView } from "./src/views/SpotifyView";`,
      `export { MatchedPlaylistView } from "./src/views/MatchedPlaylistView";`,
      `export { PlaylistView } from "./src/views/PlaylistView";`,
      `export { MySpaceView } from "./src/views/MySpaceView";`,
      `export { AppleMusicView } from "./src/views/AppleMusicView";`,
      `export { useSpotify } from "./src/lib/spotify";`,
      `export { importFromText } from "./src/lib/importSongs";`,
      `export { useUI } from "./src/stores/ui";`,
      `export { usePlayer } from "./src/stores/player";`,
      `export { useLibrary } from "./src/stores/library";`,
    ].join("\n"),
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "tsx",
  },
  bundle: true, platform: "node", format: "cjs", write: false, logLevel: "silent",
  loader: { ".svg": "text" },
  external: ["react", "react/jsx-runtime", "react-dom", "lucide-react"],
});
const module = { exports: {} };
new Function("require", "module", "exports", outputFiles[0].text)(require, module, module.exports);
const { SpotifyView, MatchedPlaylistView, PlaylistView, MySpaceView, AppleMusicView, useSpotify, importFromText, useUI, usePlayer, useLibrary } = module.exports;

globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

const HINDI = "37i9dQZF1DX0XUfTFmNBRM";
const SUII = "1A2B3C4D5E6F7G8H9I0JKL";
const ACCOUNT = { connected: true, name: "Rishi" };
const PLAYLISTS = [
  { id: "liked", name: "Liked Songs" },
  { id: HINDI, name: "Hindi", owner: "Rishi", thumb: "https://i.scdn.co/image/hindi" },
  { id: SUII, name: "Suii..", owner: "Someone", thumb: "https://i.scdn.co/image/suii" },
];
const song = (n) => ({ title: `Song ${n}`, artist: `Artist ${n}`, duration: 200, thumb: `https://i.scdn.co/image/song${n}` });
const track = (n) => ({ id: `yt${n}`, title: `Song ${n}`, artist: `Artist ${n}`, duration: 200, thumb: `https://lh3.googleusercontent.com/song${n}=w120-h120` });

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });

async function mount(node, { status = ACCOUNT, playlists = PLAYLISTS, bridge = {} } = {}) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const opened = [];
  window.open = (url) => {
    opened.push(url);
    return null;
  };
  window.bytune = {
    ...globalThis.bytune,
    spotifyStatus: async () => status,
    spotifyPlaylists: async () => playlists,
    ...bridge,
  };
  useSpotify.setState({ status, playlists, connecting: false });
  useUI.setState({ dialog: null, contextMenu: null });
  const root = createRoot(document.getElementById("root"));
  await act(async () => root.render(node));
  await settle();
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => [...document.querySelectorAll(sel)];
  return {
    $,
    $$,
    opened,
    press: (el) => act(async () => el.click()),
    /** Picks an item of the open context menu by its label. */
    pick: async (label) => {
      const item = useUI.getState().contextMenu?.items.find((i) => i.label === label);
      assert.ok(item, `the menu has "${label}" (it has ${useUI.getState().contextMenu?.items.map((i) => i.label).join(", ")})`);
      await act(async () => item.action());
    },
    menuLabels: () => useUI.getState().contextMenu?.items.map((i) => i.label) ?? [],
    close: async () => {
      await act(async () => root.unmount());
      dom.window.close();
    },
  };
}

test("connected: Spotify's mark, the account and its playlists as stacks, Liked Songs first on its own sleeve", async () => {
  const h = await mount(React.createElement(SpotifyView));
  try {
    const hero = h.$(".collection-hero");
    assert.equal(hero.querySelector("h1").textContent, "Spotify");
    assert.ok(hero.querySelector(".collection-hero-text svg"), "Spotify's own icon leads the header");
    assert.ok(hero.querySelector(".collection-light"), "with a light of its green");
    assert.match(hero.textContent, /Connected as Rishi/);
    assert.match(hero.textContent, /3 playlists in your account/);
    assert.ok(h.$$(".collection-hero button").some((b) => b.textContent === "Add playlist"), "a playlist link can be added as well");
    const tiles = h.$$(".cover-wall-tile").map((t) => t.style.backgroundImage);
    assert.ok(tiles.some((b) => b.includes("hindi")) && tiles.some((b) => b.includes("suii")), "the wall is the playlists' covers");

    const stacks = h.$$(".stack-card");
    assert.deepEqual(stacks.map((s) => s.querySelector(".stack-open").getAttribute("aria-label")), ["Open Liked Songs", "Open Hindi", "Open Suii.."]);
    assert.deepEqual(stacks.map((s) => s.querySelector("span.block").textContent), ["Liked on Spotify", "By you", "By Someone"]);
    assert.match(stacks[0].querySelector(".stack-sleeve").style.backgroundImage, /data:image\/svg\+xml/, "Liked Songs gets ByTune's own sleeve");

    await h.press(stacks[1].querySelector(".stack-open"));
    assert.deepEqual(useUI.getState().view, { name: "spotify", param: HINDI });

    await h.press(stacks[2].querySelector(".stack-menu"));
    await h.pick("Open in Spotify");
    assert.deepEqual(h.opened, [`https://open.spotify.com/playlist/${SUII}`]);
    await h.press(stacks[0].querySelector(".stack-menu"));
    await h.pick("Open in Spotify");
    assert.equal(h.opened[1], "https://open.spotify.com/collection/tracks", "Liked Songs opens your likes");

    await h.press(hero.querySelector("[aria-label='More options']"));
    assert.deepEqual(h.menuLabels(), ["Open Spotify", "Spotify in Settings", "Disconnect Spotify"]);
    await h.pick("Disconnect Spotify");
    assert.equal(useUI.getState().dialog?.title, "Disconnect Spotify?", "asks first");
    assert.ok(h.$$("p").some((p) => /isn't an official Spotify feature/.test(p.textContent)), "and says what reading Spotify this way means");
  } finally {
    useUI.setState({ dialog: null, contextMenu: null });
    await h.close();
  }
});

test("not connected: the page offers to connect, or to add a playlist by its link", async () => {
  const h = await mount(React.createElement(SpotifyView), { status: { connected: false }, playlists: [] });
  try {
    assert.equal(h.$("h1").textContent, "Spotify");
    assert.match(h.$(".collection-hero").textContent, /Not connected/);
    assert.ok(h.$$(".collection-hero button").some((b) => b.textContent === "Connect Spotify"));
    assert.ok(h.$$(".collection-hero button").some((b) => b.textContent === "Add playlist"));
    assert.equal(h.$$(".stack-card").length, 0);
  } finally {
    await h.close();
  }
});

test("a Spotify playlist: its name before its songs, then their covers, lit rows, the matching and Open in Spotify", async () => {
  let deliver;
  const queued = [];
  usePlayer.setState({ playQueue: (q, i) => queued.push([q.map((t) => t.id), i]) });
  const h = await mount(React.createElement(MatchedPlaylistView, { spotifyId: HINDI }), {
    bridge: {
      spotifyPlaylist: () => new Promise((r) => (deliver = r)),
      matchSong: async (s) => (s.title === "Song 2" ? null : track(Number(s.title.slice(5)))),
    },
  });
  try {
    const hero = h.$(".collection-hero");
    assert.equal(hero.querySelector("h1").textContent, "Hindi", "named from the library before the songs arrive");
    assert.match(hero.textContent, /Spotify playlist/);
    assert.ok(hero.querySelector(".collection-hero-text svg") && hero.querySelector(".collection-light"));
    assert.match(hero.textContent, /Reading the playlist from Spotify/);

    await act(async () => deliver({ name: "Hindi", owner: "Rishi", thumb: "https://i.scdn.co/image/hindi", songs: [song(1), song(2), song(3)], total: 3 }));
    await settle();
    await settle();
    assert.match(hero.textContent, /3 songs · By you/);
    assert.match(hero.textContent, /2 of 3 songs found on YouTube Music\. 1 isn't there\./);
    assert.equal(useUI.getState().dialog, null, "the account's own playlists are only looked at: no asking to keep them");
    assert.ok(h.$$(".cover-wall-tile").some((t) => t.style.backgroundImage.includes("song2")), "the songs' covers fill the wall");

    const rows = h.$$(".tl-row");
    assert.equal(rows.length, 3);
    assert.match(rows[1].textContent, /Not on YouTube Music/);
    assert.ok(rows[1].className.includes("opacity-45"), "what YouTube Music lacks stays listed, dimmed");
    assert.ok(h.$(".tl-light"), "the list's own light");

    await h.press(h.$$(".collection-hero button").find((b) => b.textContent === "Play"));
    assert.deepEqual(queued, [[["yt1", "yt3"], 0]], "Play plays what was found");
    await h.press(hero.querySelector("[aria-label='More options']"));
    await h.pick("Open in Spotify");
    assert.deepEqual(h.opened, [`https://open.spotify.com/playlist/${HINDI}`]);
  } finally {
    useUI.setState({ contextMenu: null });
    await h.close();
  }
});

test("an imported list keeps its own look: no Spotify mark or light", async () => {
  await importFromText("Artist A - Song A\nArtist B - Song B", "Road trip");
  const id = useUI.getState().view.param;
  const h = await mount(React.createElement(MatchedPlaylistView, { spotifyId: null, importId: id }), {
    bridge: { matchSong: async (s) => ({ id: `yt-${s.title}`, title: s.title, artist: s.artist, duration: 180, thumb: "" }) },
  });
  try {
    const hero = h.$(".collection-hero");
    assert.equal(hero.querySelector("h1").textContent, "Road trip");
    assert.match(hero.textContent, /Imported list/);
    assert.ok(!hero.querySelector(".collection-light"), "no Spotify light");
    assert.ok(!hero.querySelector(".collection-hero-text > div > svg[style]"), "no Spotify mark");
    assert.equal(h.$$(".tl-row").length, 2);
  } finally {
    useUI.setState({ dialog: null });
    await h.close();
  }
});

test("an import asks once, when every song is checked, to join the library; Add keeps it under the name given", async () => {
  await importFromText("Artist A - Song A\nArtist B - Song B\nArtist C - Nowhere", "Road trip");
  const id = useUI.getState().view.param;
  const matchSong = async (s) => (s.title === "Nowhere" ? null : { id: `yt-${s.title}`, title: s.title, artist: s.artist, duration: 180, thumb: "" });
  let h = await mount(React.createElement(MatchedPlaylistView, { spotifyId: null, importId: id }), { bridge: { matchSong } });
  try {
    await settle();
    await settle();
    const ask = useUI.getState().dialog;
    assert.equal(ask?.title, "Add this playlist to your library?");
    assert.equal(ask.body, "2 of 3 songs were found on YouTube Music. The one that wasn't stays listed on it, to find by hand.");
    assert.deepEqual([ask.initialValue, ask.confirmLabel, ask.cancelLabel], ["Road trip", "Add to library", "Not now"]);
    await act(async () => ask.onConfirm("  Road trip 2  "));
    const kept = useLibrary.getState().playlists.find((p) => p.name === "Road trip 2");
    assert.ok(kept, "kept under the name given");
    assert.deepEqual(kept.tracks.map((t) => t.id), ["yt-Song A", "yt-Song B"]);
    assert.deepEqual(kept.missing, [{ title: "Nowhere", artist: "Artist C" }], "what wasn't found stays listed");
    assert.deepEqual([useUI.getState().view.name, useUI.getState().view.param], ["playlist", kept.id]);
  } finally {
    useUI.setState({ dialog: null });
    await h.close();
  }
  // Back on the same import later: it has asked already.
  h = await mount(React.createElement(MatchedPlaylistView, { spotifyId: null, importId: id }), { bridge: { matchSong } });
  try {
    await settle();
    await settle();
    assert.equal(useUI.getState().dialog, null);
  } finally {
    await h.close();
  }
});

test("a playlist added by its link keeps which app, and which link, it came from", async () => {
  const link = "https://music.apple.com/us/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb";
  globalThis.window.bytune = { ...globalThis.bytune, applePublicPlaylist: async () => ({ name: "Today's Hits", songs: [song(1), song(2)], total: 2 }) };
  await importFromText(link);
  const id = useUI.getState().view.param;
  const h = await mount(React.createElement(MatchedPlaylistView, { spotifyId: null, importId: id }), { bridge: { matchSong: async (s) => track(Number(s.title.slice(5))) } });
  try {
    assert.match(h.$(".collection-hero").textContent, /Apple Music playlist/);
    await settle();
    await settle();
    await act(async () => useUI.getState().dialog.onConfirm("Today's Hits"));
    const kept = useLibrary.getState().playlists.find((p) => p.name === "Today's Hits");
    assert.deepEqual(kept.from, { app: "apple", link }, "My Space lists it under Apple Music");
  } finally {
    useUI.setState({ dialog: null });
    useLibrary.setState({ playlists: [] });
    await h.close();
  }
});

const BROUGHT_IN = [
  { id: "s1", name: "From Spotify", tracks: [], createdAt: 1, from: { app: "spotify", link: "https://open.spotify.com/playlist/37i9dQZF1DX0XUfTFmNBRM" } },
  { id: "a1", name: "From Apple", tracks: [], createdAt: 1, from: { app: "apple" } },
  { id: "a2", name: "Also Apple", tracks: [], createdAt: 1, from: { app: "apple", link: "https://music.apple.com/us/playlist/x/pl.u-abcdefgh" } },
  { id: "own", name: "Mine", tracks: [], createdAt: 1 },
];

test("My Space: Spotify and Apple Music as stacks led by their own marks, Spotify saying how it's connected, each what it brought in", async () => {
  useLibrary.setState({ playlists: BROUGHT_IN });
  const h = await mount(React.createElement(MySpaceView), { bridge: { appleStatus: async () => ({ connected: false }) } });
  try {
    assert.equal(h.$("h1").textContent, "My Space");
    assert.match(h.$(".collection-hero").textContent, /3 playlists in your library/);
    const stacks = h.$$(".stack-card");
    assert.deepEqual(stacks.map((s) => s.querySelector(".stack-open").getAttribute("aria-label")), ["Open Spotify", "Open Apple Music"]);
    assert.deepEqual(stacks.map((s) => s.querySelector("span.block").textContent), ["Connected · 1 playlist", "2 playlists"], "Apple Music has no Connect in this version");
    for (const s of stacks) assert.match(s.querySelector(".stack-sleeve").style.backgroundImage, /data:image\/svg\+xml/, "each app leads with its own mark");
    await h.press(stacks[1].querySelector(".stack-open"));
    assert.equal(useUI.getState().view.name, "apple");
  } finally {
    useLibrary.setState({ playlists: [] });
    await h.close();
  }
});

test("an app's page lists the playlists brought into the library from it, and only those", async () => {
  useLibrary.setState({ playlists: BROUGHT_IN });
  const h = await mount(React.createElement(SpotifyView), { status: { connected: false }, playlists: [] });
  try {
    assert.deepEqual(h.$$(".stack-card").map((s) => s.querySelector(".stack-open").getAttribute("aria-label")), ["Open From Spotify"]);
    assert.match(h.$(".collection-hero").textContent, /1 playlist in your library/);
  } finally {
    useLibrary.setState({ playlists: [] });
    await h.close();
  }
});

test("Apple Music without Connect: Add playlist leads, no Connect button or paid-plan note, with or without playlists added", async () => {
  for (const playlists of [[], BROUGHT_IN]) {
    useLibrary.setState({ playlists });
    const h = await mount(React.createElement(AppleMusicView), { bridge: { appleStatus: async () => ({ connected: false }) } });
    try {
      const hero = h.$(".collection-hero");
      assert.equal(hero.querySelector("h1").textContent, "Apple Music");
      assert.doesNotMatch(hero.textContent, /paid Apple Music plan|Not connected/);
      assert.match(hero.textContent, /Playlists by link/);
      assert.match(hero.textContent, playlists.length ? /2 playlists in your library/ : /Add a shared Apple Music playlist with its link/);
      const buttons = h.$$(".collection-hero button").map((b) => b.textContent);
      assert.ok(!buttons.some((t) => /Connect/.test(t)), "no Connect Apple Music");
      assert.equal(buttons[0], "Add playlist");
    } finally {
      useLibrary.setState({ playlists: [] });
      await h.close();
    }
  }
});

test("MatchedPlaylistView supports inline Find manual picking, Retry unmatched with force=true, and Export playlist", async () => {
  await importFromText("Artist A - Song A\nArtist B - Missing Song", "Manual Test");
  const id = useUI.getState().view.param;
  const calls = [];
  const matchSong = async (s, _prefer, force) => {
    calls.push([s.title, !!force]);
    if (s.title === "Missing Song") {
      return force ? { id: "yt-recovered", title: "Missing Song", artist: "Artist B", duration: 200, thumb: "" } : null;
    }
    return { id: "yt-a", title: "Song A", artist: "Artist A", duration: 180, thumb: "" };
  };
  const h = await mount(React.createElement(MatchedPlaylistView, { spotifyId: null, importId: id }), {
    bridge: { matchSong },
  });
  try {
    await settle();
    await settle();
    const hero = h.$(".collection-hero");
    assert.match(hero.textContent, /1 of 2 songs found on YouTube Music\. 1 isn't there\./);
    // Unmatched row exposes an inline Find button.
    assert.ok(h.$$(".tl-row button").some((b) => b.textContent === "Find"));
    // Header menu includes Export playlist.
    await h.press(hero.querySelector("[aria-label='More options']"));
    assert.ok(h.menuLabels().includes("Export playlist"));
    useUI.setState({ contextMenu: null });
    // Retry unmatched triggers matchSong(..., force=true) and recovers the missing song.
    const retryBtn = h.$$(".collection-hero button").find((b) => /Retry unmatched/.test(b.textContent));
    assert.ok(retryBtn, "shows Retry unmatched button");
    await h.press(retryBtn);
    await settle();
    await settle();
    assert.ok(calls.some(([t, f]) => t === "Missing Song" && f === true), "retry calls matchSong with force=true");
    assert.match(hero.textContent, /2 of 2 songs found on YouTube Music\./);
  } finally {
    useUI.setState({ dialog: null, contextMenu: null });
    await h.close();
  }
});

test("PlaylistView Retry all runs searches in parallel but saves matched songs in original missing-list order", async () => {
  const pl = {
    id: "pl-retry-order",
    name: "Spotify Extra",
    tracks: [],
    createdAt: 1,
    missing: [
      { title: "First", artist: "A", duration: 200 },
      { title: "Second", artist: "B", duration: 200 },
      { title: "Third", artist: "C", duration: 200 },
      { title: "Fourth", artist: "D", duration: 200 },
    ],
  };
  useLibrary.setState({ playlists: [pl] });
  // Resolve in reverse completion order (Fourth finishes first, First finishes last).
  const delays = { First: 70, Second: 45, Third: 20, Fourth: 5 };
  const matchSong = async (s) => {
    await new Promise((r) => setTimeout(r, delays[s.title] ?? 0));
    if (s.title === "Third") return null;
    return { id: `yt-${s.title}`, title: s.title, artist: s.artist, duration: 200, thumb: "" };
  };
  const h = await mount(React.createElement(PlaylistView, { playlistId: pl.id }), {
    bridge: { matchSong },
  });
  try {
    const retryBtn = h.$$("button").find((b) => /Retry all/.test(b.textContent));
    assert.ok(retryBtn, "shows Retry all button");
    await h.press(retryBtn);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    const updated = useLibrary.getState().playlists.find((p) => p.id === pl.id);
    assert.deepEqual(
      updated.tracks.map((t) => t.id),
      ["yt-First", "yt-Second", "yt-Fourth"],
      "tracks are saved in original order despite reverse completion timing",
    );
    assert.deepEqual(updated.missing, [{ title: "Third", artist: "C", duration: 200 }], "still-missing song stays on the list");
  } finally {
    useLibrary.setState({ playlists: [] });
    useUI.setState({ dialog: null, contextMenu: null });
    await h.close();
  }
});
