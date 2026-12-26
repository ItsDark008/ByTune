import { useId } from "react";

/**
 * Apple Music's icon as its app shows it: a white beamed note on Apple Music's pink-to-red square.
 * It marks what comes from Apple Music in Ritmo: a playlist link, or a connected account.
 */
export const APPLE_MUSIC_RED = "#FA2D48";

export function AppleMusicIcon({ className = "" }: { className?: string }) {
  // One gradient per icon: several icons on a page mustn't share (or lose) an id.
  const id = `am${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className}>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#FB5C74" />
          <stop offset="1" stopColor="#FA233B" />
        </linearGradient>
      </defs>
      <rect width="24" height="24" rx="5.4" fill={`url(#${id})`} />
      <g fill="#fff">
        <rect x="9" y="7.2" width="1.5" height="8.8" rx="0.4" />
        <rect x="15.6" y="5.4" width="1.5" height="9" rx="0.4" />
        <path d="M9 6.4 17.1 4.6v2.3L9 8.7Z" />
        <ellipse cx="7.7" cy="16" rx="2.5" ry="1.95" transform="rotate(-20 7.7 16)" />
        <ellipse cx="14.3" cy="14.4" rx="2.5" ry="1.95" transform="rotate(-20 14.3 14.4)" />
      </g>
    </svg>
  );
}
