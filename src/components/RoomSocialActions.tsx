/**
 * Phase 3 social action controls shared between RoomView and RoomPanel:
 * - RoomRequestControlButton ("Pass the aux" for listeners without skip/playback perms, 30s cooldown)
 * - RoomControlRequestBanner (host-only banner to Make DJ or Dismiss pending requests, auto-expiring at 60s)
 * - RoomVoteSkipButton (strict-majority vote-to-skip button with live count/threshold)
 */
import { useEffect, useState } from "react";
import { Hand, SkipForward, X } from "lucide-react";
import { Btn } from "./primitives";
import { RoomAvatar } from "./RoomAvatar";
import { Tooltip } from "./Tooltip";
import { requestRoomControl, setMemberPerms, voteSkip } from "../lib/rooms";
import {
  CONTROL_REQUEST_COOLDOWN_MS,
  createSlidingWindowLimiter,
  voteSkipProgress,
} from "../lib/roomSocial";
import { canPlayback, canSkip } from "../lib/roomSync";
import { useRoom } from "../stores/room";
import type { RoomState } from "../types";

const controlReqOutLimiter = createSlidingWindowLimiter(4);

export function RoomRequestControlButton({
  room,
  me,
  compact = false,
}: {
  room: RoomState;
  me: string | null;
  compact?: boolean;
}) {
  const [waitSec, setWaitSec] = useState(0);
  const [sending, setSending] = useState(false);

  const iHost = me === room.hostId;
  const needsControl = !iHost && (!canSkip(room, me) || !canPlayback(room, me));

  useEffect(() => {
    if (waitSec <= 0) return;
    const timer = window.setInterval(() => {
      const left = controlReqOutLimiter.remainingMs("ctrl", 1, CONTROL_REQUEST_COOLDOWN_MS);
      setWaitSec(Math.ceil(left / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [waitSec > 0]);

  if (!needsControl) return null;

  const handleRequest = async (): Promise<void> => {
    if (sending || waitSec > 0) return;
    if (!controlReqOutLimiter.take("ctrl", 1, CONTROL_REQUEST_COOLDOWN_MS)) {
      const left = controlReqOutLimiter.remainingMs("ctrl", 1, CONTROL_REQUEST_COOLDOWN_MS);
      setWaitSec(Math.max(1, Math.ceil(left / 1000)));
      return;
    }
    setSending(true);
    setWaitSec(Math.ceil(CONTROL_REQUEST_COOLDOWN_MS / 1000));
    try {
      const ok = await requestRoomControl();
      if (!ok) {
        // Backend already toasted the real reason; sync remaining cooldown if any.
        const left = controlReqOutLimiter.remainingMs("ctrl", 1, CONTROL_REQUEST_COOLDOWN_MS);
        setWaitSec(Math.ceil(left / 1000));
      }
    } finally {
      setSending(false);
    }
  };

  const disabled = sending || waitSec > 0;
  const label = waitSec > 0 ? `Requested (${waitSec}s)` : "Request control";
  const tip = waitSec > 0 ? `Wait ${waitSec}s before asking again` : "Ask the host for DJ playback control";

  if (compact) {
    return (
      <Tooltip label={tip}>
        <button
          type="button"
          disabled={disabled}
          onClick={() => void handleRequest()}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[11.5px] font-semibold border transition-colors ${
            disabled
              ? "bg-ink-hi/[0.04] border-ink-hi/[0.06] text-ink-hi/40 cursor-not-allowed"
              : "bg-ink-hi/[0.07] border-ink-hi/[0.10] text-ink-hi/85 hover:bg-ink-hi/[0.12] hover:text-ink-hi"
          }`}
        >
          <Hand className="w-3.5 h-3.5 shrink-0" />
          <span>{label}</span>
        </button>
      </Tooltip>
    );
  }

  return (
    <Tooltip label={tip}>
      <Btn variant="glass" size="sm" icon={Hand} disabled={disabled} onClick={() => void handleRequest()}>
        {label}
      </Btn>
    </Tooltip>
  );
}

export function RoomVoteSkipButton({
  room,
  me,
  offsetMs,
  compact = false,
}: {
  room: RoomState;
  me: string | null;
  offsetMs: number;
  compact?: boolean;
}) {
  const [voting, setVoting] = useState(false);

  const iHost = me === room.hostId;
  const visible = room.voteSkipEnabled === true && room.track !== null && !iHost && !canSkip(room, me);
  if (!visible) return null;

  const { count, threshold, activeCount, hasVoted } = voteSkipProgress(room, Date.now() + offsetMs, me);

  const handleVote = async (): Promise<void> => {
    if (voting) return;
    setVoting(true);
    try {
      await voteSkip();
    } finally {
      setVoting(false);
    }
  };

  const label = hasVoted ? `Voted skip ${count}/${threshold}` : `Vote skip ${count}/${threshold}`;
  const tip = hasVoted
    ? `Vote recorded (${count}/${threshold} needed to skip)`
    : `Vote to skip — needs strict majority (${threshold} of ${activeCount} active)`;

  if (compact) {
    return (
      <Tooltip label={tip}>
        <button
          type="button"
          disabled={voting}
          onClick={() => void handleVote()}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[11.5px] font-semibold border transition-colors tabular-nums ${
            hasVoted
              ? "bg-amber-400/18 border-amber-400/40 text-amber-200 hover:bg-amber-400/24"
              : "bg-ink-hi/[0.07] border-ink-hi/[0.10] text-ink-hi/85 hover:bg-ink-hi/[0.12] hover:text-ink-hi"
          } ${voting ? "opacity-55 pointer-events-none" : ""}`}
        >
          <SkipForward className="w-3.5 h-3.5 shrink-0" />
          <span>{label}</span>
        </button>
      </Tooltip>
    );
  }

  return (
    <Tooltip label={tip}>
      <Btn
        variant={hasVoted ? "white" : "glass"}
        size="sm"
        icon={SkipForward}
        disabled={voting}
        onClick={() => void handleVote()}
        className="tabular-nums"
      >
        {label}
      </Btn>
    </Tooltip>
  );
}

export function RoomControlRequestBanner({
  room,
  me,
  compact = false,
}: {
  room: RoomState;
  me: string | null;
  compact?: boolean;
}) {
  const requests = useRoom((s) => s.controlRequests);
  const dismiss = useRoom((s) => s.dismissControlRequest);
  const prune = useRoom((s) => s.pruneControlRequests);
  const [promoting, setPromoting] = useState<string | null>(null);

  const iHost = me === room.hostId;

  // Sweep expired pending requests (> 60 s) only while any exist.
  useEffect(() => {
    if (!iHost || requests.length === 0) return;
    prune(room, Date.now());
    const timer = window.setInterval(() => {
      prune(room, Date.now());
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [iHost, requests.length > 0, room, prune]);

  if (!iHost || requests.length === 0) return null;

  const promote = async (userId: string): Promise<void> => {
    if (promoting) return;
    setPromoting(userId);
    try {
      await setMemberPerms(userId, "dj", null);
    } finally {
      setPromoting(null);
    }
  };

  return (
    <div className="space-y-2">
      {requests.map((req) => {
        const member = room.members.find((m) => m.userId === req.senderId);
        const name = member?.name ?? req.senderName;
        const avatarUrl = member?.avatarUrl ?? req.senderAvatarUrl ?? null;
        const busy = promoting === req.senderId;
        return (
          <div
            key={req.senderId}
            className={`rounded-2xl bg-amber-400/12 border border-amber-400/30 ${
              compact ? "p-2.5 space-y-2" : "px-4 py-3 flex items-center gap-3"
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0 flex-1">
              <RoomAvatar userId={req.senderId} name={name} avatarUrl={avatarUrl} size="sm" />
              <div className="min-w-0">
                <div className="text-[12.5px] font-semibold text-ink-hi truncate">{name}</div>
                <div className="text-[11.5px] text-amber-200/80 truncate">asked for DJ control</div>
              </div>
            </div>
            <div className={`flex items-center gap-1.5 ${compact ? "justify-end" : "shrink-0"}`}>
              <Tooltip label="Grant full playback & queue control">
                <Btn variant="white" size="sm" disabled={busy} onClick={() => void promote(req.senderId)}>
                  {busy ? "Updating…" : "Make DJ"}
                </Btn>
              </Tooltip>
              <Tooltip label="Dismiss this control request">
                <button
                  type="button"
                  onClick={() => dismiss(req.senderId)}
                  aria-label={`Dismiss request from ${name}`}
                  className="w-7 h-7 rounded-full grid place-items-center text-ink-hi/55 hover:text-ink-hi hover:bg-ink-hi/[0.10] transition-colors"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </Tooltip>
            </div>
          </div>
        );
      })}
    </div>
  );
}
