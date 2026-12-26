import { test } from "node:test";
import assert from "node:assert/strict";
import {
  envelope,
  searchesFromBackup,
  searchesToBackup,
  settingsFromBackup,
  settingsToBackup,
  storeEnvelopeFromBackup,
} from "../.test-build/backup-transfer.mjs";

// The exact bug being guarded against: stores persist as zustand envelopes
// { state, version }; backup transforms must unwrap on export and re-wrap on
// import, or settings and recent searches silently vanish from every backup.

test("equalizer settings survive a backup; a malformed one is never imported", () => {
  const vocal = [-2, -2, -1, 0, 2, 4, 4, 2, 0, -1];
  const doc = settingsToBackup(envelope({ eqEnabled: true, eqGains: vocal }));
  assert.deepEqual(doc, { eqEnabled: true, eqGains: vocal });
  assert.deepEqual(settingsFromBackup(doc, envelope({})), { eqEnabled: true, eqGains: vocal });
  for (const eqGains of ["junk", [1, 2], Array(10).fill(13), Array(10).fill(NaN)]) {
    assert.deepEqual(settingsFromBackup({ eqEnabled: true, eqGains }, envelope({})), { eqEnabled: true }, String(eqGains));
  }
});

test("a profile photo survives a backup; anything but a small image is never imported", () => {
  const profilePhoto = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==";
  const doc = settingsToBackup(envelope({ profilePhoto }));
  assert.deepEqual(doc, { profilePhoto });
  assert.deepEqual(settingsFromBackup(doc, envelope({})), { profilePhoto });
  assert.deepEqual(settingsFromBackup({ profilePhoto: "" }, envelope({})), { profilePhoto: "" });
  for (const bad of ["https://example.com/me.jpg", "data:text/html;base64,PHNjcmlwdD4=", "data:image/jpeg;base64,<svg>", 42, `data:image/jpeg;base64,${"A".repeat(400_000)}`]) {
    assert.deepEqual(settingsFromBackup({ profilePhoto: bad }, envelope({})), {}, String(bad).slice(0, 40));
  }
});

test("hidden sidebar shortcuts survive a backup; Liked Songs or junk never hides", () => {
  const doc = settingsToBackup(envelope({ hiddenShortcuts: ["spotify", "local"] }));
  assert.deepEqual(settingsFromBackup(doc, envelope({})), { hiddenShortcuts: ["spotify", "local"] });
  for (const bad of [["liked"], ["spotify", "nope"], "spotify", [1]]) {
    assert.deepEqual(settingsFromBackup({ hiddenShortcuts: bad }, envelope({})), {}, JSON.stringify(bad));
  }
});

test("saved EQ presets survive a backup; malformed ones are never imported", () => {
  const eqPresets = [{ name: "Night", gains: [3, 2, 1, 0, 0, 0, 0, -1, -2, -3] }];
  const doc = settingsToBackup(envelope({ eqPresets, eqAutoHeadroom: false }));
  assert.deepEqual(settingsFromBackup(doc, envelope({})), { eqPresets, eqAutoHeadroom: false });
  for (const bad of ["junk", [{ name: "", gains: eqPresets[0].gains }], [{ name: "x", gains: [1] }], Array(21).fill(eqPresets[0])]) {
    assert.deepEqual(settingsFromBackup({ eqPresets: bad }, envelope({})), {}, JSON.stringify(bad).slice(0, 40));
  }
});

test("settings and recent searches survive export → wipe → import", () => {
  // 1. A live store, in the envelope shape persist writes to disk.
  const settingsEnvelope = envelope({
    downloadDir: "C:\\Music\\Ritmo", // device-local: never travels
    downloadQuality: "high",
    streamingQuality: "low",
    crossfadeSeconds: 4,
    smartFade: true,
    liquidGlass: false,
  });
  const recentsEnvelope = envelope({ searches: ["radiohead", "Aphex Twin", "burial"] });

  // 2. Export.
  const doc = {
    settings: settingsToBackup(settingsEnvelope),
    recentSearches: searchesToBackup(recentsEnvelope),
  };
  assert.equal(doc.settings.downloadDir, undefined);
  assert.equal(doc.settings.streamingQuality, "low");
  assert.equal(doc.settings.downloadQuality, "high");
  assert.deepEqual(doc.recentSearches, ["radiohead", "Aphex Twin", "burial"]);

  // 3. Wipe (reset app data): stores go back to empty defaults.
  const wipedSettings = envelope({});
  const wipedSearches = envelope({ searches: [] });

  // 4. Import: rebuild the store states the renderer will hydrate.
  const restoredSettings = settingsFromBackup(doc.settings, wipedSettings);
  const restoredSearches = searchesFromBackup(doc.recentSearches);

  assert.equal(restoredSettings.downloadQuality, "high");
  assert.equal(restoredSettings.streamingQuality, "low");
  assert.equal(restoredSettings.crossfadeSeconds, 4);
  assert.equal(restoredSettings.smartFade, true);
  assert.equal(restoredSettings.liquidGlass, false);
  // Device-local: absent from the backup AND from the wiped store → absent.
  assert.equal("downloadDir" in restoredSettings, false);
  assert.deepEqual(restoredSearches, ["radiohead", "Aphex Twin", "burial"]);

  // 5. The import result must be written as the envelope the store hydrates.
  assert.deepEqual(envelope(restoredSettings), { state: restoredSettings, version: 0 });
  assert.deepEqual(envelope({ searches: restoredSearches }), {
    state: { searches: restoredSearches },
    version: 0,
  });
});

test("import keeps this machine's device-local settings", () => {
  const current = envelope({
    downloadDir: "D:\\Current",
    localMusicFolder: "D:\\Lib",
    streamingQuality: "high",
  });
  const restored = settingsFromBackup(
    envelope({ streamingQuality: "low", downloadDir: "C:\\Old" }),
    current
  );
  assert.equal(restored.downloadDir, "D:\\Current");
  assert.equal(restored.localMusicFolder, "D:\\Lib");
  assert.equal(restored.streamingQuality, "low");
});

test("legacy backup shapes still import", () => {
  // Older exports stored the raw zustand envelope for recent searches (the
  // import used to skip it silently) — it must unwrap now.
  const legacy = envelope({ searches: ["a", "b"] });
  assert.deepEqual(searchesFromBackup(legacy), ["a", "b"]);
  // Old settings were always exported empty — must import as defaults, not crash.
  assert.deepEqual(settingsFromBackup({}, envelope({})), {});
  // A bare non-envelope searches map (defensive) also reads.
  assert.deepEqual(searchesFromBackup({ searches: ["x"] }), ["x"]);
});

test("unknown settings keys never enter the backup or the import", () => {
  const exported = settingsToBackup(envelope({ evilKey: 1, streamingQuality: "high" }));
  assert.deepEqual(exported, { streamingQuality: "high" });
  const imported = settingsFromBackup({ evilKey: 2, autoplay: true }, envelope({}));
  assert.deepEqual(imported, { autoplay: true });
});

test("malformed payloads degrade to empty, never throw", () => {
  assert.deepEqual(settingsToBackup(null), {});
  assert.deepEqual(settingsToBackup("nope"), {});
  assert.deepEqual(searchesToBackup(null), []);
  assert.deepEqual(searchesToBackup(envelope({ searches: "not-an-array" })), []);
  assert.deepEqual(searchesFromBackup(42), []);
  assert.deepEqual(searchesFromBackup({ searches: [1, "ok", null] }), ["ok"]);
  assert.deepEqual(settingsFromBackup(null, null), {});
});

test("whole-store sections must be real envelopes, else import is refused", () => {
  // A live export: persist always writes { state, version } envelopes.
  const lib = envelope({ liked: [], playlists: [], history: [], downloads: {} });
  lib.version = 1;
  assert.deepEqual(storeEnvelopeFromBackup(lib, "library"), { state: lib.state, version: 1 });
  // version 0 (stores without an explicit version) is a number too.
  assert.deepEqual(storeEnvelopeFromBackup({ state: {}, version: 0 }, "player"), { state: {}, version: 0 });

  // Junk that used to be written verbatim and broke the store on reload.
  for (const junk of [null, undefined, 42, "nope", [], [1], { version: 1 }, { state: null, version: 1 },
    { state: [], version: 1 }, { state: {}, version: "one" }]) {
    assert.throws(() => storeEnvelopeFromBackup(junk, "library"), /malformed library section/);
  }
  assert.throws(() => storeEnvelopeFromBackup({ state: {} }, "player"), /malformed player section/);
});
