/**
 * A stand-in for Google on 127.0.0.1: the OAuth endpoints Ritmo's desktop sign-in uses
 * (electron/google-auth.ts) and the slice of Drive v3 it uses (electron/drive.ts), held in memory.
 * Tests drive the "browser" themselves (approve()); a dev build can point at it too
 * (RITMO_DEV_GOOGLE), where /o/oauth2/v2/auth shows a one-button page.
 *
 *   node tests/fixtures/fake-google.mjs 9555   → serves on http://127.0.0.1:9555
 */
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";

const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.appdata";
const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const jwt = (claims) => `${b64url(JSON.stringify({ alg: "none" }))}.${b64url(JSON.stringify(claims))}.sig`;

export async function startFakeGoogle({ port = 0, clientId = "ritmo-test.apps.googleusercontent.com", clientSecret = "test-secret" } = {}) {
  const codes = new Map(); // code → { challenge, redirect, scopes, account }
  const refresh = new Map(); // refresh token → account
  const access = new Map(); // access token → { account, exp }
  const files = new Map(); // id → { id, name, owner, version, createdTime, modifiedTime, appProperties, content }
  const calls = [];
  const fail = []; // queued { match: (method, path) => bool, status, body }
  let clock = Date.parse("2026-12-05T10:00:00Z");
  let nextId = 1;
  const accounts = new Map([["alice", { sub: "1001", email: "alice@example.com", name: "Alice Example" }]]);
  const options = { grantDrive: true, accessTtl: 3600 };

  const tick = () => new Date((clock += 1000)).toISOString();
  const meta = (f, fields) => {
    const all = { id: f.id, name: f.name, version: String(f.version), createdTime: f.createdTime, modifiedTime: f.modifiedTime, appProperties: { ...f.appProperties } };
    if (!fields) return all;
    const wanted = new Set(fields.split(",").map((s) => s.trim()).filter(Boolean));
    return Object.fromEntries(Object.entries(all).filter(([k]) => wanted.has(k)));
  };
  const issue = (account, scopes) => {
    const token = `at-${b64url(randomBytes(12))}`;
    access.set(token, { account, exp: Date.now() + options.accessTtl * 1000 });
    const idToken = jwt({ iss: "https://accounts.google.com", aud: clientId, sub: account.sub, email: account.email, name: account.name, exp: Math.floor(Date.now() / 1000) + 3600 });
    return { access_token: token, expires_in: options.accessTtl, token_type: "Bearer", scope: scopes.join(" "), id_token: idToken };
  };
  const body = (req) => new Promise((resolve) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => resolve(Buffer.concat(parts)));
  });
  const send = (res, status, value, type = "application/json") => {
    res.writeHead(status, { "Content-Type": type });
    res.end(type === "application/json" ? JSON.stringify(value) : value);
  };
  const driveError = (res, status, reason) => send(res, status, { error: { code: status, errors: [{ reason }], message: reason } });
  /** Multipart/related: the JSON metadata part, then the content part. */
  const multipart = (buf, type) => {
    const boundary = /boundary=([^;]+)/.exec(type)?.[1];
    const text = buf.toString("latin1");
    const parts = text.split(`--${boundary}`).slice(1, -1);
    const read = (part) => {
      const at = part.indexOf("\r\n\r\n");
      return Buffer.from(part.slice(at + 4, part.endsWith("\r\n") ? -2 : undefined), "latin1");
    };
    return { metadata: JSON.parse(read(parts[0]).toString("utf8")), content: read(parts[1]) };
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;
    const raw = await body(req);
    calls.push({ method: req.method, path, query: Object.fromEntries(url.searchParams) });
    const failure = fail.findIndex((f) => f.match(req.method, path, url));
    if (failure >= 0) {
      const [f] = fail.splice(failure, 1);
      return send(res, f.status, f.body ?? { error: { code: f.status, errors: [{ reason: f.reason ?? "backendError" }] } });
    }

    // ---- OAuth ----
    if (path === "/o/oauth2/v2/auth") {
      const q = url.searchParams;
      const approve = new URL("/approve", `http://127.0.0.1:${server.address().port}`);
      for (const k of ["redirect_uri", "state", "code_challenge", "scope"]) approve.searchParams.set(k, q.get(k) ?? "");
      return send(res, 200, `<!doctype html><title>Google (stand-in)</title><body style="font:16px system-ui;padding:40px">
        <h1>Sign in to Ritmo (stand-in Google)</h1><p>Alice Example · alice@example.com</p>
        <a id="allow" href="${approve}">Allow</a></body>`, "text/html");
    }
    if (path === "/approve") {
      const q = url.searchParams;
      const code = `code-${b64url(randomBytes(9))}`;
      const scopes = q.get("scope").split(" ").filter((s) => options.grantDrive || s !== DRIVE_SCOPE);
      codes.set(code, { challenge: q.get("code_challenge"), redirect: q.get("redirect_uri"), scopes, account: accounts.get(q.get("account") ?? "alice") });
      res.writeHead(302, { Location: `${q.get("redirect_uri")}/?state=${encodeURIComponent(q.get("state"))}&code=${code}&scope=${encodeURIComponent(scopes.join(" "))}` });
      return res.end();
    }
    if (path === "/token" && req.method === "POST") {
      const f = new URLSearchParams(raw.toString("utf8"));
      if (f.get("client_id") !== clientId || f.get("client_secret") !== clientSecret) return send(res, 401, { error: "invalid_client" });
      if (f.get("grant_type") === "authorization_code") {
        const c = codes.get(f.get("code"));
        codes.delete(f.get("code"));
        if (!c || c.redirect !== f.get("redirect_uri") || b64url(createHash("sha256").update(f.get("code_verifier") ?? "").digest()) !== c.challenge) return send(res, 400, { error: "invalid_grant" });
        const out = issue(c.account, c.scopes);
        const rt = `rt-${b64url(randomBytes(12))}`;
        refresh.set(rt, { account: c.account, scopes: c.scopes });
        return send(res, 200, { ...out, refresh_token: rt });
      }
      if (f.get("grant_type") === "refresh_token") {
        const r = refresh.get(f.get("refresh_token"));
        if (!r) return send(res, 400, { error: "invalid_grant" });
        return send(res, 200, issue(r.account, r.scopes));
      }
      return send(res, 400, { error: "unsupported_grant_type" });
    }

    // ---- Drive ----
    if (path.startsWith("/drive/v3/") || path.startsWith("/upload/drive/v3/")) {
      const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      const who = access.get(token);
      if (!who || who.exp < Date.now()) return driveError(res, 401, "authError");
      const owner = who.account.sub;
      const mine = (f) => f.owner === owner;
      const id = /\/files\/([^/?]+)/.exec(path)?.[1];
      const fields = url.searchParams.get("fields") ?? "";
      if (path === "/drive/v3/files" && req.method === "GET") {
        const listFields = /files\(([^)]*)\)/.exec(fields)?.[1];
        return send(res, 200, { files: [...files.values()].filter(mine).sort((a, b) => (a.id < b.id ? -1 : 1)).map((f) => meta(f, listFields)) });
      }
      if (path === "/upload/drive/v3/files" && req.method === "POST") {
        const { metadata, content } = multipart(raw, req.headers["content-type"]);
        if (!(metadata.parents ?? []).includes("appDataFolder")) return driveError(res, 403, "insufficientFilePermissions");
        const now = tick();
        const f = { id: `f${nextId++}`, name: metadata.name, owner, version: 1, createdTime: now, modifiedTime: now, appProperties: { ...(metadata.appProperties ?? {}) }, content };
        files.set(f.id, f);
        return send(res, 200, meta(f, fields));
      }
      const f = id ? files.get(id) : null;
      if (!f || !mine(f)) return driveError(res, 404, "notFound");
      if (req.method === "GET") return url.searchParams.get("alt") === "media" ? send(res, 200, f.content, "application/octet-stream") : send(res, 200, meta(f, fields));
      if (req.method === "DELETE") {
        files.delete(f.id);
        res.writeHead(204);
        return res.end();
      }
      if (req.method === "PATCH") {
        let metadata = {};
        if (path.startsWith("/upload/")) {
          const parsed = multipart(raw, req.headers["content-type"]);
          metadata = parsed.metadata;
          f.content = parsed.content;
        } else {
          metadata = JSON.parse(raw.toString("utf8") || "{}");
        }
        for (const [k, v] of Object.entries(metadata.appProperties ?? {})) {
          if (v === null) delete f.appProperties[k];
          else f.appProperties[k] = String(v);
        }
        f.version += 1;
        f.modifiedTime = tick();
        return send(res, 200, meta(f, fields));
      }
    }
    send(res, 404, { error: "not found" });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    base,
    clientId,
    clientSecret,
    files,
    calls,
    options,
    accounts,
    /** The person in the browser: approves the sign-in Google's page asked for. */
    async approve(authUrl, { account = "alice", deny = false, state } = {}) {
      const q = new URL(authUrl).searchParams;
      if (deny) {
        await fetch(`${q.get("redirect_uri")}/?state=${encodeURIComponent(state ?? q.get("state"))}&error=access_denied`);
        return;
      }
      const approve = new URL("/approve", base);
      for (const k of ["redirect_uri", "state", "code_challenge", "scope"]) approve.searchParams.set(k, q.get(k) ?? "");
      approve.searchParams.set("account", account);
      if (state) approve.searchParams.set("state", state);
      const hop = await fetch(approve, { redirect: "manual" });
      await fetch(hop.headers.get("location"));
    },
    /** The next request matching `match` answers `status` once. */
    failOnce(match, status, reason) {
      fail.push({ match, status, reason });
    },
    /** Drive files of one account, by name. */
    driveFiles(sub = "1001") {
      return [...files.values()].filter((f) => f.owner === sub);
    },
    revokeAll() {
      refresh.clear();
      access.clear();
    },
    expireAccess() {
      for (const v of access.values()) v.exp = 0;
    },
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop())) {
  const port = Number(process.argv[2] ?? 9555);
  const g = await startFakeGoogle({ port, clientId: "ritmo-dev.apps.googleusercontent.com", clientSecret: "dev" });
  console.log(`stand-in Google on ${g.base}`);
}
