import type { FileEntry } from "@/lib/git/types";

/**
 * One entry per path, at its first record's position. git status lists a
 * staged deletion whose file is back as two records (the deletion, then the
 * untracked file), while every row here is identified by its path; each side
 * comes from the record that carries it.
 */
export function mergeSamePathEntries(
  entries: readonly FileEntry[],
): FileEntry[] {
  const byPath = new Map<string, FileEntry>();
  for (const e of entries) {
    const seen = byPath.get(e.path);
    if (!seen) {
      byPath.set(e.path, e);
      continue;
    }
    const merged: FileEntry = {
      path: seen.path,
      staged: seen.staged ?? e.staged,
      unstaged: seen.unstaged ?? e.unstaged,
    };
    const origPath = seen.origPath ?? e.origPath;
    if (origPath !== undefined) merged.origPath = origPath;
    const submodule = seen.submodule ?? e.submodule;
    if (submodule !== undefined) merged.submodule = submodule;
    byPath.set(e.path, merged);
  }
  return [...byPath.values()];
}
