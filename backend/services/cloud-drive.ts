/**
 * An account's synced stores in the person's own Google Drive, in ByTune's hidden app folder:
 *
 *  - `<store>.json.gz` per synced store: the same payload ByTune's server used to keep, gzipped.
 *  - `head.json`: an empty file whose appProperties say when each store last changed (`s.<store>`,
 *    milliseconds) and carry the display name (`n`). Every change bumps its version, so another
 *    device learns about it from one cheap metadata read (5 Drive quota units) instead of a listing
 *    (100) or a download (200).
 *
 * Two devices creating the same file at once can leave two copies with one name. The next index
 * folds them into the oldest (the same pick on every device) with the store's own merge, so no
 * device's data is lost, and tells everyone to read it again.
 */
import { gunzipSync as fflateGunzipSync, gzipSync as fflateGzipSync } from "fflate";
import { utf8Decode, utf8Encode } from "../runtime/iso";
import { getPlatformRuntime, hasPlatformRuntime } from "../runtime/types";
import * as drive from "./drive";
import type { CloudRow, CloudStamp, CloudStore } from "./cloud-store";
import { MAX_CLOUD_PAYLOAD_BYTES } from "./cloud-payload";
import { mergeLibrary, mergeListening, mergeListeningHistory, mergeRecentItems, mergeRecentSearches, mergeSettings } from "./sync-merge";
import { SYNCED_STORES } from "../../src/lib/config";

const HEAD = "head.json";
const SUFFIX = ".json.gz";
const NAME_KEY = "n";
const stampKey = (store: string): string => `s.${store}`;
const isStore = (name: string): boolean => (SYNCED_STORES as readonly string[]).includes(name);
/** A head read this recent still describes the cloud for the reads that follow it in one sync. */
const FRESH_MS = 10_000;

/** Two copies of one store, folded the way a sync merges them (the newer one counts as "here"). */
function mergeCopies(store: string, older: unknown, newer: unknown): unknown {
  switch (store) {
    case "library":
      return mergeLibrary(newer, older, {});
    case "listening-signals":
      return mergeListening(newer, older);
    case "listening-history":
      return mergeListeningHistory(newer, older);
    case "recent-searches":
      return mergeRecentSearches(newer, older);
    case "recent-items":
      return mergeRecentItems(newer, older);
    case "settings":
      return mergeSettings(newer, older, {});
    default:
      return newer;
  }
}

const byAge = (a: drive.DriveFile, b: drive.DriveFile): number =>
  a.createdTime === b.createdTime ? (a.id < b.id ? -1 : 1) : a.createdTime < b.createdTime ? -1 : 1;

/** A payload from Drive, or null when the file isn't a readable one (it gets replaced). */
function unpack(buf: Uint8Array): unknown {
  try {
    const maxLen = MAX_CLOUD_PAYLOAD_BYTES + 4096;
    const raw = hasPlatformRuntime()
      ? getPlatformRuntime().compression.gunzipSync(buf, maxLen)
      : fflateGunzipSync(buf);
    if (raw.byteLength > maxLen) return null;
    return JSON.parse(utf8Decode(raw));
  } catch {
    return null;
  }
}

const pack = (payload: unknown): Uint8Array => {
  const bytes = utf8Encode(JSON.stringify(payload));
  return hasPlatformRuntime() ? getPlatformRuntime().compression.gzipSync(bytes) : fflateGzipSync(bytes);
};

export class DriveCloud implements CloudStore {
  readonly kind = "drive" as const;
  private headId: string | null = null;
  private readonly files = new Map<string, drive.DriveFile>();
  private indexed = false;
  private indexing: Promise<void> | null = null;
  /** The head's version this device has caught up with: a different one means another device wrote. */
  private seenVersion: string | null = null;
  private props: { at: number; values: Record<string, string> } | null = null;
  private lastListAt = 0;

  constructor(
    readonly owner: string,
    /** Called when the display name in Drive differs from the last one seen. */
    private readonly onName?: (name: string) => void
  ) {}

  /** Learns which files exist (one listing), folding any duplicates. `force` lists again. */
  private index(force = false): Promise<void> {
    if (this.indexed && !force) return Promise.resolve();
    if (this.indexing) return this.indexing;
    this.indexing = (async () => {
      const all = await drive.listFiles();
      this.lastListAt = Date.now();
      const heads = all.filter((f) => f.name === HEAD).sort(byAge);
      const stores = new Map<string, drive.DriveFile[]>();
      for (const f of all) {
        if (!f.name.endsWith(SUFFIX)) continue;
        const store = f.name.slice(0, -SUFFIX.length);
        if (!isStore(store)) continue;
        stores.set(store, [...(stores.get(store) ?? []), f]);
      }
      this.headId = heads[0]?.id ?? null;
      this.files.clear();
      const folded: string[] = [];
      for (const [store, copies] of stores) {
        copies.sort(byAge);
        this.files.set(store, copies[0]);
        if (copies.length > 1) {
          await this.fold(store, copies);
          folded.push(store);
        }
      }
      if (heads.length > 1) await this.foldHeads(heads);
      // A folded store now holds every copy's data: everyone reads it again.
      if (folded.length > 0) {
        const at = String(Date.now());
        await this.patchHead(Object.fromEntries(folded.map((s) => [stampKey(s), at])), true);
      }
      this.indexed = true;
    })().finally(() => {
      this.indexing = null;
    });
    return this.indexing;
  }

  private async fold(store: string, copies: drive.DriveFile[]): Promise<void> {
    const keep = copies[0];
    const byChange = [...copies].sort((a, b) => (a.modifiedTime < b.modifiedTime ? -1 : a.modifiedTime > b.modifiedTime ? 1 : 0));
    let merged: unknown = null;
    for (const copy of byChange) {
      const payload = unpack(await drive.download(copy.id));
      if (payload == null) continue;
      merged = merged == null ? payload : mergeCopies(store, merged, payload);
    }
    if (merged != null) this.files.set(store, await drive.updateFile(keep.id, { content: pack(merged) }));
    for (const extra of copies.slice(1)) await drive.deleteFile(extra.id);
  }

  private async foldHeads(heads: drive.DriveFile[]): Promise<void> {
    const values: Record<string, string> = {};
    const byChange = [...heads].sort((a, b) => (a.modifiedTime < b.modifiedTime ? -1 : 1));
    for (const h of byChange) {
      for (const [k, v] of Object.entries(h.appProperties ?? {})) {
        if (k === NAME_KEY) values[k] = v; // the newest head's name
        else if (!values[k] || Number(v) > Number(values[k])) values[k] = v;
      }
    }
    const kept = await drive.updateFile(heads[0].id, { appProperties: values });
    this.seenVersion = null; // whatever this device saw before may be gone
    this.headId = kept.id;
    for (const extra of heads.slice(1)) await drive.deleteFile(extra.id);
  }

  /** `listed`: the caller has just listed the folder (index), so there's no need to look again. */
  private async patchHead(values: Record<string, string>, listed = false): Promise<void> {
    // Before making a head, look again: another device (or ByTune window) may have made one since.
    if (!this.headId && !listed) await this.index(true);
    let head: drive.DriveFile | null = null;
    if (this.headId) {
      try {
        head = await drive.updateFile(this.headId, { appProperties: values });
      } catch (err) {
        if (!(err instanceof drive.DriveError && err.status === 404)) throw err;
        this.headId = null; // removed elsewhere: make a new one
      }
    }
    if (!head) head = await drive.createFile(HEAD, new Uint8Array(0), values);
    this.headId = head.id;
    this.seenVersion = head.version;
    this.props = { at: Date.now(), values: { ...(this.props?.values ?? {}), ...(head.appProperties ?? values) } };
  }

  /** The head's properties; a read within the last few seconds is reused. */
  private async headProps(fresh = false): Promise<Record<string, string>> {
    if (!fresh && this.props && Date.now() - this.props.at < FRESH_MS) return this.props.values;
    await this.index();
    if (!this.headId) return {};
    let head: drive.DriveFile;
    try {
      head = await drive.getFile(this.headId, "id,version,appProperties");
    } catch (err) {
      if (!(err instanceof drive.DriveError && err.status === 404)) throw err;
      await this.index(true);
      if (!this.headId) return {};
      head = await drive.getFile(this.headId, "id,version,appProperties");
    }
    this.seenVersion = head.version;
    const values = head.appProperties ?? {};
    this.props = { at: Date.now(), values };
    if (values[NAME_KEY]) this.onName?.(values[NAME_KEY]);
    return values;
  }

  async stamps(): Promise<CloudStamp[]> {
    await this.index();
    let values = await this.headProps(true);
    // A store the head names that this device hasn't seen a file for was just made elsewhere.
    if (SYNCED_STORES.some((s) => values[stampKey(s)] && !this.files.has(s))) {
      await this.index(true);
      values = await this.headProps(true);
    }
    const out: CloudStamp[] = [];
    for (const store of SYNCED_STORES) {
      const file = this.files.get(store);
      if (!file) continue;
      // A file whose stamp never reached the head (an upload cut short) dates from its own change.
      const ms = Number(values[stampKey(store)]) || Date.parse(file.modifiedTime);
      if (Number.isFinite(ms)) out.push({ store_name: store, updated_at: new Date(ms).toISOString() });
    }
    return out;
  }

  async read(names?: string[]): Promise<CloudRow[]> {
    await this.index();
    const values = await this.headProps();
    const out: CloudRow[] = [];
    for (const store of names ?? [...this.files.keys()]) {
      const file = this.files.get(store);
      if (!file) continue;
      let buf: Uint8Array;
      try {
        buf = await drive.download(file.id);
      } catch (err) {
        if (err instanceof drive.DriveError && err.status === 404) {
          this.indexed = false; // gone: the next sync lists again
          continue;
        }
        throw err;
      }
      const ms = Number(values[stampKey(store)]) || Date.parse(file.modifiedTime);
      out.push({ store_name: store, payload: unpack(buf), updated_at: new Date(ms).toISOString() });
    }
    return out;
  }

  async write(rows: Array<{ store_name: string; payload: unknown }>, stamp: string): Promise<void> {
    await this.index();
    const at = String(Date.parse(stamp));
    const values: Record<string, string> = {};
    for (const row of rows) {
      if (!isStore(row.store_name)) continue;
      const content = pack(row.payload);
      const file = this.files.get(row.store_name);
      let saved: drive.DriveFile | null = null;
      if (file) {
        try {
          saved = await drive.updateFile(file.id, { content });
        } catch (err) {
          if (!(err instanceof drive.DriveError && err.status === 404)) throw err;
        }
      }
      if (!saved) saved = await drive.createFile(`${row.store_name}${SUFFIX}`, content);
      this.files.set(row.store_name, saved);
      values[stampKey(row.store_name)] = at;
    }
    if (Object.keys(values).length > 0) await this.patchHead(values);
  }

  /**
   * Whether another device changed something since this one last looked: one metadata read of the
   * head. Before any device has written there's no head; then a listing, at most once a minute.
   */
  async changed(): Promise<boolean> {
    if (!this.headId) {
      if (this.indexed && Date.now() - this.lastListAt < 60_000) return false;
      await this.index(true);
      return !!this.headId;
    }
    let version: string;
    try {
      version = (await drive.getFile(this.headId, "version")).version;
    } catch (err) {
      if (!(err instanceof drive.DriveError && err.status === 404)) throw err;
      await this.index(true);
      return true;
    }
    return version !== this.seenVersion;
  }

  /** True when this Drive already holds a ByTune library. */
  async hasData(): Promise<boolean> {
    await this.index(true);
    return this.files.size > 0;
  }

  /** The display name kept with the library in Drive. */
  async name(): Promise<string | null> {
    return (await this.headProps())[NAME_KEY] ?? null;
  }

  /** Saves the display name with the library (at most 30 characters: always within Drive's 124-byte property). */
  async setName(name: string): Promise<void> {
    await this.index();
    await this.patchHead({ [NAME_KEY]: name });
  }

  /** Removes everything ByTune keeps in this Drive. */
  async clear(): Promise<void> {
    for (const f of await drive.listFiles()) await drive.deleteFile(f.id);
    this.headId = null;
    this.files.clear();
    this.props = null;
    this.seenVersion = null;
    this.indexed = false;
  }
}
