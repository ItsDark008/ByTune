/**
 * Clean invite modal for Rooms: monospace code, animated copy feedback (Check ~1.5 s),
 * and a zero-dep local SVG QR code (unmounted when closed).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, Link2, Lock, X } from "lucide-react";
import { inviteLink } from "../lib/roomSync";
import { qrSvgPath } from "../lib/qrSvg";
import { useUI } from "../stores/ui";
import { Btn, IconBtn } from "./primitives";
import { Tooltip } from "./Tooltip";

export function RoomInviteModal({
  open,
  code,
  title,
  locked,
  onClose,
}: {
  open: boolean;
  code: string;
  title?: string | null;
  locked?: boolean;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState<"link" | "code" | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [open, onClose]);

  const link = inviteLink(code);
  const qr = useMemo(() => (open ? qrSvgPath(link, 2) : null), [open, link]);

  if (!open || !qr) return null;

  const copyValue = (value: string, kind: "link" | "code"): void => {
    void navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopied(kind);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setCopied(null);
        }, 1500);
        useUI.getState().toast(kind === "link" ? "Invite link copied" : "Room code copied");
      })
      .catch(() => useUI.getState().toast(`Couldn't copy the ${kind}`, "error"));
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[120] grid place-items-center bg-black/65 p-4 animate-fade-in"
      role="dialog"
      aria-modal="true"
      aria-label="Invite to room"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[340px] rounded-2xl glass-strong p-5 shadow-2xl space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div className="flex-1 min-w-0">
            <div className="micro-label text-ink-hi/55">Invite listeners</div>
            <h3 className="text-[17px] font-bold tracking-[-0.2px] text-ink-hi truncate mt-0.5">
              {title || "Listening Room"}
            </h3>
          </div>
          <Tooltip label="Close invite dialog">
            <IconBtn icon={X} title="Close" suppressNativeTitle onClick={onClose} className="rounded-full text-ink-hi/60 hover:text-ink-hi" />
          </Tooltip>
        </div>

        {locked && (
          <div className="flex items-center gap-2 rounded-xl bg-amber-500/12 border border-amber-400/25 px-3 py-2 text-[12px] text-amber-200">
            <Lock className="w-3.5 h-3.5 shrink-0" />
            <span>Room is locked — unlock it in settings to let new listeners join.</span>
          </div>
        )}

        <div className="flex flex-col items-center rounded-2xl bg-ink-hi/[0.04] border border-ink-hi/[0.08] p-4">
          <div className="p-2.5 rounded-xl bg-white shadow-sm">
            <svg
              width={168}
              height={168}
              viewBox={`0 0 ${qr.viewBoxSize} ${qr.viewBoxSize}`}
              shapeRendering="crispEdges"
              role="img"
              aria-label={`QR code for room ${code}`}
            >
              <rect width={qr.viewBoxSize} height={qr.viewBoxSize} fill="#ffffff" />
              <path d={qr.path} fill="#0a0a0c" />
            </svg>
          </div>
          <div className="font-display text-[28px] font-extrabold tracking-[0.24em] text-ink-hi mt-3.5 select-all pl-[0.24em]">
            {code}
          </div>
          <div className="text-[11.5px] text-ink-hi/45 mt-0.5 font-mono truncate max-w-full">{link}</div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <Tooltip label="Copy invite deep link" className="flex w-full">
            <Btn
              variant="white"
              size="md"
              className="w-full"
              icon={copied === "link" ? Check : Link2}
              onClick={() => copyValue(link, "link")}
            >
              {copied === "link" ? "Copied" : "Copy link"}
            </Btn>
          </Tooltip>
          <Tooltip label="Copy 6-character room code" className="flex w-full">
            <Btn
              variant="glass"
              size="md"
              className="w-full"
              icon={copied === "code" ? Check : Copy}
              onClick={() => copyValue(code, "code")}
            >
              {copied === "code" ? "Copied" : "Copy code"}
            </Btn>
          </Tooltip>
        </div>
      </div>
    </div>,
    document.body
  );
}
