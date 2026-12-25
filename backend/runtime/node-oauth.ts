/**
 * Node.js loopback OAuth handler (`#runtime-oauth`).
 * Used by Desktop sidecar builds (RFC 8252 `http://127.0.0.1:<port>`).
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";

const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

let pendingCancel: (() => void) | null = null;

function donePage(ok: boolean): string {
  const title = ok ? "You're signed in" : "Sign-in didn't finish";
  const body = ok ? "You can close this tab and go back to ByTune." : "You can close this tab and try again in ByTune.";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ByTune</title>
<style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#0b0b0c;color:#f4f4f5;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{text-align:center;padding:32px}h1{font-size:22px;font-weight:650;letter-spacing:-.01em;margin:0 0 6px}p{margin:0;color:#a1a1aa}</style></head>
<body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;
}

export interface LoopbackOAuthError {
  message: string;
  problem: "cancelled" | "denied" | "failed";
}

export function awaitOAuthCode(
  state: string,
  authUrl: (redirect: string) => string,
  opts: { openBrowser: (url: string) => Promise<void>; timeoutMs?: number }
): Promise<{ code: string; redirect: string }> {
  const timeoutMs = opts.timeoutMs ?? SIGN_IN_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/") {
        res.writeHead(404).end();
        return;
      }
      const code = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      if (url.searchParams.get("state") !== state || (!code && !error)) {
        res.writeHead(400, { "Content-Type": "text/plain" }).end("This sign-in link isn't for ByTune.");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(donePage(!!code));
      if (code && code.length <= 2048) finish(null, code);
      else if (error === "access_denied") finish({ message: "Sign-in was cancelled in the browser.", problem: "denied" });
      else finish({ message: "Google sign-in didn't finish. Please try again.", problem: "failed" });
    });
    const finish = (err: LoopbackOAuthError | null, code?: string): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      pendingCancel = null;
      server.close();
      server.closeAllConnections?.();
      if (err) reject(err);
      else resolve({ code: code as string, redirect });
    };
    let redirect = "";
    server.on("error", () => finish({ message: "ByTune couldn't start Google sign-in on this computer.", problem: "failed" }));
    server.listen(0, "127.0.0.1", () => {
      redirect = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      pendingCancel = () => finish({ message: "Sign-in was cancelled.", problem: "cancelled" });
      timer = setTimeout(() => finish({ message: "Google sign-in timed out. Please try again.", problem: "cancelled" }), timeoutMs);
      opts.openBrowser(authUrl(redirect)).catch(() =>
        finish({ message: "ByTune couldn't open your browser for Google sign-in.", problem: "failed" })
      );
    });
  });
}

export function cancelOAuthFlow(): void {
  pendingCancel?.();
}
