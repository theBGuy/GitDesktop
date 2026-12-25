import { normPath } from "@/lib/git/path";
import { norm } from "@/lib/repo-key";

// The tab list's pure half: the entry shape, the on-disk parse and one function
// per change. Every change takes a list and returns one, so the store can apply
// the same change to its in-memory view and to the list it re-reads from disk.
// Identities and paths are stored verbatim and compared under normPath.

export interface RepoTabEntry {
  /** Worktree-stable repository key: repoIdentityStrict's output, verbatim. */
  identity: string;
  /** The repository's MAIN checkout or, when none is known, the checkout the tab was
   *  made from. Which checkout a pick opens is the caller's lookup (the last-checkout
   *  record), never this field alone. */
  path: string;
  /** That checkout's name; the strip applies the user's alias at render. */
  name: string;
}

export type TabChange = (
  tabs: readonly RepoTabEntry[],
) => readonly RepoTabEntry[];

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v !== "";

/** The stored `tabs` value, entry by entry: a malformed entry, or one repeating
 *  an earlier entry's identity, is skipped and the rest keep their order. Anything
 *  but an array reads as no tabs. */
export function parseTabs(value: unknown): RepoTabEntry[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const tabs: RepoTabEntry[] = [];
  for (const item of value) {
    if (item == null || typeof item !== "object" || Array.isArray(item))
      continue;
    const { identity, path, name } = item as Record<string, unknown>;
    if (!nonEmpty(identity) || !nonEmpty(path) || !nonEmpty(name)) continue;
    const key = normPath(identity);
    if (seen.has(key)) continue;
    seen.add(key);
    tabs.push({ identity, path, name });
  }
  return tabs;
}

export function sameTab(a: RepoTabEntry, b: RepoTabEntry): boolean {
  return a.identity === b.identity && a.path === b.path && a.name === b.name;
}

export function sameTabs(
  a: readonly RepoTabEntry[],
  b: readonly RepoTabEntry[],
): boolean {
  return a.length === b.length && a.every((t, i) => sameTab(t, b[i]));
}

/** The tab whose identity matches `identity` under normPath. */
export function tabWithIdentity(
  tabs: readonly RepoTabEntry[],
  identity: string,
): RepoTabEntry | undefined {
  const key = normPath(identity);
  return tabs.find((t) => normPath(t.identity) === key);
}

/** The last path segment, split on either slash; the same rule as the folder
 *  names in last-checkout/resolve.ts and stores/notifications.ts. */
export function folderName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? "";
}

/** Appends `entry` unless its repository already has a tab. A tab with the
 *  entry's identity is kept unchanged; a tab at the entry's main path under
 *  another identity takes the entry's identity in place (one tab per folder). */
export function insertOrHeal(entry: RepoTabEntry): TabChange {
  return (tabs) => {
    if (tabWithIdentity(tabs, entry.identity)) return tabs;
    const at = normPath(entry.path);
    const i = tabs.findIndex((t) => normPath(t.path) === at);
    if (i === -1) return [...tabs, entry];
    return tabs.map((t, j) =>
      j === i ? { ...t, identity: entry.identity } : t,
    );
  };
}

/** Whether a tab names its repository's Git folder instead of a checkout. */
export function namesGitFolder(tab: RepoTabEntry): boolean {
  return normPath(tab.path) === normPath(tab.identity);
}

/** Gives `entry`'s identity's tab `entry`'s path and name in place, while the tab's
 *  folder is still `from`, the one the caller judged. The stored identity keeps its own
 *  spelling, which cells and marks key on. Changes nothing (returns `tabs` itself) when
 *  `entry` names `from` or the Git folder, or when another tab already has its folder:
 *  one tab per folder. */
export function healTab(entry: RepoTabEntry, from: string): TabChange {
  return (tabs) => {
    const tab = tabWithIdentity(tabs, entry.identity);
    const judged = normPath(from);
    const at = normPath(entry.path);
    if (!tab || normPath(tab.path) !== judged) return tabs;
    if (at === judged || namesGitFolder(entry)) return tabs;
    if (tabs.some((t) => t !== tab && normPath(t.path) === at)) return tabs;
    return tabs.map((t) =>
      t === tab ? { ...t, path: entry.path, name: entry.name } : t,
    );
  };
}

export function closeTab(identity: string): TabChange {
  return (tabs) => {
    const key = normPath(identity);
    const next = tabs.filter((t) => normPath(t.identity) !== key);
    return next.length === tabs.length ? tabs : next;
  };
}

/** Closes the tab whose own folder is `path` (normPath); a folder no tab has
 *  removes nothing. */
export function closeTabAt(path: string): TabChange {
  return (tabs) => {
    const at = normPath(path);
    const next = tabs.filter((t) => normPath(t.path) !== at);
    return next.length === tabs.length ? tabs : next;
  };
}

/** Keeps only `identity`'s tab; an identity with no tab removes nothing. */
export function closeOtherTabs(identity: string): TabChange {
  return (tabs) => {
    const kept = tabWithIdentity(tabs, identity);
    if (!kept || tabs.length === 1) return tabs;
    return [kept];
  };
}

/** `toIndex` is the tab's index after the move, truncated and clamped to the
 *  list; NaN moves nothing. */
export function moveTab(identity: string, toIndex: number): TabChange {
  return (tabs) => {
    if (Number.isNaN(toIndex)) return tabs;
    const key = normPath(identity);
    const from = tabs.findIndex((t) => normPath(t.identity) === key);
    if (from === -1) return tabs;
    const to = Math.min(Math.max(Math.trunc(toIndex), 0), tabs.length - 1);
    if (to === from) return tabs;
    const next = tabs.filter((_, i) => i !== from);
    next.splice(to, 0, tabs[from]);
    return next;
  };
}

/** Replaces `fromIdentity`'s tab with `entry` at the same index. Changes nothing
 *  (returns `tabs` itself) when no tab has `fromIdentity`, or when any tab already
 *  has `entry`'s identity or main path: one tab per repository and per folder. */
export function retargetTab(
  fromIdentity: string,
  entry: RepoTabEntry,
): TabChange {
  return (tabs) => {
    const key = normPath(fromIdentity);
    const i = tabs.findIndex((t) => normPath(t.identity) === key);
    if (i === -1 || tabWithIdentity(tabs, entry.identity)) return tabs;
    const at = normPath(entry.path);
    if (tabs.some((t) => normPath(t.path) === at)) return tabs;
    return tabs.map((t, j) => (j === i ? entry : t));
  };
}

/** Each tab's cell number in `next`, by index. A tab keeps the number its identity
 *  had in `prev`; when `move` names a re-point (`from` listed in `prev` and absent from
 *  `next`, `to` listed in `next` and absent from `prev`), `to` takes `from`'s number;
 *  every other tab takes `mint()`. Identities compare under normPath. A number is
 *  handed to at most one tab, and an identity absent from `prev` is a new cell unless
 *  `move` names it as `to`. */
export function carryCells(
  prev: readonly RepoTabEntry[],
  prevCells: readonly number[],
  next: readonly RepoTabEntry[],
  move: { from: string; to: string } | null,
  mint: () => number,
): number[] {
  const byIdentity = new Map<string, number>();
  prev.forEach((t, i) => {
    const key = normPath(t.identity);
    const cell = prevCells[i];
    if (cell !== undefined && !byIdentity.has(key)) byIdentity.set(key, cell);
  });
  if (move !== null) {
    const from = normPath(move.from);
    const to = normPath(move.to);
    const listedIn = (tabs: readonly RepoTabEntry[], key: string) =>
      tabs.some((t) => normPath(t.identity) === key);
    const cell = byIdentity.get(from);
    if (
      cell !== undefined &&
      !listedIn(next, from) &&
      listedIn(next, to) &&
      !listedIn(prev, to)
    ) {
      byIdentity.delete(from);
      byIdentity.set(to, cell);
    }
  }
  return next.map((t) => {
    const key = normPath(t.identity);
    const cell = byIdentity.get(key);
    if (cell === undefined) return mint();
    byIdentity.delete(key);
    return cell;
  });
}

/** Moves a relocated repository's tab to `moved`, its new main folder. A tab
 *  matches by an identity in either on-disk form of the old path (the relocate
 *  migration's rule, under `norm`) or by its own path. The first match takes
 *  `moved` and, when given, `newKey`; later matches collapse into it. When the
 *  new folder already has a tab (by `newKey` or by main path), that tab stays
 *  as it is and every match goes: one tab per repository and per folder. */
export function rehomeTabs(
  oldPath: string,
  moved: { path: string; name: string },
  newKey: string | null,
): TabChange {
  const raw = norm(oldPath);
  const dotGit = `${raw}/.git`;
  const isMoved = (t: RepoTabEntry) => {
    const id = norm(t.identity);
    return id === dotGit || id === raw || norm(t.path) === raw;
  };
  return (tabs) => {
    const first = tabs.findIndex(isMoved);
    if (first === -1) return tabs;
    const at = normPath(moved.path);
    const key = newKey === null ? null : normPath(newKey);
    const taken = tabs.some(
      (t) =>
        !isMoved(t) &&
        (normPath(t.path) === at || normPath(t.identity) === key),
    );
    const next: RepoTabEntry[] = [];
    tabs.forEach((t, i) => {
      if (!isMoved(t)) next.push(t);
      else if (i === first && !taken)
        next.push({
          identity: newKey ?? t.identity,
          path: moved.path,
          name: moved.name,
        });
    });
    return sameTabs(next, tabs) ? tabs : next;
  };
}
