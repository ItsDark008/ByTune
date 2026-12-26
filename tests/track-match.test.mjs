/**
 * The song matcher (electron/track-match.ts) against real YouTube Music Songs searches
 * (tests/fixtures/match/yt-songs.json): the right recording wins over covers, karaoke rows,
 * live takes and dubs; nothing is better than the wrong song.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  IMPERFECT_MATCH_CAP, artistNames, bestMatch, extendedSearchQueries, featuredArtistsInTitle, foldLatin, languageOf, matchScore, searchQueries,
  similarity, titleWords, versionMarks,
} from "../.test-build/track-match.mjs";

const { searches } = JSON.parse(readFileSync(new URL("./fixtures/match/yt-songs.json", import.meta.url), "utf8"));
const rows = (q) => {
  assert.ok(searches[q], `fixture has "${q}"`);
  return searches[q];
};
const pick = (target, q, prefer) => {
  const hit = bestMatch(target, rows(q), prefer);
  return hit ? `${hit.title} | ${hit.artist} | ${hit.album ?? ""}` : null;
};

test("the original, not covers, karaoke rows or a different song with the same first word", () => {
  assert.equal(pick({ title: "Yellow", artist: "Coldplay", duration: 266 }, "Yellow Coldplay"), "Yellow | Coldplay | Parachutes");
  assert.equal(
    pick({ title: "Bohemian Rhapsody - Remastered 2011", artist: "Queen", album: "A Night At The Opera (2011 Remaster)", duration: 355 }, "Bohemian Rhapsody Queen"),
    "Bohemian Rhapsody | Queen | A Night At The Opera",
  );
  assert.equal(pick({ title: "Loser", artist: "Tame Impala", duration: 223 }, "Loser Tame Impala")?.split(" | ")[1], "Tame Impala");
});

test("packaging differs between catalogues and still matches", () => {
  // Spotify: "Clarity", Zedd + Foxes. YouTube: "Clarity (feat. Foxes)", Zedd.
  assert.equal(pick({ title: "Clarity", artist: "Zedd, Foxes", duration: 271 }, "Clarity Zedd"), "Clarity (feat. Foxes) | Zedd | Clarity");
  assert.match(
    pick({ title: 'Kesariya (From "Brahmastra")', artist: "Pritam, Arijit Singh, Amitabh Bhattacharya", duration: 268 }, "Kesariya Arijit Singh"),
    /^Kesariya \(From "Brahmastra"\).* \| Arijit Singh \|/,
  );
  assert.equal(pick({ title: "Samajavaragamana", artist: "Thaman S, Sid Sriram", duration: 220 }, "Samajavaragamana Sid Sriram"), "Samajavaragamana | Sid Sriram | Ala Vaikunthapurramuloo");
});

test("a version must agree both ways", () => {
  assert.equal(pick({ title: "Yellow - Live at Glastonbury", artist: "Coldplay", duration: 280 }, "Yellow Coldplay"), null, "no live take in the results: nothing");
  assert.equal(pick({ title: "Samajavaragamana (cover)", artist: "Curry" }, "Samajavaragamana Sid Sriram"), "Samajavaragamana (cover) | Curry | Samajavaragamana (cover)");
  assert.equal(versionMarks("Urike Urike - Chill Lofi"), "lofi");
  assert.equal(versionMarks("Song (Lo-Fi Flip) [Slowed + Reverb]"), "lofi reverb slowed");
  assert.equal(versionMarks("Bohemian Rhapsody - Remastered 2011"), "");
});

test("a dub with the same title and length is not the song", () => {
  // The Telugu "Srivalli" (Sid Sriram) isn't in these results; the Hindi one (Javed Ali) is, same title, same length.
  assert.equal(pick({ title: "Srivalli", artist: "Sid Sriram, Devi Sri Prasad", duration: 224 }, "Srivalli Sid Sriram"), null);
  assert.equal(pick({ title: "Srivalli", artist: "Sid Sriram, Devi Sri Prasad", duration: 224 }, "Srivalli Sid Sriram Telugu"), null);
  assert.equal(pick({ title: "Srivalli", artist: "Javed Ali, Devi Sri Prasad", duration: 225 }, "Srivalli Javed Ali"), "Srivalli | Javed Ali | Pushpa The Rise Part - 01");
});

test("the language preference picks between versions and falls back to the best overall", () => {
  const rowdy = { title: "Rowdy Baby", artist: "Dhanush, Yuvan Shankar Raja", duration: 282 };
  assert.match(pick(rowdy, "Rowdy Baby Dhanush"), /Maari 2 \(Original/, "no preference: the first full match");
  assert.match(pick(rowdy, "Rowdy Baby Dhanush", "telugu"), /Maari 2 \[Telugu\]/);
  assert.match(pick(rowdy, "Rowdy Baby Dhanush", "hindi"), /Maari 2 \(Original/, "no Hindi version: the best overall");
  // The song's own words beat the preference.
  assert.match(pick({ ...rowdy, album: "Maari 2 [Telugu]" }, "Rowdy Baby Dhanush", "tamil"), /\[Telugu\]/);
  assert.equal(languageOf("Pushpa 2 The Rule - Hindi"), "hindi");
  assert.equal(languageOf("UNDEAD (English Version)"), "english");
  assert.equal(languageOf("Telugucentral"), null);
});

test("non-Latin titles keep their letters and match", () => {
  assert.equal(pick({ title: "夜に駆ける", artist: "YOASOBI", duration: 261 }, "夜に駆ける YOASOBI"), "夜に駆ける | YOASOBI | 夜に駆ける");
  assert.equal(titleWords("సామజవరగమన (From \"Ala Vaikunthapurramuloo\")"), "సామజవరగమన");
  assert.equal(titleWords("केसरिया - From \"Brahmastra\""), "केसरिया");
  assert.ok(similarity("केसरिया", "केसरिया") === 1 && similarity("సామజవరగమన", "సామజవరగమనా") > 0.85);
});

test("artists are split, folded and compared without spaces or dots", () => {
  assert.deepEqual(artistNames("A. R. Rahman, Shreya Ghoshal & Sonu Nigam"), ["arrahman", "shreyaghoshal", "sonunigam"]);
  assert.deepEqual(artistNames("AR Rahman feat. Tanvi Shah"), ["arrahman", "tanvishah"]);
  assert.deepEqual(artistNames("Dhanush x Dhee"), ["dhanush", "dhee"]);
});

test("a song with no artist (a pasted title) matches on title and length", () => {
  assert.equal(pick({ title: "Yellow", artist: "", duration: 267 }, "Yellow Coldplay"), "Yellow | Coldplay | Parachutes");
});

test("search queries drop the packaging and keep the version", () => {
  assert.deepEqual(searchQueries({ title: "Yellow - Live at Glastonbury", artist: "Coldplay" }), ["Yellow live Coldplay", "Yellow live"]);
  assert.deepEqual(searchQueries({ title: 'Kesariya (From "Brahmastra")', artist: "Pritam, Arijit Singh" }), ["Kesariya Pritam", "Kesariya"]);
  assert.deepEqual(searchQueries({ title: "Clarity", artist: "" }), ["Clarity"]);
  assert.deepEqual(searchQueries({ title: "Cover Me Up", artist: "Morgan Wallen" }), ["Cover Me Up Morgan Wallen", "Cover Me Up"], "version words already in the title are not duplicated");
});

test("diacritics, ligatures and stylized characters match while keeping non-Latin scripts intact", () => {
  assert.equal(foldLatin("Beyoncé & Måneskin — Guè, Tiësto, Señorita, Straße, MØ"), "Beyonce & Maneskin — Gue, Tiesto, Senorita, Strasse, MO");
  assert.equal(foldLatin("केसरिया సామజవరగమన 夜に駆ける"), "केसरिया సామజవరగమన 夜に駆ける");

  const t = (id, title, artist, duration = 200, album = "") => ({ id, title, artist, duration, thumb: "", ...(album ? { album } : {}) });
  assert.equal(
    bestMatch({ title: "ZITTI E BUONI", artist: "Måneskin", duration: 192 }, [t("m1", "Zitti e buoni", "Maneskin", 192)])?.id,
    "m1",
  );
  assert.equal(
    bestMatch({ title: "Perché", artist: "Guè", album: "Madreperla", duration: 185 }, [t("g1", "Perche", "Gue Pequeno", 185, "Madreperla")])?.id,
    "g1",
  );
  assert.equal(
    bestMatch({ title: "Perché", artist: "Guè", duration: 185 }, [t("g2", "Perche", "Gue", 185)])?.id,
    "g2",
  );
  assert.equal(
    bestMatch({ title: "See You Again", artist: "Tyler, The Creator, Kali Uchis", duration: 180 }, [t("ty1", "See You Again (feat. Kali Uchis)", "Tyler The Creator", 180)])?.id,
    "ty1",
  );
  assert.equal(
    bestMatch({ title: "Back In Black", artist: "AC/DC", duration: 255 }, [t("ac1", "Back in Black", "ACDC", 255)])?.id,
    "ac1",
  );
  assert.equal(
    bestMatch({ title: "Just Give Me a Reason", artist: "P!nk, Nate Ruess", duration: 242 }, [t("pk1", "Just Give Me a Reason", "Pink - Topic", 242)])?.id,
    "pk1",
  );
  assert.equal(
    bestMatch({ title: "Praise The Lord", artist: "A$AP Rocky, Skepta", duration: 205 }, [t("as1", "Praise the Lord", "ASAP Rocky", 206)])?.id,
    "as1",
  );
  assert.equal(
    bestMatch({ title: "Blinding Lights", artist: "The Weeknd", duration: 200 }, [t("wk1", "Blinding Lights", "WeekndVEVO", 200)])?.id,
    "wk1",
  );
});

test("featured artists in title, alternate parenthetical titles and YouTube Artist - Title videos match cleanly", () => {
  const t = (id, title, artist, duration = 200) => ({ id, title, artist, duration, thumb: "" });
  assert.deepEqual(featuredArtistsInTitle("Clarity (feat. Foxes & Zedd)"), ["foxes", "zedd"]);
  assert.equal(
    bestMatch({ title: "L'Amour Toujours", artist: "Gigi D'Agostino", duration: 242 }, [t("la1", "I'll Fly With You (L'Amour Toujours)", "Gigi D'Agostino", 242)])?.id,
    "la1",
  );
  assert.equal(
    bestMatch(
      { title: "Yellow", artist: "Coldplay", duration: 266 },
      [t("yv1", "Coldplay - Yellow (Official Video)", "Coldplay Official", 285)],
      "",
      { allowVideoFallback: true },
    )?.id,
    "yv1",
  );
  // Exact-length catalogue track always beats a longer music video with an intro.
  assert.equal(
    bestMatch(
      { title: "Yellow", artist: "Coldplay", duration: 266 },
      [
        t("yv1", "Coldplay - Yellow (Official Video)", "Coldplay Official", 295),
        t("ys1", "Yellow", "Coldplay", 266),
      ],
      "",
      { allowVideoFallback: true },
    )?.id,
    "ys1",
  );
});

test("compatible version sub-variants match with penalty while incompatible versions and originals stay separated", () => {
  const t = (id, title, artist, duration = 200) => ({ id, title, artist, duration, thumb: "" });
  const slowedScore = matchScore({ title: "After Dark (Slowed + Reverb)", artist: "Mr.Kitty", duration: 260 }, t("sr1", "After Dark (Slowed)", "Mr.Kitty", 260));
  assert.ok(slowedScore !== null && slowedScore <= IMPERFECT_MATCH_CAP, "slowed+reverb ↔ slowed matches below strong-match cap");
  const unpluggedScore = matchScore({ title: "Layla - Unplugged", artist: "Eric Clapton", duration: 289 }, t("up1", "Layla (MTV Unplugged Live)", "Eric Clapton", 289));
  assert.ok(unpluggedScore !== null && unpluggedScore <= IMPERFECT_MATCH_CAP, "unplugged ↔ MTV unplugged live matches below strong-match cap");
  assert.equal(
    matchScore({ title: "After Dark (Sped Up + Reverb)", artist: "Mr.Kitty", duration: 200 }, t("opp1", "After Dark (Slowed + Reverb)", "Mr.Kitty", 200)),
    null,
    "sped up + reverb must never match slowed + reverb",
  );
  assert.equal(
    matchScore({ title: "Yellow (Live Acoustic)", artist: "Coldplay", duration: 266 }, t("la1", "Yellow (Live)", "Coldplay", 266)),
    null,
    "live acoustic must not match plain live",
  );
  assert.equal(
    matchScore({ title: "Yellow", artist: "Coldplay", duration: 266 }, t("yl1", "Yellow (Slowed + Reverb)", "Coldplay", 266)),
    null,
    "original never matches slowed+reverb",
  );
  assert.equal(
    matchScore({ title: "Yellow (Remix)", artist: "Coldplay", duration: 266 }, t("ya1", "Yellow (Acoustic)", "Coldplay", 266)),
    null,
    "remix never matches acoustic",
  );
});

test("distinct artists sharing one word never match, while same-album full-name credits stay below strong-match cap", () => {
  const t = (id, title, artist, duration = 200, album = "") => ({ id, title, artist, duration, thumb: "", ...(album ? { album } : {}) });
  assert.equal(matchScore({ title: "Home", artist: "Drake", duration: 200 }, t("db1", "Home", "Drake Bell", 222)), null, "Drake ≠ Drake Bell");
  assert.equal(matchScore({ title: "Tin Man", artist: "Future", duration: 200 }, t("fi1", "Tin Man", "Future Islands", 200)), null, "Future ≠ Future Islands");
  assert.equal(matchScore({ title: "Tin Man", artist: "Future Islands", duration: 200 }, t("f1", "Tin Man", "Future", 200)), null, "reverse Future Islands ≠ Future");
  assert.equal(matchScore({ title: "Try", artist: "Nelly", duration: 249 }, t("nf1", "Try", "Nelly Furtado", 249)), null, "Nelly ≠ Nelly Furtado");

  const corroborated = matchScore(
    { title: "Kesariya", artist: "Pritam", album: "Brahmastra", duration: 268 },
    t("pr1", "Kesariya", "Pritam Chakraborty", 268, "Brahmastra"),
  );
  assert.ok(corroborated !== null && corroborated <= IMPERFECT_MATCH_CAP, "same-album partial artist matches but never counts as a strong match");
});

test("video fallback rejects tutorials, reactions, lessons, covers and loose durations from unrelated uploaders", () => {
  const t = (id, title, artist, duration = 266) => ({ id, title, artist, duration, thumb: "" });
  const target = { title: "Yellow", artist: "Coldplay", duration: 266 };
  const opts = { allowVideoFallback: true };
  assert.equal(matchScore(target, t("v1", "Coldplay - Yellow (Piano Tutorial)", "PianoGuy", 320), "", opts), null);
  assert.equal(matchScore(target, t("v2", "Coldplay - Yellow (Piano Tutorial)", "PianoGuy", 266), "", opts), null);
  assert.equal(matchScore(target, t("v3", "Coldplay - Yellow (REACTION)", "Some Reactor", 330), "", opts), null);
  assert.equal(matchScore(target, t("v4", "Coldplay - Yellow - Guitar Lesson", "GuitarGuy", 320), "", opts), null);
  assert.equal(matchScore(target, t("v5", "Coldplay - Yellow (Cover)", "Someone", 266), "", opts), null);
  assert.equal(matchScore(target, t("v6", "Coldplay - Yellow", "RandomUploader", 320), "", opts), null, "unrelated uploader must keep tight 15s length limit");
  // Repeated bracketed version checks never suffer from global regex lastIndex drift.
  for (let i = 0; i < 4; i++) {
    assert.equal(matchScore(target, t(`r${i}`, "Yellow (Live)", "Coldplay", 266), "", opts), null);
  }
});

test("extendedSearchQueries covers secondary artists, album disambiguation and Latin folding", () => {
  const ext = extendedSearchQueries({ title: 'Kesariya (From "Brahmastra")', artist: "Pritam, Arijit Singh", album: "Brahmastra" });
  assert.ok(ext.includes("Kesariya Arijit Singh"), "includes second artist");
  assert.ok(ext.includes("Kesariya Pritam Brahmastra"), "includes album disambiguation");
  const folded = extendedSearchQueries({ title: "Perché", artist: "Guè" });
  assert.ok(folded.includes("Perche Gue"), "includes Latin-folded query");
});
