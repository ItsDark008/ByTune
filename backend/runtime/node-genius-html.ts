/**
 * Node.js Genius HTML lyrics extractor (`#runtime-html-parser`).
 * Uses `jsdom` for Desktop sidecar builds.
 */
export async function extractGeniusLyricsHtml(html: string): Promise<string | null> {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM(html);
  try {
    const doc = dom.window.document;
    let containers = [...doc.querySelectorAll('div[data-lyrics-container="true"]')];
    if (!containers.length) containers = [...doc.querySelectorAll("div.lyrics")];
    if (!containers.length) return null;
    const parts: string[] = [];
    for (const container of containers) {
      container
        .querySelectorAll(
          '[data-exclude-from-selection="true"], .LyricsHeader__Container, .SongBioPreview__Container, .InreadAd__Container, button, script, style'
        )
        .forEach((node) => node.remove());
      container.querySelectorAll("br").forEach((br) => br.replaceWith(doc.createTextNode("\n")));
      container.querySelectorAll("p").forEach((p) => p.before("\n"));
      const text = container.textContent ?? "";
      if (text.trim()) parts.push(text);
    }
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
  } finally {
    dom.window.close();
  }
}
