/**
 * Fullscreen central Rooms view (`view.name === "room"`):
 * - Zero global page scroll: fits cleanly between TopBar and PlayerBar; scrolling happens strictly
 *   inside the 3 independent panels (Queue, Participants, Feed).
 * - Standard dark Liquid Glass styling (no dynamic artwork tints or custom color pickers).
 * - Compact top bar with Now Playing + room identity + actions, optional host Pass-the-aux banner,
 *   collaborative Queue, Participants list with RoomAvatar + RoomPermissionsPopover, and Activity/Chat/History feed.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  History,
  Lock,
  LogOut,
  MessageCircle,
  MoreHorizontal,
  Music2,
  QrCode,
  Radio,
  RefreshCw,
  Settings2,
  Shield,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import { Artwork, Btn, EqBars, IconBtn, Switch } from "../components/primitives";
import { RoomAvatar } from "../components/RoomAvatar";
import { RoomEphemeralChat } from "../components/RoomEphemeralChat";
import { RoomInviteModal } from "../components/RoomInviteModal";
import { RoomPermissionsPopover } from "../components/RoomPermissionsPopover";
import {
  RoomControlRequestBanner,
  RoomRequestControlButton,
  RoomVoteSkipButton,
} from "../components/RoomSocialActions";
import { Tooltip } from "../components/Tooltip";
import { FitText } from "../components/FitText";
import { upgradeArtwork } from "../lib/artwork";
import { fmtTime, shortTitle } from "../lib/format";
import {
  formatRelativeAge,
  memberRoleLabel,
  ROOM_AWAY_MS,
  ROOM_PRESETS,
  roomPresetFor,
} from "../lib/roomPresets";
import { joinRoom, leaveRoom, resyncRoom, startRoom, updateRoomSettings } from "../lib/rooms";
import {
  canQueueAdd,
  canQueueEdit,
  canSkip,
  MAX_ROOM_QUEUE,
  ROOM_PRESET_ALL_DJ,
  roomCodeIn,
} from "../lib/roomSync";
import { useSession } from "../lib/session";
import { trackMenuItems } from "../lib/trackActions";
import { useSortable } from "../lib/useSortable";
import { describeRoomDiscordStatus } from "../lib/discordActivity";
import { useDiscord } from "../stores/discord";
import { usePlayer } from "../stores/player";
import { useRoom } from "../stores/room";
import { useSettings } from "../stores/settings";
import { useUI } from "../stores/ui";
import type { RoomMember, RoomState, RoomView as RoomViewData } from "../types";

/* ------------------------------------------------------------------ lobby */

function RoomLobby() {
  const signedIn = useSession((s) => s.mode) === "account";
  const busy = useRoom((s) => s.busy);
  const [title, setTitle] = useState("");
  const [mood, setMood] = useState("");
  const [defaultPerms, setDefaultPerms] = useState<number>(ROOM_PRESET_ALL_DJ);
  const [code, setCode] = useState("");

  if (!signedIn) {
    return (
      <div className="h-full min-h-0 flex items-center justify-center p-6 overflow-y-auto">
        <div className="rounded-3xl bg-ink-hi/[0.04] border border-ink-hi/[0.08] p-8 max-w-md w-full text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-ink-hi/[0.08] grid place-items-center mx-auto">
            <Users className="w-6 h-6 text-ink-hi/80" />
          </div>
          <div>
            <h1 className="font-display text-[26px] font-extrabold tracking-tight text-ink-hi">Listen together</h1>
            <p className="text-[13.5px] text-ink-dim mt-2 leading-relaxed">
              Rooms let friends hear the same song at the exact same moment, build a shared queue, and control playback together. Sign in with an account to get started.
            </p>
          </div>
          <div className="pt-1">
            <Btn variant="white" size="md" onClick={() => useUI.getState().openSettings("account")}>
              Sign in or create an account
            </Btn>
          </div>
        </div>
      </div>
    );
  }

  const validCode = roomCodeIn(code);
  const handleStart = (): void => {
    const cleanTitle = title.trim();
    const cleanMood = mood.trim();
    void startRoom({
      ...(cleanTitle ? { title: cleanTitle } : {}),
      ...(cleanMood ? { mood: cleanMood } : {}),
      defaultPerms,
    });
  };
  const handleJoin = (): void => {
    if (validCode) void joinRoom(validCode);
    else useUI.getState().toast("A room code is 6 letters and numbers, like K7M2QX", "error");
  };

  return (
    <div className="h-full min-h-0 flex flex-col justify-center overflow-y-auto px-6 lg:px-10 py-6">
      <div className="max-w-[960px] w-full mx-auto space-y-6">
        <div>
          <div className="micro-label text-ink-hi/55">Rooms</div>
          <h1 className="font-display text-[28px] font-extrabold tracking-tight text-ink-hi mt-0.5">Listen together</h1>
          <p className="text-[13.5px] text-ink-dim mt-1 max-w-xl leading-relaxed">
            Start a synchronized listening session with custom permissions, or jump into a friend&apos;s room with a code or invite link.
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <section className="rounded-3xl bg-ink-hi/[0.04] border border-ink-hi/[0.08] p-5 flex flex-col gap-4">
            <div>
              <div className="flex items-center gap-2 text-ink-hi font-bold text-[16px]">
                <Sparkles className="w-4 h-4 text-ink-hi/70" />
                <span>Start a room</span>
              </div>
              <p className="text-[12px] text-ink-dim mt-1">
                Set an optional name and who controls playback. What you&apos;re playing now starts the session.
              </p>
            </div>

            <div className="space-y-2.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label htmlFor="rv-title" className="micro-label text-ink-hi/55">
                    Room name
                  </label>
                  <input
                    id="rv-title"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="Late Night Indie"
                    maxLength={40}
                    className="mt-1 w-full h-9 px-3 rounded-xl bg-ink-hi/[0.06] border border-ink-hi/10 text-[13px] text-ink-hi placeholder:text-ink-ghost outline-none focus:border-ink-hi/35 transition-colors"
                  />
                </div>
                <div>
                  <label htmlFor="rv-mood" className="micro-label text-ink-hi/55">
                    Mood / note
                  </label>
                  <input
                    id="rv-mood"
                    value={mood}
                    onChange={(e) => setMood(e.target.value)}
                    placeholder="Chill & requests"
                    maxLength={80}
                    className="mt-1 w-full h-9 px-3 rounded-xl bg-ink-hi/[0.06] border border-ink-hi/10 text-[13px] text-ink-hi placeholder:text-ink-ghost outline-none focus:border-ink-hi/35 transition-colors"
                  />
                </div>
              </div>

              <div>
                <div className="micro-label text-ink-hi/55 mb-1.5">Permissions preset</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {ROOM_PRESETS.map((p) => {
                    const active = defaultPerms === p.perms;
                    return (
                      <button
                        key={p.perms}
                        type="button"
                        onClick={() => setDefaultPerms(p.perms)}
                        className={`text-left rounded-xl p-2 border transition-colors ${
                          active
                            ? "bg-ink-hi/[0.14] border-ink-hi/35 text-ink-hi"
                            : "bg-ink-hi/[0.03] border-ink-hi/[0.08] text-ink-hi/75 hover:bg-ink-hi/[0.07]"
                        }`}
                      >
                        <div className="text-[12px] font-semibold leading-tight">{p.label}</div>
                        <div className="text-[10.5px] text-ink-hi/50 leading-snug mt-0.5 line-clamp-2">{p.description}</div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="mt-auto pt-1">
              <Btn variant="white" size="md" className="w-full" disabled={busy} onClick={handleStart}>
                Start room
              </Btn>
            </div>
          </section>

          <section className="rounded-3xl bg-ink-hi/[0.04] border border-ink-hi/[0.08] p-5 flex flex-col gap-4">
            <div>
              <div className="flex items-center gap-2 text-ink-hi font-bold text-[16px]">
                <Users className="w-4 h-4 text-ink-hi/70" />
                <span>Join a room</span>
              </div>
              <p className="text-[12px] text-ink-dim mt-1">
                Enter a 6-character code or paste a <span className="font-mono text-ink-hi/70">bytune://room/…</span> invite link.
              </p>
            </div>

            <div>
              <label htmlFor="rv-code" className="micro-label text-ink-hi/55">
                Room code or invite link
              </label>
              <div className="flex gap-2 mt-1.5">
                <input
                  id="rv-code"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleJoin();
                  }}
                  placeholder="K7M2QX"
                  maxLength={100}
                  spellCheck={false}
                  autoComplete="off"
                  className="flex-1 min-w-0 h-10 px-3.5 rounded-xl bg-ink-hi/[0.06] border border-ink-hi/10 text-[14.5px] font-semibold text-ink-hi tracking-[0.2em] uppercase placeholder:normal-case placeholder:tracking-normal placeholder:font-normal placeholder:text-ink-ghost outline-none focus:border-ink-hi/35 transition-colors"
                />
                <Btn variant="glass" size="md" disabled={busy || !code.trim()} onClick={handleJoin}>
                  Join
                </Btn>
              </div>
            </div>

            <div className="mt-auto rounded-2xl bg-ink-hi/[0.03] border border-ink-hi/[0.06] p-3.5 text-[12px] text-ink-faint leading-relaxed">
              Your personal queue is safely set aside while you&apos;re in a room and restored automatically when you leave. Local files stay out of shared rooms.
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

/* ----------------------------------------------------- host settings modal */

function HostSettingsModal({ open, room, onClose }: { open: boolean; room: RoomState; onClose: () => void }) {
  const [title, setTitle] = useState(room.title ?? "");
  const [mood, setMood] = useState(room.mood ?? "");
  const [defaultPerms, setDefaultPerms] = useState<number>(room.defaultPerms ?? (room.hostOnly ? 0 : 15));
  const [maxMembers, setMaxMembers] = useState<number>(room.maxMembers ?? 10);
  const [locked, setLocked] = useState<boolean>(room.locked === true);
  const [voteSkipEnabled, setVoteSkipEnabled] = useState<boolean>(room.voteSkipEnabled === true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTitle(room.title ?? "");
    setMood(room.mood ?? "");
    setDefaultPerms(room.defaultPerms ?? (room.hostOnly ? 0 : 15));
    setMaxMembers(room.maxMembers ?? 10);
    setLocked(room.locked === true);
    setVoteSkipEnabled(room.voteSkipEnabled === true);
  }, [open, room.id, room.seq]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const save = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    try {
      const ok = await updateRoomSettings({
        title: title.trim() || null,
        mood: mood.trim() || null,
        defaultPerms,
        maxMembers,
        locked,
        voteSkipEnabled,
        // Preserve neutral backwards-compatible values without touching SQL schema/RPC.
        themeMode: room.themeMode ?? "artwork",
        accentColor: room.accentColor ?? null,
      });
      if (ok) {
        useUI.getState().toast("Room settings saved");
        onClose();
      }
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[120] grid place-items-center bg-black/65 p-4 animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-label="Room settings"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[400px] rounded-2xl glass-strong p-5 shadow-2xl space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[15px] font-bold text-ink-hi">
            <Settings2 className="w-4 h-4 text-ink-hi/70" />
            <span>Room settings</span>
          </div>
          <Tooltip label="Close settings">
            <IconBtn
              icon={X}
              title="Close settings"
              suppressNativeTitle
              size="sm"
              onClick={onClose}
              className="rounded-full text-ink-hi/55 hover:text-ink-hi"
            />
          </Tooltip>
        </div>

        <div className="space-y-3">
          <div>
            <label className="micro-label text-ink-hi/55">Name</label>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={40}
              placeholder="Listening Room"
              className="mt-1 w-full h-9 px-3 rounded-xl bg-ink-hi/[0.06] border border-ink-hi/10 text-[13px] text-ink-hi placeholder:text-ink-ghost outline-none focus:border-ink-hi/35"
            />
          </div>
          <div>
            <label className="micro-label text-ink-hi/55">Mood / description</label>
            <input
              value={mood}
              onChange={(e) => setMood(e.target.value)}
              maxLength={80}
              placeholder="What's the vibe?"
              className="mt-1 w-full h-9 px-3 rounded-xl bg-ink-hi/[0.06] border border-ink-hi/10 text-[13px] text-ink-hi placeholder:text-ink-ghost outline-none focus:border-ink-hi/35"
            />
          </div>

          <div>
            <div className="micro-label text-ink-hi/55 mb-1.5">Default permissions</div>
            <div className="grid grid-cols-2 gap-1.5">
              {ROOM_PRESETS.map((p) => {
                const active = defaultPerms === p.perms;
                return (
                  <Tooltip key={p.perms} label={p.description} className="flex w-full">
                    <button
                      type="button"
                      onClick={() => setDefaultPerms(p.perms)}
                      className={`w-full px-2.5 py-2 rounded-xl text-left border transition-colors ${
                        active
                          ? "bg-ink-hi/[0.15] border-ink-hi/35 text-ink-hi"
                          : "bg-ink-hi/[0.03] border-ink-hi/[0.08] text-ink-hi/70 hover:bg-ink-hi/[0.07]"
                      }`}
                    >
                      <div className="text-[12px] font-semibold">{p.label}</div>
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 pt-1">
            <div>
              <div className="text-[13px] text-ink-hi font-medium">Max listeners</div>
              <div className="text-[11px] text-ink-hi/50">Between {Math.max(2, room.members.length)} and 50</div>
            </div>
            <input
              type="number"
              min={Math.max(2, room.members.length)}
              max={50}
              value={maxMembers}
              onChange={(e) => setMaxMembers(Math.min(50, Math.max(2, Number(e.target.value) || 2)))}
              className="w-16 h-8 px-2 rounded-lg bg-ink-hi/[0.08] border border-ink-hi/12 text-center text-[13px] text-ink-hi tabular-nums outline-none focus:border-ink-hi/35"
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-[13px] text-ink-hi font-medium">Lock room</div>
              <div className="text-[11px] text-ink-hi/50">Block new listeners from joining</div>
            </div>
            <Switch checked={locked} label="Lock room" onChange={setLocked} />
          </div>

          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-[13px] text-ink-hi font-medium">Vote to skip</div>
              <div className="text-[11px] text-ink-hi/50">Strict majority skips the current song</div>
            </div>
            <Switch checked={voteSkipEnabled} label="Vote to skip" onChange={setVoteSkipEnabled} />
          </div>
        </div>

        <div className="flex gap-2 pt-1">
          <Btn variant="white" size="sm" className="flex-1" disabled={saving} onClick={() => void save()}>
            {saving ? "Saving…" : "Save changes"}
          </Btn>
          <Btn variant="glass" size="sm" disabled={saving} onClick={onClose}>
            Cancel
          </Btn>
        </div>
      </div>
    </div>,
    document.body
  );
}

/* ----------------------------------------------------------- active room */

function ActiveRoomView({ view }: { view: RoomViewData }) {
  const s = view.state!;
  const busy = useRoom((st) => st.busy);
  const recentTracks = useRoom((st) => st.recentTracks);
  const chatCount = useRoom((st) => st.chat.length);
  const discordStatus = useDiscord((st) => st.status);
  const discordShowRoomInfo = useSettings((st) => st.discordRpcShowRoomInfo);
  const discordAllowJoin = useSettings((st) => st.discordRpcAllowJoin);
  const playing = usePlayer((st) => st.playing);
  const playerQueue = usePlayer((st) => st.queue);
  const playerIndex = usePlayer((st) => st.index);
  const jumpTo = usePlayer((st) => st.jumpTo);
  const removeAt = usePlayer((st) => st.removeAt);

  const [inviteOpen, setInviteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [resyncing, setResyncing] = useState(false);
  const [feedTab, setFeedTab] = useState<"activity" | "chat" | "history">("activity");
  const [seenChatCount, setSeenChatCount] = useState(chatCount);
  const [permTarget, setPermTarget] = useState<{ member: RoomMember; anchor: { x: number; y: number } } | null>(null);

  useEffect(() => {
    if (feedTab === "chat" || chatCount < seenChatCount) {
      setSeenChatCount(chatCount);
    }
  }, [feedTab, chatCount, seenChatCount]);

  const unreadChat = feedTab === "chat" ? 0 : Math.max(0, chatCount - seenChatCount);

  const iHost = view.me === s.hostId;
  const allowSkip = canSkip(s, view.me);
  const allowQueueAdd = canQueueAdd(s, view.me);
  const allowQueueEdit = canQueueEdit(s, view.me);
  const preset = roomPresetFor(s.defaultPerms, s.hostOnly);
  const now = Date.now() + view.offsetMs;

  const memberMap = useMemo(() => {
    const map = new Map<string, RoomMember>();
    for (const m of s.members) map.set(m.userId, m);
    return map;
  }, [s.members]);

  // Keep popover member live if room state updates while open
  const activePopoverMember = permTarget ? memberMap.get(permTarget.member.userId) ?? null : null;

  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const upcoming = s.queue;
  const sortable = useSortable({
    signature: `${s.seq}:${upcoming.map((t) => t.id).join(",")}`,
    listRef,
    scrollRef,
    clamp: (_from, target) => Math.max(0, Math.min(target, upcoming.length - 1)),
    canDrag: () => allowQueueEdit && upcoming.length > 1,
    onCommit: (from, to) => {
      if (!allowQueueEdit) return;
      // Player queue mirrors [current, ...roomQueue]; offset by playerIndex + 1.
      usePlayer.getState().moveUpcoming(playerIndex + 1 + from, playerIndex + 1 + to);
    },
  });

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

  const trackAttribution = s.track?.addedBy
    ? {
        userId: s.track.addedBy.userId,
        name: memberMap.get(s.track.addedBy.userId)?.name ?? s.track.addedBy.name,
        avatarUrl: memberMap.get(s.track.addedBy.userId)?.avatarUrl ?? null,
      }
    : null;

  return (
    <div className="flex flex-col h-full min-h-0 overflow-hidden gap-3 p-4">
      {/* Compact Top Bar (shrink-0) */}
      <header className="shrink-0 rounded-2xl bg-ink-hi/[0.04] border border-ink-hi/[0.08] px-4 py-3 flex flex-wrap items-center gap-3.5">
        <div className="w-14 h-14 rounded-xl overflow-hidden bg-ink-hi/[0.08] shrink-0 ring-1 ring-ink-hi/12">
          {s.track ? (
            <Artwork src={upgradeArtwork(s.track.thumb)} className="w-full h-full rounded-xl" iconClassName="w-5 h-5" alt="" />
          ) : (
            <div className="w-full h-full grid place-items-center text-ink-hi/35">
              <Music2 className="w-5 h-5" />
            </div>
          )}
        </div>

        <div className="flex-1 min-w-[220px] space-y-1">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <h1 className="font-display text-[17px] font-extrabold tracking-tight text-ink-hi leading-tight truncate max-w-[260px]">
              {s.title || "Listening Room"}
            </h1>
            {s.mood && (
              <span className="text-[12px] text-ink-hi/55 truncate max-w-[220px]">· {s.mood}</span>
            )}
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-emerald-400/12 border border-emerald-400/25 text-[10.5px] font-semibold text-emerald-300 shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
              {s.code}
            </span>
            {s.locked && (
              <Tooltip label="Room is locked — new listeners can't join">
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-400/15 border border-amber-400/30 text-[10.5px] font-semibold text-amber-200 shrink-0">
                  <Lock className="w-2.5 h-2.5" />
                  Locked
                </span>
              </Tooltip>
            )}
            <Tooltip label={preset.description}>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-ink-hi/[0.07] border border-ink-hi/[0.09] text-[10.5px] font-medium text-ink-hi/75 shrink-0">
                <Shield className="w-2.5 h-2.5" />
                {preset.shortLabel}
              </span>
            </Tooltip>
            <span className="text-[11px] text-ink-hi/50 tabular-nums shrink-0">
              {s.members.length}/{s.maxMembers ?? 10}
            </span>
            {discordStatus.status === "connected" && (
              <Tooltip
                label={describeRoomDiscordStatus(discordStatus, s, {
                  discordRpcShowRoomInfo: discordShowRoomInfo,
                  discordRpcAllowJoin: discordAllowJoin,
                })}
              >
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-400/15 border border-indigo-400/30 text-[10.5px] font-semibold text-indigo-200 shrink-0">
                  <Radio className="w-2.5 h-2.5" />
                  Discord
                </span>
              </Tooltip>
            )}
          </div>

          {s.track ? (
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                {playing && <EqBars />}
                <span className="text-[13.5px] font-semibold text-ink-hi truncate max-w-[280px]">
                  {shortTitle(s.track.title)}
                </span>
                <span className="text-[12.5px] text-ink-hi/55 truncate max-w-[200px]">— {s.track.artist}</span>
              </div>
              {trackAttribution && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-ink-hi/[0.06] text-[11px] text-ink-hi/70 shrink-0">
                  <RoomAvatar
                    userId={trackAttribution.userId}
                    name={trackAttribution.name}
                    avatarUrl={trackAttribution.avatarUrl}
                    size="xs"
                  />
                  <span className="truncate max-w-[110px]">Added by {trackAttribution.name}</span>
                </span>
              )}
            </div>
          ) : (
            <p className="text-[12.5px] text-ink-hi/45">Nothing playing yet — pick any song to start the room.</p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <RoomVoteSkipButton room={s} me={view.me} offsetMs={view.offsetMs} />
          <RoomRequestControlButton room={s} me={view.me} />
          <Tooltip label="Share room code, link, or QR">
            <Btn variant="white" size="sm" icon={QrCode} onClick={() => setInviteOpen(true)}>
              Invite
            </Btn>
          </Tooltip>
          <Tooltip label={`Re-align playback clock (${view.offsetMs >= 0 ? "+" : ""}${view.offsetMs} ms)`}>
            <Btn
              variant="glass"
              size="sm"
              icon={RefreshCw}
              disabled={resyncing}
              onClick={() => void handleResync()}
              className="tabular-nums"
            >
              {resyncing ? "Syncing…" : `${view.offsetMs >= 0 ? "+" : ""}${view.offsetMs}ms`}
            </Btn>
          </Tooltip>
          {iHost && (
            <Tooltip label="Room name, permissions & lock settings">
              <IconBtn
                icon={Settings2}
                title="Room settings"
                suppressNativeTitle
                size="sm"
                onClick={() => setSettingsOpen(true)}
                className="rounded-xl bg-ink-hi/[0.07] text-ink-hi/80 hover:text-ink-hi hover:bg-ink-hi/[0.13]"
              />
            </Tooltip>
          )}
          <Tooltip label="Leave room and restore your queue">
            <IconBtn
              icon={LogOut}
              title="Leave room"
              suppressNativeTitle
              danger
              size="sm"
              onClick={() => {
                if (!busy) void leaveRoom();
              }}
              className={`rounded-xl bg-ink-hi/[0.06] text-ink-hi/70 hover:text-red-300 ${busy ? "opacity-50 pointer-events-none" : ""}`}
            />
          </Tooltip>
        </div>
      </header>

      {/* Ultra-compact Host Pass-the-aux banner (shrink-0, only when pending requests exist) */}
      <div className="shrink-0 empty:hidden">
        <RoomControlRequestBanner room={s} me={view.me} />
      </div>

      {/* 3-column workspace (flex-1 min-h-0, internal scroll per column) */}
      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[minmax(0,1.25fr)_minmax(220px,0.78fr)_minmax(260px,0.97fr)] gap-3 overflow-hidden">
        {/* Column 1: Collaborative Queue */}
        <section className="flex flex-col min-h-0 overflow-hidden rounded-2xl bg-ink-hi/[0.035] border border-ink-hi/[0.08]">
          <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-3 border-b border-ink-hi/[0.07]">
            <div className="min-w-0">
              <h2 className="text-[14px] font-bold text-ink-hi leading-tight">Queue</h2>
              <p className="text-[11px] text-ink-hi/45 truncate mt-0.5">
                {allowQueueEdit
                  ? "Drag to reorder · click to play"
                  : allowQueueAdd
                    ? "You can add songs to the end"
                    : "Host & DJs manage this queue"}
              </p>
            </div>
            <span className="text-[11.5px] font-semibold text-ink-hi/50 tabular-nums shrink-0">
              {upcoming.length} / {MAX_ROOM_QUEUE}
            </span>
          </div>

          {upcoming.length === 0 ? (
            <div className="flex-1 min-h-0 grid place-items-center p-6 text-center">
              <div className="space-y-2 max-w-[240px]">
                <Music2 className="w-6 h-6 text-ink-hi/30 mx-auto" />
                <div className="text-[13.5px] font-semibold text-ink-hi/75">Queue is empty</div>
                <p className="text-[12px] text-ink-hi/45 leading-relaxed">
                  Browse or search your library and add songs to listen together.
                </p>
              </div>
            </div>
          ) : (
            <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto px-2 py-2">
              <div ref={listRef} className="space-y-0.5">
                {upcoming.map((track, idx) => {
                  const attr = track.addedBy;
                  const authorMember = attr ? memberMap.get(attr.userId) : undefined;
                  const authorName = authorMember?.name ?? attr?.name ?? null;
                  const canJumpHere = allowSkip && playerQueue[playerIndex + 1 + idx]?.id === track.id;
                  return (
                    <div
                      key={`${track.id}#${idx}`}
                      {...(allowQueueEdit ? sortable.rowProps(idx) : {})}
                      style={allowQueueEdit ? sortable.styleFor(idx) : undefined}
                      onClick={() => {
                        if (canJumpHere) jumpTo(playerIndex + 1 + idx);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        useUI.getState().openContextMenu(e.clientX, e.clientY, trackMenuItems(track));
                      }}
                      className={`group flex items-center gap-2.5 px-2 py-1.5 rounded-xl transition-colors select-none ${
                        canJumpHere ? "cursor-pointer hover:bg-ink-hi/[0.06]" : "hover:bg-ink-hi/[0.04]"
                      }`}
                    >
                      <span className="w-4 text-right text-[11px] text-ink-hi/35 tabular-nums shrink-0">{idx + 1}</span>
                      <Artwork src={track.thumb} className="w-9 h-9 rounded-lg shrink-0" iconClassName="w-3.5 h-3.5" alt="" />
                      <div className="flex-1 min-w-0">
                        <FitText text={shortTitle(track.title)} full={track.title} className="text-[13px] font-semibold text-ink-hi" />
                        <div className="flex items-center gap-1.5 mt-0.5 min-w-0">
                          <span className="text-[11.5px] text-ink-hi/55 truncate">{track.artist}</span>
                          {attr && authorName && (
                            <Tooltip label={`Added by ${authorName}`}>
                              <span className="inline-flex items-center gap-1 shrink-0 text-[10.5px] text-ink-hi/50">
                                <span aria-hidden>·</span>
                                <RoomAvatar
                                  userId={attr.userId}
                                  name={authorName}
                                  avatarUrl={authorMember?.avatarUrl ?? null}
                                  size="xs"
                                />
                                <span className="truncate max-w-[84px]">{authorName}</span>
                              </span>
                            </Tooltip>
                          )}
                        </div>
                      </div>

                      {allowQueueEdit ? (
                        <Tooltip label="Remove from queue">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              removeAt(playerIndex + 1 + idx);
                            }}
                            aria-label="Remove from queue"
                            className="p-1 rounded-lg text-ink-hi/40 hover:text-red-400 hover:bg-ink-hi/[0.08] opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-all shrink-0"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </Tooltip>
                      ) : (
                        <Tooltip label="Requires queue edit permission">
                          <button
                            type="button"
                            disabled
                            aria-label="Remove from queue (requires permission)"
                            className="p-1 rounded-lg text-ink-hi/20 cursor-not-allowed opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </Tooltip>
                      )}
                      {track.duration > 0 && (
                        <span className="w-9 text-right text-[11px] text-ink-hi/45 tabular-nums shrink-0">
                          {fmtTime(track.duration)}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        {/* Column 2: Participants */}
        <section className="flex flex-col min-h-0 overflow-hidden rounded-2xl bg-ink-hi/[0.035] border border-ink-hi/[0.08]">
          <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-3 border-b border-ink-hi/[0.07]">
            <h2 className="text-[14px] font-bold text-ink-hi leading-tight">
              Listeners <span className="text-ink-hi/45 font-semibold tabular-nums">({s.members.length})</span>
            </h2>
            <span className="text-[11px] text-ink-hi/45 truncate">{preset.shortLabel}</span>
          </div>

          <ul className="flex-1 min-h-0 overflow-y-auto px-2 py-2 space-y-0.5">
            {s.members.map((m) => {
              const away = now - m.lastSeenMs > ROOM_AWAY_MS;
              const isMe = m.userId === view.me;
              const isHost = m.userId === s.hostId;
              const isDj = !isHost && m.role === "dj";
              return (
                <li
                  key={m.userId}
                  className="group flex items-center gap-2.5 px-2 py-1.5 rounded-xl hover:bg-ink-hi/[0.05] transition-colors"
                >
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
                  <div className="flex-1 min-w-0">
                    <div className={`text-[13px] font-semibold truncate ${away ? "text-ink-hi/55" : "text-ink-hi"}`}>
                      {m.name}
                      {isMe && <span className="font-normal text-ink-hi/45"> (you)</span>}
                    </div>
                    <div className="text-[11px] text-ink-hi/50 truncate">{memberRoleLabel(m, s, away)}</div>
                  </div>
                  {iHost && !isMe && (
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
        </section>

        {/* Column 3: Feed (Activity | Chat | History) */}
        <section className="flex flex-col min-h-0 overflow-hidden rounded-2xl bg-ink-hi/[0.035] border border-ink-hi/[0.08]">
          <div
            role="tablist"
            aria-label="Room feed"
            className="shrink-0 flex items-center gap-1 px-3 py-2.5 border-b border-ink-hi/[0.07]"
          >
            {(
              [
                { id: "activity", label: "Activity", tip: "Recent playback & permission events", Icon: Activity, badge: 0 },
                { id: "chat", label: "Chat", tip: "Ephemeral session chat (clears on leave)", Icon: MessageCircle, badge: unreadChat },
                { id: "history", label: "History", tip: "Last 15 songs played in this session", Icon: History, badge: 0 },
              ] as const
            ).map(({ id, label, tip, Icon, badge }) => {
              const active = feedTab === id;
              return (
                <Tooltip key={id} label={tip}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setFeedTab(id)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[12px] font-semibold transition-colors ${
                      active
                        ? "bg-ink-hi/[0.12] text-ink-hi"
                        : "text-ink-hi/55 hover:text-ink-hi hover:bg-ink-hi/[0.05]"
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    <span>{label}</span>
                    {badge > 0 && (
                      <span className="min-w-[16px] h-4 px-1 rounded-full bg-emerald-400 text-black text-[10px] font-bold grid place-items-center tabular-nums">
                        {badge > 9 ? "9+" : badge}
                      </span>
                    )}
                  </button>
                </Tooltip>
              );
            })}
          </div>

          <div className="flex-1 min-h-0 flex flex-col overflow-hidden p-3">
            {feedTab === "activity" &&
              (s.activity.length === 0 ? (
                <div className="flex-1 grid place-items-center text-[12.5px] text-ink-hi/45">Nothing yet.</div>
              ) : (
                <ul className="flex-1 min-h-0 overflow-y-auto space-y-2 px-1">
                  {s.activity.slice(0, 20).map((a) => (
                    <li key={`${a.atMs}-${a.text}`} className="flex gap-3 text-[12.5px]">
                      <span className="flex-1 min-w-0 text-ink-hi/75 leading-snug">{a.text}</span>
                      <span className="text-ink-hi/40 tabular-nums shrink-0">{formatRelativeAge(now - a.atMs)}</span>
                    </li>
                  ))}
                </ul>
              ))}

            {feedTab === "chat" && (
              <RoomEphemeralChat room={s} me={view.me} offsetMs={view.offsetMs} fillHeight />
            )}

            {feedTab === "history" &&
              (recentTracks.length === 0 ? (
                <div className="flex-1 grid place-items-center text-center text-[12.5px] text-ink-hi/45 px-2">
                  Tracks played in this session will appear here.
                </div>
              ) : (
                <ul className="flex-1 min-h-0 overflow-y-auto space-y-1">
                  {recentTracks.map((track) => (
                    <li
                      key={track.id}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        useUI.getState().openContextMenu(e.clientX, e.clientY, trackMenuItems(track));
                      }}
                      className="flex items-center gap-2.5 px-1.5 py-1.5 rounded-xl hover:bg-ink-hi/[0.05] transition-colors"
                    >
                      <Artwork src={track.thumb} className="w-8 h-8 rounded-md shrink-0" iconClassName="w-3.5 h-3.5" alt="" />
                      <div className="flex-1 min-w-0">
                        <div className="text-[12.5px] font-semibold text-ink-hi truncate">{shortTitle(track.title)}</div>
                        <div className="text-[11px] text-ink-hi/50 truncate">{track.artist}</div>
                      </div>
                      {track.duration > 0 && (
                        <span className="text-[11px] text-ink-hi/40 tabular-nums shrink-0">{fmtTime(track.duration)}</span>
                      )}
                    </li>
                  ))}
                </ul>
              ))}
          </div>
        </section>
      </div>

      <RoomInviteModal
        open={inviteOpen}
        code={s.code}
        title={s.title}
        locked={s.locked}
        onClose={() => setInviteOpen(false)}
      />

      {iHost && (
        <HostSettingsModal
          open={settingsOpen}
          room={s}
          onClose={() => setSettingsOpen(false)}
        />
      )}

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

export function RoomView() {
  const view = useRoom((s) => s.view);
  return view.state ? <ActiveRoomView view={view} /> : <RoomLobby />;
}
