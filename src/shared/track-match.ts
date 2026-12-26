/**
 * Which YouTube Music song is a song from somewhere else: a Spotify playlist row, a CSV line,
 * "Artist - Title" pasted in. Pure, so it is unit-tested: candidates in, the best one that is
 * really the same recording out, or null.
 *
 * A title is its words plus its version markers. The words must agree (spelling, diacritics,
 * punctuation and packaging differences are tolerated); the markers must agree both ways, so a
 * remix, a live take or a karaoke track never stands in for the original, nor the original for
 * them. Brackets and " - " tails ("(From \"Pushpa\")", "- Remastered 2011", "(feat. Foxes)") are
 * packaging and ignored. When both sides name artists, one must be shared (accounting for
 * diacritics, stylized punctuation, channel suffixes, featured credits and comma-containing names);
 * a length far off rules a candidate out. A language preference (dubbed film songs share a title
 * and a length) only ranks: the best overall match still wins when no candidate is in that language.
 */
import { normalizeTitle } from "../lib/radio-filter";
import type { Track } from "../types";

export interface MatchTarget {
  title: string;
  /** every credited artist, as the source writes them ("A, B & C") */
  artist: string;
  album?: string;
  /** seconds; 0 or missing = unknown */
  duration?: number;
}

export interface MatchOptions {
  /** Relax duration and allow "Artist - Title" video titles when falling back to YouTube videos/all. */
  allowVideoFallback?: boolean;
}

export const MATCH_LANGUAGES = ["telugu", "tamil", "hindi", "kannada", "malayalam", "english"] as const;
export type MatchLanguage = (typeof MATCH_LANGUAGES)[number];
/** Languages a title or album may name; the preference list plus a few more that mark a dub. */
const LANGUAGE_WORDS = [...MATCH_LANGUAGES, "bengali", "marathi", "punjabi", "gujarati"];

/** Words that make a different recording; they must agree on both sides. */
const VERSION = /\b(remix|live|acoustic|instrumental|unplugged|karaoke|slowed|reverb|sped|nightcore|lo-?fi|cover|reprise|mashup|8d)\b/gu;
/** Non-song video labels (tutorials, reactions, lessons, covers/parodies…) rejected unless the target itself asks for them. */
const NON_SONG_VIDEO =
  /\b(tutorial|lessons?|reactions?|reacts?|reacting|review|breakdown|explained|how\s+to\s+play|(?:guitar|piano|bass|drum)\s+tabs?|sheet\s+music|chords?|backing\s+track|drum\s+track|bass\s+track|vocal\s+coach|analysis|parody|tribute|synthesia|gameplay|walkthrough|trailer|interview|podcast|shorts?)\b/iu;
/** How far apart two lengths may be and still be one recording by default. */
const MAX_LENGTH_GAP = 15;
const MIN_TITLE_SIMILARITY = 0.85;
/** Score cap for imperfect matches (single-word partial artist or compatible sub-version) so search never short-circuits on them. */
export const IMPERFECT_MATCH_CAP = 115;

/** Packaging / edition tails that may appear at the end of a title without brackets or a dash. */
const EDITION_TAIL =
  /\s+(?:(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?|radio\s+edit|single\s+version|album\s+version|bonus\s+track|deluxe\s+(?:edition|version)|official\s+(?:music\s+)?(?:video|audio)|lyric\s+video|visuali[sz]er|explicit|clean\s+version)$/iu;

/** Bracketed groups that are packaging, credits or versions (not alternate song titles). */
const PACKAGING_GROUP =
  /^\s*(?:feat\.?|ft\.?|featuring|with|prod\.?|from|remaster|bonus|deluxe|radio|single|album|official|lyric|audio|video|visuali[sz]er|explicit|clean|mono|stereo|original|version|edit|mix|ost|soundtrack|motion\s+picture|\d{4}\b)/iu;

/** Generic artist prefixes/tokens too short or common for whole-word containment matching. */
const GENERIC_ARTIST_TOKENS = new Set([
  "the", "dj", "mc", "lil", "big", "young", "el", "la", "los", "las", "de", "da", "del", "di", "san", "st", "mr", "dr", "band", "music", "official",
]);

/**
 * Folds Latin diacritics and ligatures ("Beyoncé" → "Beyonce", "Måneskin" → "Maneskin",
 * "Guè" → "Gue", "ß" → "ss", "ø" → "o") while leaving non-Latin scripts (Telugu, Hindi,
 * Japanese, Korean, Cyrillic, Greek…) completely untouched.
 */
export function foldLatin(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/ß/g, "ss")
    .replace(/ẞ/g, "SS")
    .replace(/ø/g, "o")
    .replace(/Ø/g, "O")
    .replace(/æ/g, "ae")
    .replace(/Æ/g, "AE")
    .replace(/œ/g, "oe")
    .replace(/Œ/g, "OE")
    .replace(/ł/g, "l")
    .replace(/Ł/g, "L")
    .replace(/[đð]/g, "d")
    .replace(/[ĐÐ]/g, "D")
    .replace(/þ/g, "th")
    .replace(/Þ/g, "TH")
    .replace(/\p{Script=Latin}\p{Mn}*/gu, (seg) => seg.normalize("NFD").replace(/\p{Mn}+/gu, ""));
}

/** Folds stylized ASCII substitutions used in artist/song names ("A$AP" → "ASAP", "P!nk" → "Pink"). */
function foldStylized(text: string): string {
  return text
    .replace(/(?<=\p{L})\$(?=\p{L})|(?<=\p{L})\$|\$(?=\p{L})/gu, "s")
    .replace(/(?<=\p{L})!(?=\p{L})/gu, "i")
    .replace(/\s+&\s+/g, " and ")
    .replace(/\s+\+\s+/g, " and ");
}

/** Removes bracketed segments, including nested ones like "Song (feat. A (Remix))". */
function stripBrackets(s: string): string {
  let cur = s;
  for (let i = 0; i < 4; i++) {
    const next = cur.replace(/[([{【「『][^()[\]{}【】「」『』]*[)\]}】」』]/g, " ");
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/** The title's own words: brackets, " - " tails and feat. credits dropped, case, width and Latin diacritics folded. */
export function titleWords(title: string): string {
  const withoutBrackets = stripBrackets(title);
  const beforeDash = withoutBrackets.replace(/\s[-–—]\s.*$/u, " ");
  const withoutTail = beforeDash.replace(EDITION_TAIL, " ");
  const clean = (raw: string): string =>
    normalizeTitle(foldStylized(foldLatin(raw)).replace(/\bpt\.?\s*(?=\d)/gi, "part ").replace(/\bvol\.?\s*(?=\d)/gi, "volume "));
  return clean(withoutTail) || clean(beforeDash) || clean(title);
}

/** Extracts candidate alternate titles placed inside brackets (e.g. "I'll Fly With You (L'Amour Toujours)"). */
function bracketedAltTitles(title: string): string[] {
  const out: string[] = [];
  for (const m of title.matchAll(/[([{【「『]([^()[\]{}【】「」『』]{2,80})[)\]}】」』]/g)) {
    const inner = m[1].trim();
    if (!inner || PACKAGING_GROUP.test(inner) || versionMarks(inner) !== "" || NON_SONG_VIDEO.test(foldLatin(inner))) continue;
    const words = titleWords(inner);
    if (words.length >= 3) out.push(words);
  }
  return out;
}

/** Extracts featured artists credited inside a title ("(feat. Foxes)", "ft. Drake & Lil Baby", "(with SZA)"). */
export function featuredArtistsInTitle(title: string): string[] {
  const found: string[] = [];
  const patterns = [
    /[([{]\s*(?:feat\.?|ft\.?|featuring|with)\s+([^)\]}]+)[)\]}]/giu,
    /\s+(?:feat\.?|ft\.?|featuring)\s+([^()[\]{}–—-]+)/giu,
  ];
  for (const re of patterns) {
    for (const m of title.matchAll(re)) {
      if (m[1]) found.push(...artistNames(m[1]));
    }
  }
  return [...new Set(found)];
}

/** The version markers anywhere in a title, sorted ("lo-fi" and "lofi" are one). */
export function versionMarks(title: string): string {
  const folded = foldLatin(title).toLocaleLowerCase().replace(/\bspeed\s+up\b/g, "sped");
  const found = folded.match(VERSION) ?? [];
  return [...new Set(found.map((w) => w.replace("-", "")))].sort().join(" ");
}

/**
 * Compares version markers on both sides:
 * - `0`: exact agreement (both original, or identical version set)
 * - negative penalty: narrowly compatible sub-variant (never crosses opposite speed edits like
 *   `sped` vs `slowed`, nor merges distinct arrangements like `live acoustic` vs `live`)
 * - `null`: incompatible (original vs variant, opposite speeds, or unrelated variants)
 */
function versionPenalty(targetTitle: string, songTitle: string): number | null {
  const a = versionMarks(targetTitle);
  const b = versionMarks(songTitle);
  if (a === b) return 0;
  if (!a || !b) return null;

  const setA = new Set(a.split(" "));
  const setB = new Set(b.split(" "));

  // Opposite speed directions must never match, even when both carry "reverb".
  if (setA.has("sped") !== setB.has("sped") || setA.has("slowed") !== setB.has("slowed")) return null;

  // Same speed direction differing only by optional "reverb" (e.g. "slowed + reverb" ↔ "slowed").
  const symDiff = [...setA].filter((x) => !setB.has(x)).concat([...setB].filter((x) => !setA.has(x)));
  if (symDiff.length === 1 && symDiff[0] === "reverb" && (setA.has("slowed") || setA.has("sped"))) {
    return -35;
  }

  // "unplugged" ↔ "unplugged + live" (MTV Unplugged Live) or "acoustic" ↔ "unplugged".
  if ((a === "unplugged" && b === "live unplugged") || (a === "live unplugged" && b === "unplugged")) return -35;
  if ((a === "acoustic" && b === "unplugged") || (a === "unplugged" && b === "acoustic")) return -35;

  return null;
}

/** Removes YouTube auto-generated channel suffixes ("Coldplay - Topic", "TaylorSwiftVEVO", "Queen Official"). */
function stripChannelSuffix(artist: string): string {
  return artist
    .replace(/\s*[-–—]\s*topic$/iu, "")
    .replace(/\s+official(?:\s+(?:music|channel|artist))?$/iu, "")
    .replace(/(?<=\p{L}{3})vevo$/iu, "")
    .trim();
}

/** Normalizes a single artist token for exact comparison (folded, no spaces/dots). */
function normalizeArtistToken(name: string): string {
  const cleaned = stripChannelSuffix(name);
  return normalizeTitle(foldStylized(foldLatin(cleaned))).replace(/\s+/g, "");
}

/** Drops a leading "the" on multi-character artist keys ("theweeknd" → "weeknd"). */
function dropLeadingThe(key: string): string {
  return key.startsWith("the") && key.length >= 6 ? key.slice(3) : key;
}

/** Each credited artist, folded and without spaces or dots ("A. R. Rahman" = "AR Rahman", "Beyoncé" = "beyonce"). */
export function artistNames(artist: string): string[] {
  return artist
    .split(/\s*(?:,|&|\+|\/|;|、|\sx\s|\sand\s|\s(?:feat|ft)\.?\s|\sfeaturing\s|\swith\s|\svs\.?\s)\s*/iu)
    .map(normalizeArtistToken)
    .filter(Boolean);
}

/** Whole-artist folded representation without splitting on "," / "&" / "/" (e.g. "Tyler, The Creator", "AC/DC"). */
function wholeArtistKeys(artist: string): string[] {
  const cleaned = stripChannelSuffix(artist);
  const full = normalizeTitle(foldStylized(foldLatin(cleaned))).replace(/\s+/g, "");
  const withoutAnd = normalizeTitle(foldLatin(cleaned).replace(/\s*[&+,/]\s*/g, " ")).replace(/\s+/g, "");
  return [...new Set([full, withoutAnd].filter((s) => s.length >= 3))];
}

/** Space-separated normalized artist word tokens for boundary-safe partial containment. */
function artistWordTokens(artist: string): string[] {
  return normalizeTitle(foldStylized(foldLatin(stripChannelSuffix(artist))))
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !GENERIC_ARTIST_TOKENS.has(w));
}

/** Dice similarity over character pairs, spaces ignored: 1 = the same letters in the same order. */
export function similarity(a: string, b: string): number {
  const x = a.replace(/\s+/g, "");
  const y = b.replace(/\s+/g, "");
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const pairs = new Map<string, number>();
  for (let i = 0; i < x.length - 1; i++) pairs.set(x.slice(i, i + 2), (pairs.get(x.slice(i, i + 2)) ?? 0) + 1);
  let shared = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const n = pairs.get(y.slice(i, i + 2)) ?? 0;
    if (n > 0) {
      shared++;
      pairs.set(y.slice(i, i + 2), n - 1);
    }
  }
  return (2 * shared) / (x.length - 1 + y.length - 1);
}

/** Normalized Levenshtein similarity for short strings where bigram Dice over-penalizes a single letter difference. */
function editSimilarity(a: string, b: string): number {
  const x = a.replace(/\s+/g, "");
  const y = b.replace(/\s+/g, "");
  const maxLen = Math.max(x.length, y.length);
  if (!maxLen) return 1;
  if (x === y) return 1;
  if (Math.abs(x.length - y.length) > 2) return 0;
  const prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  const curr = new Array<number>(y.length + 1);
  for (let i = 1; i <= x.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= y.length; j++) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= y.length; j++) prev[j] = curr[j];
  }
  return 1 - prev[y.length] / maxLen;
}

/** Combined title similarity: Dice bigrams, word-set equivalence, and edit tolerance for minor spelling variations. */
function titleSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  let best = similarity(a, b);
  if (best >= 0.99) return best;

  // Word-order invariance for multi-word titles that share all exact words.
  const wordsA = a.split(/\s+/).filter(Boolean);
  const wordsB = b.split(/\s+/).filter(Boolean);
  if (wordsA.length >= 2 && wordsA.length === wordsB.length) {
    const sortedA = [...wordsA].sort().join(" ");
    const sortedB = [...wordsB].sort().join(" ");
    if (sortedA === sortedB) best = Math.max(best, 0.92);
  }

  // Minor 1-character typo / extra letter on medium-length titles (length >= 4).
  const lenA = a.replace(/\s+/g, "").length;
  const lenB = b.replace(/\s+/g, "").length;
  if (Math.min(lenA, lenB) >= 4 && Math.max(lenA, lenB) <= 14) {
    const edit = editSimilarity(a, b);
    if (edit >= 0.85) best = Math.max(best, edit * 0.95);
  }
  return best;
}

/** Returns exact/alias artist match quality (0 if not an exact/alias match). */
function oneArtistExactMatches(
  wanted: string,
  creditedSet: ReadonlySet<string>,
  creditedNoThe: ReadonlySet<string>,
  creditedList: readonly string[],
): number {
  if (creditedSet.has(wanted)) return 1;
  const noThe = dropLeadingThe(wanted);
  if (creditedNoThe.has(noThe)) return 0.95;
  // High-similarity fuzzy match for minor spelling differences on longer artist names.
  if (wanted.length >= 5) {
    for (const c of creditedList) {
      if (c.length >= 5 && similarity(wanted, c) >= 0.86) return 0.85;
    }
  }
  return 0;
}

/**
 * Evaluates artist agreement between target and candidate:
 * - Strong matches: exact folded credit, leading-"the" stripped, featured crossover, whole unsplit
 *   comma/slash name ("Tyler, The Creator", "AC/DC"), or >=0.86 Dice similarity on 5+ char names.
 * - Partial single-word containment ("Pritam" ⊂ "Pritam Chakraborty", "Guè" ⊂ "Guè Pequeno"):
 *   ONLY accepted when corroborated by the same album and tight duration (`partial: true`),
 *   so distinct artists sharing one word ("Drake" / "Drake Bell", "Future" / "Future Islands",
 *   "Nelly" / "Nelly Furtado") never match.
 */
function artistMatchQuality(
  target: MatchTarget,
  song: Track,
  sameAlbum: boolean,
  allowPartial: boolean,
): { matched: number; total: number; quality: number; partial: boolean } {
  const wanted = artistNames(target.artist);
  const credited = artistNames(song.artist);
  if (!wanted.length || !credited.length) return { matched: 0, total: wanted.length, quality: 0, partial: false };

  const targetFeats = featuredArtistsInTitle(target.title);
  const songFeats = featuredArtistsInTitle(song.title);

  const allWanted = [...new Set([...wanted, ...targetFeats])];
  const allCredited = [...new Set([...credited, ...songFeats])];

  const creditedSet = new Set(allCredited);
  const creditedNoThe = new Set(allCredited.map(dropLeadingThe));

  let matched = 0;
  let qualitySum = 0;

  for (const w of allWanted) {
    const q = oneArtistExactMatches(w, creditedSet, creditedNoThe, allCredited);
    if (q > 0) {
      matched++;
      qualitySum += q;
    }
  }

  // Whole-string unsplit match for artists containing commas/slashes ("Tyler, The Creator", "AC/DC").
  if (matched === 0) {
    const wholeW = wholeArtistKeys(target.artist);
    const wholeC = new Set(wholeArtistKeys(song.artist));
    for (const w of wholeW) {
      if (wholeC.has(w) || wholeC.has(dropLeadingThe(w))) {
        matched = 1;
        qualitySum = 0.95;
        break;
      }
    }
  }

  if (matched > 0) {
    return { matched, total: wanted.length, quality: qualitySum / matched, partial: false };
  }

  // Single-word containment requires same album corroboration (e.g. "Pritam" / "Pritam Chakraborty"
  // on the same soundtrack) so unrelated artists sharing a first name never collide.
  if (sameAlbum && allowPartial) {
    const creditedWords = new Set(artistWordTokens(song.artist));
    const wantedWords = new Set(artistWordTokens(target.artist));
    const forward = allWanted.some((w) => w.length >= 3 && !GENERIC_ARTIST_TOKENS.has(w) && creditedWords.has(w));
    const reverse = allCredited.some((c) => c.length >= 3 && !GENERIC_ARTIST_TOKENS.has(c) && wantedWords.has(c));
    if (forward || reverse) {
      return { matched: 1, total: wanted.length, quality: 0.45, partial: true };
    }
  }

  return { matched: 0, total: wanted.length, quality: 0, partial: false };
}

/**
 * If a YouTube video/upload title is written "Artist - Song Title", returns the right-hand song
 * title when the left-hand prefix matches one of the target or candidate artists.
 */
function stripArtistPrefixFromTitle(songTitle: string, target: MatchTarget, songArtist: string): string | null {
  const m = /^(.+?)\s[-–—]\s(.+)$/u.exec(songTitle.trim());
  if (!m) return null;
  const prefix = m[1].trim();
  const rest = m[2].trim();
  if (!prefix || !rest) return null;
  const prefixKeys = new Set([...artistNames(prefix), ...wholeArtistKeys(prefix)]);
  const refKeys = new Set([
    ...artistNames(target.artist),
    ...wholeArtistKeys(target.artist),
    ...artistNames(songArtist),
    ...wholeArtistKeys(songArtist),
  ]);
  for (const k of prefixKeys) {
    if (refKeys.has(k) || refKeys.has(dropLeadingThe(k))) return rest;
  }
  return null;
}

/** Returns true when the candidate title names a non-song video (tutorial, reaction, lesson…) that the target did not ask for. */
function hasUnwantedNonSongTag(targetTitle: string, songTitle: string): boolean {
  const targetFolded = foldLatin(targetTitle);
  const songFolded = foldLatin(songTitle);
  if (!NON_SONG_VIDEO.test(songFolded)) return false;
  return !NON_SONG_VIDEO.test(targetFolded);
}

/** The first language a title or album names ("Maari 2 [Telugu]", "(Hindi Version)"), or null. */
export function languageOf(text: string): string | null {
  const folded = foldLatin(text).toLocaleLowerCase();
  return LANGUAGE_WORDS.find((l) => new RegExp(`\\b${l}\\b`, "u").test(folded)) ?? null;
}

/** How sure a candidate is the target (higher is surer), or null when it is a different recording. */
export function matchScore(target: MatchTarget, song: Track, prefer = "", opts?: MatchOptions): number | null {
  const vPenalty = versionPenalty(target.title, song.title);
  if (vPenalty === null) return null;
  if (hasUnwantedNonSongTag(target.title, song.title)) return null;

  const targetCore = titleWords(target.title);
  const candCore = titleWords(song.title);
  let sim = titleSimilarity(targetCore, candCore);

  // Check "Artist - Song Title" YouTube upload/video format when the bare core didn't match.
  if (sim < MIN_TITLE_SIMILARITY) {
    const rightSide = stripArtistPrefixFromTitle(song.title, target, song.artist);
    if (rightSide) {
      const rightSim = titleSimilarity(targetCore, titleWords(rightSide));
      if (rightSim > sim) sim = rightSim * 0.98;
    }
  }

  // Check alternate title inside parentheses on either side (e.g. "I'll Fly With You (L'Amour Toujours)").
  if (sim < MIN_TITLE_SIMILARITY) {
    for (const alt of bracketedAltTitles(song.title)) {
      const altSim = titleSimilarity(targetCore, alt);
      if (altSim > sim) sim = altSim * 0.97;
    }
    for (const alt of bracketedAltTitles(target.title)) {
      const altSim = titleSimilarity(alt, candCore);
      if (altSim > sim) sim = altSim * 0.97;
    }
  }

  if (sim < MIN_TITLE_SIMILARITY) return null;

  const sameAlbum = !!(target.album && song.album && titleWords(target.album) === titleWords(song.album));
  const gap = target.duration && song.duration ? Math.abs(target.duration - song.duration) : null;

  const wanted = artistNames(target.artist);
  const credited = artistNames(song.artist);
  const allowPartial = !opts?.allowVideoFallback && (gap === null || gap <= 5);
  const artistCheck = artistMatchQuality(target, song, sameAlbum, allowPartial);

  // Also check if a YouTube video's title contains the target artist ("Coldplay - Yellow") when the uploader channel differs.
  let titleCarriedArtist = false;
  if (wanted.length && credited.length && !artistCheck.matched && opts?.allowVideoFallback) {
    const rightSide = stripArtistPrefixFromTitle(song.title, target, "");
    if (rightSide && titleSimilarity(targetCore, titleWords(rightSide)) >= 0.92) {
      titleCarriedArtist = true;
    }
  }

  // No exception for an exact title at the exact length: a dub ("Srivalli", Telugu and Hindi)
  // is exactly that, sung by someone else.
  if (wanted.length && credited.length && !artistCheck.matched && !titleCarriedArtist) return null;

  // Keep length checks tight when the uploader isn't the artist or artist match is only partial.
  const strongExactArtist = sim >= 0.92 && !artistCheck.partial && (artistCheck.matched > 0 || !wanted.length || !credited.length);
  const maxGap = titleCarriedArtist || artistCheck.partial
    ? MAX_LENGTH_GAP
    : opts?.allowVideoFallback && strongExactArtist
      ? Math.max(20, Math.min(45, Math.round((target.duration || 0) * 0.15)))
      : strongExactArtist
        ? Math.max(20, Math.min(45, Math.round((target.duration || 0) * 0.12)))
        : MAX_LENGTH_GAP;
  if (gap !== null && gap > maxGap) return null;

  let score = sim * 100 + vPenalty;
  if (artistCheck.matched) {
    const ratio = artistCheck.total ? Math.min(1, artistCheck.matched / artistCheck.total) : 1;
    score += 30 * artistCheck.quality + (artistCheck.partial ? 0 : 10 * ratio);
  } else if (titleCarriedArtist) {
    score += 18;
  }

  if (gap !== null) {
    if (gap <= 3) score += 20;
    else if (gap <= 8) score += 10;
    else if (gap > MAX_LENGTH_GAP) score -= opts?.allowVideoFallback ? 20 : 15;
  }

  if (sameAlbum) score += 10;
  // The song's own words ("(Telugu)", an album "[Telugu]") beat the general preference.
  const lang = languageOf(`${target.title} ${target.album ?? ""}`) || prefer;
  if (lang) {
    const got = languageOf(`${song.title} ${song.album ?? ""}`);
    if (got === lang) score += 15;
    else if (got) score -= 40;
  }
  if (opts?.allowVideoFallback) score -= 8;
  // Partial artist matches and imperfect sub-version matches never count as a strong match.
  if (artistCheck.partial || vPenalty < 0 || titleCarriedArtist) {
    score = Math.min(score, IMPERFECT_MATCH_CAP);
  }
  return score;
}

/** The best candidate that is the target, or null. */
export function bestMatch(target: MatchTarget, candidates: readonly Track[], prefer = "", opts?: MatchOptions): Track | null {
  let best: Track | null = null;
  let bestScore = -Infinity;
  for (const song of candidates) {
    if (!song?.id) continue;
    const score = matchScore(target, song, prefer, opts);
    if (score !== null && score > bestScore) {
      best = song;
      bestScore = score;
    }
  }
  return best;
}

/** Extracts raw artist display names in source order (for building search queries). */
function rawArtistParts(artist: string): string[] {
  return artist
    .split(/\s*(?:,|&|;|、|\sx\s|\s(?:feat|ft)\.?\s|\sfeaturing\s|\swith\s)\s*/iu)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Cleans a title for search queries (brackets & dash tails dropped, version markers kept without duplicating words already in the title). */
function cleanQueryTitle(title: string): string {
  const bare = stripBrackets(title).replace(/\s[-–—]\s.*$/u, " ").replace(EDITION_TAIL, " ").replace(/\s+/g, " ").trim();
  const base = bare || title.trim();
  const baseFolded = foldLatin(base).toLocaleLowerCase();
  const extraMarks = versionMarks(title)
    .split(" ")
    .filter((m) => m && !new RegExp(`\\b${m}\\b`, "u").test(baseFolded))
    .join(" ");
  return [base, extraMarks].filter(Boolean).join(" ");
}

/**
 * What to ask YouTube Music's song search, best first: the title without its packaging (version
 * markers kept) and the first artist, then the title alone, for catalogues that credit a song to
 * its composer or film rather than its singer.
 */
export function searchQueries(target: MatchTarget): string[] {
  const name = cleanQueryTitle(target.title);
  const first = target.artist.split(/\s*(?:,|&|\sx\s|\s(?:feat|ft)\.?\s)\s*/iu)[0]?.trim() ?? "";
  return [...new Set([first ? `${name} ${first}` : name, name])].filter(Boolean);
}

/**
 * Additional fallback queries used when primary `searchQueries` find no match:
 * - secondary artist (e.g. Spotify lists composer first, singer second: "Pritam, Arijit Singh" → "Kesariya Arijit Singh")
 * - title + first artist + album (disambiguates common single-word titles like "Home", "Intro", "Run")
 * - Latin-folded query when the title or artist uses diacritics/stylized characters ("Måneskin", "Guè", "P!nk")
 */
export function extendedSearchQueries(target: MatchTarget): string[] {
  const primary = new Set(searchQueries(target).map((q) => q.toLowerCase()));
  const name = cleanQueryTitle(target.title);
  const artists = rawArtistParts(target.artist);
  const first = artists[0] ?? "";
  const second = artists[1] ?? "";
  const album = target.album ? stripBrackets(target.album).replace(/\s[-–—]\s.*$/u, " ").replace(/\s+/g, " ").trim() : "";

  const candidates: string[] = [];
  if (second) candidates.push(`${name} ${second}`);
  if (first && second) candidates.push(`${name} ${first} ${second}`);
  if (album && titleWords(album) !== titleWords(target.title)) {
    candidates.push(first ? `${name} ${first} ${album}` : `${name} ${album}`);
  }
  const foldedName = foldStylized(foldLatin(name)).replace(/\s+/g, " ").trim();
  const foldedFirst = foldStylized(foldLatin(first)).replace(/\s+/g, " ").trim();
  if (foldedName !== name || foldedFirst !== first) {
    candidates.push(foldedFirst ? `${foldedName} ${foldedFirst}` : foldedName);
  }

  const out: string[] = [];
  const seen = new Set(primary);
  for (const q of candidates) {
    const trimmed = q.trim();
    const key = trimmed.toLowerCase();
    if (trimmed && !seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}
