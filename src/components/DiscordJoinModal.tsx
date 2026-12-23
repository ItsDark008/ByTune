/**
 * Confirmation modal for incoming Discord `ACTIVITY_JOIN` invites (never auto-joins silently).
 * Handles all 5 real states: expired, not signed in (preserves pendingJoin across login),
 * already in same room, switching from another room, and idle join with real error display.
 */
import { useEffect, useState } from "react";
import { LogIn, Users, X } from "lucide-react";
import { Btn, IconBtn } from "./primitives";
import { Tooltip } from "./Tooltip";
import { resolvePendingJoinMode } from "../lib/discordActivity";
import { joinRoom } from "../lib/rooms";
import { useSession } from "../lib/session";
import { ipcMessage } from "../lib/spotify";
import { useDiscord } from "../stores/discord";
import { useRoom } from "../stores/room";
import { useUI } from "../stores/ui";

/** Keeps Settings clickable while preserving `pendingJoin` when user clicks "Sign in". */
export function shouldShowDiscordJoinModal(mode: ReturnType<typeof resolvePendingJoinMode>, viewName: string): boolean {
  if (mode === "expired") return false;
  if (mode === "sign_in" && viewName === "settings") return false;
  return true;
}

export function DiscordJoinModal() {
  const pending = useDiscord((s) => s.pendingJoin);
  const setPending = useDiscord((s) => s.setPendingJoin);
  const signedIn = useSession((s) => s.mode) === "account";
  const currentRoom = useRoom((s) => s.view.state);
  const viewName = useUI((s) => s.view.name);
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mode = resolvePendingJoinMode(pending, { signedIn, currentRoom });
  const visible = Boolean(pending) && shouldShowDiscordJoinModal(mode, viewName);

  useEffect(() => {
    setError(null);
  }, [pending?.code, mode]);

  useEffect(() => {
    if (pending && mode === "expired") {
      setPending(null);
    }
  }, [pending, mode, setPending]);

  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape" && !joining) setPending(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible, joining, setPending]);

  if (!pending || !visible) return null;

  const dismiss = (): void => {
    if (!joining) setPending(null);
  };

  const confirmJoin = async (): Promise<void> => {
    if (joining) return;
    setJoining(true);
    setError(null);
    try {
      await joinRoom(pending.code);
      if (useRoom.getState().view.state?.code === pending.code) {
        setPending(null);
        useUI.getState().navigate({ name: "room" });
      } else {
        setError("Couldn't join that room. It may be locked, full, or ended.");
      }
    } catch (err) {
      setError(ipcMessage(err, "Couldn't join that room."));
    } finally {
      setJoining(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[70] grid place-items-center bg-black/65 p-4 animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-label="Join room from Discord"
      onClick={dismiss}
    >
      <div
        className="w-full max-w-[380px] rounded-2xl glass-strong p-5 shadow-2xl space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-xl bg-indigo-400/15 border border-indigo-400/30 grid place-items-center shrink-0 text-indigo-300">
            <Users className="w-4.5 h-4.5" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="micro-label text-ink-hi/55">Discord invite</div>
            <h3 className="text-[16px] font-bold tracking-[-0.2px] text-ink-hi mt-0.5">
              {mode === "already_in_room"
                ? `Already in room ${pending.code}`
                : mode === "switch_room"
                  ? `Switch to room ${pending.code}?`
                  : `Join room ${pending.code}?`}
            </h3>
          </div>
          <Tooltip label="Close">
            <IconBtn
              icon={X}
              title="Close"
              suppressNativeTitle
              size="sm"
              onClick={dismiss}
              className="rounded-full text-ink-hi/60 hover:text-ink-hi"
            />
          </Tooltip>
        </div>

        <p className="text-[13px] text-ink-hi/70 leading-relaxed">
          {mode === "sign_in" &&
            "Sign in with your account to join this room. We'll keep this invite ready as soon as you're signed in."}
          {mode === "already_in_room" &&
            "You're already listening in this room."}
          {mode === "switch_room" &&
            `You're currently in "${currentRoom?.title || currentRoom?.code}". Leave it and join ${pending.code}?`}
          {mode === "join_idle" &&
            "Everyone in a room hears the same song at the exact same moment. Your current queue is set aside and restored when you leave."}
        </p>

        {error && (
          <div className="rounded-xl bg-red-500/12 border border-red-400/25 px-3 py-2 text-[12px] text-red-200">
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-1">
          {mode === "sign_in" && (
            <>
              <Btn variant="glass" size="sm" onClick={dismiss}>
                Cancel
              </Btn>
              <Btn
                variant="white"
                size="sm"
                icon={LogIn}
                onClick={() => {
                  // Keep pendingJoin in store so once signed in, modal re-presents Join immediately.
                  useUI.getState().openSettings("account");
                }}
              >
                Sign in
              </Btn>
            </>
          )}

          {mode === "already_in_room" && (
            <Btn
              variant="white"
              size="sm"
              onClick={() => {
                setPending(null);
                useUI.getState().navigate({ name: "room" });
              }}
            >
              Open Room
            </Btn>
          )}

          {(mode === "switch_room" || mode === "join_idle") && (
            <>
              <Btn variant="glass" size="sm" disabled={joining} onClick={dismiss}>
                Cancel
              </Btn>
              <Btn variant="white" size="sm" disabled={joining} onClick={() => void confirmJoin()}>
                {joining ? "Joining…" : mode === "switch_room" ? "Switch Room" : "Join Room"}
              </Btn>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
