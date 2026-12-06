import { folderKey } from "@/lib/git/worktree-default-path";
import { isWindows } from "@/lib/hotkeys/binding";

/** What a dock task row is labelled from: its run's folder and repository name. */
export interface TaskRowFolder {
  folder: string;
  repoName: string;
}

/** A folder's path segments, by the host's separators: `\` separates only on
 *  Windows. Empty segments (a leading `/`, doubled or trailing separators) drop. */
function segments(folder: string, windows: boolean): string[] {
  return folder.split(windows ? /[/\\]/ : "/").filter((s) => s !== "");
}

/** The last `n` segments, written with "/". */
const tail = (parts: string[], n: number) => parts.slice(-n).join("/");

/**
 * Each row's folder label, in input order. A row's label is its repository name,
 * unless another row with the same name (case-insensitive) runs in a different
 * folder; each such row then takes the shortest trailing path that no other row of
 * its name ends in, compared case-insensitively (its whole path when none does).
 */
export function taskRowLabels(
  rows: readonly TaskRowFolder[],
  windows = isWindows,
): string[] {
  const parsed = rows.map((row) => ({
    ...row,
    name: row.repoName.toLowerCase(),
    key: folderKey(row.folder),
    parts: segments(row.folder, windows),
  }));
  return parsed.map((row) => {
    const others = parsed.filter(
      (o) => o.name === row.name && o.key !== row.key,
    );
    if (others.length === 0) return row.repoName;
    for (let n = 1; n <= row.parts.length; n++) {
      const mine = tail(row.parts, n).toLowerCase();
      if (others.every((o) => tail(o.parts, n).toLowerCase() !== mine))
        return tail(row.parts, n);
    }
    return row.parts.join("/");
  });
}
