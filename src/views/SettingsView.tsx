/**
 * Settings: how Ritmo plays, sounds and keeps your library.
 *
 * Composition: a rail of categories on the left, where the sidebar's open-row light marks the one
 * you're in and slides as you move; one category at a time on the right, its title and one line,
 * then groups of rows in quiet cards. A row is a glyph tile, the setting and what it does, and its
 * control: a switch, a picker, buttons, or under the text a slider or a choice whose thumb slides.
 * Searching shows every category's matches at once. The colour comes from the music, as everywhere
 * in Ritmo: the page sits over the playing song's glow, the account card is made of your own
 * covers, and the equalizer draws its curve live. Styles: index.css, "settings".
 *
 * The category lives in the view's param, swapped in place (useUI.replaceView): Back and the profile
 * button leave Settings in one step, coming back from a page opened here lands on the category you
 * left, and a fresh open lands on Account.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  Activity,
  AppWindow,
  AudioLines,
  BarChart3,
  ChevronRight,
  Camera,
  ChevronsUpDown,
  CirclePlay,
  Clapperboard,
  Columns3,
  CloudDownload,
  CloudUpload,
  Database,
  Download,
  Droplets,
  ExternalLink,
  FileDown,
  FileMusic,
  FileUp,
  Filter,
  FolderDown,
  FolderLock,
  FolderOpen,
  FolderPlus,
  Gauge,
  Globe,
  HardDrive,
  Image,
  Infinity as InfinityIcon,
  Info,
  Languages,
  Library,
  ListMusic,
  LogOut,
  Maximize2,
  MessageSquare,
  MicVocal,
  Music2,
  Palette,
  PanelBottom,
  Radio,
  RefreshCw,
  Repeat2,
  Search,
  SlidersHorizontal,
  SlidersVertical,
  Orbit,
  Sparkles,
  Speaker,
  Timer,
  Trash2,
  UserRound,
  Users,
  Volume2,
  VolumeX,
  Wifi,
  X,
} from "lucide-react";
import { DOWNLOAD_QUALITY_LABEL, LOUDNESS_LABEL, STREAM_QUALITY_LABEL, useSettings } from "../stores/settings";
import { usePanelLayout } from "../stores/panelLayout";
import { capabilities, isAndroid, isMobile, isWindows } from "../lib/platform";
import {
  clearDiagnosticEntries,
  formatDiagnosticsReport,
  getDiagnosticEntries,
  getDiagnosticsConfigStatus,
  runIosNetworkSelfTest,
  subscribeDiagnostics,
  type SelfTestResult,
} from "../lib/ios-diagnostics";
import { pickSquareImage } from "../lib/imagePick";
import { useLibrary } from "../stores/library";
import { avatarSeed, dayText, shownName, useSession } from "../lib/session";
import { setRoomAvatarPrivacy } from "../lib/rooms";
import { reconnectDiscordRpc } from "../lib/discordRpc";
import { useDiscord } from "../stores/discord";
import { Tooltip } from "../components/Tooltip";
import { Badge, SegmentedControl } from "../components/primitives";
import { openMoveCard } from "../components/MoveToDrive";
import { displayNameProblem, normalizeDisplayName } from "../lib/account-validators";
import { askToDisconnectSpotify, connectSpotify, ipcMessage, useSpotify } from "../lib/spotify";
import { useUpdates } from "../lib/updates";
import { SpotifyIcon } from "../components/SpotifyIcon";
import { MATCH_LANGUAGES, type MatchLanguage } from "../shared/track-match";
import { folderCollections } from "../shared/local-paths";
import type { LocalFolderEntry, LocalTrack } from "../shared/api";
import { LYRICS_NUDGE_STEP, describeLyricsShift } from "../lib/lyricsOffset";
import { setOnboardingIntent } from "../lib/onboardingIntent";
import { useViewport } from "../lib/viewport";
import { GuestDeleteModal } from "../components/AccountModals";
import { SoftShadow } from "../components/SoftShadow";
import { Switch } from "../components/primitives";
import { useUI, type MenuItem } from "../stores/ui";
import { EQ_BANDS, listOutputDevices } from "../lib/audio";
import type { OutputDeviceChoice } from "../lib/audio-output";
import { avatarFor } from "../lib/avatar";
import { wallCovers } from "../lib/collection";
import { upgradeArtwork } from "../lib/artwork";
import { EQ_RANGE, eqY } from "../lib/eqScale";
import brandLogo from "../assets/brand/ritmo-logo.svg";
import brandText from "../assets/brand/ritmo-Text.svg";

type Glyph = React.ComponentType<{ className?: string }>;

/** The account card's tile and photo shadows (index.css .st-id-tile, .st-id-avatar), drawn without rings (components/SoftShadow). */
const ID_TILE_SHADOW = [{ x: 0, y: 6, blur: 18, alpha: 0.4 }];
const AVATAR_SHADOW = [{ x: 0, y: 10, blur: 26, alpha: 0.4 }];

/* ============================================================ categories */

const CATEGORIES = [
  { id: "account", label: "Account", icon: UserRound, lede: "Your name, your backup and the services you've connected" },
  { id: "discord", label: "Discord", icon: MessageSquare, lede: "Show what you're playing and invite friends to Rooms" },
  { id: "playback", label: "Playback", icon: CirclePlay, lede: "How songs start, end and follow each other" },
  { id: "sound", label: "Sound", icon: AudioLines, lede: "Quality, loudness, where it plays and how it's shaped" },
  { id: "lyrics", label: "Lyrics", icon: MicVocal, lede: "How lyrics follow the song" },
  { id: "display", label: "Display", icon: Palette, lede: "Layout, motion, glass and how covers show" },
  { id: "library", label: "Library", icon: Library, lede: "Your music folders and downloads" },
  { id: "data", label: "Your data", icon: Database, lede: "Your listening, your backups and a fresh start" },
  { id: "about", label: "About", icon: Info, lede: "The version you're running and where Ritmo lives" },
] as const;
type CategoryId = (typeof CATEGORIES)[number]["id"];

const isCategory = (id: string | undefined): id is CategoryId => CATEGORIES.some((c) => c.id === id);
const indexOf = (id: CategoryId): number => CATEGORIES.findIndex((c) => c.id === id);

/* ============================================================ the pieces */

/** A group of rows in a card: a short title over it, a note under it. The search reads data-setting-*. */
function Group({ title, note, children }: { title?: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section data-setting-group className="st-group">
      {title && (
        <h3 data-setting-header className="st-group-title">
          {title}
        </h3>
      )}
      <div className="st-card">{children}</div>
      {note && <p className="st-note">{note}</p>}
    </section>
  );
}

/**
 * One setting: a glyph tile, its name and what it does, and its control on the right.
 * - `toggle`: a switch; the whole row flips it (the switch is what the keyboard reaches).
 * - `onClick`: the row itself is the control (a page, a picker, a folder dialog), reachable by Tab
 *   and pressed with Enter or Space.
 * - `children` sit under the text, in its column (a slider, a choice); `wide` spans the whole row.
 */
function Row({
  icon: Icon,
  title,
  note,
  badge,
  toggle,
  onClick,
  onPointerDown,
  control,
  children,
  wide,
  disabled,
  danger,
}: {
  icon: Glyph;
  title: string;
  note?: ReactNode;
  badge?: string;
  toggle?: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean };
  onClick?: (row: HTMLElement) => void;
  /** pickers keep an open menu alive until the click, so the same row closes it again */
  onPointerDown?: (e: React.PointerEvent) => void;
  control?: ReactNode;
  children?: ReactNode;
  wide?: ReactNode;
  disabled?: boolean;
  danger?: boolean;
}) {
  const off = disabled || toggle?.disabled;
  const press = onClick && !disabled ? onClick : undefined;
  const flip = toggle && !off ? () => toggle.onChange(!toggle.checked) : undefined;
  const stop = (e: React.MouseEvent): void => e.stopPropagation();
  return (
    <div
      data-setting-row
      role={press ? "button" : undefined}
      tabIndex={press ? 0 : undefined}
      aria-disabled={disabled || undefined}
      onPointerDown={onPointerDown}
      onClick={press ? (e) => press(e.currentTarget) : flip}
      onKeyDown={
        press
          ? (e) => {
              if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
                e.preventDefault();
                press(e.currentTarget);
              }
            }
          : undefined
      }
      className={`st-row${press || flip ? " is-action" : ""}${off ? " is-off" : ""}${danger ? " is-danger" : ""}`}
    >
      <span className="st-row-icon" aria-hidden>
        <Icon className="w-[18px] h-[18px]" />
      </span>
      <div className="st-row-text">
        <div className="st-row-title">
          <span className="truncate">{title}</span>
          {badge && <span className="st-badge">{badge}</span>}
        </div>
        {note && <div className="st-row-note">{note}</div>}
      </div>
      {(control || toggle) && (
        <div className="st-row-control">
          {control}
          {toggle && <Switch checked={toggle.checked} onChange={toggle.onChange} disabled={off} label={title} />}
        </div>
      )}
      {children && (
        <div className="st-row-body" onClick={stop}>
          {children}
        </div>
      )}
      {wide && (
        <div className="st-row-wide" onClick={stop}>
          {wide}
        </div>
      )}
    </div>
  );
}

/** A small button: plain, the page's one white one, or a danger one. */
function Button({
  kind = "plain",
  children,
  onClick,
  disabled,
}: {
  kind?: "plain" | "primary" | "danger";
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={`st-btn${kind === "primary" ? " is-primary" : kind === "danger" ? " is-danger" : ""}`}
    >
      {children}
    </button>
  );
}

/** A picker's current value, with the up-down chevrons that say it opens a list. */
function Pick({ children }: { children: ReactNode }) {
  return (
    <span className="st-pick">
      <span className="truncate">{children}</span>
      <ChevronsUpDown className="w-4 h-4 shrink-0" />
    </span>
  );
}

/** A few options side by side; the thumb slides to the one picked. Arrow keys move along it. */
function Choice<T extends string>({
  label,
  value,
  options,
  labels,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly T[];
  labels: Record<T, string>;
  onChange: (v: T) => void;
}) {
  return (
    <SegmentedControl
      asRadioGroup
      variant="subtle"
      size="md"
      ariaLabel={label}
      value={value}
      onChange={onChange}
      options={options.map((o) => ({ key: o, label: labels[o] }))}
    />
  );
}

/** Thumb width of the .slider CSS: the fill ends exactly at the thumb's centre (the native input
    insets the thumb by half its width at both ends of the range). */
const SLIDER_THUMB_PX = 13;

/** A slider under a row's text: the stops it rests on ruled under the bar (one every `step`, taller
    every `major`, tallest at `origin`, the one it's on lit), then what its two ends mean. The bar fills
    from `origin` to the thumb: the low end, or the middle of a two-sided slider. */
function Range({
  label,
  valueText,
  min,
  max,
  step,
  value,
  onChange,
  ends,
  disabled,
  origin = min,
  major,
}: {
  label: string;
  valueText: string;
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (v: number) => void;
  ends: [string, string];
  disabled?: boolean;
  origin?: number;
  major: number;
}) {
  // A value's place on the bar: where the native thumb's centre is, half a thumb in from either end.
  const at = (v: number): string => {
    const f = max > min ? Math.min(1, Math.max(0, (v - min) / (max - min))) : 0;
    return `calc((100% - ${SLIDER_THUMB_PX}px) * ${f} + ${SLIDER_THUMB_PX / 2}px)`;
  };
  const lo = Math.min(origin, value);
  const near = (a: number, b: number): boolean => Math.abs(a - b) < step / 2;
  const stops = Array.from({ length: Math.round((max - min) / step) + 1 }, (_, k) => Math.round((min + k * step) * 1000) / 1000);
  const kind = (v: number): string =>
    near(v, origin) ? "is-origin" : Math.abs(v / major - Math.round(v / major)) < 1e-6 ? "is-major" : "";
  return (
    <div className="st-range">
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={label}
        aria-valuetext={valueText}
        onChange={(e) => onChange(Number(e.target.value))}
        className="slider slider-dot"
        style={{ "--from": lo <= min ? "0%" : at(lo), "--fill": at(Math.max(origin, value)) } as CSSProperties}
      />
      <div className="st-range-marks" aria-hidden>
        {stops.map((v) => (
          <i key={v} className={`${kind(v)}${near(v, value) ? " is-on" : ""}`.trim() || undefined} style={{ left: at(v) }} />
        ))}
      </div>
      <div className="st-range-ends" aria-hidden>
        <span>{ends[0]}</span>
        <span>{ends[1]}</span>
      </div>
    </div>
  );
}

/** A slider's reading beside its row's title, always as wide as its widest values (`widest`), so the
    text next to it never re-wraps, and the row never changes height, while the slider moves. */
function Reading({ text, widest }: { text: string; widest: string[] }) {
  return (
    <span className="st-reading">
      {widest.map((w) => (
        <span key={w} aria-hidden className="st-value st-reading-size">
          {w}
        </span>
      ))}
      <span className="st-value">{text}</span>
    </span>
  );
}

/** The list for a picker: one choice per option, the current one checked; picking one commits it. */
function choiceMenu<T extends string>(order: readonly T[], labels: Record<T, string>, current: T, onPick: (q: T) => void): MenuItem[] {
  return order.map((q) => ({
    label: labels[q],
    checked: q === current,
    action: () => onPick(q),
  }));
}

/** Where a picker's list opens: right-aligned under its value. */
function menuAnchor(row: HTMLElement): DOMRect {
  return (row.querySelector<HTMLElement>(".st-pick") ?? row).getBoundingClientRect();
}

/** Opens a picker's list, or closes it when one is already open. Same contract as the playbar "+":
    the row's pointerdown keeps an open menu alive until this click, so the click itself can close it. */
function toggleMenuAt(row: HTMLElement, items: MenuItem[]): void {
  const ui = useUI.getState();
  if (ui.contextMenu) {
    ui.closeContextMenu();
    return;
  }
  const rect = menuAnchor(row);
  ui.openContextMenu(rect.right, rect.bottom + 6, items, { alignRight: true });
}
const keepMenu = (e: React.PointerEvent): void => e.stopPropagation();

/* ============================================================ account */

type SyncState = "idle" | "syncing" | "pending" | "error";

/**
 * Ritmo account: the cloud layer above the YouTube cookie. Guests keep everything local; signed-in
 * users get automatic cloud backup of library, playlists, history and settings. Backups always run on
 * top of the local copy: restoring never deletes anything without writing a local backup first
 * (userData/data/backups).
 */
function AccountPane() {
  const toast = useUI((st) => st.toast);
  const openDialog = useUI((st) => st.openDialog);
  const session = useSession();
  const shareGoogleAvatarInRooms = useSettings((st) => st.shareGoogleAvatarInRooms);
  const [status, setStatus] = useState<{ lastSyncAt: number | null; state: SyncState; lastError: string | null } | null>(null);
  const [busy, setBusy] = useState(false);

  // Keep the sync line honest: poll while mounted (cheap local IPC), and after every mode change.
  useEffect(() => {
    let cancelled = false;
    const poll = (): void => {
      void window.ritmo
        ?.syncStatus()
        .then((st) => {
          if (cancelled) return;
          const s = st as { lastSyncAt: number | null; state?: string; lastError?: string | null } | undefined;
          setStatus({
            lastSyncAt: s?.lastSyncAt ?? null,
            state: (s?.state as SyncState) ?? "idle",
            lastError: s?.lastError ?? null,
          });
        })
        .catch(() => undefined);
    };
    poll();
    const t = setInterval(poll, 5000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [session.mode]);

  const run = async (fn: () => Promise<unknown>, done: string): Promise<void> => {
    setBusy(true);
    try {
      await fn();
      toast(done, "success");
    } catch (err) {
      toast(ipcMessage(err, "Sync failed"), "error");
    } finally {
      setBusy(false);
    }
  };

  const onDrive = session.kind === "drive";
  const signOutWithConfirm = (): void => {
    openDialog({
      title: "Sign out of Ritmo?",
      body: onDrive
        ? "Your library stays in your Google Drive. Sign in with the same Google account any time to get it back."
        : "Your account data is safely backed up to the cloud. You can sign in again any time to restore it.",
      confirmLabel: "Sign out",
      cancelLabel: "Cancel",
      onConfirm: () => void run(async () => { await window.ritmo?.authSignOut(); }, "Signed out"),
    });
  };

  // Google wants a fresh sign-in (it expired or was removed): the same "Continue with Google", once more.
  const signInToGoogleAgain = (): void =>
    void run(async () => {
      await window.ritmo?.authSignInDrive();
      await useSession.getState().refresh();
    }, "Signed in. Syncing again");

  const changeDisplayName = (): void => {
    openDialog({
      title: session.displayName ? "Change display name" : "Add a display name",
      body:
        session.mode === "account"
          ? "What people see in rooms and around Ritmo. Up to 30 characters."
          : "Shown around Ritmo on this PC. Up to 30 characters.",
      initialValue: session.displayName ?? "",
      placeholder: "Display name",
      confirmLabel: "Save",
      onConfirm: (value) => {
        if (normalizeDisplayName(value) === session.displayName) return;
        const problem = displayNameProblem(value);
        if (problem) {
          toast(problem, "error");
          return;
        }
        void run(async () => {
          await window.ritmo?.authSetDisplayName(value);
          await useSession.getState().refresh();
        }, "Display name saved");
      },
    });
  };

  // Guests upgrade by re-running onboarding; their local data stays and merges into the account on
  // the first sync.
  const join = async (): Promise<void> => {
    if (session.mode === "guest") {
      try {
        await window.ritmo?.authClearGuestProfile();
      } catch {
        toast("Couldn't open onboarding. Try again.", "error");
        return;
      }
    }
    void useSession.getState().refresh();
  };
  const { isCompact } = useViewport();
  // On a phone it goes under the words: beside them it left the words a sliver.
  const signIn = (
    <Button kind="primary" onClick={() => void join()}>
      Continue with Google
    </Button>
  );

  const signedIn = session.mode === "account";
  const sync: { text: string; tone: "good" | "busy" | "bad" | "local" } = !session.loaded
    ? { text: "…", tone: "local" }
    : signedIn && session.googleSignInNeeded
      ? { text: "Paused: sign in to Google again", tone: "bad" }
    : signedIn && session.signInNeeded
      ? { text: "Paused: move to Google Drive to sync again", tone: "bad" }
    : signedIn
      ? status?.state === "syncing"
        ? { text: "Syncing…", tone: "busy" }
        : status?.state === "error"
          ? { text: "Sync error, will retry", tone: "bad" }
          : status?.state === "pending"
            ? { text: "Pending changes", tone: "busy" }
            : status?.lastSyncAt
              ? { text: `Synced ${new Date(status.lastSyncAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`, tone: "good" }
              : { text: "Signed in, backing up automatically", tone: "good" }
      : session.mode === "guest"
        ? { text: "Your data is stored only on this device", tone: "local" }
        : { text: "Not signed in", tone: "local" };

  return (
    <>
      <IdentityCard sync={sync} onEditName={changeDisplayName} />
      {signedIn && onDrive ? (
        <Group title="Sync">
          {session.googleSignInNeeded ? (
            <Row
              icon={RefreshCw}
              title="Sign in to Google again"
              note="Google asked for a fresh sign-in, so syncing is paused. Your library is safe on this device"
              control={
                <Button kind="primary" disabled={busy} onClick={signInToGoogleAgain}>
                  Sign in
                </Button>
              }
            />
          ) : (
            <Row
              icon={CloudUpload}
              title="Google Drive sync"
              note="On. Changes reach your other devices within seconds"
              control={
                <Button disabled={busy} onClick={() => void run(async () => { await window.ritmo?.syncNow(); }, "Synced")}>
                  Sync now
                </Button>
              }
            />
          )}
          <Row
            icon={CloudDownload}
            title="Restore from Google Drive"
            note="Replaces this device's copy with the one in your Drive. A local backup is kept first"
            control={
              <Button disabled={busy || session.googleSignInNeeded} onClick={() => void run(async () => { await window.ritmo?.syncRestoreNow(); }, "Restored from Google Drive")}>
                Restore
              </Button>
            }
          />
        </Group>
      ) : signedIn ? (
        <Group title="Backup">
          {session.moveBy && (
            <Row
              icon={FolderLock}
              title="Move to Google Drive"
              note={`Ritmo accounts close on ${dayText(session.moveBy)}. Your library will sync through your own Google Drive`}
              control={
                <Button kind="primary" onClick={openMoveCard}>
                  Move
                </Button>
              }
            />
          )}
          <Row
            icon={CloudUpload}
            title="Cloud backup"
            note={session.signInNeeded ? "Paused. Your library is safe on this device" : "On. Changes upload within seconds"}
            control={
              <Button disabled={busy || session.signInNeeded} onClick={() => void run(async () => { await window.ritmo?.syncBackupNow(); }, "Backup complete")}>
                Back up now
              </Button>
            }
          />
          <Row
            icon={CloudDownload}
            title="Restore from the cloud"
            note="Replaces this device's copy with the cloud's. A local backup is kept first"
            control={
              <Button disabled={busy || session.signInNeeded} onClick={() => void run(async () => { await window.ritmo?.syncRestoreNow(); }, "Restored from cloud")}>
                Restore
              </Button>
            }
          />
        </Group>
      ) : (
        <Group title="Backup">
          <Row
            icon={CloudUpload}
            title="Back up your library"
            note="Sign in with Google and it's kept in your own Google Drive, in sync on every device"
            control={isCompact ? undefined : signIn}
          >
            {isCompact && signIn}
          </Row>
        </Group>
      )}
      <ConnectedServices />
      {signedIn && (
        <Group title="Rooms">
          <Row
            icon={Users}
            title="Show Google photo in Rooms"
            note="Share your Google profile picture thumbnail with other listeners, or stay with initials"
            toggle={{
              checked: shareGoogleAvatarInRooms,
              onChange: (v) => void setRoomAvatarPrivacy(v),
            }}
          />
        </Group>
      )}
      {signedIn && (
        <Group title="Session">
          <Row
            icon={LogOut}
            title="Sign out"
            note="Your library stays backed up, ready for when you sign in again"
            control={
              <Button kind="danger" disabled={busy} onClick={signOutWithConfirm}>
                Sign out
              </Button>
            }
          />
        </Group>
      )}
    </>
  );
}

/**
 * Who you are, at the top of Settings: the avatar from the top bar's profile button, your name and
 * how your backup stands, over a slow wall of your own covers (the collection pages' wall, small).
 */
function IdentityCard({
  sync,
  onEditName,
}: {
  sync: { text: string; tone: "good" | "busy" | "bad" | "local" };
  onEditName: () => void;
}) {
  const session = useSession();
  const liked = useLibrary((s) => s.liked);
  const history = useLibrary((s) => s.history);
  const covers = useMemo(() => wallCovers([...liked, ...history].map((t) => upgradeArtwork(t.thumb)), 36), [liked, history]);
  const signedIn = session.mode === "account";
  const shown = shownName(session);
  const name = shown ?? (signedIn ? "Account" : session.mode === "guest" ? "Guest" : "No account");
  const { color, letter } = avatarFor(session.mode, avatarSeed(session), shown);
  const photo = useSettings((s) => s.profilePhoto);
  // Your own picture: the system picker, then its middle square, small (it syncs with your settings).
  const choosePhoto = async (): Promise<void> => {
    try {
      const picked = await pickSquareImage(256, { title: "Frame your photo", confirmLabel: "Use photo", round: true });
      if (!picked) return;
      useSettings.getState().setProfilePhoto(picked);
      useUI.getState().toast("Photo changed", "success");
    } catch (err) {
      useUI.getState().toast(err instanceof Error ? err.message : "Ritmo couldn't use that image.", "error");
    }
  };
  return (
    <section data-setting-group className="st-group">
      <div data-setting-row className="st-id">
        {covers.length > 0 && (
          <div aria-hidden className="st-id-wall">
            {[0, 1, 2].map((r) => {
              const row = covers.slice(r * 12, r * 12 + 12);
              return (
                <div
                  key={r}
                  className="st-id-wall-row"
                  style={{ animationDuration: `${110 + r * 30}s`, animationDirection: r % 2 ? "reverse" : "normal" }}
                >
                  {[...row, ...row].map((src, i) => (
                    <span key={i} className="st-id-tile" style={{ backgroundImage: `url(${JSON.stringify(src)})` }}>
                      <SoftShadow shadows={ID_TILE_SHADOW} radius={8} />
                    </span>
                  ))}
                </div>
              );
            })}
          </div>
        )}
        {/* The avatar clips its photo, so its shadow sits on a shell around it. */}
        <span className="st-id-avatar-shell">
        <button
          type="button"
          className={`st-id-avatar${photo ? " has-photo" : ""}`}
          style={photo ? undefined : { backgroundColor: color }}
          onClick={() => void choosePhoto()}
          title={photo ? "Change photo" : "Add a photo"}
          aria-label={photo ? "Change photo" : "Add a photo"}
        >
          {photo ? <img src={photo} alt="" draggable={false} /> : letter}
          <span aria-hidden className="st-id-avatar-edit">
            <Camera />
          </span>
        </button>
        <SoftShadow shadows={AVATAR_SHADOW} radius="circle" />
        </span>
        <div className="st-id-text">
          <div className="st-id-name">
            <span className="truncate">{name}</span>
            {/* A guest with a name of their own says they're a guest; one without is already called "Guest". */}
            {session.mode === "guest" && shown && <span className="st-badge">Guest</span>}
          </div>
          {/* Who signs in shows here only (the Google address, or an old account's username): everywhere else it's the display name. */}
          {signedIn && (
            <div className="st-id-user">{session.kind === "drive" ? (session.email ?? "") : `@${session.username ?? ""}`}</div>
          )}
          <div className={`st-id-sync is-${sync.tone}`}>{sync.text}</div>
        </div>
        <div className="st-id-actions">
          {session.mode && <Button onClick={onEditName}>{session.displayName ? "Edit name" : "Add name"}</Button>}
          {photo ? (
            <Button onClick={() => useSettings.getState().setProfilePhoto("")}>Remove photo</Button>
          ) : (
            <Button onClick={() => void choosePhoto()}>Add photo</Button>
          )}
        </div>
      </div>
    </section>
  );
}

const MATCH_LANGUAGE_LABEL: Record<MatchLanguage | "", string> = {
  "": "Any",
  telugu: "Telugu",
  tamil: "Tamil",
  hindi: "Hindi",
  kannada: "Kannada",
  malayalam: "Malayalam",
  english: "English",
};

/**
 * Connect Spotify: the listener's own Spotify playlists and Liked Songs in the sidebar, matched to
 * YouTube Music. The session stays in main (backend/services/spotify.ts), sealed, never uploaded. The language
 * row applies to every import too.
 */
function ConnectedServices() {
  const status = useSpotify((s) => s.status);
  const connecting = useSpotify((s) => s.connecting);
  const language = useSettings((s) => s.matchLanguage);
  const connect = (): void => void connectSpotify();
  return (
    <Group
      title="Connected services"
      note="Connecting signs in to Spotify in a window of its own. Ritmo keeps that session on this computer for this Ritmo account, encrypted, and never uploads it. It reads your playlists the way Spotify's web player does, which isn't an official Spotify feature: it may stop working, and it isn't allowed by Spotify's terms. Songs are found on YouTube Music to play."
    >
      <Row
        icon={SpotifyIcon}
        title="Spotify"
        note={
          status.connected
            ? status.problem ?? (status.name ? `Connected as ${status.name}` : "Connected")
            : connecting
              ? "Finish signing in in the Spotify window"
              : "Your playlists and Liked Songs, in your library"
        }
        control={
          status.connected ? (
            <>
              {status.problem && <Button onClick={connect}>Reconnect</Button>}
              <Button onClick={askToDisconnectSpotify}>Disconnect</Button>
            </>
          ) : (
            <Button kind="primary" onClick={connect} disabled={connecting}>
              {connecting ? "Connecting…" : "Connect"}
            </Button>
          )
        }
      />
      <Row
        icon={Languages}
        title="Song versions"
        note="When a song has versions in several languages, imports and Spotify playlists pick this one"
        control={<Pick>{MATCH_LANGUAGE_LABEL[language]}</Pick>}
        onPointerDown={keepMenu}
        onClick={(row) =>
          toggleMenuAt(
            row,
            choiceMenu(["", ...MATCH_LANGUAGES] as (MatchLanguage | "")[], MATCH_LANGUAGE_LABEL, language, (l) =>
              useSettings.getState().setMatchLanguage(l)
            )
          )
        }
      />
    </Group>
  );
}

/* ============================================================ playback */

function PlaybackPane() {
  const s = useSettings();
  // At 0 the crossfade is also the Automix blend length, so it stays visible: Automix picks 6s then.
  const fade = s.crossfadeSeconds === 0 ? (s.smartFade ? "Auto" : "Off") : `${s.crossfadeSeconds}s`;
  const speed = `${s.playbackSpeed.toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1")}x`;
  return (
    <>
      <Group title="Transitions">
        <Row icon={Activity} title="Crossfade" note="Blend the end of one track into the next" control={<Reading text={fade} widest={["Auto", "12s"]} />}>
          <Range
            label="Crossfade"
            valueText={fade}
            min={0}
            max={12}
            step={1}
            value={s.crossfadeSeconds}
            onChange={s.setCrossfadeSeconds}
            ends={[s.smartFade ? "Auto" : "Off", "12s"]}
            major={3}
          />
        </Row>
        <Row
          icon={Sparkles}
          title="Automix"
          note={s.smartFade ? "Blends where the music really ends and lines up beats when tempos match" : "Off: blends use the crossfade length above"}
          toggle={{ checked: s.smartFade, onChange: s.setSmartFade }}
        />
        <Row
          icon={VolumeX}
          title="Skip silence"
          note="Skip the silence at the start and end of songs"
          toggle={{ checked: s.skipSilence, onChange: s.setSkipSilence }}
        />
      </Group>
      <Group title="Suggestions">
        <Row
          icon={InfinityIcon}
          title="Autoplay"
          note="When your songs run out, keep playing music like them"
          toggle={{ checked: s.autoplay, onChange: s.setAutoplay }}
        />
        <Row
          icon={Repeat2}
          title="Don't repeat suggestions"
          note="Keep recently played tracks out of the home feed"
          toggle={{ checked: s.dontRepeatSuggestions, onChange: s.setDontRepeatSuggestions }}
        />
      </Group>
      <Group title="Speed">
        <Row icon={Gauge} title="Playback speed" note="Pitch-preserving tempo for everything you play" control={<Reading text={speed} widest={["1.75x"]} />}>
          <Range
            label="Playback speed"
            valueText={speed}
            min={0.5}
            max={2}
            step={0.05}
            value={s.playbackSpeed}
            onChange={s.setPlaybackSpeed}
            ends={["0.5x", "2x"]}
            origin={1}
            major={0.25}
          />
        </Row>
      </Group>
      {/* Windows only: macOS always keeps Ritmo running (and playing) with the window closed, and the Dock brings it back. */}
      {isWindows && (
        <Group title="Background">
          <Row
            icon={PanelBottom}
            title="Close to tray"
            note="Closing the window pauses the music; quit from the tray icon"
            toggle={{ checked: s.closeToTray, onChange: s.setCloseToTray }}
          />
        </Group>
      )}
    </>
  );
}

/* ============================================================ sound */

function SoundPane() {
  const s = useSettings();
  return (
    <>
      <Group title="Streaming">
        <Row icon={Wifi} title="Streaming quality" note="The highest quality Ritmo streams">
          <Choice
            label="Streaming quality"
            value={s.streamingQuality}
            options={["low", "medium", "high", "lossless"] as const}
            labels={STREAM_QUALITY_LABEL}
            onChange={s.setStreamingQuality}
          />
        </Row>
      </Group>
      <Group title="Loudness">
        <Row icon={Volume2} title="Volume leveling" note="Bring every song to a similar loudness">
          <Choice
            label="Volume leveling"
            value={s.loudnessLevel}
            options={["off", "quiet", "normal", "loud"] as const}
            labels={LOUDNESS_LABEL}
            onChange={s.setLoudnessLevel}
          />
        </Row>
      </Group>
      <OutputDevice />
      <Group title="Equalizer">
        <Equalizer />
      </Group>
    </>
  );
}

/**
 * Output device: routes playback to a specific speaker or headset via setSinkId. Chromium hides device
 * labels until the page has held capture permission once, so the first menu open asks for it on
 * explicit intent; failure degrades to generic "Speaker N" names.
 */
function OutputDevice() {
  if (capabilities.usesNativeRoutePicker) {
    return (
      <Group title="Output" note={isAndroid ? "Audio plays on the speaker, headset or cast device chosen in Android." : "On iPhone and iPad, audio routes to AirPlay, HomePod, Bluetooth headsets, or speakers through the system picker."}>
        <Row
          icon={Speaker}
          title="Audio output"
          note={isAndroid ? "Choose it from the media controls in the notification shade" : "AirPlay & Bluetooth via iOS Control Center and the native route picker"}
          badge={isAndroid ? "Android" : "iOS"}
        />
      </Group>
    );
  }
  return <OutputDeviceInner />;
}

function OutputDeviceInner() {
  // WebKitGTK (Linux) does not implement HTMLMediaElement.prototype.setSinkId;
  // hide the output picker there so it never prompts for mic permission to show a no-op menu.
  const sinkSupported =
    typeof HTMLMediaElement === "undefined" || typeof HTMLMediaElement.prototype.setSinkId === "function";
  const sinkId = useSettings((st) => st.audioSinkId);
  const [devices, setDevices] = useState<OutputDeviceChoice[] | null>(null);
  useEffect(() => {
    if (!sinkSupported) return;
    let alive = true;
    const refresh = (): void => {
      void listOutputDevices().then((list) => {
        if (alive) setDevices(list);
      });
    };
    refresh();
    // Plugging or unplugging a device must update the row and the menu live.
    const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    md?.addEventListener?.("devicechange", refresh);
    return () => {
      alive = false;
      md?.removeEventListener?.("devicechange", refresh);
    };
  }, [sinkSupported]);
  if (!sinkSupported) return null;
  const current = devices?.find((d) => d.deviceId === sinkId);
  // Where sound is going right now: the pinned device, or, when following the system default,
  // whichever physical endpoint the OS currently routes "default" to. Resolving this is what makes
  // the row move when Windows hands the default to a newly connected headset.
  const active = devices?.find((d) => d.deviceId !== "" && d.activeDefault);
  const value = sinkId ? (current?.label ?? "System default") : active ? active.label : "System default";
  const itemsFor = (list: OutputDeviceChoice[]): MenuItem[] =>
    list.map((d) => ({
      // The default names the device it's following on a line of its own, so neither is cut short.
      label: d.deviceId === "" ? "System default" : d.label,
      note: d.deviceId === "" && active ? active.label : undefined,
      checked: d.deviceId === sinkId,
      action: () => useSettings.getState().setAudioSinkId(d.deviceId),
    }));
  return (
    <Group title="Output" note="If the device disappears (a headset unplugged, Bluetooth dropped), playback pauses and goes back to the system default.">
      <Row
        icon={Speaker}
        title="Output device"
        note={sinkId ? "Pinned to this device" : "Following the system default"}
        control={<Pick>{devices ? value : "System default"}</Pick>}
        onPointerDown={keepMenu}
        onClick={(row) => {
          // Same toggle contract as the other pickers: a click on the row closes the open menu;
          // otherwise the list resolves (async) and the menu opens anchored to the row. The anchor is
          // measured now: the row may re-render before the list arrives.
          const rect = menuAnchor(row);
          const ui = useUI.getState();
          if (ui.contextMenu) {
            ui.closeContextMenu();
            return;
          }
          void listOutputDevices().then((list) => {
            setDevices(list);
            ui.openContextMenu(rect.right, rect.bottom + 6, itemsFor(list), { alignRight: true });
          });
        }}
      />
    </Group>
  );
}

const EQ_PRESETS: Record<string, number[]> = {
  Flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  Bass: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  Treble: [0, 0, 0, 0, 0, 1, 2, 4, 5, 6],
  Vocal: [-2, -2, -1, 0, 2, 4, 4, 2, 0, -1],
  Loudness: [5, 4, 2, 0, -1, -1, 0, 2, 4, 5],
};

const bandLabel = (hz: number): string => (hz >= 1000 ? `${hz / 1000}k` : String(hz));
const dB = (g: number): string => `${g > 0 ? "+" : ""}${g} dB`;

/** A band's gain as it reads over the band: +3, 0, −2 (a real minus). */
const gainText = (g: number): string => (g > 0 ? `+${g}` : g < 0 ? `−${-g}` : "0");

/** The bands' sliders and the thumb they travel with, px (index.css .st-eq-band input), and the
    board's rules, dB. */
const EQ_H = 160;
const EQ_THUMB = 16;
const EQ_RULES = [12, 6, 0, -6, -12];

/**
 * 10-band graphic EQ, a line per band: each a real vertical slider (±12 dB, double-click for 0) with
 * its gain over it and its frequency under it, on a board ruled every 6 dB, so the keyboard and screen
 * readers get real sliders. Presets above it (built in, and your own: right-click to rename, update or
 * delete), "Prevent clipping" under it. Off, it stays on view, dimmed. Nothing in it changes size while
 * a band moves, so a drag never shifts it under the pointer: Save as preset is always there (off while
 * the curve is a preset), and the note doesn't name the preset.
 */
function Equalizer() {
  const enabled = useSettings((st) => st.eqEnabled);
  const gains = useSettings((st) => st.eqGains);
  const saved = useSettings((st) => st.eqPresets);
  const autoHeadroom = useSettings((st) => st.eqAutoHeadroom);
  const { setEqEnabled, setEqGains, saveEqPreset, renameEqPreset, deleteEqPreset, setEqAutoHeadroom } = useSettings.getState();
  const eqRef = useRef<HTMLDivElement>(null);
  const same = (curve: number[]): boolean => curve.every((g, i) => g === gains[i]);
  const builtIn = Object.keys(EQ_PRESETS).find((k) => same(EQ_PRESETS[k]));
  const mine = saved.find((p) => same(p.gains))?.name;
  const preset = builtIn ?? mine;
  const zero = eqY(0, EQ_H, EQ_THUMB);
  const setBand = (i: number, g: number): void => setEqGains(gains.map((v, j) => (j === i ? g : v)));

  // While a band is dragged, its knob and fill follow the pointer without easing; a preset eases.
  const hold = (): void => {
    const eq = eqRef.current;
    if (!eq) return;
    eq.classList.add("is-dragging");
    const done = (): void => {
      eq.classList.remove("is-dragging");
      window.removeEventListener("pointerup", done);
      window.removeEventListener("pointercancel", done);
    };
    window.addEventListener("pointerup", done);
    window.addEventListener("pointercancel", done);
  };

  const askName = (title: string, initialValue: string, confirmLabel: string, done: (name: string) => void, except = ""): void =>
    useUI.getState().openDialog({
      title,
      initialValue,
      placeholder: "Preset name",
      confirmLabel,
      onConfirm: (value) => {
        const name = value.trim().slice(0, 40);
        if (!name) return;
        if (EQ_PRESETS[name]) {
          useUI.getState().toast(`"${name}" is a built-in preset. Pick another name`, "error");
          return;
        }
        if (name !== except && saved.some((p) => p.name === name)) {
          useUI.getState().toast(`You already have a preset called "${name}"`, "error");
          return;
        }
        done(name);
      },
    });

  return (
    <Row
      icon={SlidersVertical}
      title="Equalizer"
      note="Shape the sound with 10 bands"
      toggle={{ checked: enabled, onChange: setEqEnabled }}
      wide={
        <div ref={eqRef} className={`st-eq${enabled ? "" : " is-off"}`}>
          <div className="st-eq-presets">
            {Object.keys(EQ_PRESETS).map((name) => (
              <button
                key={name}
                type="button"
                disabled={!enabled}
                aria-pressed={name === preset}
                onClick={() => setEqGains(EQ_PRESETS[name])}
                className="st-chip"
              >
                {name}
              </button>
            ))}
            {saved.map((p) => (
              <button
                key={`mine-${p.name}`}
                type="button"
                disabled={!enabled}
                aria-pressed={p.name === preset}
                onClick={() => setEqGains(p.gains)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  useUI.getState().openContextMenu(e.clientX, e.clientY, [
                    { label: "Rename", action: () => askName("Rename preset", p.name, "Rename", (to) => renameEqPreset(p.name, to), p.name) },
                    { label: "Update to current curve", disabled: same(p.gains), action: () => saveEqPreset(p.name, gains) },
                    { label: "Delete", danger: true, separatorBefore: true, action: () => deleteEqPreset(p.name) },
                  ]);
                }}
                title="Right-click to rename, update or delete"
                className="st-chip"
              >
                {p.name}
              </button>
            ))}
            <button
              type="button"
              disabled={!enabled || preset !== undefined}
              onClick={() => askName("Save preset", "My preset", "Save", (name) => saveEqPreset(name, gains))}
              className="st-chip is-new"
            >
              Save as preset
            </button>
          </div>
          <div className="st-eq-board" onPointerDown={hold}>
            <div className="st-eq-bands">
              <div aria-hidden className="st-eq-rules" style={{ height: EQ_H }}>
                {EQ_RULES.map((g) => (
                  <span key={g} className={g === 0 ? "is-zero" : undefined} style={{ top: eqY(g, EQ_H, EQ_THUMB) }}>
                    <b>{gainText(g)}</b>
                  </span>
                ))}
              </div>
              {EQ_BANDS.map((hz, i) => {
                const g = gains[i] ?? 0;
                const y = eqY(g, EQ_H, EQ_THUMB);
                const place = { height: EQ_H, "--y": `${y}px`, "--top": `${Math.min(y, zero)}px`, "--len": `${Math.abs(y - zero)}px` };
                return (
                  <label key={hz} className={`st-eq-band${g ? " is-set" : ""}`} onDoubleClick={() => enabled && setBand(i, 0)}>
                    <span aria-hidden className="st-eq-gain">
                      {gainText(g)}
                    </span>
                    <span className="st-eq-rail" style={place as CSSProperties}>
                      <input
                        type="range"
                        min={-EQ_RANGE}
                        max={EQ_RANGE}
                        step={1}
                        value={g}
                        disabled={!enabled}
                        aria-label={`${bandLabel(hz)} Hz`}
                        aria-valuetext={dB(g)}
                        // In px, not 100%: a vertical slider's percentage height resolves against the
                        // window, which would stretch its travel far past the rail and the knob.
                        style={{ height: EQ_H }}
                        onChange={(e) => setBand(i, Number(e.target.value))}
                      />
                      <span aria-hidden className="st-eq-fill" />
                      <span aria-hidden className="st-eq-knob" />
                    </span>
                    <span aria-hidden className="st-eq-hz">
                      {bandLabel(hz)}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
          <div className="st-eq-clip">
            <span className="st-eq-clip-text">
              <span className="st-eq-clip-title">Prevent clipping</span>
              <span className="st-eq-clip-note">Lowers the level only when your boosts would distort at the current volume</span>
            </span>
            <Switch checked={autoHeadroom} onChange={setEqAutoHeadroom} disabled={!enabled} label="Prevent clipping" />
          </div>
        </div>
      }
    />
  );
}

/* ============================================================ lyrics */

/** The options under Synced lyrics stay on view while it's off, dimmed: the page keeps its shape and
    the search still finds them. */
function LyricsPane() {
  const s = useSettings();
  const off = !s.syncedLyrics;
  const shift = describeLyricsShift(s.lyricsOffset);
  return (
    <Group note={off ? "Blur, romanized lyrics and timing work while synced lyrics are on." : undefined}>
      <Row icon={ListMusic} title="Synced lyrics" note="Highlight the current line and auto-scroll" toggle={{ checked: s.syncedLyrics, onChange: s.setSyncedLyrics }} />
      <Row
        icon={Droplets}
        title="Blur unfocused lyrics"
        note="Keep the spotlight on the current line"
        toggle={{ checked: s.blurUnfocusedLyrics, onChange: s.setBlurUnfocusedLyrics, disabled: off }}
      />
      <Row
        icon={Languages}
        title="Romanized lyrics"
        note="Show a Latin-letters reading under lyrics in other scripts, like Hindi, Telugu or Korean"
        toggle={{ checked: s.romanizeLyrics, onChange: s.setRomanizeLyrics, disabled: off }}
      />
      <Row
        icon={Timer}
        title="Lyrics timing"
        note="On this device, for headphones that lag. [ and ] adjust one song while lyrics are open"
        control={<Reading text={shift} widest={["2.75 s earlier"]} />}
        disabled={off}
      >
        <Range
          label="Lyrics timing"
          valueText={shift}
          min={-3}
          max={3}
          step={LYRICS_NUDGE_STEP}
          value={s.lyricsOffset}
          onChange={s.setLyricsOffset}
          ends={["3 s earlier", "3 s later"]}
          disabled={off}
          origin={0}
          major={1}
        />
      </Row>
    </Group>
  );
}

/* ============================================================ display */

function DisplayPane() {
  const s = useSettings();
  const resetWidths = usePanelLayout((st) => st.resetWidths);
  const [hydrated, setHydrated] = useState(usePanelLayout.persist.hasHydrated());

  useEffect(() => {
    const off = usePanelLayout.persist.onFinishHydration(() => setHydrated(true));
    setHydrated(usePanelLayout.persist.hasHydrated());
    return off;
  }, []);

  return (
    <>
      <Group title="Layout">
        <Row
          icon={Columns3}
          title="Panel widths"
          note="Drag the edges beside Your Library and Now Playing to resize them, or drag Your Library all the way in to fold it to its covers. Sizes stay on this device; double-click an edge to reset it."
          control={<Button disabled={!hydrated} onClick={() => { resetWidths(); useUI.getState().toast("Panel widths reset"); }}>Reset widths</Button>}
        />
      </Group>
      <Group title="Motion and glass">
        <Row
          icon={AppWindow}
          title="Reduce animation"
          note="Cut crossfades and motion through the app"
          toggle={{ checked: s.reduceAnimation, onChange: s.setReduceAnimation }}
        />
        <Row
          icon={Droplets}
          title="Reduce dynamic blur"
          note="Fill glass surfaces solid instead of blurring"
          toggle={{ checked: s.reduceDynamicBlur, onChange: s.setReduceDynamicBlur }}
        />
        <Row
          icon={Sparkles}
          title="Liquid glass"
          note={s.reduceDynamicBlur ? "Off while dynamic blur is reduced" : "Refractive glass on the floating chrome"}
          toggle={{ checked: s.liquidGlass, onChange: s.setLiquidGlass, disabled: s.reduceDynamicBlur }}
        />
      </Group>
      <Group title="Now playing">
        <Row
          icon={Maximize2}
          title="Full-screen cover art"
          note="Let the artwork bleed behind the status area"
          toggle={{ checked: s.fullBleedArtwork, onChange: s.setFullBleedArtwork }}
        />
        <Row
          icon={Clapperboard}
          title="Animated cover art"
          note="Play canvas clips in place of the still cover"
          toggle={{ checked: s.animatedCanvas, onChange: s.setAnimatedCanvas }}
        />
        <Row
          icon={Image}
          title="Legacy mesh gradient"
          note="Use the older drifting-blob player backdrop"
          toggle={{ checked: s.legacyMeshGradient, onChange: s.setLegacyMeshGradient }}
        />
      </Group>
      <Group title="Player bar">
        <Row
          icon={SlidersHorizontal}
          title="Hide volume bar"
          note="Keep the player bar free of the volume slider"
          toggle={{ checked: s.hideVolumeBar, onChange: s.setHideVolumeBar }}
        />
      </Group>
    </>
  );
}

/* ============================================================ library */

function LibraryPane() {
  const s = useSettings();
  const toast = useUI((st) => st.toast);
  const [folderSummary, setFolderSummary] = useState<string | null>(null);

  // Counted as Local Music shows them: a picked parent that only contains its subfolders isn't one.
  const summarize = (lib: { folders?: LocalFolderEntry[]; tracks?: LocalTrack[] } | null | undefined): void => {
    const n = folderCollections(lib?.folders ?? [], lib?.tracks ?? []).length;
    setFolderSummary(n === 0 ? "No folders imported yet" : `${n} folder${n === 1 ? "" : "s"} imported`);
  };
  const refreshFolderSummary = async (): Promise<void> => summarize(await window.ritmo?.localLibrary());

  useEffect(() => {
    void refreshFolderSummary();
  }, []);

  const browse = async (): Promise<void> => {
    if (!window.ritmo) return;
    try {
      const dir = await window.ritmo.pickFolder();
      if (dir) {
        s.setDownloadDir(dir);
        toast("Download folder updated", "success");
      }
    } catch {
      toast("Couldn't open the folder picker", "error");
    }
  };

  const chooseMusicFolder = async (): Promise<void> => {
    if (!window.ritmo) return;
    try {
      const dir = await window.ritmo.pickFolder();
      if (!dir) return;
      toast("Importing folder…", "info");
      const res = await window.ritmo.addLibraryFolders([dir]);
      if (res.added.length === 0) {
        summarize(res.lib);
        toast("That folder is already in your library", "info");
        return;
      }
      s.setLocalMusicFolder(dir);
      summarize(await window.ritmo.scanLibrary(s.filterNonMusicAudio));
      toast("Local library scanned", "success");
    } catch {
      toast("Couldn't import that folder", "error");
    }
  };

  const rescanMusic = async (): Promise<void> => {
    if (!window.ritmo) return;
    const lib = await window.ritmo.localLibrary();
    if (!lib?.folders?.length) {
      toast("Import a local folder first", "info");
      return;
    }
    toast("Rescanning local library…", "info");
    try {
      await window.ritmo.scanLibrary(s.filterNonMusicAudio);
      toast("Local library updated", "success");
    } catch {
      toast("Rescan failed", "error");
    }
  };

  // The sidebar's shortcuts, each on or off; Liked Songs always stays.
  const shortcut = (key: string) => ({
    checked: !s.hiddenShortcuts.includes(key),
    onChange: (on: boolean) => s.setShortcutHidden(key, !on),
  });

  return (
    <>
      <Group title="Sidebar">
        <Row icon={Orbit} title="My Space" note="Playlists from Spotify and Apple Music, and your Spotify account" toggle={shortcut("spotify")} />
        <Row icon={BarChart3} title="Replay" note="Your listening stats; also under Your data" toggle={shortcut("replay")} />
        <Row icon={Download} title="Downloads" note="Songs saved for listening offline" toggle={shortcut("downloads")} />
        <Row icon={HardDrive} title="Local Music" note="Music from folders on this computer" toggle={shortcut("local")} />
      </Group>
      <Group title="Local music">
        <Row
          icon={FolderOpen}
          title="Local music folders"
          note={folderSummary ?? "Your imported collections"}
          control={<ChevronRight className="st-go" />}
          onClick={() => useUI.getState().navigate({ name: "local" })}
        />
        <Row
          icon={FolderPlus}
          title="Add a folder"
          note="Import music folders. A parent folder brings its music subfolders along"
          control={<ChevronRight className="st-go" />}
          onClick={() => void chooseMusicFolder()}
        />
        <Row
          icon={RefreshCw}
          title="Rescan library"
          note="Re-read tags and artwork from every imported folder"
          control={<ChevronRight className="st-go" />}
          onClick={() => void rescanMusic()}
        />
        <Row
          icon={Filter}
          title="Filter non-music audio"
          note="Hide clips, recordings and voice notes (applies on rescan)"
          toggle={{
            checked: s.filterNonMusicAudio,
            onChange: (v) => {
              s.setFilterNonMusicAudio(v);
              void rescanMusic();
            },
          }}
        />
      </Group>
      <Group title="Downloads">
        <Row
          icon={FolderDown}
          title="Download folder"
          note={s.downloadDir ?? (isAndroid ? "Default: inside Ritmo, erased if you uninstall it. Choose Music or Download to keep the files" : "Default: your system Downloads folder / Ritmo")}
          control={<ChevronRight className="st-go" />}
          onClick={() => void browse()}
        />
        <Row icon={Download} title="Download quality" note="What a saved track costs on disk">
          <Choice
            label="Download quality"
            value={s.downloadQuality}
            options={["standard", "high", "lossless"] as const}
            labels={DOWNLOAD_QUALITY_LABEL}
            onChange={s.setDownloadQuality}
          />
        </Row>
        <Row
          icon={FileMusic}
          title="Export compatible downloads"
          note="Also save them into your Music library (Music/Ritmo), so other players can use the files. Otherwise downloads stay in the folder above"
          badge={s.exportDownloads ? "Music/Ritmo" : undefined}
          toggle={{ checked: s.exportDownloads, onChange: s.setExportDownloads }}
        />
      </Group>
    </>
  );
}

/* ============================================================ your data */

function DataPane() {
  const toast = useUI((st) => st.toast);
  const openDialog = useUI((st) => st.openDialog);
  const session = useSession();
  const [guestDeleteOpen, setGuestDeleteOpen] = useState(false);

  const exportData = async (): Promise<void> => {
    if (!window.ritmo) return;
    try {
      const res = await window.ritmo.backupExport();
      if (res?.path) toast("Backup saved", "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Export failed", "error");
    }
  };

  const importData = async (): Promise<void> => {
    if (!window.ritmo) return;
    try {
      const res = await window.ritmo.backupImport();
      if (res?.restored) {
        toast(`Backup restored${typeof res.months === "number" && res.months > 0 ? ` (${res.months} months of history)` : ""}. Reloading…`, "success");
        window.setTimeout(() => window.location.reload(), 900);
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : "Import failed", "error");
    }
  };

  const resetAppData = async (): Promise<void> => {
    if (!window.ritmo) return;
    try {
      // Main-process wipe: every store, history buckets and derived caches. Downloaded audio files are
      // the user's files and stay on disk.
      await window.ritmo.resetData();
      window.location.reload();
    } catch {
      toast("Couldn't reset app data", "error");
    }
  };

  const reset = (): void => {
    // Guests have no cloud backup: deletion is unrecoverable, so route through the dedicated
    // protection modal instead.
    if (session.mode === "guest") {
      setGuestDeleteOpen(true);
      return;
    }
    openDialog({
      title: "Reset local data?",
      body: "Your local Ritmo data will be removed from this device. Your account and cloud backup won't be deleted. Sign in again and everything restores. Downloaded audio files are not touched.",
      confirmLabel: "Reset local data",
      danger: true,
      onConfirm: () => void resetAppData(),
    });
  };

  const toOnboarding = async (): Promise<void> => {
    setGuestDeleteOpen(false);
    try {
      await window.ritmo?.authClearGuestProfile();
    } catch {
      useUI.getState().toast("Couldn't open onboarding. Try again.", "error");
      return;
    }
    setOnboardingIntent("choose");
    void useSession.getState().refresh();
  };

  return (
    <>
      <Group title="Listening">
        <Row
          icon={BarChart3}
          title="Replay"
          note="Your listening wrapped over time"
          control={<ChevronRight className="st-go" />}
          onClick={() => useUI.getState().navigate({ name: "replay" })}
        />
      </Group>
      <Group title="Backups">
        <Row
          icon={FileUp}
          title="Export data"
          note="Write a backup of your library and history"
          control={<ChevronRight className="st-go" />}
          onClick={() => void exportData()}
        />
        <Row
          icon={FileDown}
          title="Import data"
          note="Restore a backup, replacing what's here"
          control={<ChevronRight className="st-go" />}
          onClick={() =>
            openDialog({
              title: "Import a backup?",
              body: "Your current library, playlists and history will be replaced by the backup's.",
              confirmLabel: "Choose file",
              danger: true,
              onConfirm: () => void importData(),
            })
          }
        />
      </Group>
      <Group title="Start over">
        <Row
          danger
          icon={Trash2}
          title="Reset app data"
          note="Erase library, playlists, history and settings on this device"
          control={
            <Button kind="danger" onClick={reset}>
              Reset
            </Button>
          }
        />
      </Group>
      {guestDeleteOpen && (
        <GuestDeleteModal
          onClose={() => setGuestDeleteOpen(false)}
          onBackUp={() => void toOnboarding()}
          onDeleteAnyway={() => {
            setGuestDeleteOpen(false);
            void resetAppData();
          }}
        />
      )}
    </>
  );
}

/* ============================================================ about */

/** Where updates stand (src-tauri/src/updater.rs), and the one thing to do about it. */
function UpdatesGroup() {
  const u = useUpdates();
  if (!u) return null;
  const { status, current, version, percent } = u;
  // Where a newer version is downloaded by hand when in-app install is unavailable.
  const page = u.page ?? "https://github.com/TaxPhobiaDevs/Ritmo/releases/latest";
  const check = <Button onClick={() => void window.ritmo?.checkForUpdates()}>Check for updates</Button>;
  const view: { title: string; note: string; control?: ReactNode } =
    status === "checking"
      ? { title: "Checking for updates…", note: `You have version ${current}`, control: <Button disabled onClick={() => undefined}>Check for updates</Button> }
      : status === "current"
        ? { title: "Ritmo is up to date", note: `Version ${current} is the newest`, control: check }
        : status === "available"
          ? {
              title: `Version ${version} is available`,
              note: u.installs ? `You have version ${current}. It installs right here.` : `You have version ${current}. Get it from ${new URL(page).host}.`,
              control: <Button kind="primary" onClick={() => void window.ritmo?.installUpdate()}>{u.installs ? "Update" : "Download"}</Button>,
            }
          : status === "downloading"
            ? { title: `Downloading version ${version}…`, note: `${percent ?? 0}%` }
            : status === "ready"
              ? {
                  title: `Version ${version} is ready`,
                  note: "Restart Ritmo to finish updating",
                  control: <Button kind="primary" onClick={() => void window.ritmo?.restartToUpdate()}>Restart to update</Button>,
                }
              : status === "error"
                ? {
                    title: version ? "Couldn't update" : "Couldn't check for updates",
                    note: u.error ?? "Try again in a moment",
                    control: version
                      ? <Button onClick={() => window.open(page, "_blank", "noopener")}>Download</Button>
                      : check,
                  }
                : { title: "Updates", note: `You have version ${current}`, control: check };
  return (
    <Group title="Updates">
      <Row icon={RefreshCw} title={view.title} note={view.note} control={view.control} />
    </Group>
  );
}

function IosDiagnosticsGroup() {
  const [entries, setEntries] = useState(() => [...getDiagnosticEntries()]);
  const [testing, setTesting] = useState(false);
  const [results, setResults] = useState<SelfTestResult[] | null>(null);
  const [copied, setCopied] = useState(false);
  const cfg = useMemo(() => getDiagnosticsConfigStatus(), []);

  useEffect(() => subscribeDiagnostics(() => setEntries([...getDiagnosticEntries()])), []);

  const runTest = async (): Promise<void> => {
    if (testing) return;
    setTesting(true);
    try {
      setResults(await runIosNetworkSelfTest());
    } finally {
      setTesting(false);
    }
  };

  const copyReport = async (): Promise<void> => {
    const text = formatDiagnosticsReport();
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  const newest = [...entries].reverse();

  return (
    <Group
      title="Diagnostics"
      note="Shows configuration flags and recent network/runtime events without tokens or secrets."
    >
      <div data-setting-row className="px-4 py-3 flex flex-wrap items-center gap-2 text-[11px]">
        <Badge dot={cfg.hasSupabase ? "live" : undefined}>
          Supabase: {cfg.hasSupabase ? "configured" : "missing"}
        </Badge>
        <Badge dot={cfg.hasGoogleIosClientId ? "live" : undefined}>
          Google client ID: {cfg.hasGoogleIosClientId ? "configured" : "missing"}
        </Badge>
        <Badge dot={cfg.hasGoogleReversedScheme ? "live" : undefined}>
          Google scheme: {cfg.hasGoogleReversedScheme ? "configured" : "missing"}
        </Badge>
      </div>
      <div data-setting-row className="px-4 py-3 border-t border-[var(--border-subtle)] flex flex-wrap items-center gap-2">
        <Button kind="primary" disabled={testing} onClick={() => void runTest()}>
          {testing ? "Testing…" : "Run network self-test"}
        </Button>
        <Button onClick={() => void copyReport()}>{copied ? "Copied" : "Copy diagnostics"}</Button>
        <Button onClick={() => { clearDiagnosticEntries(); setResults(null); }}>Clear</Button>
      </div>
      {results && (
        <div data-setting-row className="px-4 py-3 border-t border-[var(--border-subtle)] space-y-1.5 text-[12px]">
          {results.map((r) => (
            <div key={r.name} className="flex items-center justify-between gap-2">
              <span className={r.ok ? "text-emerald-400" : "text-red-400"}>
                {r.ok ? "PASS" : "FAIL"} · {r.name}
              </span>
              <span className="text-ink-faint truncate">{r.detail}</span>
            </div>
          ))}
        </div>
      )}
      <div data-setting-row className="px-4 py-3 border-t border-[var(--border-subtle)]">
        <div data-allow-select className="max-h-64 overflow-y-auto rounded-lg bg-black/40 border border-[var(--border-subtle)] p-2.5 font-mono text-[10.5px] leading-[1.45] space-y-1">
          {newest.length === 0 ? (
            <div className="text-ink-faint">No events logged yet.</div>
          ) : (
            newest.map((e) => (
              <div
                key={e.id}
                className={
                  e.level === "error"
                    ? "text-red-400 break-all"
                    : e.level === "warn"
                      ? "text-amber-300 break-all"
                      : e.level === "net"
                        ? "text-emerald-300/90 break-all"
                        : "text-ink-dim break-all"
                }
              >
                [{new Date(e.ts).toISOString().slice(11, 19)}] [{e.tag}] {e.message}
              </div>
            ))
          )}
        </div>
      </div>
    </Group>
  );
}

function AboutPane() {
  const versions = window.ritmo?.versions;
  return (
    <>
      <section data-setting-group className="st-group">
        {/* The brand's stacked lockup, then the version and the licence, centred. */}
        <div data-setting-row className="st-about">
          <img src={brandLogo} alt="" aria-hidden className="st-about-mark" />
          <img src={brandText} alt="Ritmo" className="st-about-word" />
          <p className="st-about-version">Version {versions?.app ?? "1.0.0"}</p>
          <p className="st-about-meta">Free and open source under GPL-3.0</p>
        </div>
      </section>
      <UpdatesGroup />
      <Group title="Links">
        <Row
          icon={Globe}
          title="Ritmo on GitHub"
          note="TaxPhobiaDevs/Ritmo: releases, source code and issues"
          control={<ExternalLink className="st-go" />}
          onClick={() => window.open("https://github.com/TaxPhobiaDevs/Ritmo", "_blank", "noopener")}
        />
      </Group>
      {isMobile && <IosDiagnosticsGroup />}
    </>
  );
}

function DiscordPane() {
  if (!capabilities.supportsDiscordRpc) {
    return (
      <Group
        title="Discord on phones and tablets"
        note="The Discord app only takes a live listening status from programs on a computer, so it is disabled on mobile."
      >
        <Row
          icon={MessageSquare}
          title="Live Rich Presence status"
          note="Unavailable on phones and tablets"
          badge="Desktop only"
        />
        <Row
          icon={Users}
          title="Room invites on Discord"
          note="Supported: open ritmo://room/CODE links directly"
          badge="Supported"
        />
      </Group>
    );
  }
  return <DiscordPaneInner />;
}

function DiscordPaneInner() {
  const status = useDiscord((s) => s.status);
  const preview = useDiscord((s) => s.previewActivity);
  const enabled = useSettings((s) => s.discordRpcEnabled);
  const setEnabled = useSettings((s) => s.setDiscordRpcEnabled);
  const showPaused = useSettings((s) => s.discordRpcShowPaused);
  const setShowPaused = useSettings((s) => s.setDiscordRpcShowPaused);
  const showIdle = useSettings((s) => s.discordRpcShowIdle);
  const setShowIdle = useSettings((s) => s.setDiscordRpcShowIdle);
  const showContext = useSettings((s) => s.discordRpcShowContext);
  const setShowContext = useSettings((s) => s.setDiscordRpcShowContext);
  const showTimestamps = useSettings((s) => s.discordRpcShowTimestamps);
  const setShowTimestamps = useSettings((s) => s.setDiscordRpcShowTimestamps);
  const showButtons = useSettings((s) => s.discordRpcShowButtons);
  const setShowButtons = useSettings((s) => s.setDiscordRpcShowButtons);
  const showRoomInfo = useSettings((s) => s.discordRpcShowRoomInfo);
  const setShowRoomInfo = useSettings((s) => s.setDiscordRpcShowRoomInfo);
  const allowJoin = useSettings((s) => s.discordRpcAllowJoin);
  const setAllowJoin = useSettings((s) => s.setDiscordRpcAllowJoin);

  const statusMeta: Record<typeof status.status, { dot: string; label: string; note: string }> = {
    connected: {
      dot: "bg-emerald-400",
      label: status.username ? `Connected as ${status.username}` : "Connected to Discord",
      note: "Your presence updates automatically while Discord is running.",
    },
    connecting: {
      dot: "bg-amber-400",
      label: "Connecting to Discord…",
      note: "Looking for a local Discord desktop client.",
    },
    disconnected: {
      dot: "bg-ink-hi/35",
      label: "Discord not detected",
      note: "Open Discord on this computer and Ritmo will connect automatically.",
    },
    disabled: {
      dot: "bg-ink-hi/25",
      label: "Rich Presence is off",
      note: "Turn on Discord Rich Presence below to share your listening activity.",
    },
    not_configured: {
      dot: "bg-ink-hi/25",
      label: "Not configured in this build",
      note: "Official Ritmo releases include the Discord Application ID automatically.",
    },
  };
  const meta = statusMeta[status.status] ?? statusMeta.disconnected;

  return (
    <>
      <Group title="Status">
        <div data-setting-row className="st-row">
          <span className="st-row-icon" aria-hidden>
            <Radio className="w-[18px] h-[18px]" />
          </span>
          <div className="st-row-text">
            <div className="st-row-title flex items-center gap-2">
              <span className={`w-2 h-2 rounded-full shrink-0 ${meta.dot}`} />
              <span className="truncate">{meta.label}</span>
            </div>
            <div className="st-row-note">{meta.note}</div>
          </div>
          {enabled && status.hasClientId && (
            <div className="st-row-control">
              <Tooltip label="Retry connecting to the local Discord client now">
                <button
                  type="button"
                  onClick={() => void reconnectDiscordRpc()}
                  className="st-btn"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Reconnect</span>
                </button>
              </Tooltip>
            </div>
          )}
        </div>

        {/* Live Discord-style mini preview card driven by the exact payload sent to Rust */}
        <div data-setting-row className="px-4 py-3 border-t border-[var(--border-subtle)]">
          <div className="micro-label text-ink-hi/45 mb-2">Live preview</div>
          {preview ? (
            <div className="rounded-xl bg-[var(--bg-card)] border border-[var(--border-subtle)] p-3 flex items-center gap-3">
              <div className="w-12 h-12 rounded-lg overflow-hidden bg-ink-hi/[0.08] shrink-0 grid place-items-center">
                {preview.assets?.largeImage ? (
                  <img
                    src={preview.assets.largeImage}
                    alt=""
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <Music2 className="w-5 h-5 text-ink-hi/40" />
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="inline-flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wider text-ink-dim">
                  <span className="w-1.5 h-1.5 rounded-full bg-status-discord shrink-0" />
                  {preview.type === 2 ? "Listening to Ritmo" : "Ritmo"}
                </div>
                {preview.details && (
                  <div className="text-[13px] font-semibold text-ink-hi truncate">{preview.details}</div>
                )}
                {preview.state && (
                  <div className="text-[12px] text-ink-hi/65 truncate">
                    {preview.state}
                    {preview.party ? ` (${preview.party.current} of ${preview.party.max})` : ""}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[10.5px] text-ink-hi/50">
                  {preview.assets?.smallText && <span>{preview.assets.smallText}</span>}
                  {preview.timestamps?.start && preview.timestamps?.end && <Badge>Timer live</Badge>}
                  {preview.secrets?.join && <Badge dot="live">Join enabled</Badge>}
                  {!preview.secrets?.join && preview.buttons && preview.buttons.length > 0 && (
                    <Badge dot="discord">
                      {preview.buttons.length} {preview.buttons.length === 1 ? "button" : "buttons"}
                    </Badge>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="rounded-xl bg-ink-hi/[0.03] border border-dashed border-[var(--border-subtle)] px-3 py-3 text-[12px] text-ink-hi/45">
              Nothing shared right now — play a song or join a Room to preview your Discord status.
            </div>
          )}
        </div>
      </Group>

      <Group title="Presence">
        <Row
          icon={Radio}
          title="Enable Discord Rich Presence"
          note="Share what you're listening to on your Discord profile"
          toggle={{ checked: enabled, onChange: setEnabled }}
        />
        <Row
          icon={CirclePlay}
          title="Show when paused"
          note="Keep the current song visible while playback is paused"
          toggle={{ checked: showPaused, onChange: setShowPaused, disabled: !enabled }}
        />
        <Row
          icon={Activity}
          title="Show when browsing"
          note="Display your current Ritmo section when no song is playing"
          toggle={{ checked: showIdle, onChange: setShowIdle, disabled: !enabled }}
        />
        <Row
          icon={ListMusic}
          title="Show album & playlist context"
          note="Include the album or playlist name alongside the artist"
          toggle={{ checked: showContext, onChange: setShowContext, disabled: !enabled }}
        />
        <Row
          icon={Timer}
          title="Show progress timer"
          note="Display elapsed and remaining track time on Discord"
          toggle={{ checked: showTimestamps, onChange: setShowTimestamps, disabled: !enabled }}
        />
        <Row
          icon={ExternalLink}
          title="Show profile buttons"
          note="Add quick links when not sharing a Room join invite"
          toggle={{ checked: showButtons, onChange: setShowButtons, disabled: !enabled }}
        />
      </Group>

      <Group title="Rooms on Discord">
        <Row
          icon={Users}
          title="Show Room info & member count"
          note="Share room name, your role, and live participant count (X of Y)"
          toggle={{ checked: showRoomInfo, onChange: setShowRoomInfo, disabled: !enabled }}
        />
        <Row
          icon={Sparkles}
          title="Allow friends to join my Room"
          note="Show a Listen Together / Ask to Join button when your room is open"
          toggle={{ checked: allowJoin, onChange: setAllowJoin, disabled: !enabled || !showRoomInfo }}
        />
      </Group>
    </>
  );
}

const PANES: Record<CategoryId, () => ReactNode> = {
  account: () => <AccountPane />,
  discord: () => <DiscordPane />,
  playback: () => <PlaybackPane />,
  sound: () => <SoundPane />,
  lyrics: () => <LyricsPane />,
  display: () => <DisplayPane />,
  library: () => <LibraryPane />,
  data: () => <DataPane />,
  about: () => <AboutPane />,
};

/* ============================================================ view */

export function SettingsView() {
  const param = useUI((s) => s.view.param);
  const active: CategoryId = isCategory(param) ? param : "account";
  const [filter, setFilter] = useState("");
  const q = filter.trim();
  const rootRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  // Which way the step went, for the pane's entrance: down the list rises, up the list drops.
  const last = useRef(active);
  const up = indexOf(active) < indexOf(last.current);
  useEffect(() => {
    last.current = active;
  }, [active]);
  const category = CATEGORIES[indexOf(active)];

  const pick = (id: CategoryId): void => {
    setFilter("");
    useUI.getState().replaceView({ name: "settings", param: id });
  };

  // The light under the category you're in: placed from the button's own box, so it slides between
  // categories in the rail and along the strip on a narrow page alike. It arrives without sliding the
  // first time.
  const [light, setLight] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [lightMoves, setLightMoves] = useState(false);
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const place = (): void => {
      const el = nav.querySelector<HTMLElement>(`[data-cat="${active}"]`);
      if (!el) return;
      const next = { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight };
      setLight((prev) => (prev && prev.x === next.x && prev.y === next.y && prev.w === next.w && prev.h === next.h ? prev : next));
      // On a narrow page the categories scroll sideways: keep the current one in view.
      if (nav.scrollWidth > nav.clientWidth) {
        const left = el.offsetLeft - 8;
        const right = el.offsetLeft + el.offsetWidth + 8;
        if (left < nav.scrollLeft) nav.scrollLeft = left;
        else if (right > nav.scrollLeft + nav.clientWidth) nav.scrollLeft = right - nav.clientWidth;
      }
    };
    place();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(place);
    ro.observe(nav);
    return () => ro.disconnect();
  }, [active]);
  useEffect(() => {
    if (!light || lightMoves) return;
    const id = window.requestAnimationFrame(() => setLightMoves(true));
    return () => window.cancelAnimationFrame(id);
  }, [light, lightMoves]);

  // Search: every category's rows are on the page; show the rows whose words match (a category's or a
  // group's title shows all of it), after every render so conditional rows follow. Inline display,
  // not [hidden]: utility display classes outrank [hidden].
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || !q) return;
    const ql = q.toLowerCase();
    const hits = (el: Element | null): boolean => !!el && (el.textContent ?? "").toLowerCase().includes(ql);
    const show = (el: HTMLElement, on: boolean): void => {
      el.style.display = on ? "" : "none";
    };
    let any = false;
    root.querySelectorAll<HTMLElement>("[data-setting-category]").forEach((cat) => {
      const whole = hits(cat.querySelector("[data-setting-category-title]"));
      let anyGroup = false;
      cat.querySelectorAll<HTMLElement>("[data-setting-group]").forEach((group) => {
        const rows = [...group.querySelectorAll<HTMLElement>("[data-setting-row]")];
        const all = whole || hits(group.querySelector("[data-setting-header]"));
        let anyRow = false;
        for (const row of rows) {
          const on = all || hits(row);
          show(row, on);
          anyRow ||= on;
        }
        const on = rows.length ? anyRow : all || hits(group);
        show(group, on);
        anyGroup ||= on;
      });
      show(cat, anyGroup);
      any ||= anyGroup;
    });
    const empty = root.querySelector<HTMLElement>("[data-settings-empty]");
    if (empty) show(empty, !any);
  });

  const onNavKey = (e: React.KeyboardEvent): void => {
    const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    const from = (e.target as HTMLElement).closest<HTMLElement>("[data-cat]")?.dataset.cat;
    if (!isCategory(from)) return;
    e.preventDefault();
    const next = CATEGORIES[(indexOf(from) + step + CATEGORIES.length) % CATEGORIES.length].id;
    pick(next);
    navRef.current?.querySelector<HTMLElement>(`[data-cat="${next}"]`)?.focus();
  };

  return (
    <div ref={rootRef} className={`st-wrap${q ? " st-searching" : ""}`}>
      <div className="st-layout">
        <aside className="st-rail">
          <h1 className="st-title">Settings</h1>
          <div className="st-search">
            <Search aria-hidden className="w-4 h-4" />
            <input
              id="settings-filter"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && filter) {
                  e.stopPropagation();
                  setFilter("");
                }
              }}
              placeholder="Search settings"
              aria-label="Search settings"
              autoComplete="off"
              spellCheck={false}
            />
            {filter && (
              <button type="button" aria-label="Clear search" onClick={() => setFilter("")} className="st-search-clear">
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
          <nav ref={navRef} aria-label="Settings categories" className="st-nav" onKeyDown={onNavKey}>
            <span
              aria-hidden
              className={`st-nav-light${lightMoves ? " is-moving" : ""}${q || !light ? " is-hidden" : ""}`}
              style={
                light
                  ? ({ "--x": `${light.x}px`, "--y": `${light.y}px`, "--w": `${light.w}px`, "--h": `${light.h}px` } as CSSProperties)
                  : undefined
              }
            />
            {CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                data-cat={c.id}
                aria-current={!q && c.id === active ? "page" : undefined}
                onClick={() => pick(c.id)}
                className="st-nav-item"
              >
                <c.icon aria-hidden className="w-[18px] h-[18px]" />
                <span>{c.label}</span>
              </button>
            ))}
          </nav>
        </aside>

        <div className="st-main">
          {q ? (
            <div className="st-results">
              {CATEGORIES.map((c) => (
                <section key={c.id} data-setting-category className="st-result">
                  <h2 data-setting-category-title className="st-result-title">
                    {c.label}
                  </h2>
                  {PANES[c.id]()}
                </section>
              ))}
              <p data-settings-empty style={{ display: "none" }} className="st-empty">
                No settings match “{q}”
              </p>
            </div>
          ) : (
            <div key={active} className={`st-pane${up ? " is-up" : ""}`}>
              <header className="st-pane-head">
                <h2 className="st-pane-title">{category.label}</h2>
                <p className="st-pane-lede">{category.lede}</p>
              </header>
              {PANES[active]()}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
