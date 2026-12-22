/**
 * Pure filesystem-path helpers shared by the main process and the renderer's
 * Local Music view. No Node/host imports here: the renderer bundles this
 * file (it can only import src/shared/api.ts as *types*), so both
 * sides must agree on folder scoping without pulling node's path module in.
 */

/**
 * True when `child` is `root` itself or lives anywhere inside it. Back- and
 * forward-slash roots (e.g. stored by older versions) compare equal, and
 * matching is case-insensitive as Windows and macOS name files, so a folder
 * can never claim the same file twice under different casing. (On Linux two
 * folders differing only in case would read as one here; which file is which
 * keeps its case there: local-library.ts caseKey.)
 */
export function isUnderPath(child: string, root: string): boolean {
  const c = String(child ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const r = String(root ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (!c || !r) return false;
  if (c === r) return true;
  return c.startsWith(r + "/");
}

/** An imported folder, as far as which files it holds goes. */
export interface ScopedFolder {
  path: string;
  /** subfolders removed from ByTune on their own: no longer this folder's */
  skip?: string[];
}

/** True when the folder holds this file: inside it, and not in a subfolder removed from it. */
export function folderHolds(folder: ScopedFolder, file: string): boolean {
  return isUnderPath(file, folder.path) && !(folder.skip ?? []).some((s) => isUnderPath(file, s));
}

/**
 * Local Music's folder collections, each with the files it shows. A file shows in the deepest
 * imported folder that holds it, so a picked parent (imported along with its subfolders) shows only
 * what none of them holds, such as songs loose in it. A parent that shows nothing of its own only
 * contains other imported folders, and isn't a collection itself.
 */
export function folderCollections<F extends ScopedFolder, T extends { path: string }>(
  folders: F[],
  files: T[]
): { folder: F; files: T[] }[] {
  const shown = new Map<F, T[]>(folders.map((f) => [f, []]));
  for (const file of files) {
    let deepest: F | null = null;
    for (const f of folders) {
      if (folderHolds(f, file.path) && (!deepest || f.path.length > deepest.path.length)) deepest = f;
    }
    if (deepest) shown.get(deepest)?.push(file);
  }
  return folders
    .map((folder) => ({ folder, files: shown.get(folder) ?? [] }))
    .filter(({ folder, files }) => files.length > 0 || !folders.some((g) => g !== folder && isUnderPath(g.path, folder.path)));
}
