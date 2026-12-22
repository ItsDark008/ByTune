/**
 * Room participant avatar: renders normalized Google profile thumbnails (=s96-c)
 * with no-referrer privacy, lazy decoding, bounded failed-URL fallback cache (64 FIFO),
 * deterministic gradient initials fallback, role ring/badge (Host / DJ), and presence dot.
 */
import { useState } from "react";
import { Crown, Disc3 } from "lucide-react";
import {
  isFailedAvatarUrl,
  normalizeRoomAvatarUrl,
  rememberFailedAvatarUrl,
  roomAvatarStyle,
} from "../lib/avatar";

export type RoomAvatarSize = "xs" | "sm" | "md" | "lg";

const SIZE_MAP: Record<RoomAvatarSize, { px: number; cls: string; text: string; dot: string; badge: string; icon: string }> = {
  xs: { px: 18, cls: "w-[18px] h-[18px]", text: "text-[9px]", dot: "w-2 h-2", badge: "w-3 h-3", icon: "w-2 h-2" },
  sm: { px: 28, cls: "w-7 h-7", text: "text-[11px]", dot: "w-2.5 h-2.5", badge: "w-3.5 h-3.5", icon: "w-2.5 h-2.5" },
  md: { px: 34, cls: "w-[34px] h-[34px]", text: "text-[13px]", dot: "w-2.5 h-2.5", badge: "w-4 h-4", icon: "w-2.5 h-2.5" },
  lg: { px: 42, cls: "w-[42px] h-[42px]", text: "text-[15px]", dot: "w-3 h-3", badge: "w-4 h-4", icon: "w-2.5 h-2.5" },
};

export function RoomAvatar({
  userId,
  name,
  avatarUrl,
  size = "md",
  isHost = false,
  isDj = false,
  away = false,
  showPresence = false,
  className = "",
}: {
  userId: string;
  name: string;
  avatarUrl?: string | null;
  size?: RoomAvatarSize;
  isHost?: boolean;
  isDj?: boolean;
  away?: boolean;
  showPresence?: boolean;
  className?: string;
}) {
  const normalized = normalizeRoomAvatarUrl(avatarUrl);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = !!normalized && failedUrl !== normalized && !isFailedAvatarUrl(normalized);
  const s = SIZE_MAP[size];
  const fallback = roomAvatarStyle(userId || name, name);

  const ringClass = isHost
    ? "ring-[1.5px] ring-amber-400/80 ring-offset-1 ring-offset-black/70"
    : isDj
      ? "ring-[1.5px] ring-sky-400/75 ring-offset-1 ring-offset-black/70"
      : "ring-1 ring-ink-hi/15";

  return (
    <span className={`relative inline-flex shrink-0 select-none ${s.cls} ${className}`}>
      <span
        className={`w-full h-full rounded-full overflow-hidden grid place-items-center transition-opacity ${ringClass} ${
          away ? "opacity-55 saturate-50" : ""
        }`}
        style={showImage ? undefined : { background: fallback.background }}
      >
        {showImage ? (
          <img
            src={normalized}
            alt=""
            width={s.px}
            height={s.px}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => {
              rememberFailedAvatarUrl(normalized);
              setFailedUrl(normalized);
            }}
            className="w-full h-full object-cover rounded-full"
          />
        ) : (
          <span aria-hidden className={`font-bold text-black/85 leading-none ${s.text}`}>
            {fallback.letter}
          </span>
        )}
      </span>

      {size !== "xs" && (isHost || isDj) && (
        <span
          aria-hidden
          title={isHost ? "Host" : "DJ"}
          className={`absolute -top-1 -right-1 rounded-full grid place-items-center border border-black/80 ${s.badge} ${
            isHost ? "bg-amber-400 text-black" : "bg-sky-400 text-black"
          }`}
        >
          {isHost ? <Crown className={s.icon} strokeWidth={2.5} /> : <Disc3 className={s.icon} strokeWidth={2.5} />}
        </span>
      )}

      {showPresence && size !== "xs" && (
        <span
          aria-hidden
          title={away ? "Away" : "Active"}
          className={`absolute -bottom-0.5 -right-0.5 rounded-full border-[1.5px] border-black/85 ${s.dot} ${
            away ? "bg-ink-hi/35" : "bg-emerald-400"
          }`}
        />
      )}
    </span>
  );
}
