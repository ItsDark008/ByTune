/**
 * The one-time move of a ByTune account to the person's own Google Drive (main: auth:moveToDrive).
 * It opens once a launch for accounts still on ByTune's server, until they close (session.moveBy),
 * and from Settings whenever. The art is the person's own library: a few of their covers, lit by the
 * top one's colours, travelling to their Drive.
 *
 * Moving reloads the window when it's done (as every sign-in does); a flag left in sessionStorage
 * lets the app say so once it's back (takeMovedNote).
 */
import { useMemo, useState, type ReactNode } from "react";
import { create } from "zustand";
import { FolderLock, Layers, Loader2, Music2, Zap } from "lucide-react";
import { dayText, useSession } from "../lib/session";
import { useLibrary } from "../stores/library";
import { upgradeArtwork } from "../lib/artwork";
import { ipcMessage } from "../lib/spotify";
import { GoogleG } from "./GoogleMark";
import { DitherGlow } from "./DitherGlow";
import { SoftShadow } from "./SoftShadow";
import { Modal } from "./ui/Modal";

/** The covers' and the Drive tile's shadow (index.css .mv-cover, .mv-drive), drawn without rings. */
const TILE_SHADOW = [{ x: 0, y: 10, blur: 26, spread: -8, alpha: 0.75 }];

const MOVED_NOTE = "bytune:moved-to-drive";

/** Whether the move card is open (App renders it; Settings opens it too). */
export const useMoveCard = create<{ open: boolean }>(() => ({ open: false }));
export const openMoveCard = (): void => useMoveCard.setState({ open: true });
export const closeMoveCard = (): void => useMoveCard.setState({ open: false });

let offered = false;
/** The card opens by itself once a launch; "Not now" lasts until the next start. */
export function offerMoveOncePerLaunch(): void {
  if (offered) return;
  offered = true;
  openMoveCard();
}

/** True once, after a move reloaded the window. */
export function takeMovedNote(): boolean {
  try {
    const moved = sessionStorage.getItem(MOVED_NOTE) === "1";
    sessionStorage.removeItem(MOVED_NOTE);
    return moved;
  } catch {
    return false;
  }
}

/** Google's own sign-in messages read well as they are; anything else gets a plain one. */
function moveError(err: unknown): string {
  const msg = ipcMessage(err, "");
  if (/failed to fetch|fetch failed|network|timed out|couldn't reach/i.test(msg) && !/^Google sign-in timed out/.test(msg)) {
    return "Couldn't connect right now. Check your connection and try again.";
  }
  if (/google|drive|browser|cancelled|sign in|signed in/i.test(msg)) return msg;
  return "Something went wrong. Your library is still here; please try again.";
}

function Point({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <li className="mv-point">
      <span className="mv-point-icon" aria-hidden>
        {icon}
      </span>
      <span>
        <span className="mv-point-title">{title}</span>
        <span className="mv-point-note">{children}</span>
      </span>
    </li>
  );
}

export function MoveToDrive({ onClose }: { onClose: () => void }) {
  const session = useSession();
  const liked = useLibrary((s) => s.liked);
  const history = useLibrary((s) => s.history);
  const covers = useMemo(() => {
    const seen = new Set<string>();
    for (const t of [...liked, ...history]) {
      const src = t.thumb ? upgradeArtwork(t.thumb) : "";
      if (src) seen.add(src);
      if (seen.size === 3) break;
    }
    return [...seen];
  }, [liked, history]);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Accounts that sign in with Google are told to use that account; username accounts are told usernames are going.
  const viaGoogle = !!session.email;

  const move = async (): Promise<void> => {
    if (waiting) return;
    setWaiting(true);
    setError(null);
    try {
      sessionStorage.setItem(MOVED_NOTE, "1");
    } catch {
      /* the note is a courtesy */
    }
    try {
      // Resolves once the library is in Drive; the window reloads right after.
      await window.bytune?.authMoveToDrive();
    } catch (err) {
      try {
        sessionStorage.removeItem(MOVED_NOTE);
      } catch {
        /* ignore */
      }
      setError(moveError(err));
      setWaiting(false);
    }
  };

  const top = covers[0];
  return (
    <Modal
      open
      onClose={onClose}
      closeOnBackdrop={!waiting}
      closeOnEscape={!waiting}
      ariaLabel="Your library is moving to Google Drive"
      showCloseButton={false}
      radius={24}
      size="custom"
      className="!p-0 w-[min(480px,calc(100vw-48px))]"
    >
      <section aria-labelledby="mv-title" aria-describedby="mv-lede" className="mv-card !w-full">
        <div className="mv-art" aria-hidden>
          {/* Light added to the card (lib/ditherGlow): see-through on its glass it stepped a shade at a time. */}
          {top && <DitherGlow className="mv-glow" spec={{ src: top, blur: 36, saturate: 1.35, fit: "cover", radius: 9999, add: [20, 20, 22], opacity: 0.5 }} />}
          <span className="mv-covers">
            {covers.length > 0 ? (
              covers.map((src, i) => (
                <span
                  key={src}
                  className="mv-cover"
                  style={{ backgroundImage: `url(${JSON.stringify(src)})`, ["--i" as string]: String(i), ["--n" as string]: String(covers.length) }}
                >
                  <SoftShadow shadows={TILE_SHADOW} radius={12} />
                </span>
              ))
            ) : (
              <span className="mv-cover is-empty">
                <SoftShadow shadows={TILE_SHADOW} radius={12} />
                <Music2 />
              </span>
            )}
          </span>
          <span className="mv-path">
            <span />
            <span />
            <span />
          </span>
          <span className="mv-drive">
            <SoftShadow shadows={TILE_SHADOW} radius={18} />
            <FolderLock />
          </span>
        </div>

        <h2 id="mv-title" className="mv-title font-display">
          Your library is moving to Google Drive
        </h2>
        <p id="mv-lede" className="mv-lede">
          ByTune has grown faster than our servers can keep up with, so we're retiring{" "}
          {viaGoogle ? "ByTune accounts" : "usernames and passwords"}.{" "}
          {viaGoogle ? "From now on, your library" : "Connect a Google account and your library"} syncs through your own Google
          Drive: automatically, within seconds, and it stays with you.
        </p>

        <ul className="mv-points">
          <Point icon={<Zap />} title="Syncs on its own, in seconds">
            Likes, playlists and settings reach your other devices without you doing a thing.
          </Point>
          <Point icon={<FolderLock />} title="Kept in your Drive, not on our servers">
            ByTune gets a private folder there and can't see anything else in your Drive.
          </Point>
          <Point icon={<Layers />} title="Everything comes along">
            Your likes, playlists, listening history, stats and settings move exactly as they are.
          </Point>
        </ul>

        {error && (
          <p role="alert" className="mv-error">
            {error}
          </p>
        )}

        <div className="mv-actions">
          <button type="button" className="mv-btn mv-btn-primary" onClick={() => void move()} disabled={waiting}>
            {waiting ? <Loader2 className="w-[18px] h-[18px] animate-spin" /> : <GoogleG className="w-[18px] h-[18px]" />}
            {waiting ? "Finish in your browser" : "Continue with Google"}
          </button>
          {waiting ? (
            <button type="button" className="mv-btn mv-btn-quiet" onClick={() => void window.bytune?.authCancelGoogle()}>
              Cancel
            </button>
          ) : (
            <button type="button" className="mv-btn mv-btn-quiet" onClick={onClose}>
              Not now
            </button>
          )}
        </div>

        <p className="mv-fine">
          {session.moveBy ? <>ByTune accounts close on {dayText(session.moveBy)}. </> : null}
          {viaGoogle && session.email ? (
            <>
              Use <span className="mv-email">{session.email}</span> to keep everything together, and sign in with it on each of your devices.
            </>
          ) : (
            <>Sign in with the same Google account on each of your devices.</>
          )}
        </p>
      </section>
    </Modal>
  );
}
