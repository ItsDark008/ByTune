/**
 * Your playlist pages, Downloads and Local Music (src/views/PlaylistView, DownloadsView, LocalMusicView)
 * with the real stores, in jsdom, through their redesign: what each page says about its songs, that Play
 * plays what the page holds and as that page, that a download in progress shows how far it has come and
 * can be cancelled (a failed one retried), and that Local Music keeps its folders, its missing-folder
 * warning and its rename/remove-in-Ritmo options. The main-process bridge is a stub serving a small
 * local library.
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
globalThis.ritmo = { readData: async () => null, writeData: async () => undefined };
const { createRoot } = await import("react-dom/client");

const require = createRequire(import.meta.url);
const { outputFiles } = await build({
  stdin: {
    contents: [
      `export { PlaylistView } from "./src/views/PlaylistView";`,
      `export { DownloadsView } from "./src/views/DownloadsView";`,
      `export { LocalMusicView } from "./src/views/LocalMusicView";`,
      `export { ArtistView } from "./src/views/ArtistView";`,
      `export { SearchView } from "./src/views/SearchView";`,
      `export { TopBar } from "./src/components/TopBar";`,
      `export { RightRail } from "./src/components/RightRail";`,
      `export { useLibrary } from "./src/stores/library";`,
      `export { usePlayer } from "./src/stores/player";`,
      `export { useRecentItems } from "./src/stores/recentItems";`,
      `export { useUI } from "./src/stores/ui";`,
    ].join("\n"),
    resolveDir: fileURLToPath(new URL("..", import.meta.url)),
    loader: "tsx",
  },
  bundle: true, platform: "node", format: "cjs", write: false, logLevel: "silent",
  loader: { ".svg": "dataurl" },
  external: ["react", "react/jsx-runtime", "react-dom", "lucide-react"],
});
const module = { exports: {} };
new Function("require", "module", "exports", outputFiles[0].text)(require, module, module.exports);
const { PlaylistView, DownloadsView, LocalMusicView, ArtistView, SearchView, TopBar, RightRail, useLibrary, usePlayer, useRecentItems, useUI } = module.exports;

// What jsdom leaves out (FitText measures and animates its titles).
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(0), 0);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

const ENGLISH = "D:\\Music\\ENGLISH";
const PHONK = "D:\\Music\\PHONK";
const local = (id, title, folder) => ({ id: `local:${id}`, path: `${folder}\\${title}.mp3`, title, artist: "Artist", album: "Album", duration: 180, size: 1, mtime: 1, art: `localart://${id}` });
const LIBRARY = {
  folders: [
    { path: ENGLISH, name: "ENGLISH", addedAt: 1 },
    { path: PHONK, name: "PHONK", addedAt: 2 },
  ],
  scannedAt: Date.UTC(2026, 9, 6),
  tracks: [local("a", "Alpha", ENGLISH), local("c", "Charlie", ENGLISH), local("b", "Bravo", ENGLISH), local("d", "Delta", PHONK), local("e", "Echo", PHONK)],
};
const song = (id, duration, extra = {}) => ({ id, title: `Song ${id}`, artist: "Artist", duration, thumb: `https://covers.example/${id}.jpg`, ...extra });
const queued = () => usePlayer.getState().queue.map((t) => t.id);
const freshPlayer = () => usePlayer.setState({ queue: [], index: 0, playing: false, playingFrom: null });

async function mount(element, bridge = {}) {
  // pretendToBeVisual: window.requestAnimationFrame / cancelAnimationFrame (the playlist's sorting uses them).
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.ritmo = {
    ...globalThis.ritmo,
    localLibrary: async () => LIBRARY,
    libraryFolderStatuses: async () => [
      { path: ENGLISH, exists: true },
      { path: PHONK, exists: false },
    ],
    openedFiles: async () => [],
    ...bridge,
  };
  const root = createRoot(document.getElementById("root"));
  await act(async () => root.render(element));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20)); // the bridge's answers land
  });
  return {
    text: () => document.body.textContent,
    click: (label) => act(async () => document.querySelector(`[aria-label="${label}"]`).click()),
    render: (next) => act(async () => root.render(next)),
    close: async () => {
      await act(async () => root.unmount());
      dom.window.close();
    },
  };
}

test("the artist header waits for its cover and wordmark, and keeps the name as a fallback", async () => {
  let resolveArtwork;
  let decodeArtwork;
  const artwork = new Promise((resolve) => { resolveArtwork = resolve; });
  const decoded = new Promise((resolve) => { decodeArtwork = resolve; });
  const originalImage = globalThis.Image;
  globalThis.Image = class { decode() { return decoded; } };

  const artistPage = (id) => React.createElement(ArtistView, { key: id, artistId: id });
  const header = () => document.querySelector(".page-tint img")?.getAttribute("src");
  const h = await mount(artistPage("one"), {
    getArtist: async (id) => ({ artist: { id, name: id, thumb: `https://covers.example/${id}.jpg` }, songs: [], shelves: [] }),
    getArtistArtwork: (name) => name === "one" ? artwork : Promise.reject(new Error("art unavailable")),
  });
  try {
    assert.equal(h.text().includes("one"), true);
    assert.equal(header(), undefined);
    await act(async () => resolveArtwork({
      still: "https://covers.example/preferred.jpg", motion: null, wordmark: "https://covers.example/wordmark.png",
    }));
    assert.equal(header(), undefined);
    assert.equal(document.querySelector("h1").textContent, "one");
    await act(async () => decodeArtwork());
    assert.equal(header(), "https://covers.example/preferred.jpg");
    const wordmark = document.querySelector("h1 img");
    assert.equal(wordmark.getAttribute("src"), "https://covers.example/wordmark.png");
    assert.equal(wordmark.getAttribute("alt"), "one");

    await act(async () => wordmark.dispatchEvent(new window.Event("error")));
    assert.equal(document.querySelector("h1").textContent, "one");
    assert.equal(header(), "https://covers.example/preferred.jpg");

    await h.render(artistPage("two"));
    assert.equal(header(), "https://covers.example/two.jpg");
    assert.equal(document.querySelector("h1").textContent, "two");
  } finally {
    await h.close();
    globalThis.Image = originalImage;
  }
});

test("search, saved recents and the side panel prefer the artist still while keeping the track cover", async () => {
  const originalImage = globalThis.Image;
  globalThis.Image = class { decode() { return Promise.resolve(); } };
  const name = "Motion Artist";
  const artistId = "UCmotion";
  const oldCover = "https://covers.example/old.jpg";
  const still = "https://covers.example/artist.jpg";
  const track = song("motion", 200, { artist: name, artistId, album: "First Album" });
  const artist = { browseId: artistId, title: name, thumb: oldCover, type: "artist" };
  const requests = [];
  useUI.setState({ searchQuery: name, searchFilter: "all", rightPanel: "details" });
  usePlayer.setState({ queue: [track], index: 0 });
  useRecentItems.setState({ items: [{ kind: "artist", id: artistId, title: name, thumb: oldCover }] });
  const h = await mount(React.createElement(React.Fragment, null,
    React.createElement(TopBar), React.createElement(SearchView), React.createElement(RightRail),
  ), {
    getArtist: async () => ({ artist: { name, thumb: oldCover }, songs: [], shelves: [] }),
    getArtistArtwork: async (...args) => {
      requests.push(args);
      return { still, motion: null, wordmark: null };
    },
    searchPage: async () => ({ rows: [{ kind: "browse", item: artist, top: true }, { kind: "track", song: track }], continuation: null }),
    suggestions: async () => ({ items: [{ text: name, id: artistId, kind: "artist", thumb: oldCover, browse: artist }] }),
    statsSummary: async () => ({ days: [] }),
    isMaximized: async () => false,
    onMaximizeChange: () => undefined,
  });
  const cover = (container) => document.querySelector(`${container} img`)?.getAttribute("src");
  try {
    assert.equal(cover(`section [role="button"]`), still);
    assert.equal(cover(`[aria-label="About the artist — open ${name}"]`), still);
    assert.equal(cover("#now-playing-panel"), track.thumb);

    await act(async () => document.getElementById("global-search").focus());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
    assert.equal(cover('[aria-label="Search suggestions"]'), still);

    await act(async () => useUI.setState({ searchQuery: "" }));
    assert.equal(cover('[aria-label="Recent searches"]'), still);
    assert.deepEqual(requests, requests.map(() => [name, false]));
  } finally {
    await h.close();
    useRecentItems.setState({ items: [] });
    useUI.setState({ searchQuery: "" });
    freshPlayer();
    globalThis.Image = originalImage;
  }
});

test("the artist page opens its recent release and puts the bio after the music sections", async () => {
  const h = await mount(React.createElement(ArtistView, { artistId: "artist" }), {
    getArtist: async () => ({
      artist: { id: "artist", name: "Test Artist", thumb: "" },
      songs: [song("top", 200)],
      shelves: [{ title: "Albums", items: [{ kind: "album", album: { id: "album", title: "First Album", artist: "Test Artist", thumb: "" } }] }],
      description: "The artist bio.",
      recentRelease: { id: "MPREb_single", title: "New Single", artist: "Test Artist", thumb: "", releaseType: "Single", year: "2026" },
    }),
  });
  try {
    assert.match(h.text(), /Recent release.*New Single.*Single · 2026.*Top songs.*Albums.*First Album.*About the artist.*The artist bio\.$/);
    await h.click("Open New Single");
    assert.deepEqual(useUI.getState().view, { name: "album", param: "MPREb_single" });
  } finally {
    await h.close();
  }
});

const DOWNLOADS = {
  d: { track: song("d", 100, { title: "Delta" }), path: "C:\\dl\\d.m4a", status: "done", progress: 1, downloaded: 0, total: 0 },
  b: { track: song("b", 100, { title: "Bravo" }), path: null, status: "downloading", progress: 0.42, downloaded: 42, total: 100 },
  c: { track: song("c", 100, { title: "Charlie" }), path: null, status: "failed", progress: 0, downloaded: 0, total: 0 },
  a: { track: song("a", 100, { title: "Alpha" }), path: "C:\\dl\\a.m4a", status: "done", progress: 1, downloaded: 0, total: 0 },
};

test("a playlist's page says how many songs and how long, and Play plays it from the top as that playlist", async () => {
  useLibrary.setState({ playlists: [{ id: "p1", name: "Mix", tracks: [song("a", 200), song("b", 230), song("c", 0)], createdAt: 1 }] });
  freshPlayer();
  const h = await mount(React.createElement(PlaylistView, { playlistId: "p1" }));
  try {
    assert.match(h.text(), /3 songs · 7 min/);
    await h.click("Play Mix");
    assert.deepEqual(queued(), ["a", "b", "c"]);
    assert.equal(usePlayer.getState().playingFrom, "p1");
  } finally {
    await h.close();
  }
});

test("a playlist with songs from this computer says they stay on this device", async () => {
  useLibrary.setState({ playlists: [{ id: "p2", name: "Mixed", tracks: [song("local:x", 100), song("y", 100)], createdAt: 1 }] });
  const h = await mount(React.createElement(PlaylistView, { playlistId: "p2" }));
  try {
    assert.match(h.text(), /1 song is from this computer and stays on this device/);
  } finally {
    await h.close();
  }
});

test("an empty playlist offers ways to find songs", async () => {
  useLibrary.setState({ playlists: [{ id: "p3", name: "New", tracks: [], createdAt: 1 }] });
  const h = await mount(React.createElement(PlaylistView, { playlistId: "p3" }));
  try {
    assert.match(h.text(), /Search for songs/);
    assert.match(h.text(), /Browse Explore/);
  } finally {
    await h.close();
  }
});

test("Downloads: Play plays the saved songs only, in the page's order, as Downloads", async () => {
  useLibrary.setState({ downloads: DOWNLOADS });
  freshPlayer();
  const h = await mount(React.createElement(DownloadsView));
  try {
    await h.click("Play Downloads");
    assert.deepEqual(queued(), ["a", "d"]);
    assert.equal(usePlayer.getState().playingFrom, "__downloads__");
  } finally {
    await h.close();
  }
});

test("a song downloading fills its cover as it comes in; a failed one can be retried, a running one cancelled", async () => {
  useLibrary.setState({ downloads: DOWNLOADS });
  const h = await mount(React.createElement(DownloadsView));
  try {
    const fills = [...document.querySelectorAll(".dl-cover")].map((c) => c.style.getPropertyValue("--fill"));
    assert.ok(fills.includes("42%"), fills.join(" "));
    assert.ok(document.querySelector('[title="Retry download"]'));
    assert.ok(document.querySelector('[title="Cancel download"]'));
  } finally {
    await h.close();
  }
});

test("Local Music lists All songs and each folder with its song count, and warns of a missing one", async () => {
  useUI.setState({ view: { name: "local" } });
  const h = await mount(React.createElement(LocalMusicView));
  try {
    const t = h.text();
    assert.match(t, /All songs/);
    assert.match(t, /ENGLISH/);
    assert.match(t, /3 songs/);
    assert.match(t, /PHONK/);
    assert.match(t, /Folder missing/);
  } finally {
    await h.close();
  }
});

test("opening a local folder: Play plays its songs in the order shown, as Local Music", async () => {
  useUI.setState({ view: { name: "local", param: ENGLISH } });
  freshPlayer();
  const h = await mount(React.createElement(LocalMusicView));
  try {
    await h.click("Play ENGLISH");
    assert.deepEqual(queued(), ["local:a", "local:b", "local:c"]);
    assert.equal(usePlayer.getState().playingFrom, "__local__");
  } finally {
    await h.close();
  }
});

test("a local folder's options rename and remove it in Ritmo only", async () => {
  useUI.setState({ view: { name: "local", param: ENGLISH }, contextMenu: null, dialog: null });
  const h = await mount(React.createElement(LocalMusicView));
  try {
    await h.click("Folder options");
    const items = useUI.getState().contextMenu.items;
    assert.deepEqual(items.map((i) => i.label), ["Rename in Ritmo", "Remove from Ritmo"]);
    await act(async () => items[0].action());
    assert.equal(useUI.getState().dialog.title, 'Rename "ENGLISH"');
  } finally {
    await h.close();
  }
});
