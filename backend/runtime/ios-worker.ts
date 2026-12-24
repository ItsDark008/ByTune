/**
 * Thin Web Worker wrapper around `backend/runtime/ios-backend.ts`.
 *
 * Kept for environments that allow module workers and for the zero-`node:*`
 * worker bundle gate in `tests/ios-runtime.test.mjs`. On iOS/iPadOS `WKWebView`,
 * `src/lib/tauri-bridge.ts` loads `ios-backend.ts` directly in-process so
 * custom `tauri://localhost` worker restrictions can never break RPC calls.
 */
import { createIosBackendHost } from "./ios-backend";
import type { MobileInvokeFn } from "./ios-runtime";

type MainToWorker =
  | { kind: "rpc"; id: number; method: string; params: unknown[] }
  | { kind: "invoke-res"; callId: number; ok: true; result: unknown }
  | { kind: "invoke-res"; callId: number; ok: false; error: string }
  | { kind: "host-event"; event: string; payload: unknown };

let invokeSeq = 0;
const pendingInvokes = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

const post = (msg: Record<string, unknown>): void => {
  self.postMessage(msg);
};

const invokeRust: MobileInvokeFn = <T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
  const callId = ++invokeSeq;
  return new Promise<T>((resolve, reject) => {
    pendingInvokes.set(callId, {
      resolve: (v) => resolve(v as T),
      reject,
    });
    post({ kind: "invoke", callId, cmd, args: args ?? {} });
  });
};

const host = createIosBackendHost({
  invoke: invokeRust,
  emitEvent: (event, payload) => post({ kind: "event", event, payload: payload ?? null }),
});

self.addEventListener("message", (event: MessageEvent<MainToWorker>) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.kind === "invoke-res") {
    const pending = pendingInvokes.get(msg.callId);
    if (!pending) return;
    pendingInvokes.delete(msg.callId);
    if (msg.ok) pending.resolve(msg.result);
    else pending.reject(new Error(msg.error));
    return;
  }

  if (msg.kind === "host-event") {
    host.handleHostEvent(msg.event, msg.payload);
    return;
  }

  if (msg.kind === "rpc") {
    void host
      .dispatch(msg.method, msg.params ?? [])
      .then((result) => post({ kind: "rpc-res", id: msg.id, ok: true, result }))
      .catch((err: unknown) =>
        post({
          kind: "rpc-res",
          id: msg.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err ?? "RPC error"),
        })
      );
  }
});
