/**
 * Expanded central Rooms view (`view.name === "room"`):
 * - Dynamic artwork or custom-accent Hero ("Now Playing") with room title, mood, lock/preset badges,
 *   sync indicator + 1-click Resync, Invite/QR trigger, and host settings drawer.
 * - Collaborative queue with "Added by" member attribution and PERM_QUEUE_EDIT / PERM_SKIP gating.
 * - Participants sidebar with RoomAvatar + RoomPermissionsPopover.
 * - Activity feed (tab-ready for Phase 3 ephemeral Chat).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Check,
  History,
  Lock,
  LogOut,
  MessageCircle,
  MoreHorizontal,
  Music2,
  Palette,
  QrCode,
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
import { RoomReactionBar, RoomReactionOverlay } from "../components/RoomReactions";
import {
  RoomControlRequestBanner,
  RoomRequestControlButton,
  RoomVoteSkipButton,
} from "../components/RoomSocialActions";
import { Tooltip } from "../components/Tooltip";
import { FitText } from "../components/FitText";
import { upgradeArtwork } from "../lib/artwork";
import { fmtTime, shortTitle } from "../lib/format";
import { pageColors, useArtworkPalette } from "../lib/palette";
import {
  customAccentPalette,
  formatRelativeAge,
  memberRoleLabel,
  ROOM_ACCENT_SWATCHES,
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
import { usePlayer } from "../stores/player";
import { useRoom } from "../stores/room";
import { useUI } from "../stores/ui";
import type { RoomMember, RoomState, RoomThemeMode, RoomView as RoomViewData } from "../types";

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
      <div className="px-8 pt-10 pb-14 max-w-[920px] mx-auto">
        <div className="rounded-3xl bg-ink-hi/[0.04] border border-ink-hi/[0.08] p-8 max-w-lg">
          <div className="w-12 h-12 rounded-2xl bg-ink-hi/[0.08] grid place-items-center mb-4">
            <Users className="w-6 h-6 text-ink-hi/80" />
          </div>
          <h1 className="font-display text-[28px] font-extrabold tracking-tight text-ink-hi">Listen together</h1>
          <p className="text-[14px] text-ink-dim mt-2 leading-relaxed">
            Rooms let friends hear the same song at the exact same moment, build a shared queue, and control playback together. Sign in with an account to get started.
          </p>
          <div className="mt-6">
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
    <div className="px-8 pt-8 pb-14 max-w-[1040px] mx-auto space-y-8">
      <div>
        <div className="micro-label text-ink-hi/55">Rooms</div>
        <h1 className="font-display text-[32px] font-extrabold tracking-tight text-ink-hi mt-1">Listen together</h1>
        <p className="text-[14px] text-ink-dim mt-1.5 max-w-xl leading-relaxed">
          Start a synchronized listening session with custom permissions, or jump into a friend&apos;s room with a code or invite link.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <section className="rounded-3xl bg-ink-hi/[0.045] border border-ink-hi/[0.08] p-6 flex flex-col gap-5">
          <div>
            <div className="flex items-center gap-2 text-ink-hi font-bold text-[17px]">
              <Sparkles className="w-4 h-4 text-ink-hi/70" />
              <span>Start a room</span>
            </div>
            <p className="text-[12.5px] text-ink-dim mt-1">
              Customize the name and who controls playback. What you&apos;re playing now starts the session.
            </p>
          </div>

          <div className="space-y-3">
            <div>
              <label htmlFor="rv-title" className="micro-label text-ink-hi/55">
                Room name (optional)
              </label>
              <input
                id="rv-title"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Late Night Indie"
                maxLength={40}
                className="mt-1.5 w-full h-10 px-3.5 rounded-xl bg-ink-hi/[0.06] border border-ink-hi/10 text-[13.5px] text-ink-hi placeholder:text-ink-ghost outline-none focus:border-ink-hi/35 transition-colors"
              />
            </div>

            <div>
              <label htmlFor="rv-mood" className="micro-label text-ink-hi/55">
                Mood or description (optional)
              </label>
              <input
                id="rv-mood"
                value={mood}
                onChange={(e) => setMood(e.target.value)}
                placeholder="e.g. Chill discovery & requests"
                maxLength={80}
                className="mt-1.5 w-full h-10 px-3.5 rounded-xl bg-ink-hi/[0.06] border border-ink-hi/10 text-[13.5px] text-ink-hi placeholder:text-ink-ghost outline-none focus:border-ink-hi/35 transition-colors"
              />
            </div>

            <div>
              <div className="micro-label text-ink-hi/55 mb-2">Permissions preset</div>
              <div className="grid grid-cols-2 gap-2">
                {ROOM_PRESETS.map((p) => {
                  const active = defaultPerms === p.perms;
                  return (
                    <button
                      key={p.perms}
                      type="button"
                      onClick={() => setDefaultPerms(p.perms)}
                      className={`text-left rounded-xl p-2.5 border transition-colors ${
                        active
                          ? "bg-ink-hi/[0.14] border-ink-hi/35 text-ink-hi"
                          : "bg-ink-hi/[0.03] border-ink-hi/[0.08] text-ink-hi/75 hover:bg-ink-hi/[0.07]"
                      }`}
                    >
                      <div className="text-[12.5px] font-semibold leading-tight">{p.label}</div>
                      <div className="text-[11px] text-ink-hi/50 leading-snug mt-0.5 line-clamp-2">{p.description}</div>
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

        <section className="rounded-3xl bg-ink-hi/[0.045] border border-ink-hi/[0.08] p-6 flex flex-col gap-5">
          <div>
            <div className="flex items-center gap-2 text-ink-hi font-bold text-[17px]">
              <Users className="w-4 h-4 text-ink-hi/70" />
              <span>Join a room</span>
            </div>
            <p className="text-[12.5px] text-ink-dim mt-1">
              Enter a 6-character code or paste a <span className="font-mono text-ink-hi/70">bytune://room/…</span> invite link.
            </p>
          </div>

          <div>
            <label htmlFor="rv-code" className="micro-label text-ink-hi/55">
              Room code or invite link
            </label>
            <div className="flex gap-2 mt-2">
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
                className="flex-1 min-w-0 h-11 px-4 rounded-xl bg-ink-hi/[0.06] border border-ink-hi/10 text-[15px] font-semibold text-ink-hi tracking-[0.2em] uppercase placeholder:normal-case placeholder:tracking-normal placeholder:font-normal placeholder:text-ink-ghost outline-none focus:border-ink-hi/35 transition-colors"
              />
              <Btn variant="glass" size="md" disabled={busy || !code.trim()} onClick={handleJoin}>
                Join
              </Btn>
            </div>
          </div>

          <div className="mt-auto rounded-2xl bg-ink-hi/[0.03] border border-ink-hi/[0.06] p-4 text-[12.5px] text-ink-faint leading-relaxed">
            Your personal queue is safely set aside while you&apos;re in a room and restored automatically when you leave. Local files stay out of shared rooms.
          </div>
        </section>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------- host settings */

function HostSettingsDrawer({ room, onClose }: { room: RoomState; onClose: () => void }) {
  const [title, setTitle] = useState(room.title ?? "");
  const [mood, setMood] = useState(room.mood ?? "");
  const [defaultPerms, setDefaultPerms] = useState<number>(room.defaultPerms ?? (room.hostOnly ? 0 : 15));
  const [maxMembers, setMaxMembers] = useState<number>(room.maxMembers ?? 10);
  const [locked, setLocked] = useState<boolean>(room.locked === true);
  const [voteSkipEnabled, setVoteSkipEnabled] = useState<boolean>(room.voteSkipEnabled === true);
  const [themeMode, setThemeMode] = useState<RoomThemeMode>(room.themeMode ?? "artwork");
  const [accentColor, setAccentColor] = useState<string>(room.accentColor ?? ROOM_ACCENT_SWATCHES[0]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setTitle(room.title ?? "");
    setMood(room.mood ?? "");
    setDefaultPerms(room.defaultPerms ?? (room.hostOnly ? 0 : 15));
    setMaxMembers(room.maxMembers ?? 10);
    setLocked(room.locked === true);
    setVoteSkipEnabled(room.voteSkipEnabled === true);
    setThemeMode(room.themeMode ?? "artwork");
    setAccentColor(room.accentColor ?? ROOM_ACCENT_SWATCHES[0]);
  }, [room.id, room.seq]);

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
        themeMode,
        accentColor: themeMode === "custom" ? accentColor : null,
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
    <div className="rounded-2xl bg-ink-hi/[0.05] border border-ink-hi/[0.10] p-4 space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[14px] font-bold text-ink-hi">
          <Settings2 className="w-4 h-4 text-ink-hi/70" />
          <span>Room settings</span>
        </div>
        <Tooltip label="Close settings">
          <IconBtn icon={X} title="Close settings" suppressNativeTitle size="sm" onClick={onClose} className="rounded-full text-ink-hi/55 hover:text-ink-hi" />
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
                <button
                  key={p.perms}
                  type="button"
                  onClick={() => setDefaultPerms(p.perms)}
                  className={`px-2.5 py-2 rounded-xl text-left border transition-colors ${
                    active
                      ? "bg-ink-hi/[0.15] border-ink-hi/35 text-ink-hi"
                      : "bg-ink-hi/[0.03] border-ink-hi/[0.08] text-ink-hi/70 hover:bg-ink-hi/[0.07]"
                  }`}
                >
                  <div className="text-[12px] font-semibold">{p.label}</div>
                </button>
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

        <div className="pt-1 space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-[13px] text-ink-hi font-medium">
              <Palette className="w-3.5 h-3.5 text-ink-hi/65" />
              <span>Theme</span>
            </div>
            <div className="flex rounded-lg bg-ink-hi/[0.06] p-0.5 text-[11.5px]">
              {(["artwork", "custom"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setThemeMode(mode)}
                  className={`px-2.5 py-1 rounded-md font-medium capitalize transition-colors ${
                    themeMode === mode ? "bg-ink-hi text-black" : "text-ink-hi/65 hover:text-ink-hi"
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>
          </div>

          {themeMode === "custom" && (
            <div className="flex items-center gap-2 pt-0.5">
              {ROOM_ACCENT_SWATCHES.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  title={hex}
                  onClick={() => setAccentColor(hex)}
                  className={`w-6 h-6 rounded-full grid place-items-center transition-transform ${
                    accentColor.toUpperCase() === hex.toUpperCase() ? "scale-110 ring-2 ring-white" : "opacity-80 hover:opacity-100"
                  }`}
                  style={{ backgroundColor: hex }}
                >
                  {accentColor.toUpperCase() === hex.toUpperCase() && <Check className="w-3.5 h-3.5 text-black" strokeWidth={3} />}
                </button>
              ))}
              <input
                type="color"
                aria-label="Custom accent color"
                value={accentColor}
                onChange={(e) => setAccentColor(e.target.value)}
                className="w-6 h-6 rounded-full bg-transparent border border-ink-hi/20 cursor-pointer"
              />
            </div>
          )}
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
  );
}

/* ----------------------------------------------------------- active room */

function ActiveRoomView({ view }: { view: RoomViewData }) {
  const s = view.state!;
  const busy = useRoom((st) => st.busy);
  const recentTracks = useRoom((st) => st.recentTracks);
  const chatCount = useRoom((st) => st.chat.length);
  const playing = usePlayer((st) => st.playing);
  const playerQueue = usePlayer((st) => st.queue);
  const playerIndex = usePlayer((st) => st.index);
  const jumpTo = usePlayer((st) => st.jumpTo);
  const removeAt = usePlayer((st) => st.removeAt);

  const [inviteOpen, setInviteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [resyncing, setResyncing] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<"activity" | "chat" | "history">("activity");
  const [seenChatCount, setSeenChatCount] = useState(chatCount);
  const [permTarget, setPermTarget] = useState<{ member: RoomMember; anchor: { x: number; y: number } } | null>(null);

  useEffect(() => {
    if (sidebarTab === "chat" || chatCount < seenChatCount) {
      setSeenChatCount(chatCount);
    }
  }, [sidebarTab, chatCount, seenChatCount]);

  const unreadChat = sidebarTab === "chat" ? 0 : Math.max(0, chatCount - seenChatCount);

  const artworkPalette = useArtworkPalette(s.track?.thumb ? upgradeArtwork(s.track.thumb) : null);
  const customPalette = useMemo(
    () => (s.themeMode === "custom" ? customAccentPalette(s.accentColor) : null),
    [s.themeMode, s.accentColor]
  );
  const palette = customPalette ?? artworkPalette;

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
    <div style={pageColors(palette)} className="page-tint min-h-full px-6 lg:px-8 pt-6 pb-14">
      <div className="max-w-[1280px] mx-auto space-y-6">
        {/* Hero "Now Playing" */}
        <section className="room-hero relative overflow-hidden rounded-3xl border border-ink-hi/[0.10] p-6 lg:p-7">
          <RoomReactionOverlay />
          <div className="relative flex flex-col md:flex-row gap-6 items-start md:items-center">
            <div className="w-[116px] h-[116px] lg:w-[132px] lg:h-[132px] rounded-2xl overflow-hidden bg-ink-hi/[0.08] shrink-0 shadow-xl ring-1 ring-ink-hi/15">
              {s.track ? (
                <Artwork src={upgradeArtwork(s.track.thumb)} className="w-full h-full rounded-2xl" iconClassName="w-8 h-8" alt="" />
              ) : (
                <div className="w-full h-full grid place-items-center text-ink-hi/35">
                  <Music2 className="w-9 h-9" />
                </div>
              )}
            </div>

            <div className="flex-1 min-w-0 space-y-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-400/15 border border-emerald-400/30 text-[11px] font-semibold text-emerald-300">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                  Live · {s.code}
                </span>
                {s.locked && (
                  <Tooltip label="Room is locked — new listeners can't join">
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-400/15 border border-amber-400/30 text-[11px] font-semibold text-amber-200">
                      <Lock className="w-3 h-3" />
                      Locked
                    </span>
                  </Tooltip>
                )}
                <Tooltip label={preset.description}>
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-ink-hi/[0.08] border border-ink-hi/[0.10] text-[11px] font-medium text-ink-hi/80">
                    <Shield className="w-3 h-3" />
                    {preset.label}
                  </span>
                </Tooltip>
                <span className="text-[11.5px] text-ink-hi/55 tabular-nums">
                  {s.members.length}/{s.maxMembers ?? 10} listeners
                </span>
              </div>

              <div>
                <h1 className="font-display text-[26px] lg:text-[30px] font-extrabold tracking-tight text-ink-hi leading-tight truncate">
                  {s.title || "Listening Room"}
                </h1>
                {s.mood && <p className="text-[13.5px] text-ink-hi/65 mt-0.5 truncate">{s.mood}</p>}
              </div>

              {s.track ? (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pt-0.5">
                  <div className="flex items-center gap-2 min-w-0">
                    {playing && <EqBars />}
                    <span className="text-[15px] font-semibold text-ink-hi truncate">{shortTitle(s.track.title)}</span>
                    <span className="text-[13.5px] text-ink-hi/55 truncate">— {s.track.artist}</span>
                  </div>
                  {trackAttribution && (
                    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-ink-hi/[0.07] text-[11.5px] text-ink-hi/75">
                      <RoomAvatar
                        userId={trackAttribution.userId}
                        name={trackAttribution.name}
                        avatarUrl={trackAttribution.avatarUrl}
                        size="xs"
                      />
                      <span>Added by {trackAttribution.name}</span>
                    </span>
                  )}
                </div>
              ) : (
                <p className="text-[13.5px] text-ink-hi/50 pt-0.5">Nothing playing yet — pick any song to start the room.</p>
              )}

              {/* Action bar */}
              <div className="flex flex-wrap items-center gap-2 pt-1.5">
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
                  >
                    {resyncing ? "Syncing…" : `Resync (${view.offsetMs >= 0 ? "+" : ""}${view.offsetMs}ms)`}
                  </Btn>
                </Tooltip>
                <RoomVoteSkipButton room={s} me={view.me} offsetMs={view.offsetMs} />
                <RoomRequestControlButton room={s} me={view.me} />
                {iHost && (
                  <Tooltip label="Customize room name, permissions & theme">
                    <Btn
                      variant="glass"
                      size="sm"
                      icon={Settings2}
                      onClick={() => setSettingsOpen((v) => !v)}
                    >
                      Settings
                    </Btn>
                  </Tooltip>
                )}
                <Tooltip label="Leave room and restore your queue" className="inline-flex ml-auto">
                  <Btn
                    variant="ghost"
                    size="sm"
                    icon={LogOut}
                    disabled={busy}
                    onClick={() => void leaveRoom()}
                    className="text-ink-hi/70 hover:text-red-300"
                  >
                    Leave
                  </Btn>
                </Tooltip>
              </div>

              <div className="pt-1">
                <RoomReactionBar />
              </div>
            </div>
          </div>
        </section>

        {/* Host-only "Pass the aux" pending control requests */}
        <RoomControlRequestBanner room={s} me={view.me} />

        {/* Main 2-column content */}
        <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_336px] gap-6 items-start">
          {/* Left: Collaborative Queue */}
          <section className="rounded-3xl bg-ink-hi/[0.04] border border-ink-hi/[0.08] p-5 min-w-0">
            <div className="flex items-center justify-between gap-3 mb-3">
              <div>
                <h2 className="text-[16px] font-bold text-ink-hi">Collaborative Queue</h2>
                <p className="text-[12px] text-ink-hi/50 mt-0.5">
                  {allowQueueEdit
                    ? "Drag to reorder or click a track to play"
                    : allowQueueAdd
                      ? "You can add songs to the end of this queue"
                      : "Only the host and DJs can change this queue"}
                </p>
              </div>
              <span className="text-[12px] font-semibold text-ink-hi/50 tabular-nums">
                {upcoming.length} / {MAX_ROOM_QUEUE}
              </span>
            </div>

            {upcoming.length === 0 ? (
              <div className="rounded-2xl bg-ink-hi/[0.03] border border-dashed border-ink-hi/[0.10] py-12 px-4 text-center">
                <Music2 className="w-7 h-7 text-ink-hi/30 mx-auto mb-2.5" />
                <div className="text-[14px] font-semibold text-ink-hi/80">Queue is empty</div>
                <p className="text-[12.5px] text-ink-hi/45 mt-1">
                  Search or browse your library and add songs to listen together.
                </p>
              </div>
            ) : (
              <div ref={scrollRef} className="max-h-[540px] overflow-y-auto pr-1">
                <div ref={listRef} className="space-y-1">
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
                        className={`group flex items-center gap-3 px-2.5 py-2 rounded-xl transition-colors select-none ${
                          canJumpHere ? "cursor-pointer hover:bg-ink-hi/[0.06]" : "hover:bg-ink-hi/[0.04]"
                        }`}
                      >
                        <span className="w-5 text-right text-[11.5px] text-ink-hi/35 tabular-nums shrink-0">{idx + 1}</span>
                        <Artwork src={track.thumb} className="w-10 h-10 rounded-lg shrink-0" iconClassName="w-4 h-4" alt="" />
                        <div className="flex-1 min-w-0">
                          <FitText text={shortTitle(track.title)} full={track.title} className="text-[13.5px] font-semibold text-ink-hi" />
                          <div className="flex items-center gap-2 mt-0.5 min-w-0">
                            <span className="text-[12px] text-ink-hi/55 truncate">{track.artist}</span>
                            {attr && authorName && (
                              <span className="inline-flex items-center gap-1 shrink-0 text-[11px] text-ink-hi/55">
                                <span aria-hidden>·</span>
                                <RoomAvatar
                                  userId={attr.userId}
                                  name={authorName}
                                  avatarUrl={authorMember?.avatarUrl ?? null}
                                  size="xs"
                                />
                                <span className="truncate max-w-[110px]">{authorName}</span>
                              </span>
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
                              className="p-1.5 rounded-lg text-ink-hi/40 hover:text-red-400 hover:bg-ink-hi/[0.08] opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-all shrink-0"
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
                              className="p-1.5 rounded-lg text-ink-hi/20 cursor-not-allowed opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </Tooltip>
                        )}
                        {track.duration > 0 && (
                          <span className="w-10 text-right text-[11.5px] text-ink-hi/45 tabular-nums shrink-0">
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

          {/* Right sidebar: Host Settings (when open), Members, Activity */}
          <aside className="space-y-5 min-w-0">
            {iHost && settingsOpen && <HostSettingsDrawer room={s} onClose={() => setSettingsOpen(false)} />}

            <section className="rounded-3xl bg-ink-hi/[0.04] border border-ink-hi/[0.08] p-4 space-y-3">
              <div className="flex items-center justify-between px-1">
                <h2 className="text-[15px] font-bold text-ink-hi">
                  Listeners <span className="text-ink-hi/45 font-semibold">({s.members.length})</span>
                </h2>
                <span className="text-[11.5px] text-ink-hi/45">{preset.shortLabel}</span>
              </div>

              <ul className="space-y-1">
                {s.members.map((m) => {
                  const away = now - m.lastSeenMs > ROOM_AWAY_MS;
                  const isMe = m.userId === view.me;
                  const isHost = m.userId === s.hostId;
                  const isDj = !isHost && m.role === "dj";
                  return (
                    <li
                      key={m.userId}
                      className="group flex items-center gap-3 px-2 py-1.5 rounded-xl hover:bg-ink-hi/[0.05] transition-colors"
                    >
                      <RoomAvatar
                        userId={m.userId}
                        name={m.name}
                        avatarUrl={m.avatarUrl}
                        size="md"
                        isHost={isHost}
                        isDj={isDj}
                        away={away}
                        showPresence
                      />
                      <div className="flex-1 min-w-0">
                        <div className={`text-[13.5px] font-semibold truncate ${away ? "text-ink-hi/55" : "text-ink-hi"}`}>
                          {m.name}
                          {isMe && <span className="font-normal text-ink-hi/45"> (you)</span>}
                        </div>
                        <div className="text-[11.5px] text-ink-hi/50 truncate">{memberRoleLabel(m, s, away)}</div>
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

            {/* Activity / Chat / History tabs */}
            <section className="rounded-3xl bg-ink-hi/[0.04] border border-ink-hi/[0.08] p-4 space-y-3">
              <div role="tablist" aria-label="Room feed" className="flex items-center gap-1 border-b border-ink-hi/[0.08] pb-2.5">
                {(
                  [
                    { id: "activity", label: "Activity", tip: "Recent playback & permission events", Icon: Activity, badge: 0 },
                    { id: "chat", label: "Chat", tip: "Ephemeral session chat (clears on leave)", Icon: MessageCircle, badge: unreadChat },
                    { id: "history", label: "History", tip: "Last 15 songs played in this session", Icon: History, badge: 0 },
                  ] as const
                ).map(({ id, label, tip, Icon, badge }) => {
                  const active = sidebarTab === id;
                  return (
                    <Tooltip key={id} label={tip}>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setSidebarTab(id)}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[12.5px] font-semibold transition-colors ${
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

              {sidebarTab === "activity" &&
                (s.activity.length === 0 ? (
                  <p className="text-[12.5px] text-ink-hi/45 px-1">Nothing yet.</p>
                ) : (
                  <ul className="space-y-2 max-h-[240px] overflow-y-auto px-1">
                    {s.activity.slice(0, 15).map((a) => (
                      <li key={`${a.atMs}-${a.text}`} className="flex gap-3 text-[12.5px]">
                        <span className="flex-1 min-w-0 text-ink-hi/75 leading-snug">{a.text}</span>
                        <span className="text-ink-hi/40 tabular-nums shrink-0">{formatRelativeAge(now - a.atMs)}</span>
                      </li>
                    ))}
                  </ul>
                ))}

              {sidebarTab === "chat" && (
                <RoomEphemeralChat room={s} me={view.me} offsetMs={view.offsetMs} />
              )}

              {sidebarTab === "history" &&
                (recentTracks.length === 0 ? (
                  <p className="text-[12.5px] text-ink-hi/45 px-1">Tracks played in this session will appear here.</p>
                ) : (
                  <ul className="space-y-1 max-h-[240px] overflow-y-auto px-0.5">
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
            </section>
          </aside>
        </div>
      </div>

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

export function RoomView() {
  const view = useRoom((s) => s.view);
  return view.state ? <ActiveRoomView view={view} /> : <RoomLobby />;
}
