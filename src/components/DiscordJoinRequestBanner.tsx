/**
 * Global floating overlay for incoming Discord `ACTIVITY_JOIN_REQUEST` cards.
 * Mounted in App.tsx in the top-right notification stack (z-banner, top-[72px])
 * so it never overlaps RoomView's Leave button or PlayerBar, uses opaque .surface-sheet
 * + SoftShadow (Balanced Native Glass), and supports cycling/dismissing queued +N requests.
 */
import { useEffect, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Lock, Radio, Users, X } from "lucide-react";
import { Badge, Btn } from "./primitives";
import { POPOVER_SHADOW, SoftShadow } from "./SoftShadow";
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
  const [idx, setIdx] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (requests.length === 0) {
      setIdx(0);
      return;
    }
    setIdx((cur) => Math.min(cur, requests.length - 1));
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [requests.length]);

  if (requests.length === 0 || !room) return null;

  const safeIdx = Math.min(idx, requests.length - 1);
  const head = requests[safeIdx];
  const total = requests.length;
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
      style={{ borderRadius: "16px" }}
      className="fixed right-5 top-[72px] z-banner isolate w-[336px] surface-sheet p-3.5 animate-fade-in space-y-2.5"
    >
      <SoftShadow shadows={POPOVER_SHADOW} radius={16} />

      <div className="flex items-center justify-between gap-2">
        <Badge dot="discord" icon={Radio}>
          Discord join request
        </Badge>
        {total > 1 && (
          <div className="flex items-center gap-0.5 text-[11px] text-ink-faint tabular-nums">
            <button
              type="button"
              aria-label="Previous request"
              onClick={() => setIdx((cur) => (cur - 1 + total) % total)}
              className="w-5 h-5 rounded-md grid place-items-center hover:text-ink-hi hover:bg-ink-hi/[0.08] transition-colors"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <span>
              {safeIdx + 1}/{total}
            </span>
            <button
              type="button"
              aria-label="Next request"
              onClick={() => setIdx((cur) => (cur + 1) % total)}
              className="w-5 h-5 rounded-md grid place-items-center hover:text-ink-hi hover:bg-ink-hi/[0.08] transition-colors"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      <div className="flex items-center gap-2.5">
        <div
          className="w-9 h-9 rounded-full overflow-hidden shrink-0 grid place-items-center ring-1 ring-ink-hi/20"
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
          <div className="text-[13px] font-bold text-ink-hi truncate">{head.displayName}</div>
          <div className="text-[11.5px] text-ink-dim truncate">
            wants to listen together · <span className="tabular-nums">{remainingSec}s</span>
          </div>
        </div>
      </div>

      {(isLocked || isFull) && (
        <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-ink-hi/[0.05] border border-[var(--border-default)] text-[11px] text-ink-dim">
          <span aria-hidden className="w-1.5 h-1.5 rounded-full bg-status-warn shrink-0" />
          {isLocked ? <Lock className="w-3 h-3 text-status-warn shrink-0" /> : <Users className="w-3 h-3 text-status-warn shrink-0" />}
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
        <Tooltip label="Decline this join request">
          <Btn variant="glass" size="sm" icon={X} disabled={busy} onClick={() => void handleDecline()}>
            Decline
          </Btn>
        </Tooltip>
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
      </div>
    </div>
  );
}
