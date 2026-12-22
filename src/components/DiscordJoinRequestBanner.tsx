/**
 * Global floating overlay for incoming Discord `ACTIVITY_JOIN_REQUEST` cards.
 * Mounted in App.tsx (bottom-right above PlayerBar) so it works from any view
 * without altering RoomView's viewport-locked 3-column layout.
 */
import { useEffect, useState } from "react";
import { Check, Lock, Users, X } from "lucide-react";
import { Btn } from "./primitives";
import { Tooltip } from "./Tooltip";
import { DISCORD_JOIN_REQ_TTL_MS } from "../lib/discordActivity";
import { replyDiscordJoinRequest } from "../lib/discordRpc";
import { updateRoomSettings } from "../lib/rooms";
import { roomAvatarStyle } from "../lib/avatar";
import { useDiscord } from "../stores/discord";
import { useRoom } from "../stores/room";

export function DiscordJoinRequestBanner() {
  const requests = useDiscord((s) => s.joinRequests);
  const roomView = useRoom((s) => s.view);
  const room = roomView.state;
  const [busyId, setBusyId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (requests.length === 0) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [requests.length > 0]);

  if (requests.length === 0 || !room) return null;

  const head = requests[0];
  const extra = requests.length - 1;
  const isHost = roomView.me === room.hostId;
  const maxMembers = room.maxMembers ?? 10;
  const isFull = room.members.length >= maxMembers;
  const isLocked = room.locked === true;
  const remainingSec = Math.max(0, Math.ceil((head.receivedAt + DISCORD_JOIN_REQ_TTL_MS - now) / 1000));
  const fallback = roomAvatarStyle(head.userId, head.displayName || head.username);
  const busy = busyId === head.userId;

  const handleAccept = async (unlockFirst = false): Promise<void> => {
    if (busy) return;
    setBusyId(head.userId);
    try {
      if (unlockFirst) {
        const ok = await updateRoomSettings({ locked: false });
        if (!ok) return;
      }
      await replyDiscordJoinRequest(head.userId, true);
    } finally {
      setBusyId(null);
    }
  };

  const handleDecline = async (): Promise<void> => {
    if (busy) return;
    setBusyId(head.userId);
    try {
      await replyDiscordJoinRequest(head.userId, false);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed right-5 bottom-[92px] z-[65] w-[328px] rounded-2xl glass-strong p-3.5 shadow-2xl border border-ink-hi/[0.12] animate-fade-in space-y-2.5"
    >
      <div className="flex items-center gap-2.5">
        <div
          className="w-9 h-9 rounded-full overflow-hidden shrink-0 grid place-items-center ring-1 ring-indigo-400/40"
          style={head.avatarUrl ? undefined : { background: fallback.background }}
        >
          {head.avatarUrl ? (
            <img
              src={head.avatarUrl}
              alt=""
              width={36}
              height={36}
              referrerPolicy="no-referrer"
              loading="lazy"
              className="w-full h-full object-cover"
            />
          ) : (
            <span className="text-[13px] font-bold text-black/85">
              {(head.displayName || head.username || "?")[0]?.toUpperCase()}
            </span>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="text-[13px] font-bold text-ink-hi truncate">{head.displayName}</span>
            {extra > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-indigo-400/20 text-indigo-200 text-[10px] font-semibold shrink-0 tabular-nums">
                +{extra} more
              </span>
            )}
          </div>
          <div className="text-[11.5px] text-ink-hi/60 truncate">
            wants to listen together · <span className="tabular-nums">{remainingSec}s</span>
          </div>
        </div>
      </div>

      {(isLocked || isFull) && (
        <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-amber-400/12 border border-amber-400/25 text-[11px] text-amber-200">
          {isLocked ? <Lock className="w-3 h-3 shrink-0" /> : <Users className="w-3 h-3 shrink-0" />}
          <span>
            {isFull
              ? `Room is full (${room.members.length}/${maxMembers})`
              : isHost
                ? "Room is locked — unlock to let them join"
                : "Room is locked by the host"}
          </span>
        </div>
      )}

      <div className="flex items-center justify-end gap-1.5">
        {isLocked && isHost && !isFull ? (
          <Tooltip label="Unlock room and accept Discord invite">
            <Btn variant="white" size="sm" icon={Check} disabled={busy} onClick={() => void handleAccept(true)}>
              Unlock &amp; Accept
            </Btn>
          </Tooltip>
        ) : (
          <Tooltip
            label={
              isFull
                ? "Room is at maximum capacity"
                : isLocked
                  ? "Room is locked — only the host can unlock it"
                  : "Send Discord room invite to this friend"
            }
          >
            <Btn
              variant="white"
              size="sm"
              icon={Check}
              disabled={busy || isFull || isLocked}
              onClick={() => void handleAccept(false)}
            >
              Accept
            </Btn>
          </Tooltip>
        )}
        <Tooltip label="Decline this join request">
          <Btn variant="glass" size="sm" icon={X} disabled={busy} onClick={() => void handleDecline()}>
            Decline
          </Btn>
        </Tooltip>
      </div>
    </div>
  );
}
