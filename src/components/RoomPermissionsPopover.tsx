/**
 * Host popover for managing a room member's permissions, built on the unified Popover primitive
 * (opaque .surface-sheet + SoftShadow, viewport clamping, outside pointerdown & Escape close).
 * - Foreground: quick roles (DJ / Member / Listener) + host actions (Make host, Remove).
 * - Expandable "Customize…" sub-section: 4 granular bitmask toggles wired to roomSetMemberPerms.
 */
import { useState } from "react";
import { Check, ChevronDown, ChevronRight, Crown, Disc3, Headphones, SlidersHorizontal, User, UserX } from "lucide-react";
import {
  effectivePerms,
  ROOM_PERM_PLAYBACK,
  ROOM_PERM_QUEUE_ADD,
  ROOM_PERM_QUEUE_EDIT,
  ROOM_PERM_SKIP,
} from "../lib/roomSync";
import { setMemberPerms } from "../lib/rooms";
import { requireBridge } from "../lib/bridge";
import { ipcMessage } from "../lib/spotify";
import { useUI } from "../stores/ui";
import type { RoomMember, RoomMemberRole, RoomState } from "../types";
import { RoomAvatar } from "./RoomAvatar";
import { Popover, Switch } from "./primitives";
import { Tooltip } from "./Tooltip";

const GRANULAR_FLAGS = [
  { bit: ROOM_PERM_PLAYBACK, label: "Play, pause & seek", note: "Control playback transport", tip: "Allow play, pause, and seeking the timeline" },
  { bit: ROOM_PERM_SKIP, label: "Skip & change track", note: "Pick or skip what plays now", tip: "Allow skipping or jumping to another song" },
  { bit: ROOM_PERM_QUEUE_ADD, label: "Add to queue", note: "Append upcoming songs", tip: "Allow adding new songs to the end of the queue" },
  { bit: ROOM_PERM_QUEUE_EDIT, label: "Edit & reorder queue", note: "Move or remove queued songs", tip: "Allow reordering, removing, or clearing queued songs" },
] as const;

const ROLES: { id: RoomMemberRole; label: string; note: string; tip: string; icon: typeof Disc3 }[] = [
  { id: "dj", label: "DJ", note: "Full playback & queue control", tip: "Grant play, skip, add, and queue edit permissions", icon: Disc3 },
  { id: "member", label: "Member", note: "Follows room preset", tip: "Inherit the room's default permissions preset", icon: User },
  { id: "listener", label: "Listener", note: "Listen only", tip: "Listen in sync without playback or queue control", icon: Headphones },
];

export function RoomPermissionsPopover({
  anchorRect,
  room,
  member,
  onClose,
}: {
  anchorRect: DOMRect | null;
  room: RoomState;
  member: RoomMember;
  onClose: () => void;
}) {
  const [customOpen, setCustomOpen] = useState(member.permsOverride != null);
  const [busy, setBusy] = useState(false);

  const perms = effectivePerms(room, member.userId);
  const hasCustom = member.permsOverride != null;
  const activeRole: RoomMemberRole = member.role ?? "member";

  const applyRole = async (role: RoomMemberRole): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await setMemberPerms(member.userId, role, null);
      setCustomOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const toggleBit = async (bit: number): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const nextMask = perms ^ bit;
      await setMemberPerms(member.userId, activeRole, nextMask);
    } finally {
      setBusy(false);
    }
  };

  const runHostAction = async (fn: () => Promise<unknown>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
      onClose();
    } catch (err) {
      useUI.getState().toast(ipcMessage(err, "The room didn't take that"), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover
      open={anchorRect !== null}
      onClose={onClose}
      anchorRect={anchorRect}
      align="end"
      ariaLabel={`Permissions for ${member.name}`}
      className="w-[268px] space-y-1.5"
    >
      <div className="flex items-center gap-2.5 px-2 py-1.5 border-b border-[var(--border-subtle)]">
        <RoomAvatar
          userId={member.userId}
          name={member.name}
          avatarUrl={member.avatarUrl}
          size="sm"
          isDj={activeRole === "dj"}
        />
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-ink-hi truncate">{member.name}</div>
          <div className="text-[11px] text-ink-faint">
            {hasCustom ? "Custom permissions" : activeRole === "dj" ? "DJ" : activeRole === "listener" ? "Listener" : "Room default"}
          </div>
        </div>
      </div>

      <div className="space-y-0.5">
        {ROLES.map((r) => {
          const Icon = r.icon;
          const selected = !hasCustom && activeRole === r.id;
          return (
            <Tooltip key={r.id} label={r.tip} side="left" className="flex w-full">
              <button
                type="button"
                disabled={busy}
                onClick={() => void applyRole(r.id)}
                className={`w-full flex items-center gap-2.5 px-2 py-1.5 rounded-xl text-left transition-colors ${
                  selected ? "bg-ink-hi/[0.12] text-ink-hi" : "text-ink-hi/80 hover:bg-ink-hi/[0.06]"
                }`}
              >
                <Icon className="w-4 h-4 shrink-0 text-ink-dim" />
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium leading-tight">{r.label}</div>
                  <div className="text-[11px] text-ink-faint leading-tight mt-0.5">{r.note}</div>
                </div>
                {selected && <Check className="w-3.5 h-3.5 shrink-0 text-ink-hi" />}
              </button>
            </Tooltip>
          );
        })}
      </div>

      <div className="border-t border-[var(--border-subtle)] pt-1">
        <Tooltip label="Fine-tune individual permissions for this listener" side="left" className="flex w-full">
          <button
            type="button"
            onClick={() => setCustomOpen((v) => !v)}
            className="w-full flex items-center gap-2 px-2 py-1.5 rounded-xl text-[12.5px] font-medium text-ink-dim hover:text-ink-hi hover:bg-ink-hi/[0.06] transition-colors"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
            <span className="flex-1 text-left">Customize…</span>
            {hasCustom && <span className="w-1.5 h-1.5 rounded-full bg-status-info" />}
            {customOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          </button>
        </Tooltip>

        {customOpen && (
          <div className="mt-1 space-y-2 px-2 py-1.5 rounded-xl bg-ink-hi/[0.03]">
            {GRANULAR_FLAGS.map((flag) => {
              const on = (perms & flag.bit) !== 0;
              return (
                <div key={flag.bit} className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-[12px] text-ink-hi/90 leading-tight">{flag.label}</div>
                    <div className="text-[10.5px] text-ink-faint leading-tight">{flag.note}</div>
                  </div>
                  <Tooltip label={flag.tip} side="left">
                    <Switch
                      checked={on}
                      disabled={busy}
                      label={flag.label}
                      onChange={() => void toggleBit(flag.bit)}
                    />
                  </Tooltip>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="border-t border-[var(--border-subtle)] pt-1 space-y-0.5">
        <Tooltip label="Transfer host ownership to this listener" side="left" className="flex w-full">
          <button
            type="button"
            disabled={busy}
            onClick={() => void runHostAction(() => requireBridge().roomMakeHost(member.userId))}
            className="w-full flex items-center gap-2.5 px-2 py-1.5 rounded-xl text-[12.5px] font-medium text-ink-hi/80 hover:text-ink-hi hover:bg-ink-hi/[0.06] transition-colors"
          >
            <Crown className="w-3.5 h-3.5 shrink-0 text-status-warn" />
            <span>Make host</span>
          </button>
        </Tooltip>
        <Tooltip label="Kick this listener from the room" side="left" className="flex w-full">
          <button
            type="button"
            disabled={busy}
            onClick={() => void runHostAction(() => requireBridge().roomRemove(member.userId))}
            className="w-full flex items-center gap-2.5 px-2 py-1.5 rounded-xl text-[12.5px] font-medium text-status-danger hover:bg-status-danger/10 transition-colors"
          >
            <UserX className="w-3.5 h-3.5 shrink-0" />
            <span>Remove from room</span>
          </button>
        </Tooltip>
      </div>
    </Popover>
  );
}
