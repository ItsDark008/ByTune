/**
 * Guest delete-protection modal. Guests have no cloud backup, so "Reset app
 * data" must never be a one-click mistake: this explains what deletion means
 * for a guest and routes "Back up with Google" into onboarding (preserving the
 * data, which moves into the new account's Drive), with a clearly separated
 * destructive escape hatch. Escape / backdrop click behave like "Keep my data".
 */
import { ShieldAlert } from "lucide-react";
import { GoogleG } from "./GoogleMark";
import { Modal } from "./ui/Modal";

const btnBase =
  "w-full rounded-xl py-2.5 text-[13.5px] font-semibold transition-all duration-150 active:scale-[0.99] disabled:opacity-40 disabled:active:scale-100 select-none flex items-center justify-center gap-2";

export function GuestDeleteModal({
  onClose,
  onBackUp,
  onDeleteAnyway,
}: {
  onClose: () => void;
  onBackUp: () => void;
  onDeleteAnyway: () => void;
}) {
  return (
    <Modal
      open
      onClose={onClose}
      ariaLabel="You're using ByTune as a guest"
      showCloseButton={false}
      radius={16}
      size="sm"
    >
      <div className="flex items-start gap-3.5 mb-4">
        <div className="w-10 h-10 rounded-xl bg-status-warn/15 text-status-warn grid place-items-center shrink-0">
          <ShieldAlert className="w-5 h-5" />
        </div>
        <div>
          <h2 id="guest-delete-title" className="text-[16px] font-semibold leading-snug text-ink-hi">
            You're using ByTune as a guest
          </h2>
          <p className="text-[13px] text-ink-dim mt-1 leading-relaxed">
            Your data lives only on this PC. Deleting it now can't be undone. Sign in with Google
            and it's kept in your own Google Drive.
          </p>
        </div>
      </div>

      <div className="space-y-2">
        <button data-autofocus onClick={onBackUp} className={`${btnBase} bg-primary text-on-primary hover:brightness-110`}>
          <GoogleG className="w-[16px] h-[16px]" /> Back up with Google
        </button>
        <button onClick={onClose} className={`${btnBase} bg-ink-hi/[0.06] hover:bg-ink-hi/[0.1] text-ink-hi`}>
          Keep my data
        </button>
      </div>

      <div className="border-t border-[var(--border-subtle)] mt-4 pt-4">
        <button
          onClick={onDeleteAnyway}
          className="w-full rounded-xl py-2.5 text-[13.5px] font-semibold text-status-danger hover:bg-red-400/10 transition-colors select-none"
        >
          Delete anyway
        </button>
      </div>
    </Modal>
  );
}
