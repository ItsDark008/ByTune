/**
 * Ephemeral in-memory room chat (max 50 messages, zero DB persistence, max 160 chars, 1 msg / 2 s).
 * Renders all message content strictly as React text nodes (never raw HTML).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Send } from "lucide-react";
import { Input } from "./primitives";
import { RoomAvatar } from "./RoomAvatar";
import { Tooltip } from "./Tooltip";
import { formatRelativeAge } from "../lib/roomPresets";
import { sendRoomChat } from "../lib/rooms";
import {
  CHAT_COOLDOWN_MS,
  createSlidingWindowLimiter,
  MAX_ROOM_CHAT_LENGTH,
  sanitizeChatText,
} from "../lib/roomSocial";
import { useRoomClock } from "../lib/useRoomClock";
import { useRoom } from "../stores/room";
import type { RoomMember, RoomState } from "../types";

const chatOutLimiter = createSlidingWindowLimiter(4);

export function RoomEphemeralChat({
  room,
  me,
  offsetMs,
  fillHeight = false,
}: {
  room: RoomState;
  me: string | null;
  offsetMs: number;
  /** Stretch to fill parent flex column with internal scrolling and pinned bottom input. */
  fillHeight?: boolean;
}) {
  const messages = useRoom((s) => s.chat);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [cooldown, setCooldown] = useState(false);

  const listRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const cooldownTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (cooldownTimer.current !== null) window.clearTimeout(cooldownTimer.current);
    };
  }, []);

  // Auto-scroll only when the user is already near the bottom of the chat log.
  useEffect(() => {
    const el = listRef.current;
    if (!el || !stickToBottom.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  const memberMap = useMemo(() => {
    const map = new Map<string, RoomMember>();
    for (const m of room.members) map.set(m.userId, m);
    return map;
  }, [room.members]);

  const now = useRoomClock(offsetMs);
  const cleanPreview = sanitizeChatText(draft);
  const canSend = cleanPreview.length > 0 && !sending && !cooldown;

  const submit = async (): Promise<void> => {
    if (!canSend) return;
    if (!chatOutLimiter.take("chat", 1, CHAT_COOLDOWN_MS)) {
      const wait = chatOutLimiter.remainingMs("chat", 1, CHAT_COOLDOWN_MS);
      setCooldown(true);
      if (cooldownTimer.current !== null) window.clearTimeout(cooldownTimer.current);
      cooldownTimer.current = window.setTimeout(() => {
        cooldownTimer.current = null;
        setCooldown(false);
      }, Math.max(150, wait));
      return;
    }

    setSending(true);
    setCooldown(true);
    if (cooldownTimer.current !== null) window.clearTimeout(cooldownTimer.current);
    cooldownTimer.current = window.setTimeout(() => {
      cooldownTimer.current = null;
      setCooldown(false);
    }, CHAT_COOLDOWN_MS);

    try {
      const ok = await sendRoomChat(cleanPreview);
      if (ok) {
        setDraft("");
        stickToBottom.current = true;
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <div className={fillHeight ? "flex-1 min-h-0 flex flex-col gap-2.5 overflow-hidden" : "flex flex-col gap-2.5"}>
      <div
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
        }}
        className={
          fillHeight
            ? "flex-1 min-h-0 overflow-y-auto space-y-2.5 px-1"
            : "max-h-[240px] min-h-[120px] overflow-y-auto space-y-2.5 px-1"
        }
      >
        {messages.length === 0 ? (
          <div className="h-full min-h-[100px] grid place-items-center text-center py-6">
            <div className="space-y-1">
              <p className="text-[12.5px] text-ink-dim font-medium">No messages yet</p>
              <p className="text-[11px] text-ink-faint">Ephemeral session chat — clears when you leave.</p>
            </div>
          </div>
        ) : (
          messages.map((msg) => {
            const member = memberMap.get(msg.senderId);
            const name = member?.name ?? msg.senderName;
            const avatarUrl = member?.avatarUrl ?? msg.senderAvatarUrl ?? null;
            const isMe = msg.senderId === me;
            return (
              <div key={msg.id} className="flex items-start gap-2 text-[12.5px]">
                <div className="pt-0.5 shrink-0">
                  <RoomAvatar userId={msg.senderId} name={name} avatarUrl={avatarUrl} size="xs" />
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-baseline gap-1.5">
                    <span className={`font-semibold truncate ${isMe ? "text-ink-hi" : "text-ink-hi/85"}`}>
                      {name}
                      {isMe && <span className="font-normal text-ink-faint"> (you)</span>}
                    </span>
                    <span className="text-[10.5px] text-ink-faint tabular-nums shrink-0">
                      {formatRelativeAge(Math.max(0, now - msg.sentAt))}
                    </span>
                  </div>
                  <p className="text-ink-hi/80 leading-snug break-words whitespace-pre-wrap">{msg.text}</p>
                </div>
              </div>
            );
          })
        )}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="shrink-0 space-y-1 pt-1"
      >
        <div className="flex items-center gap-1.5">
          <Input
            size="sm"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={MAX_ROOM_CHAT_LENGTH}
            placeholder="Say something…"
            aria-label="Send a message to the room"
            className="flex-1 min-w-0"
          />
          <Tooltip
            label={
              cooldown
                ? "Slow down — 1 message every 2s"
                : cleanPreview.length === 0
                  ? "Type a message to send"
                  : "Send ephemeral message"
            }
          >
            <button
              type="submit"
              disabled={!canSend}
              aria-label="Send message"
              className={`w-8 h-8 rounded-[10px] grid place-items-center transition-colors shrink-0 ${
                canSend
                  ? "bg-primary text-on-primary hover:bg-primary/90 active:scale-95"
                  : "bg-ink-hi/[0.06] text-ink-faint cursor-not-allowed"
              }`}
            >
              <Send className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
        </div>
        <div className="flex items-center justify-between px-1 text-[10.5px] text-ink-faint">
          <span>Ephemeral · clears on leave</span>
          {draft.length > 110 && (
            <span className="tabular-nums">
              {draft.length}/{MAX_ROOM_CHAT_LENGTH}
            </span>
          )}
        </div>
      </form>
    </div>
  );
}
