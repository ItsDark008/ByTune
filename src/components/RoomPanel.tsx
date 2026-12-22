/**
 * Compact Rooms panel in the RightRail:
 * - Lobby: Start a room (optional name + quick permissions preset) or Join with code/link.
 * - InRoom: Expand button -> full RoomView, quick Invite/QR & animated copy, Resync 1-click,
 *   real Google avatars with privacy toggle, RoomPermissionsPopover, activity feed, and Leave.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  Lock,
  LogOut,
  Maximize2,
  MoreHorizontal,
  QrCode,
  Radio,
  RefreshCw,
  Shield,
  Users,
  X,
} from "lucide-react";
import { Btn, IconBtn, Switch } from "./primitives";
import { RoomAvatar } from "./RoomAvatar";
import { RoomInviteModal } from "./RoomInviteModal";
import { RoomPermissionsPopover } from "./RoomPermissionsPopover";
import {
  RoomControlRequestBanner,
  RoomRequestControlButton,
  RoomVoteSkipButton,
} from "./RoomSocialActions";
import { Tooltip } from "./Tooltip";
import {
  formatRelativeAge,
  memberRoleLabel,
  ROOM_AWAY_MS,
  ROOM_PRESETS,
  roomPresetFor,
} from "../lib/roomPresets";
import { joinRoom, leaveRoom, resyncRoom, setRoomAvatarPrivacy, startRoom, updateRoomSettings } from "../lib/rooms";
import { inviteLink, ROOM_PRESET_ALL_DJ, roomCodeIn } from "../lib/roomSync";
import { useSession } from "../lib/session";
import { describeRoomDiscordStatus } from "../lib/discordActivity";
import { useDiscord } from "../stores/discord";
import { useRoom } from "../stores/room";
import { useSettings } from "../stores/settings";
import { useUI } from "../stores/ui";
import type { RoomMember, RoomView } from "../types";

function Lobby() {
  const busy = useRoom((s) => s.busy);
  const [title, setTitle] = useState("");
  const [defaultPerms, setDefaultPerms] = useState<number>(ROOM_PRESET_ALL_DJ);
  const [code, setCode] = useState("");

  const valid = roomCodeIn(code);
  const join = (): void => {
    if (valid) void joinRoom(valid);
    else useUI.getState().toast("A room code is 6 letters and numbers, like K7M2QX", "error");
  };

  const start = (): void => {
    const cleanTitle = title.trim();
    void startRoom({
      ...(cleanTitle ? { title: cleanTitle } : {}),
      defaultPerms,
    });
  };

  return (
    <div className="space-y-5">
      <div>
        <div className="w-11 h-11 rounded-2xl bg-ink-hi/[0.06] grid place-items-center mb-3">
          <Users className="w-5 h-5 text-ink-hi/75" />
        </div>
        <h3 className="text-[17px] font-bold tracking-[-0.2px] text-ink-hi">Listen together</h3>
        <p className="text-[12.5px] text-ink-dim mt-1 leading-relaxed">
          Everyone hears the same song at the exact same moment with custom DJ and queue permissions.
        </p>
      </div>

      {/* Start a room card */}
      <div className="rounded-2xl bg-ink-hi/[0.045] border border-ink-hi/[0.08] p-3.5 space-y-3">
        <div className="micro-label text-ink-hi/55">Start a room</div>
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Room name (optional)"
          maxLength={40}
          className="w-full h-9 px-3 rounded-xl bg-ink-hi/[0.06] border border-ink-hi/10 text-[13px] text-ink-hi placeholder:text-ink-ghost outline-none focus:border-ink-hi/35 transition-colors"
        />
        <div className="grid grid-cols-2 gap-1.5">
          {ROOM_PRESETS.map((p) => {
            const active = defaultPerms === p.perms;
            return (
              <button
                key={p.perms}
                type="button"
                onClick={() => setDefaultPerms(p.perms)}
                className={`px-2.5 py-1.5 rounded-xl text-[11.5px] font-semibold border transition-colors ${
                  active
                    ? "bg-ink-hi/[0.15] border-ink-hi/35 text-ink-hi"
                    : "bg-ink-hi/[0.02] border-ink-hi/[0.08] text-ink-hi/65 hover:text-ink-hi hover:bg-ink-hi/[0.06]"
                }`}
              >
                {p.shortLabel}
              </button>
            );
          })}
        </div>
        <Btn variant="white" size="md" className="w-full" disabled={busy} onClick={start}>
          Start a room
        </Btn>
      </div>

      {/* Join a room card */}
      <div className="rounded-2xl bg-ink-hi/[0.045] border border-ink-hi/[0.08] p-3.5 space-y-2.5">
        <label htmlFor="room-code" className="micro-label text-ink-hi/55">
          Or join one
        </label>
        <div className="flex gap-2">
          <input
            id="room-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") join();
            }}
            placeholder="Code or link"
            maxLength={100}
            spellCheck={false}
            autoComplete="off"
            className="flex-1 min-w-0 h-9 px-3 rounded-xl bg-ink-hi/[0.06] border border-ink-hi/10 text-[13px] text-ink-hi tracking-[0.16em] uppercase placeholder:normal-case placeholder:tracking-normal placeholder:text-ink-ghost outline-none focus:border-ink-hi/35 transition-colors"
          />
          <Btn variant="glass" size="sm" disabled={busy || !code.trim()} onClick={join}>
            Join
          </Btn>
        </div>
      </div>

      <p className="text-[11.5px] text-ink-faint leading-relaxed">
        What you&apos;re playing is set aside while you&apos;re in a room and comes back when you leave. Local files stay out of rooms.
      </p>
    </div>
  );
}

function InRoom({ view }: { view: RoomView }) {
  const s = view.state!;
  const busy = useRoom((st) => st.busy);
  const shareAvatar = useSettings((st) => st.shareGoogleAvatarInRooms);
  const discordStatus = useDiscord((st) => st.status);
  const discordShowRoomInfo = useSettings((st) => st.discordRpcShowRoomInfo);
  const discordAllowJoin = useSettings((st) => st.discordRpcAllowJoin);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [resyncing, setResyncing] = useState(false);
  const [permTarget, setPermTarget] = useState<{ member: RoomMember; anchor: { x: number; y: number } } | null>(null);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, []);

  const iHost = view.me === s.hostId;
  const preset = roomPresetFor(s.defaultPerms, s.hostOnly);
  const now = Date.now() + view.offsetMs;

  const memberMap = useMemo(() => {
    const map = new Map<string, RoomMember>();
    for (const m of s.members) map.set(m.userId, m);
    return map;
  }, [s.members]);
  const activePopoverMember = permTarget ? memberMap.get(permTarget.member.userId) ?? null : null;

  const copyInvite = (): void => {
    void navigator.clipboard
      .writeText(inviteLink(s.code))
      .then(() => {
        setCopiedLink(true);
        if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => {
          copyTimer.current = null;
          setCopiedLink(false);
        }, 1500);
        useUI.getState().toast("Invite link copied");
      })
      .catch(() => useUI.getState().toast("Couldn't copy the invite link", "error"));
  };

  const handleResync = async (): Promise<void> => {
    if (resyncing) return;
    setResyncing(true);
    try {
      const ok = await resyncRoom();
      if (ok) useUI.getState().toast("Synced with room");
    } finally {
      setResyncing(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Compact room summary & invite card */}
      <div className="rounded-2xl bg-ink-hi/[0.05] border border-ink-hi/[0.08] p-3.5 space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-[14.5px] font-bold text-ink-hi truncate">{s.title || "Listening Room"}</span>
              {s.locked && (
                <Tooltip label="Room is locked — new listeners can't join">
                  <Lock className="w-3.5 h-3.5 text-amber-300 shrink-0" aria-label="Locked" />
                </Tooltip>
              )}
            </div>
            {s.mood && <div className="text-[11.5px] text-ink-hi/55 truncate mt-0.5">{s.mood}</div>}
          </div>
          <span className="font-display text-[14px] font-extrabold tracking-[0.18em] text-ink-hi/90 bg-ink-hi/[0.08] px-2 py-0.5 rounded-lg select-all shrink-0">
            {s.code}
          </span>
        </div>

        <div className="flex items-center gap-1.5 text-[11px] text-ink-hi/60">
          <Shield className="w-3 h-3 shrink-0" />
          <span className="truncate">{preset.label}</span>
          <span aria-hidden>·</span>
          <span className="tabular-nums shrink-0">
            {view.offsetMs >= 0 ? "+" : ""}
            {view.offsetMs}ms
          </span>
          {discordStatus.status === "connected" && (
            <>
              <span aria-hidden>·</span>
              <Tooltip
                label={describeRoomDiscordStatus(discordStatus, s, {
                  discordRpcShowRoomInfo: discordShowRoomInfo,
                  discordRpcAllowJoin: discordAllowJoin,
                })}
              >
                <span className="inline-flex items-center gap-1 text-indigo-300 font-medium shrink-0">
                  <Radio className="w-2.5 h-2.5" />
                  Discord
                </span>
              </Tooltip>
            </>
          )}
        </div>

        <div className="flex gap-1.5">
          <Tooltip label="Copy invite link to clipboard" className="flex flex-1 min-w-0">
            <Btn
              variant="white"
              size="sm"
              icon={copiedLink ? Check : Copy}
              className="w-full"
              onClick={copyInvite}
            >
              {copiedLink ? "Copied" : "Copy link"}
            </Btn>
          </Tooltip>
          <Tooltip label="Show invite code & QR">
            <IconBtn
              icon={QrCode}
              title="Show invite QR code"
              suppressNativeTitle
              size="sm"
              onClick={() => setInviteOpen(true)}
              className="rounded-xl bg-ink-hi/[0.08] text-ink-hi/80 hover:text-ink-hi hover:bg-ink-hi/[0.14]"
            />
          </Tooltip>
          <Tooltip label={`Re-align playback clock (${view.offsetMs >= 0 ? "+" : ""}${view.offsetMs} ms)`}>
            <IconBtn
              icon={RefreshCw}
              title="Resync playback clock"
              suppressNativeTitle
              size="sm"
              onClick={() => void handleResync()}
              className={`rounded-xl bg-ink-hi/[0.08] text-ink-hi/80 hover:text-ink-hi hover:bg-ink-hi/[0.14] ${resyncing ? "opacity-50 pointer-events-none" : ""}`}
            />
          </Tooltip>
        </div>
      </div>

      {/* Host-only pending "Pass the aux" requests */}
      <RoomControlRequestBanner room={s} me={view.me} compact />

      {/* Vote skip / Request control */}
      <div className="flex flex-wrap items-center gap-1.5 empty:hidden">
        <RoomVoteSkipButton room={s} me={view.me} offsetMs={view.offsetMs} compact />
        <RoomRequestControlButton room={s} me={view.me} compact />
      </div>

      {/* Members */}
      <div>
        <div className="flex items-center justify-between px-1">
          <h3 className="text-[14px] font-bold tracking-[-0.2px] text-ink-hi">
            {s.members.length} {s.members.length === 1 ? "listener" : "listeners"}
          </h3>
          <span className="text-[11px] text-ink-hi/45 tabular-nums">Max {s.maxMembers ?? 10}</span>
        </div>
        <ul className="mt-2 space-y-0.5">
          {s.members.map((m) => {
            const away = now - m.lastSeenMs > ROOM_AWAY_MS;
            const me = m.userId === view.me;
            const isHost = m.userId === s.hostId;
            const isDj = !isHost && m.role === "dj";
            return (
              <li key={m.userId} className="group flex items-center gap-2.5 px-2 py-1.5 rounded-xl hover:bg-ink-hi/[0.05]">
                <RoomAvatar
                  userId={m.userId}
                  name={m.name}
                  avatarUrl={m.avatarUrl}
                  size="sm"
                  isHost={isHost}
                  isDj={isDj}
                  away={away}
                  showPresence
                />
                <span className="flex-1 min-w-0">
                  <span className={`block text-[13.5px] font-semibold truncate ${away ? "text-ink-hi/50" : "text-ink-hi"}`}>
                    {m.name}
                    {me ? <span className="font-normal text-ink-hi/50"> (you)</span> : null}
                  </span>
                  <span className="block text-[11.5px] text-ink-hi/50 truncate">{memberRoleLabel(m, s, away)}</span>
                </span>
                {iHost && !me && (
                  <Tooltip label={`Manage permissions for ${m.name}`}>
                    <IconBtn
                      icon={MoreHorizontal}
                      title={`Permissions for ${m.name}`}
                      suppressNativeTitle
                      size="sm"
                      onClick={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        setPermTarget({ member: m, anchor: { x: rect.right, y: rect.bottom } });
                      }}
                      className="rounded-full text-ink-hi/55 hover:text-ink-hi opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                    />
                  </Tooltip>
                )}
              </li>
            );
          })}
        </ul>
      </div>

      {/* Host quick controls + Privacy toggle */}
      <div className="space-y-3 border-t border-ink-hi/[0.08] pt-4">
        {iHost && (
          <div className="flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <div className="text-[13px] font-medium text-ink-hi">Lock room</div>
              <div className="text-[11.5px] text-ink-dim">Prevent new listeners from joining</div>
            </div>
            <Tooltip label={s.locked ? "Unlock room to allow new joins" : "Lock room to block new joins"}>
              <Switch
                checked={s.locked === true}
                label="Lock room"
                onChange={(on) => void updateRoomSettings({ locked: on })}
              />
            </Tooltip>
          </div>
        )}

        <div className="flex items-center gap-3">
          <div className="flex-1 min-w-0">
            <div className="text-[13px] font-medium text-ink-hi">Show my Google photo</div>
            <div className="text-[11.5px] text-ink-dim">Or stay with initials in Rooms</div>
          </div>
          <Tooltip label={shareAvatar ? "Hide your Google photo in Rooms" : "Show your Google photo in Rooms"}>
            <Switch
              checked={shareAvatar}
              label="Show my Google photo in Rooms"
              onChange={(on) => void setRoomAvatarPrivacy(on)}
            />
          </Tooltip>
        </div>
      </div>

      {s.activity.length > 0 && (
        <div className="border-t border-ink-hi/[0.08] pt-4">
          <h3 className="text-[14px] font-bold tracking-[-0.2px] text-ink-hi">Lately</h3>
          <ul className="mt-2 space-y-1.5">
            {s.activity.slice(0, 8).map((a) => (
              <li key={`${a.atMs}-${a.text}`} className="flex gap-3 text-[12.5px]">
                <span className="flex-1 min-w-0 text-ink-hi/75">{a.text}</span>
                <span className="text-ink-hi/40 tabular-nums shrink-0">{formatRelativeAge(now - a.atMs)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <Tooltip label="Leave room and restore your queue" className="flex w-full">
        <Btn variant="ghost" size="md" icon={LogOut} className="w-full" disabled={busy} onClick={() => void leaveRoom()}>
          Leave room
        </Btn>
      </Tooltip>

      <RoomInviteModal
        open={inviteOpen}
        code={s.code}
        title={s.title}
        locked={s.locked}
        onClose={() => setInviteOpen(false)}
      />

      {activePopoverMember && permTarget && (
        <RoomPermissionsPopover
          anchor={permTarget.anchor}
          room={s}
          member={activePopoverMember}
          onClose={() => setPermTarget(null)}
        />
      )}
    </div>
  );
}

export function RoomPanel({ onClose }: { onClose: () => void }) {
  const signedIn = useSession((s) => s.mode) === "account";
  const view = useRoom((s) => s.view);
  const expandToView = (): void => {
    useUI.getState().navigate({ name: "room" });
  };
  return (
    <>
      <div className="h-14 shrink-0 flex items-center gap-2 px-5 border-b border-ink-hi/[0.08]">
        <h2 className="text-[15px] font-bold tracking-[-0.2px] text-ink-hi">Room</h2>
        <div className="ml-auto flex items-center gap-1">
          <Tooltip label="Open full Room view" side="bottom">
            <IconBtn
              icon={Maximize2}
              title="Expand room view"
              suppressNativeTitle
              size="sm"
              onClick={expandToView}
              className="rounded-full text-ink-hi/55 hover:text-ink-hi"
            />
          </Tooltip>
          <Tooltip label="Close room panel" side="bottom">
            <IconBtn
              icon={X}
              title="Close room panel"
              suppressNativeTitle
              onClick={onClose}
              className="rounded-full text-ink-hi/55 hover:text-ink-hi"
            />
          </Tooltip>
        </div>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-5">
        {view.state ? (
          <InRoom view={view} />
        ) : signedIn ? (
          <Lobby />
        ) : (
          <div className="space-y-4">
            <h3 className="text-[17px] font-bold tracking-[-0.2px] text-ink-hi">Listen together</h3>
            <p className="text-[13px] text-ink-dim leading-relaxed">
              Rooms let friends hear the same song at the same moment. They need a ByTune account, so a room knows who&apos;s in it.
            </p>
            <Btn variant="white" size="md" onClick={() => useUI.getState().openSettings("account")}>
              Sign in or create an account
            </Btn>
          </div>
        )}
      </div>
    </>
  );
}
