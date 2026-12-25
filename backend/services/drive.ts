/**
 * Google Drive's REST API (v3), limited to ByTune's hidden app folder (`appDataFolder`, scope
 * drive.appdata): ByTune can't see or touch anything else in the person's Drive.
 *
 * Every call carries a fresh access token (google-auth.ts). Google's "slow down" answers (429, 5xx
 * and the rate-limit 403s) are retried with exponential backoff; a 401 refreshes the token once.
 */
import { concatBytes, runtimeFetch, utf8Encode } from "../runtime/iso";
import * as google from "./google-auth";

const base = {
  api: "https://www.googleapis.com/drive/v3",
  upload: "https://www.googleapis.com/upload/drive/v3",
};
let wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Tests and the dev build's stand-in Drive point these elsewhere. */
export function configureForTest(next: { api?: string; upload?: string; wait?: (ms: number) => Promise<void> }): void {
  if (next.api) base.api = next.api;
  if (next.upload) base.upload = next.upload;
  if (next.wait) wait = next.wait;
}

export interface DriveFile {
  id: string;
  name: string;
  version: string;
  createdTime: string;
  modifiedTime: string;
  appProperties?: Record<string, string>;
}

export const FILE_FIELDS = "id,name,version,createdTime,modifiedTime,appProperties";
const RETRIES = 4;

export class DriveError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "DriveError";
  }
}

/** Google's reason for a 403: only the rate limits are worth another try. */
async function rateLimited(res: Response): Promise<boolean> {
  try {
    const body = (await res.clone().json()) as { error?: { errors?: Array<{ reason?: string }> } };
    return (body.error?.errors ?? []).some((e) => e.reason === "rateLimitExceeded" || e.reason === "userRateLimitExceeded");
  } catch {
    return false;
  }
}

async function call(method: string, url: string, init: { body?: BodyInit; headers?: Record<string, string> } = {}): Promise<Response> {
  let refreshed = false;
  for (let attempt = 0; ; attempt++) {
    const token = await google.accessToken();
    let res: Response;
    try {
      res = await runtimeFetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...init.headers },
        body: init.body,
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      if (attempt < RETRIES) {
        await wait(backoff(attempt));
        continue;
      }
      throw new DriveError("Couldn't reach Google Drive. Check your connection.", 0);
    }
    if (res.status === 401 && !refreshed) {
      refreshed = true;
      google.forgetAccessToken();
      continue;
    }
    const retry = res.status === 429 || res.status >= 500 || (res.status === 403 && (await rateLimited(res)));
    if (retry && attempt < RETRIES) {
      await wait(backoff(attempt));
      continue;
    }
    if (!res.ok) {
      if (res.status === 403 && (await res.clone().text()).includes("storageQuotaExceeded")) {
        throw new DriveError("Your Google Drive is full, so ByTune can't save your library there.", 403);
      }
      throw new DriveError(retry ? "Google Drive is busy. ByTune will try again shortly." : `Google Drive answered ${res.status}.`, res.status);
    }
    return res;
  }
}

/** 1 s, 2 s, 4 s, 8 s (+ up to a second of jitter so devices don't retry in step). */
const backoff = (attempt: number): number => 1000 * 2 ** attempt + Math.floor(Math.random() * 1000);

/** Every file in ByTune's app folder. */
export async function listFiles(): Promise<DriveFile[]> {
  const out: DriveFile[] = [];
  let page = "";
  do {
    const q = new URLSearchParams({ spaces: "appDataFolder", pageSize: "100", fields: `nextPageToken,files(${FILE_FIELDS})`, ...(page ? { pageToken: page } : {}) });
    const body = (await (await call("GET", `${base.api}/files?${q}`)).json()) as { files?: DriveFile[]; nextPageToken?: string };
    out.push(...(body.files ?? []));
    page = body.nextPageToken ?? "";
  } while (page);
  return out;
}

/** One file's metadata (fields as asked: a version check asks for "version" only). */
export async function getFile(id: string, fields = FILE_FIELDS): Promise<DriveFile> {
  return (await (await call("GET", `${base.api}/files/${encodeURIComponent(id)}?fields=${encodeURIComponent(fields)}`)).json()) as DriveFile;
}

/** One file's content. */
export async function download(id: string): Promise<Uint8Array> {
  return new Uint8Array(await (await call("GET", `${base.api}/files/${encodeURIComponent(id)}?alt=media`)).arrayBuffer());
}

/** Metadata and content in one request (Drive's multipart upload). */
function multipart(metadata: object, content: Uint8Array): { body: ArrayBuffer; type: string } {
  const boundary = `bytune-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const body = concatBytes(
    utf8Encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`),
    content,
    utf8Encode(`\r\n--${boundary}--`),
  );
  return { body: body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer, type: `multipart/related; boundary=${boundary}` };
}

/** A new file in the app folder. */
export async function createFile(name: string, content: Uint8Array, appProperties?: Record<string, string>): Promise<DriveFile> {
  const { body, type } = multipart({ name, parents: ["appDataFolder"], mimeType: "application/octet-stream", ...(appProperties ? { appProperties } : {}) }, content);
  const res = await call("POST", `${base.upload}/files?uploadType=multipart&fields=${encodeURIComponent(FILE_FIELDS)}`, { body, headers: { "Content-Type": type } });
  return (await res.json()) as DriveFile;
}

/** New content and/or properties for a file (properties not named are kept). */
export async function updateFile(id: string, change: { content?: Uint8Array; appProperties?: Record<string, string> }): Promise<DriveFile> {
  const metadata = change.appProperties ? { appProperties: change.appProperties } : {};
  if (change.content) {
    const { body, type } = multipart(metadata, change.content);
    const res = await call("PATCH", `${base.upload}/files/${encodeURIComponent(id)}?uploadType=multipart&fields=${encodeURIComponent(FILE_FIELDS)}`, { body, headers: { "Content-Type": type } });
    return (await res.json()) as DriveFile;
  }
  const res = await call("PATCH", `${base.api}/files/${encodeURIComponent(id)}?fields=${encodeURIComponent(FILE_FIELDS)}`, {
    body: JSON.stringify(metadata),
    headers: { "Content-Type": "application/json; charset=UTF-8" },
  });
  return (await res.json()) as DriveFile;
}

/** Removes a file for good (app-folder files skip the bin). A file already gone counts as removed. */
export async function deleteFile(id: string): Promise<void> {
  try {
    await call("DELETE", `${base.api}/files/${encodeURIComponent(id)}`);
  } catch (err) {
    if (err instanceof DriveError && err.status === 404) return;
    throw err;
  }
}
