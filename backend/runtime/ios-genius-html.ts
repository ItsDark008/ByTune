/**
 * Pure JS Genius HTML lyrics extractor (`#runtime-html-parser`).
 * Zero `jsdom`, zero `node:*` — runs cleanly inside iOS/iPadOS Web Worker.
 */
function decodeEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&amp;/gi, "&");
}

function extractBalancedDiv(html: string, startIdx: number): string {
  let depth = 0;
  let i = startIdx;
  const openRe = /<div\b[^>]*>|<\/div>/gi;
  openRe.lastIndex = startIdx;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(html)) !== null) {
    if (m[0].startsWith("</")) {
      depth -= 1;
      if (depth === 0) return html.slice(i, m.index);
    } else {
      if (depth === 0) i = openRe.lastIndex;
      depth += 1;
    }
  }
  return "";
}

function stripExcluded(fragment: string): string {
  // Remove non-lyric blocks, scripts, styles, buttons, and excluded containers.
  let out = fragment
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<button\b[^>]*>[\s\S]*?<\/button>/gi, "");

  // Drop divs flagged with data-exclude-from-selection / LyricsHeader / SongBioPreview / InreadAd.
  const excludeRe = /<div\b[^>]*(?:data-exclude-from-selection="true"|LyricsHeader__Container|SongBioPreview__Container|InreadAd__Container)[^>]*>/i;
  let guard = 0;
  while (guard++ < 32) {
    const match = excludeRe.exec(out);
    if (!match) break;
    let depth = 0;
    let end = out.length;
    const tagRe = /<div\b[^>]*>|<\/div>/gi;
    tagRe.lastIndex = match.index;
    let t: RegExpExecArray | null;
    while ((t = tagRe.exec(out)) !== null) {
      if (t[0].startsWith("</")) {
        depth -= 1;
        if (depth === 0) {
          end = tagRe.lastIndex;
          break;
        }
      } else {
        depth += 1;
      }
    }
    out = out.slice(0, match.index) + out.slice(end);
  }
  return out
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<p\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "");
}

export async function extractGeniusLyricsHtml(html: string): Promise<string | null> {
  const containers: string[] = [];
  const dataRe = /<div\b[^>]*data-lyrics-container="true"[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = dataRe.exec(html)) !== null) {
    containers.push(extractBalancedDiv(html, m.index));
  }
  if (!containers.length) {
    const legacyRe = /<div\b[^>]*class="[^"]*\blyrics\b[^"]*"[^>]*>/gi;
    while ((m = legacyRe.exec(html)) !== null) {
      containers.push(extractBalancedDiv(html, m.index));
    }
  }
  if (!containers.length) return null;

  const parts = containers
    .map((c) => decodeEntities(stripExcluded(c)))
    .filter((t) => t.trim().length > 0);
  if (!parts.length) return null;

  const cleaned = parts
    .join("\n")
    .replace(/\u00A0/g, " ")
    .replace(/\u200B/g, " ")
    .replace(/\uFEFF/g, " ")
    .replace(/\d*You might also like/gi, "")
    .trim()
    .replace(/\d*Embed\s*$/i, "")
    .trim();
  return cleaned || null;
}
