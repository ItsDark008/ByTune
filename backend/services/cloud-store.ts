/**
 * Where a signed-in account's synced stores live: the person's own Google Drive (cloud-drive.ts),
 * or, for accounts that haven't moved yet, ByTune's server (Supabase, in sync.ts). The sync engine
 * only talks to this shape, so both behave the same: timestamps first, payloads only when needed.
 */
export interface CloudStamp {
  store_name: string;
  updated_at: string;
}

export interface CloudRow {
  store_name: string;
  payload: unknown;
  updated_at?: string;
}

export interface CloudStore {
  readonly kind: "drive" | "supabase";
  /** The account this cloud belongs to (sync-meta's lastUserId). */
  readonly owner: string;
  /** Each synced store's last update time. */
  stamps(): Promise<CloudStamp[]>;
  /** The payloads of these stores, or of every store when `names` is left out. Not yet validated. */
  read(names?: string[]): Promise<CloudRow[]>;
  /** Uploads these payloads together, all stamped with the same time. */
  write(rows: Array<{ store_name: string; payload: unknown }>, stamp: string): Promise<void>;
}
