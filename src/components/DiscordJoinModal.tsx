/**
 * Confirmation modal for incoming Discord `ACTIVITY_JOIN` invites (never auto-joins silently),
 * built on the unified Modal primitive.
 * Handles all 5 real states: expired, not signed in (preserves pendingJoin across login),
 * already in same room, switching from another room, and idle join with real error display
 * from joinRoom({ silent: true }) without duplicate toasts.
 */
import { useEffect, useState } from "react";
import { LogIn, Radio } from "lucide-react";
import { Badge, Btn, Modal } from "./primitives";
import { resolvePendingJoinMode } from "../lib/discordActivity";
import { joinRoom } from "../lib/rooms";
import { useSession } from "../lib/session";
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

  if (!pending || !visible) return null;

  const dismiss = (): void => {
    if (!joining) setPending(null);
  };

  const confirmJoin = async (): Promise<void> => {
    if (joining) return;
    setJoining(true);
    setError(null);
    try {
      const res = await joinRoom(pending.code, { silent: true });
      if (res.ok && useRoom.getState().view.state?.code === pending.code) {
        setPending(null);
        useUI.getState().navigate({ name: "room" });
      } else {
        setError(res.error || "Couldn't join that room. It may be locked, full, or ended.");
      }
    } finally {
      setJoining(false);
    }
  };

  const title =
    mode === "already_in_room"
      ? `Already in room ${pending.code}`
      : mode === "switch_room"
        ? `Switch to room ${pending.code}?`
        : `Join room ${pending.code}?`;

  return (
    <Modal
      open={visible}
      onClose={dismiss}
      closeOnEscape={!joining}
      closeOnBackdrop={!joining}
      title={title}
      ariaLabel="Join room from Discord"
      size="sm"
      footer={
        <>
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
        </>
      }
    >
      <div className="space-y-3">
        <div>
          <Badge dot="discord" icon={Radio}>
            Discord invite
          </Badge>
        </div>

        <p className="text-[13px] text-ink-dim leading-relaxed">
          {mode === "sign_in" &&
            "Sign in with your Google account to join this room. We'll keep this invite ready as soon as you're signed in."}
          {mode === "already_in_room" && "You're already listening in this room."}
          {mode === "switch_room" &&
            `You're currently in "${currentRoom?.title || currentRoom?.code}". Leave it and join ${pending.code}?`}
          {mode === "join_idle" &&
            "Everyone in a room hears the same song at the exact same moment. Your current queue is set aside and restored when you leave."}
        </p>

        {error && (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-xl bg-ink-hi/[0.05] border border-status-danger/35 px-3 py-2 text-[12px] text-ink-hi"
          >
            <span aria-hidden className="w-1.5 h-1.5 rounded-full bg-status-danger shrink-0" />
            <span>{error}</span>
          </div>
        )}
      </div>
    </Modal>
  );
}
