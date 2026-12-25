/**
 * Fullscreen central Rooms view (`view.name === "room"`):
 * - Zero global page scroll: fits cleanly between TopBar and PlayerBar; scrolling happens strictly
 *   inside the independent panels.
 * - Container-responsive (`@container` + ResizeObserver):
 *     >= 860px: 3 columns (Queue | Listeners | Social [Chat default, Activity, History])
 *     620–859px: 2 columns (Queue | Unified [Chat, Listeners, Activity, History])
 *     < 620px: 1 column tabbed (Queue | Chat | Listeners | Activity | History)
 * - Monochrome-first with 6px semantic micro-dots, unified TrackRow (density="room"),
 *   Modal/Popover/SegmentedControl/Badge/Input primitives, and shared 15s useRoomClock.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Check,
  ClipboardPaste,
  History,
  Lock,
  LogOut,
  MessageCircle,
  MoreHorizontal,
  Music2,
  PanelRight,
  Play,
  Plus,
  QrCode,
  Radio,
  RefreshCw,
  Settings2,
  Shield,
  Sparkles,
  Trash2,
  Users,
} from "lucide-react";
import {
  Artwork,
  Badge,
  Btn,
  EmptyState,
  EqBars,
  IconBtn,
  Input,
  Modal,
  SegmentedControl,
  Switch,
  TrackRow,
} from "../components/primitives";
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
import { upgradeArtwork } from "../lib/artwork";
import { useTrackDrop } from "../lib/dnd";
import { fmtTime, shortTitle } from "../lib/format";
import {
  formatRelativeAge,
  memberRoleLabel,
  ROOM_AWAY_MS,
  ROOM_PRESETS,
  roomPresetFor,
} from "../lib/roomPresets";
import {
  joinRoom,
  leaveRoom,
  rejoinRoomPlayback,
  resyncRoom,
  setRoomAvatarPrivacy,
  startRoom,
  updateRoomSettings,
} from "../lib/rooms";
import {
  MAX_ROOM_QUEUE,
  ROOM_PRESET_ALL_DJ,
  roomCodeIn,
} from "../lib/roomSync";
import { useRoomClock } from "../lib/useRoomClock";
import { useSession } from "../lib/session";
import { trackMenuItems } from "../lib/trackActions";
import { useSortable } from "../lib/useSortable";
import { describeRoomDiscordStatus } from "../lib/discordActivity";
import { useDiscord } from "../stores/discord";
import { usePlayer } from "../stores/player";
import { getMyRoomCapabilities, useRoom } from "../stores/room";
import { useSettings } from "../stores/settings";
import { useUI } from "../stores/ui";
import type { RoomMember, RoomState, RoomView as RoomViewData } from "../types";

type LayoutMode = "three" | "two" | "one";
type SocialTab = "chat" | "activity" | "history";
type TwoColRightTab = "chat" | "listeners" | "activity" | "history";
type OneColTab = "queue" | "chat" | "listeners" | "activity" | "history";

function describeCapabilities(caps: ReturnType<typeof getMyRoomCapabilities>): string {
  if (caps.isHost) return "Host — full playback, queue & room control";
  const allowed: string[] = [];
  if (caps.canPlayback) allowed.push("play/pause/seek");
  if (caps.canSkip) allowed.push("skip");
  if (caps.canQueueAdd) allowed.push("add songs");
  if (caps.canQueueEdit) allowed.push("edit queue");
  if (allowed.length === 4) return "DJ — full playback & queue control";
  if (allowed.length === 0) return "Listener — listen in sync (ask host for DJ control)";
  return `Can ${allowed.join(", ")}`;
}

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
      <div className="room-container room-lobby-scroll h-full min-h-0 flex flex-col items-stretch justify-start p-6 overflow-y-auto">
        <div className="room-lobby-inner my-auto mx-auto rounded-3xl bg-ink-hi/[0.035] border border-[var(--border-subtle)] p-8 max-w-md w-full text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-ink-hi/[0.07] border border-[var(--border-subtle)] grid place-items-center mx-auto">
            <Users className="w-6 h-6 text-ink-hi/80" />
          </div>
          <div>
            <h1 className="font-display text-[26px] font-extrabold tracking-tight text-ink-hi">Listen together</h1>
            <p className="text-[13.5px] text-ink-dim mt-2 leading-relaxed">
              Google account required — sign in to start a synchronized listening room, share a live queue, and control playback together.
            </p>
          </div>
          <div className="pt-1">
            <Btn variant="white" size="md" onClick={() => useUI.getState().openSettings("account")}>
              Sign in with Google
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
  const handleCodeChange = (raw: string): void => {
    // Auto-format plain 6-char codes while keeping pasted invite URLs intact.
    if (/^https?:|^bytune:/i.test(raw.trim())) {
      setCode(raw);
    } else {
      setCode(raw.replace(/\s+/g, "").toUpperCase());
    }
  };
  const handlePaste = (): void => {
    void navigator.clipboard
      .readText()
      .then((txt) => {
        const cleaned = txt.trim();
        if (cleaned) handleCodeChange(cleaned);
      })
      .catch(() => useUI.getState().toast("Couldn't read clipboard", "error"));
  };

  return (
    <div className="room-container room-lobby-scroll h-full min-h-0 flex flex-col items-stretch justify-start overflow-y-auto px-6 py-6">
      <div className="room-lobby-inner my-auto max-w-[920px] w-full mx-auto space-y-6">
        <div>
          <div className="micro-label text-ink-faint">Rooms</div>
          <h1 className="font-display text-[28px] font-extrabold tracking-tight text-ink-hi mt-0.5">Listen together</h1>
          <p className="text-[13.5px] text-ink-dim mt-1 max-w-xl leading-relaxed">
            Start a synchronized listening session with custom permissions, or jump into a friend&apos;s room with a code or invite link.
          </p>
        </div>

        <div className="room-lobby-grid">
          <section className="rounded-3xl bg-ink-hi/[0.035] border border-[var(--border-subtle)] p-5 flex flex-col gap-4">
            <div>
              <div className="flex items-center gap-2 text-ink-hi font-bold text-[16px]">
                <Sparkles className="w-4 h-4 text-ink-dim" />
                <span>Start a room</span>
              </div>
              <p className="text-[12px] text-ink-dim mt-1">
                Set an optional name and who controls playback. What you&apos;re playing now starts the session.
              </p>
            </div>

            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label htmlFor="rv-title" className="micro-label text-ink-faint block mb-1">
                    Room name
                  </label>
                  <Input
                    id="rv-title"
                    size="sm"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="Late Night Indie"
                    maxLength={40}
                  />
                </div>
                <div>
                  <label htmlFor="rv-mood" className="micro-label text-ink-faint block mb-1">
                    Mood / note
                  </label>
                  <Input
                    id="rv-mood"
                    size="sm"
                    value={mood}
                    onChange={(e) => setMood(e.target.value)}
                    placeholder="Chill & requests"
                    maxLength={80}
                  />
                </div>
              </div>

              <div>
                <div className="micro-label text-ink-faint mb-1.5">Permissions preset</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {ROOM_PRESETS.map((p) => {
                    const active = defaultPerms === p.perms;
                    return (
                      <button
                        key={p.perms}
                        type="button"
                        onClick={() => setDefaultPerms(p.perms)}
                        className={`text-left rounded-xl p-2.5 border transition-colors ${
                          active
                            ? "bg-ink-hi/[0.14] border-[var(--border-strong)] text-ink-hi"
                            : "bg-ink-hi/[0.025] border-[var(--border-subtle)] text-ink-dim hover:text-ink-hi hover:bg-ink-hi/[0.06]"
                        }`}
                      >
                        <div className="text-[12px] font-semibold leading-tight">{p.label}</div>
                        <div className="text-[10.5px] text-ink-faint leading-snug mt-0.5 line-clamp-2">{p.description}</div>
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

          <section className="rounded-3xl bg-ink-hi/[0.035] border border-[var(--border-subtle)] p-5 flex flex-col gap-4">
            <div>
              <div className="flex items-center gap-2 text-ink-hi font-bold text-[16px]">
                <Users className="w-4 h-4 text-ink-dim" />
                <span>Join a room</span>
              </div>
              <p className="text-[12px] text-ink-dim mt-1">
                Enter a 6-character code or paste a <span className="font-mono text-ink-hi/75">bytune://room/…</span> invite link.
              </p>
            </div>

            <div>
              <label htmlFor="rv-code" className="micro-label text-ink-faint block mb-1.5">
                Room code or invite link
              </label>
              <div className="flex gap-2">
                <Input
                  id="rv-code"
                  size="md"
                  value={code}
                  onChange={(e) => handleCodeChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleJoin();
                  }}
                  placeholder="K7M2QX"
                  maxLength={100}
                  spellCheck={false}
                  autoComplete="off"
                  className="flex-1 min-w-0 font-semibold tracking-[0.18em] uppercase placeholder:normal-case placeholder:tracking-normal placeholder:font-normal"
                />
                <Tooltip label="Paste code or invite link">
                  <IconBtn
                    icon={ClipboardPaste}
                    title="Paste"
                    suppressNativeTitle
                    onClick={handlePaste}
                    className="rounded-xl bg-ink-hi/[0.06] border border-[var(--border-subtle)] text-ink-dim hover:text-ink-hi"
                  />
                </Tooltip>
                <Btn variant="glass" size="md" disabled={busy || !code.trim()} onClick={handleJoin}>
                  Join
                </Btn>
              </div>
              {code.trim().length > 0 && (
                <div className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-ink-faint">
                  <span className={`w-1.5 h-1.5 rounded-full ${validCode ? "bg-status-live" : "bg-status-warn"}`} />
                  <span>{validCode ? `Ready to join ${validCode}` : "Enter a 6-character code or invite link"}</span>
                </div>
              )}
            </div>

            <div className="mt-auto rounded-2xl bg-ink-hi/[0.025] border border-[var(--border-subtle)] p-3.5 text-[12px] text-ink-faint leading-relaxed">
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
  const shareAvatar = useSettings((st) => st.shareGoogleAvatarInRooms);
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

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Room settings"
      subtitle="Customize name, listener permissions, and room rules."
      size="sm"
      footer={
        <>
          <Btn variant="glass" size="sm" disabled={saving} onClick={onClose}>
            Cancel
          </Btn>
          <Btn variant="white" size="sm" disabled={saving} onClick={() => void save()}>
            {saving ? "Saving…" : "Save changes"}
          </Btn>
        </>
      }
    >
      <div className="space-y-3.5 overflow-y-auto pr-0.5">
        <div>
          <label htmlFor="hs-title" className="micro-label text-ink-faint block mb-1">
            Name
          </label>
          <Input
            id="hs-title"
            size="sm"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={40}
            placeholder="Listening Room"
          />
        </div>
        <div>
          <label htmlFor="hs-mood" className="micro-label text-ink-faint block mb-1">
            Mood / description
          </label>
          <Input
            id="hs-mood"
            size="sm"
            value={mood}
            onChange={(e) => setMood(e.target.value)}
            maxLength={80}
            placeholder="What's the vibe?"
          />
        </div>

        <div>
          <div className="micro-label text-ink-faint mb-1.5">Default permissions</div>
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
                        ? "bg-ink-hi/[0.15] border-[var(--border-strong)] text-ink-hi"
                        : "bg-ink-hi/[0.03] border-[var(--border-subtle)] text-ink-dim hover:text-ink-hi hover:bg-ink-hi/[0.07]"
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
          <label htmlFor="hs-max-members" className="cursor-pointer">
            <div className="text-[13px] text-ink-hi font-medium">Max listeners</div>
            <div className="text-[11px] text-ink-faint">Between {Math.max(2, room.members.length)} and 50</div>
          </label>
          <Input
            id="hs-max-members"
            type="number"
            size="sm"
            min={Math.max(2, room.members.length)}
            max={50}
            value={maxMembers}
            onChange={(e) => setMaxMembers(Math.min(50, Math.max(2, Number(e.target.value) || 2)))}
            className="!w-16 text-center tabular-nums !px-2"
          />
        </div>

        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-[13px] text-ink-hi font-medium">Lock room</div>
            <div className="text-[11px] text-ink-faint">Block new listeners from joining</div>
          </div>
          <Switch checked={locked} label="Lock room" onChange={setLocked} />
        </div>

        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-[13px] text-ink-hi font-medium">Vote to skip</div>
            <div className="text-[11px] text-ink-faint">Strict majority skips the current song</div>
          </div>
          <Switch checked={voteSkipEnabled} label="Vote to skip" onChange={setVoteSkipEnabled} />
        </div>

        <div className="border-t border-[var(--border-subtle)] pt-3 flex items-center justify-between gap-3">
          <div>
            <div className="text-[13px] text-ink-hi font-medium">Show my Google photo</div>
            <div className="text-[11px] text-ink-faint">Or stay with initials in Rooms</div>
          </div>
          <Switch
            checked={shareAvatar}
            label="Show my Google photo in Rooms"
            onChange={(on) => void setRoomAvatarPrivacy(on)}
          />
        </div>
      </div>
    </Modal>
  );
}

/* ----------------------------------------------------------- active room */

function ActiveRoomView({ view }: { view: RoomViewData }) {
  const s = view.state!;
  const busy = useRoom((st) => st.busy);
  const sittingOut = useRoom((st) => st.sittingOut);
  const recentTracks = useRoom((st) => st.recentTracks);
  const unreadChatCount = useRoom((st) => st.unreadChatCount);
  const setChatVisible = useRoom((st) => st.setChatVisible);
  const discordStatus = useDiscord((st) => st.status);
  const discordShowRoomInfo = useSettings((st) => st.discordRpcShowRoomInfo);
  const discordAllowJoin = useSettings((st) => st.discordRpcAllowJoin);
  const playing = usePlayer((st) => st.playing);
  const playerQueue = usePlayer((st) => st.queue);
  const playerIndex = usePlayer((st) => st.index);
  const jumpTo = usePlayer((st) => st.jumpTo);
  const removeAt = usePlayer((st) => st.removeAt);
  const rightRailHiddenInRoom = useUI((st) => st.rightRailHiddenInRoom);
  const toggleRightRailInRoom = useUI((st) => st.toggleRightRailInRoom);

  const rootRef = useRef<HTMLDivElement>(null);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>("three");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [resyncing, setResyncing] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [socialTab, setSocialTab] = useState<SocialTab>("chat");
  const [twoRightTab, setTwoRightTab] = useState<TwoColRightTab>("chat");
  const [oneColTab, setOneColTab] = useState<OneColTab>("queue");
  const [permTarget, setPermTarget] = useState<{ member: RoomMember; anchor: DOMRect } | null>(null);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    };
  }, []);

  // Measure container width so layout adapts to actual RoomView size (not viewport).
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = (w: number): void => {
      const next: LayoutMode = w >= 860 ? "three" : w >= 620 ? "two" : "one";
      setLayoutMode((prev) => (prev === next ? prev : next));
    };
    update(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      update(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const isChatShowing =
    (layoutMode === "three" && socialTab === "chat") ||
    (layoutMode === "two" && twoRightTab === "chat") ||
    (layoutMode === "one" && oneColTab === "chat");

  // Keep persisted unreadChatCount accurate across tab switches and view navigation.
  useEffect(() => {
    setChatVisible(isChatShowing);
    return () => setChatVisible(false);
  }, [isChatShowing, setChatVisible]);

  const caps = getMyRoomCapabilities(s, view.me);
  const iHost = caps.isHost;
  const allowSkip = caps.canSkip;
  const allowQueueAdd = caps.canQueueAdd;
  const allowQueueEdit = caps.canQueueEdit;
  const preset = roomPresetFor(s.defaultPerms, s.hostOnly);
  const now = useRoomClock(view.offsetMs);

  const connDot =
    view.connectionState === "offline"
      ? "danger"
      : view.connectionState === "reconnecting" || view.connectionState === "connecting"
        ? "warn"
        : "live";
  const connLabel =
    view.connectionState === "offline"
      ? "Offline — trying to reconnect"
      : view.connectionState === "reconnecting"
        ? "Reconnecting to room…"
        : view.connectionState === "connecting"
          ? "Connecting…"
          : `Live · click to copy room code ${s.code}`;

  const memberMap = useMemo(() => {
    const map = new Map<string, RoomMember>();
    for (const m of s.members) map.set(m.userId, m);
    return map;
  }, [s.members]);

  const activePopoverMember = permTarget ? memberMap.get(permTarget.member.userId) ?? null : null;

  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const upcoming = s.queue;

  // Accept dragged tracks from anywhere in ByTune directly onto the Room queue.
  const queueDrop = useTrackDrop((track) => {
    if (!allowQueueAdd) {
      useUI.getState().toast("Only the host or DJs can add songs to this room", "info");
      return;
    }
    const p = usePlayer.getState();
    if (track.id === p.queue[p.index]?.id) return;
    p.addToQueue([track]);
  });

  const sortable = useSortable({
    signature: `${s.seq}:${upcoming.map((t) => t.id).join(",")}`,
    listRef,
    scrollRef,
    clamp: (_from, target) => Math.max(0, Math.min(target, upcoming.length - 1)),
    canDrag: () => allowQueueEdit && upcoming.length > 1,
    onCommit: (from, to) => {
      if (!allowQueueEdit) return;
      usePlayer.getState().moveUpcoming(playerIndex + 1 + from, playerIndex + 1 + to);
    },
  });

  const copyRoomCode = (): void => {
    void navigator.clipboard
      .writeText(s.code)
      .then(() => {
        setCopiedCode(true);
        if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => {
          copyTimer.current = null;
          setCopiedCode(false);
        }, 1500);
        useUI.getState().toast(`Room code ${s.code} copied`);
      })
      .catch(() => useUI.getState().toast("Couldn't copy the room code", "error"));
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

  const trackAttribution = s.track?.addedBy
    ? {
        userId: s.track.addedBy.userId,
        name: memberMap.get(s.track.addedBy.userId)?.name ?? s.track.addedBy.name,
        avatarUrl: memberMap.get(s.track.addedBy.userId)?.avatarUrl ?? null,
      }
    : null;

  const isSynced = view.connectionState === "connected" && Math.abs(view.offsetMs) < 1200;

  // Stable occurrence keys so queue rows don't remount on track advance.
  const queueRows = useMemo(() => {
    const occ = new Map<string, number>();
    return upcoming.map((track, idx) => {
      const n = occ.get(track.id) ?? 0;
      occ.set(track.id, n + 1);
      return { track, idx, key: `${track.id}#${n}` };
    });
  }, [upcoming]);

  /* ---------------- reusable section bodies (mounted once per active mode) */

  const renderQueuePanel = () => (
    <section
      {...queueDrop.props}
      className={`flex flex-col flex-1 min-h-0 overflow-hidden rounded-2xl bg-ink-hi/[0.03] border transition-colors ${
        queueDrop.hovering ? "border-ink-hi/40 bg-ink-hi/[0.06]" : "border-[var(--border-subtle)]"
      }`}
    >
      <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-2.5 border-b border-[var(--border-subtle)]">
        <div className="min-w-0">
          <h2 className="text-[13.5px] font-bold text-ink-hi leading-tight">
            Queue <span className="text-ink-faint font-semibold tabular-nums">({upcoming.length}/{MAX_ROOM_QUEUE})</span>
          </h2>
          <p className="text-[11px] text-ink-faint truncate mt-0.5">
            {allowQueueEdit
              ? "Drag to reorder · drop tracks here"
              : allowQueueAdd
                ? "Drop songs here to add to the end"
                : "Host & DJs manage this queue"}
          </p>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {allowQueueAdd && (
            <Tooltip label="Browse or search songs to add">
              <Btn
                variant="subtle"
                size="sm"
                icon={Plus}
                onClick={() => useUI.getState().navigate({ name: "search" })}
              >
                Add songs
              </Btn>
            </Tooltip>
          )}
          {allowQueueEdit && upcoming.length > 0 && (
            <Tooltip label="Clear all upcoming room songs">
              <IconBtn
                icon={Trash2}
                title="Clear queue"
                suppressNativeTitle
                size="sm"
                danger
                onClick={() => usePlayer.getState().clearUpcoming()}
                className="rounded-lg text-ink-faint hover:text-status-danger"
              />
            </Tooltip>
          )}
        </div>
      </div>

      {upcoming.length === 0 ? (
        <div className="flex-1 min-h-0 grid place-items-center p-6">
          <EmptyState
            icon={Music2}
            title="Queue is empty"
            body={
              allowQueueAdd
                ? "Search your library or drop tracks here to build a shared queue."
                : "Wait for the host or a DJ to queue the next tracks."
            }
            action={
              allowQueueAdd ? (
                <Btn variant="white" size="sm" icon={Plus} onClick={() => useUI.getState().navigate({ name: "search" })}>
                  Add songs
                </Btn>
              ) : undefined
            }
          />
        </div>
      ) : (
        <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto px-2 py-2">
          <div ref={listRef} className="space-y-0.5">
            {queueRows.map(({ track, idx, key }) => {
              const attr = track.addedBy;
              const authorMember = attr ? memberMap.get(attr.userId) : undefined;
              const authorName = authorMember?.name ?? attr?.name ?? null;
              const canJumpHere = allowSkip && playerQueue[playerIndex + 1 + idx]?.id === track.id;
              const sortProps = allowQueueEdit ? sortable.rowProps(idx) : undefined;
              return (
                <TrackRow
                  key={key}
                  track={track}
                  index={idx}
                  density="room"
                  showLike={false}
                  showDownload={false}
                  onPlay={canJumpHere ? () => jumpTo(playerIndex + 1 + idx) : undefined}
                  onRemove={allowQueueEdit ? () => removeAt(playerIndex + 1 + idx) : undefined}
                  onMenu={(x, y) => useUI.getState().openContextMenu(x, y, trackMenuItems(track))}
                  rowProps={
                    sortProps
                      ? {
                          ...sortProps,
                          style: sortable.styleFor(idx),
                        }
                      : undefined
                  }
                  attribution={
                    attr && authorName ? (
                      <Tooltip label={`Added by ${authorName}`}>
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-ink-hi/[0.05] text-[10.5px] text-ink-dim max-w-[100px]">
                          <RoomAvatar
                            userId={attr.userId}
                            name={authorName}
                            avatarUrl={authorMember?.avatarUrl ?? null}
                            size="xs"
                          />
                          <span className="truncate">{authorName}</span>
                        </span>
                      </Tooltip>
                    ) : undefined
                  }
                />
              );
            })}
          </div>
        </div>
      )}
    </section>
  );

  const renderListenersList = () => (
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
              <div className={`text-[13px] font-semibold truncate ${away ? "text-ink-dim" : "text-ink-hi"}`}>
                {m.name}
                {isMe && <span className="font-normal text-ink-faint"> (you)</span>}
              </div>
              <div className="text-[11px] text-ink-faint truncate">{memberRoleLabel(m, s, away)}</div>
            </div>
            {iHost && !isMe && (
              <Tooltip label={`Manage permissions for ${m.name}`}>
                <IconBtn
                  icon={MoreHorizontal}
                  title={`Permissions for ${m.name}`}
                  suppressNativeTitle
                  size="sm"
                  onClick={(e) => {
                    setPermTarget({ member: m, anchor: e.currentTarget.getBoundingClientRect() });
                  }}
                  className="rounded-full text-ink-faint hover:text-ink-hi opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                />
              </Tooltip>
            )}
          </li>
        );
      })}
    </ul>
  );

  const renderActivityBody = () =>
    s.activity.length === 0 ? (
      <div className="flex-1 grid place-items-center text-[12.5px] text-ink-faint">Nothing yet.</div>
    ) : (
      <ul className="flex-1 min-h-0 overflow-y-auto space-y-2 px-1">
        {s.activity.slice(0, 20).map((a) => (
          <li key={`${a.atMs}-${a.text}`} className="flex gap-3 text-[12.5px]">
            <span className="flex-1 min-w-0 text-ink-hi/80 leading-snug">{a.text}</span>
            <span className="text-ink-faint tabular-nums shrink-0">{formatRelativeAge(now - a.atMs)}</span>
          </li>
        ))}
      </ul>
    );

  const renderHistoryBody = () =>
    recentTracks.length === 0 ? (
      <div className="flex-1 grid place-items-center text-center text-[12.5px] text-ink-faint px-2">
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
              <div className="text-[11px] text-ink-faint truncate">{track.artist}</div>
            </div>
            {track.duration > 0 && (
              <span className="text-[11px] text-ink-faint tabular-nums shrink-0">{fmtTime(track.duration)}</span>
            )}
          </li>
        ))}
      </ul>
    );

  const unreadBadge = unreadChatCount > 0 ? (unreadChatCount > 9 ? "9+" : unreadChatCount) : undefined;

  return (
    <div ref={rootRef} className="room-container flex flex-col h-full min-h-0 overflow-hidden gap-3 p-4">
      {/* Compact 2-row Header (shrink-0) */}
      <header className="shrink-0 rounded-2xl bg-ink-hi/[0.035] border border-[var(--border-subtle)] px-4 py-3 space-y-2.5">
        {/* Row 1: Room Identity, Status, Role, Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <h1 className="font-display text-[17px] font-extrabold tracking-tight text-ink-hi leading-tight truncate max-w-[260px]">
              {s.title || "Listening Room"}
            </h1>
            {s.mood && (
              <span className="text-[12px] text-ink-dim truncate max-w-[200px]">· {s.mood}</span>
            )}

            <Tooltip label={connLabel}>
              <button
                type="button"
                onClick={copyRoomCode}
                aria-label={`Copy room code ${s.code}`}
                className="inline-flex items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ink-hi/40"
              >
                <Badge
                  dot={connDot}
                  icon={copiedCode ? Check : undefined}
                  className="font-mono tracking-[0.14em] hover:bg-ink-hi/[0.11] transition-colors cursor-pointer"
                >
                  {copiedCode ? "Copied" : s.code}
                </Badge>
              </button>
            </Tooltip>

            {s.locked && (
              <Tooltip label="Room is locked — new listeners can't join">
                <Badge dot="warn" icon={Lock}>
                  Locked
                </Badge>
              </Tooltip>
            )}

            <Tooltip label={describeCapabilities(caps)}>
              <Badge icon={Shield}>{caps.roleLabel ?? preset.shortLabel}</Badge>
            </Tooltip>

            <span className="text-[11px] text-ink-faint tabular-nums shrink-0">
              {s.members.length}/{s.maxMembers ?? 10}
            </span>

            {discordStatus.status === "connected" && (
              <Tooltip
                label={describeRoomDiscordStatus(discordStatus, s, {
                  discordRpcShowRoomInfo: discordShowRoomInfo,
                  discordRpcAllowJoin: discordAllowJoin,
                })}
              >
                <Badge dot="discord" icon={Radio}>
                  Discord
                </Badge>
              </Tooltip>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <Tooltip label="Share room code, link, or QR">
              <Btn variant="white" size="sm" icon={QrCode} onClick={() => setInviteOpen(true)}>
                Invite
              </Btn>
            </Tooltip>

            <Tooltip
              label={`Clock offset ${view.offsetMs >= 0 ? "+" : ""}${view.offsetMs} ms · click to re-align playback`}
            >
              <Btn
                variant="glass"
                size="sm"
                icon={RefreshCw}
                disabled={resyncing}
                onClick={() => void handleResync()}
              >
                {resyncing ? "Syncing…" : isSynced ? "Synced" : "Re-sync"}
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
                  className="rounded-xl bg-ink-hi/[0.06] text-ink-hi/80 hover:text-ink-hi hover:bg-ink-hi/[0.12]"
                />
              </Tooltip>
            )}

            <Tooltip label={rightRailHiddenInRoom ? "Show song details panel" : "Hide song details panel"}>
              <IconBtn
                icon={PanelRight}
                title={rightRailHiddenInRoom ? "Show details panel" : "Hide details panel"}
                suppressNativeTitle
                size="sm"
                active={!rightRailHiddenInRoom}
                onClick={toggleRightRailInRoom}
                className="rounded-xl bg-ink-hi/[0.06] text-ink-hi/80 hover:text-ink-hi hover:bg-ink-hi/[0.12]"
              />
            </Tooltip>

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
                className={`rounded-xl bg-ink-hi/[0.06] text-ink-dim hover:text-status-danger ${busy ? "opacity-50 pointer-events-none" : ""}`}
              />
            </Tooltip>
          </div>
        </div>

        {/* Row 2: Room Now Playing + Sitting out + Social actions */}
        <div className="flex flex-wrap items-center gap-3 pt-2 border-t border-[var(--border-subtle)]">
          <div className="w-11 h-11 rounded-lg overflow-hidden bg-ink-hi/[0.07] shrink-0 ring-1 ring-ink-hi/10">
            {s.track ? (
              <Artwork src={upgradeArtwork(s.track.thumb)} className="w-full h-full rounded-lg" iconClassName="w-4 h-4" alt="" />
            ) : (
              <div className="w-full h-full grid place-items-center text-ink-faint">
                <Music2 className="w-4 h-4" />
              </div>
            )}
          </div>

          <div className="flex-1 min-w-[180px]">
            {s.track ? (
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  {playing && !sittingOut && <EqBars />}
                  <span className="text-[13.5px] font-semibold text-ink-hi truncate max-w-[280px]">
                    {shortTitle(s.track.title)}
                  </span>
                  <span className="text-[12.5px] text-ink-dim truncate max-w-[200px]">— {s.track.artist}</span>
                </div>
                {trackAttribution && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-ink-hi/[0.06] text-[11px] text-ink-dim shrink-0">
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
              <p className="text-[12.5px] text-ink-faint">Nothing playing yet — pick any song to start the room.</p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {sittingOut && (
              <Tooltip label="Playback stopped on this device while the room plays on">
                <Btn variant="white" size="sm" icon={Play} onClick={rejoinRoomPlayback}>
                  Rejoin playback
                </Btn>
              </Tooltip>
            )}
            <RoomVoteSkipButton room={s} me={view.me} offsetMs={view.offsetMs} />
            <RoomRequestControlButton room={s} me={view.me} />
          </div>
        </div>
      </header>

      {/* Ultra-compact Host Pass-the-aux banner (shrink-0, only when pending requests exist) */}
      <div className="shrink-0 empty:hidden">
        <RoomControlRequestBanner room={s} me={view.me} />
      </div>

      {/* Container-responsive workspace */}
      {layoutMode === "three" && (
        <div className="flex-1 min-h-0 grid grid-cols-[minmax(0,1.3fr)_minmax(210px,0.75fr)_minmax(260px,0.95fr)] gap-3 overflow-hidden">
          {renderQueuePanel()}

          {/* Column 2: Listeners */}
          <section className="flex flex-col min-h-0 overflow-hidden rounded-2xl bg-ink-hi/[0.03] border border-[var(--border-subtle)]">
            <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-2.5 border-b border-[var(--border-subtle)]">
              <h2 className="text-[13.5px] font-bold text-ink-hi leading-tight">
                Listeners <span className="text-ink-faint font-semibold tabular-nums">({s.members.length})</span>
              </h2>
              <span className="text-[11px] text-ink-faint truncate">{preset.shortLabel}</span>
            </div>
            {renderListenersList()}
          </section>

          {/* Column 3: Social (Chat default | Activity | History) */}
          <section className="flex flex-col min-h-0 overflow-hidden rounded-2xl bg-ink-hi/[0.03] border border-[var(--border-subtle)]">
            <div className="shrink-0 px-3 py-2 border-b border-[var(--border-subtle)]">
              <SegmentedControl<SocialTab>
                value={socialTab}
                onChange={setSocialTab}
                variant="subtle"
                size="sm"
                fullWidth
                ariaLabel="Room social feed"
                options={[
                  { key: "chat", label: "Chat", icon: MessageCircle, badge: unreadBadge },
                  { key: "activity", label: "Activity", icon: Activity },
                  { key: "history", label: "History", icon: History },
                ]}
              />
            </div>

            <div className="flex-1 min-h-0 flex flex-col overflow-hidden p-3">
              {socialTab === "chat" && (
                <RoomEphemeralChat room={s} me={view.me} offsetMs={view.offsetMs} fillHeight />
              )}
              {socialTab === "activity" && renderActivityBody()}
              {socialTab === "history" && renderHistoryBody()}
            </div>
          </section>
        </div>
      )}

      {layoutMode === "two" && (
        <div className="flex-1 min-h-0 grid grid-cols-[minmax(0,1.15fr)_minmax(260px,0.85fr)] gap-3 overflow-hidden">
          {renderQueuePanel()}

          <section className="flex flex-col min-h-0 overflow-hidden rounded-2xl bg-ink-hi/[0.03] border border-[var(--border-subtle)]">
            <div className="shrink-0 px-3 py-2 border-b border-[var(--border-subtle)]">
              <SegmentedControl<TwoColRightTab>
                value={twoRightTab}
                onChange={setTwoRightTab}
                variant="subtle"
                size="sm"
                fullWidth
                ariaLabel="Room social and listeners"
                options={[
                  { key: "chat", label: "Chat", icon: MessageCircle, badge: unreadBadge },
                  { key: "listeners", label: "People", icon: Users, badge: s.members.length },
                  { key: "activity", label: "Activity", icon: Activity },
                  { key: "history", label: "History", icon: History },
                ]}
              />
            </div>

            {twoRightTab === "listeners" ? (
              renderListenersList()
            ) : (
              <div className="flex-1 min-h-0 flex flex-col overflow-hidden p-3">
                {twoRightTab === "chat" && (
                  <RoomEphemeralChat room={s} me={view.me} offsetMs={view.offsetMs} fillHeight />
                )}
                {twoRightTab === "activity" && renderActivityBody()}
                {twoRightTab === "history" && renderHistoryBody()}
              </div>
            )}
          </section>
        </div>
      )}

      {layoutMode === "one" && (
        <div className="flex-1 min-h-0 flex flex-col gap-2.5 overflow-hidden">
          <div className="shrink-0">
            <SegmentedControl<OneColTab>
              value={oneColTab}
              onChange={setOneColTab}
              variant="subtle"
              size="sm"
              fullWidth
              ariaLabel="Room sections"
              options={[
                { key: "queue", label: "Queue", badge: upcoming.length || undefined },
                { key: "chat", label: "Chat", badge: unreadBadge },
                { key: "listeners", label: "People", badge: s.members.length },
                { key: "activity", label: "Activity" },
                { key: "history", label: "History" },
              ]}
            />
          </div>

          {oneColTab === "queue" ? (
            renderQueuePanel()
          ) : (
            <section className="flex-1 min-h-0 flex flex-col overflow-hidden rounded-2xl bg-ink-hi/[0.03] border border-[var(--border-subtle)]">
              {oneColTab === "listeners" ? (
                renderListenersList()
              ) : (
                <div className="flex-1 min-h-0 flex flex-col overflow-hidden p-3">
                  {oneColTab === "chat" && (
                    <RoomEphemeralChat room={s} me={view.me} offsetMs={view.offsetMs} fillHeight />
                  )}
                  {oneColTab === "activity" && renderActivityBody()}
                  {oneColTab === "history" && renderHistoryBody()}
                </div>
              )}
            </section>
          )}
        </div>
      )}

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
          anchorRect={permTarget.anchor}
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
