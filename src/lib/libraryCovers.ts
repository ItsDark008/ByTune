/**
 * Sleeves for the collections Ritmo keeps for you: Liked Songs, Replay,
 * Downloads and Local Music. Each is one soft diagonal light, deep at the top
 * left and pale at the bottom right, under a single white mark, drawn as SVG
 * so it stays sharp at every size. Liked Songs is violet into mint (the
 * user's pick); the others take colours of their own. Below them, My Space's
 * own picture and the sleeves of the apps inside it.
 */

const sleeve = (stops: readonly [string, string, string], mark: (mid: string) => string): string =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240">` +
      `<defs>` +
      `<linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0" stop-color="${stops[0]}"/><stop offset="0.52" stop-color="${stops[1]}"/><stop offset="1" stop-color="${stops[2]}"/>` +
      `</linearGradient>` +
      // A faint sheen from the top left, so the light reads as light rather than a flat fill.
      `<radialGradient id="s" cx="0.2" cy="0.1" r="0.8"><stop offset="0" stop-color="#fff" stop-opacity="0.18"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>` +
      `</defs>` +
      `<rect width="240" height="240" fill="url(#g)"/><rect width="240" height="240" fill="url(#s)"/>` +
      `<g transform="translate(69.6 69.6) scale(4.2)" fill="#fff">${mark(stops[1])}</g>` +
      `</svg>`
  )}`;

/** A full heart, its point rounded off like the lobes. */
const HEART = () =>
  `<path d="M12 20.4 4.6 13.1C2.5 11 2.2 7.7 4.1 5.6 6 3.5 9.3 3.4 11.4 5.4L12 6l.6-.6c2.1-2 5.4-1.9 7.3.2 1.9 2.1 1.6 5.4-.5 7.5Z" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/>`;

/** Three bars of a listening chart. */
const BARS = () =>
  `<rect x="4.2" y="11" width="4.2" height="9" rx="2.1"/><rect x="9.9" y="4" width="4.2" height="16" rx="2.1"/><rect x="15.6" y="8" width="4.2" height="12" rx="2.1"/>`;

/** An arrow coming down into a tray. */
const DOWN = () =>
  `<g fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.8v10.4"/><path d="m7.4 9.8 4.6 4.6 4.6-4.6"/><path d="M4.8 19.6h14.4"/></g>`;

/** A folder with a note on it, the note cut in the sleeve's own colour. */
const FOLDER = (mid: string) =>
  `<path d="M3.2 7.4c0-1.4 1.1-2.5 2.5-2.5h3.7c.7 0 1.3.3 1.8.8l1.2 1.3h5.9c1.4 0 2.5 1.1 2.5 2.5v8.3c0 1.4-1.1 2.5-2.5 2.5H5.7c-1.4 0-2.5-1.1-2.5-2.5Z"/>` +
  `<g fill="${mid}"><circle cx="11.6" cy="15.2" r="1.9"/><rect x="12.7" y="9.2" width="1.5" height="6.2" rx=".7"/><path d="M13.4 9.2h2.9c.4 0 .7.3.7.7v.9h-3.6Z"/></g>`;

export const LIKED_COVER = sleeve(["#4310F5", "#8D85E5", "#B4F0D6"], HEART);
export const REPLAY_COVER = sleeve(["#E0135A", "#F77B7B", "#FFDDB0"], BARS);
export const DOWNLOADS_COVER = sleeve(["#1238E6", "#3D8BF2", "#CDE9FF"], DOWN);
export const LOCAL_COVER = sleeve(["#E2550B", "#F59A2F", "#FFEAB0"], FOLDER);

const svg = (body: string): string => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240">${body}</svg>`)}`;

/**
 * My Space (the user's pick, 2026-12-05, "Orbit"): a lit planet in an indigo night, ringed by an orbit
 * that carries a Spotify-green and an Apple Music-pink moon, the apps that circle your space. The ring
 * passes behind the planet and in front of it, and the planet's far side falls into shade.
 */
export const SPACE_COVER = svg(
  `<defs>` +
    `<radialGradient id="n" cx="0.34" cy="0.26" r="0.9"><stop offset="0" stop-color="#8B93FA"/><stop offset="0.42" stop-color="#4338CA"/><stop offset="1" stop-color="#0A0E24"/></radialGradient>` +
    `<radialGradient id="h" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#A5B4FC" stop-opacity="0.55"/><stop offset="1" stop-color="#A5B4FC" stop-opacity="0"/></radialGradient>` +
    `<linearGradient id="p" x1="0.2" y1="0.1" x2="0.85" y2="0.95"><stop offset="0" stop-color="#FFFFFF"/><stop offset="0.6" stop-color="#E0E7FF"/><stop offset="1" stop-color="#A5B4FC"/></linearGradient>` +
    `<linearGradient id="t" x1="0.25" y1="0.2" x2="0.9" y2="0.95"><stop offset="0.5" stop-color="#3730A3" stop-opacity="0"/><stop offset="1" stop-color="#3730A3" stop-opacity="0.5"/></linearGradient>` +
    `<radialGradient id="s" cx="0.2" cy="0.1" r="0.8"><stop offset="0" stop-color="#fff" stop-opacity="0.16"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>` +
  `</defs>` +
  `<rect width="240" height="240" fill="url(#n)"/><rect width="240" height="240" fill="url(#s)"/>` +
  `<g fill="#fff"><circle cx="52" cy="50" r="3.4" fill-opacity="0.85"/><circle cx="186" cy="44" r="2.6" fill-opacity="0.6"/>` +
  `<circle cx="203" cy="196" r="2.8" fill-opacity="0.5"/><circle cx="40" cy="186" r="2.3" fill-opacity="0.5"/><circle cx="146" cy="28" r="2" fill-opacity="0.55"/></g>` +
  `<circle cx="120" cy="125" r="74" fill="url(#h)"/>` +
  `<ellipse cx="120" cy="125" rx="88" ry="31" transform="rotate(-24 120 125)" fill="none" stroke="#fff" stroke-opacity="0.45" stroke-width="7"/>` +
  `<circle cx="120" cy="125" r="41" fill="url(#p)"/><circle cx="120" cy="125" r="41" fill="url(#t)"/>` +
  `<g transform="rotate(-24 120 125)">` +
    `<path d="M208 125A88 31 0 0 1 32 125" fill="none" stroke="#fff" stroke-width="7.5" stroke-linecap="round"/>` +
    `<circle cx="202.7" cy="135.6" r="14" fill="#1ED760"/><circle cx="37.3" cy="114.4" r="12" fill="#FA2D48"/>` +
  `</g>`
);

/** My Space's app cards: the app's own mark on a dark sleeve lit from below in its colour. */
const appSleeve = (color: string, mark: string): string =>
  svg(
    `<defs><radialGradient id="l" cx="0.5" cy="1.15" r="1"><stop offset="0" stop-color="${color}" stop-opacity="0.9"/>` +
      `<stop offset="0.45" stop-color="${color}" stop-opacity="0.28"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient></defs>` +
      `<rect width="240" height="240" fill="#0d0d12"/><rect width="240" height="240" fill="url(#l)"/>${mark}`
  );

export const SPOTIFY_SLEEVE = appSleeve(
  "#1ED760",
  `<path transform="translate(66 66) scale(4.5)" fill="#1ED760" d="M12.438 1.009C6.368.769 1.251 5.494 1.008 11.565c-.24 6.07 4.485 11.186 10.556 11.426 6.07.242 11.185-4.484 11.427-10.554S18.507 1.251 12.438 1.009m4.644 16.114a.657.657 0 0 1-.897.246 13.2 13.2 0 0 0-4.71-1.602 13.2 13.2 0 0 0-4.968.242.658.658 0 0 1-.31-1.278 14.5 14.5 0 0 1 5.46-.265c1.837.257 3.579.851 5.177 1.76.315.178.425.58.246.896zm1.445-2.887a.853.853 0 0 1-1.158.344 16.2 16.2 0 0 0-5.475-1.797 16.2 16.2 0 0 0-5.758.219.855.855 0 0 1-1.018-.65.85.85 0 0 1 .65-1.018 17.9 17.9 0 0 1 6.362-.241 17.9 17.9 0 0 1 6.049 1.985c.415.224.57.743.344 1.158zm1.602-3.255a1.05 1.05 0 0 1-1.418.448 19.7 19.7 0 0 0-6.341-2.025 19.6 19.6 0 0 0-6.655.199 1.05 1.05 0 1 1-.417-2.06 21.7 21.7 0 0 1 7.364-.22 21.7 21.7 0 0 1 7.019 2.24c.515.268.715.903.448 1.418"/>`
);

export const APPLE_SLEEVE = appSleeve(
  "#FA2D48",
  `<defs><linearGradient id="a" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FB5C74"/><stop offset="1" stop-color="#FA233B"/></linearGradient></defs>` +
    `<g transform="translate(66 66) scale(4.5)"><rect width="24" height="24" rx="5.4" fill="url(#a)"/><g fill="#fff">` +
    `<rect x="9" y="7.2" width="1.5" height="8.8" rx="0.4"/><rect x="15.6" y="5.4" width="1.5" height="9" rx="0.4"/><path d="M9 6.4 17.1 4.6v2.3L9 8.7Z"/>` +
    `<ellipse cx="7.7" cy="16" rx="2.5" ry="1.95" transform="rotate(-20 7.7 16)"/><ellipse cx="14.3" cy="14.4" rx="2.5" ry="1.95" transform="rotate(-20 14.3 14.4)"/></g></g>`
);
