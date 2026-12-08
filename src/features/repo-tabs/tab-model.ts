// Import-free on purpose: scripts/repo-tab-model.test.mjs imports this file
// straight from src/ under Node's type stripping, which resolves no aliases.

/** One tab as the strip renders it. Keyed by `identity`, never a path. */
export interface TabView {
  identity: string;
  /** The main recents row's alias, else the tab's own name. */
  name: string;
  /** Null only when the bare name is a label no other tab shows. The label is
   *  the name, a space, then this; no two tabs of one list share a label as
   *  shown (whitespace runs read as one space, the ends as none). The last
   *  candidate is the tab's strip position, `(n)`, which a reorder renumbers. */
  suffix: string | null;
  /** The matching recents row's own spelling, else the tab's path: picks and
   *  hint reads share the row's cache entries. */
  rowPath: string;
}

/** The same fold as `normPath` in src/lib/git/path.ts, which this file can't import. */
function fold(path: string): string {
  return path.replace(/\\/g, "/").toLowerCase();
}

/** A hidden tab's two marks as its watcher last wrote them. `count` is null
 *  while the folder's status has no answer or its latest read failed. */
export interface TabMark {
  count: number | null;
  unread: number;
  tasksFinished: number;
}

/** The count as the tab shows it; past 99 the title and description carry the
 *  exact number. */
export function countMarkText(count: number): string {
  return count > 99 ? "99+" : String(count);
}

/** The dot's two counts for one tab: unread inbox rows of its repository that
 *  arrived after `since`, and its finished runs not acknowledged at the
 *  boundary. A row with a `repoId` matches by identity alone; one without
 *  matches when its `repoPath` is one of `folders`. Every compare is folded. */
export function tabDotCounts(input: {
  identity: string;
  folders: readonly string[];
  since: number;
  ackedRuns: ReadonlySet<number>;
  rows: readonly {
    read: boolean;
    ts: number;
    kind: string;
    repoPath: string;
    repoId?: string;
  }[];
  hiddenKinds: ReadonlySet<string> | null;
  runs: readonly { token: number; identity: string | undefined }[];
}): { unread: number; tasksFinished: number } {
  const own = fold(input.identity);
  const folders = new Set(input.folders.map(fold));
  let unread = 0;
  for (const row of input.rows) {
    if (row.read || !(row.ts > input.since)) continue;
    if (input.hiddenKinds?.has(row.kind)) continue;
    const mine =
      row.repoId === undefined
        ? folders.has(fold(row.repoPath))
        : fold(row.repoId) === own;
    if (mine) unread++;
  }
  let tasksFinished = 0;
  for (const run of input.runs) {
    if (run.identity === undefined || fold(run.identity) !== own) continue;
    if (!input.ackedRuns.has(run.token)) tasksFinished++;
  }
  return { unread, tasksFinished };
}

/** The folders above the path's own, outermost first, as the path spells them. */
function ancestorFolders(path: string): string[] {
  const parts = path.replace(/\\/g, "/").replace(/\/+$/, "").split("/");
  parts.pop();
  return parts;
}

/** The last `length` ancestors joined with "/", or all of them when fewer. */
function ancestorRun(ancestors: readonly string[], length: number): string {
  return ancestors.slice(-length).join("/");
}

/** The shortest run ending at the parent that no other tab of the group shares
 *  at that length. Runs compare as exact strings, since the label is what must
 *  differ; length 1 is the parent folder's name. */
function distinctRun(
  own: readonly string[],
  others: readonly (readonly string[])[],
): string {
  const longest = Math.max(own.length, ...others.map((o) => o.length));
  for (let length = 1; length <= longest; length++) {
    const run = ancestorRun(own, length);
    if (!others.some((o) => ancestorRun(o, length) === run)) return run;
  }
  return own.join("/");
}

/** The nearest ancestor's name that every other member lacks at that depth (a
 *  member with no ancestor there differs); null when none does. A root's empty
 *  name is no name. For a group whose parents all differ, the parent's name. */
function distinctAncestor(
  own: readonly string[],
  others: readonly (readonly string[])[],
): string | null {
  for (let depth = 1; depth <= own.length; depth++) {
    const name = own[own.length - depth];
    if (name === undefined || name === "") continue;
    if (others.every((o) => o[o.length - depth] !== name)) return name;
  }
  return null;
}

/** The folder's own path with forward slashes, trailing ones dropped unless the
 *  path is a root. */
function slashPath(path: string): string {
  const slashed = path.replace(/\\/g, "/");
  return /^([A-Za-z]:)?\/+$/.test(slashed)
    ? slashed
    : slashed.replace(/\/+$/, "");
}

/** A label as it shows: whitespace runs read as one space, the ends as none. */
function shown(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Each tab's suffix: all start bare, and while two labels are the same as
 *  shown, every tab in such a collision that has a next candidate moves to it.
 *  It ends with no shared label left: the last candidate ends in the tab's
 *  position, so two tabs out of candidates never read alike. */
function suffixes(
  tabs: readonly { name: string; path: string }[],
): (string | null)[] {
  const ancestors = tabs.map((tab) => ancestorFolders(tab.path));
  const candidates = tabs.map((tab, k) => {
    const others = ancestors.filter(
      (_, m) => m !== k && tabs[m]?.name === tab.name,
    );
    const own = ancestors[k] ?? [];
    const near = distinctAncestor(own, others);
    const list: (string | null)[] = [null];
    if (near !== null) list.push(near);
    list.push(
      distinctRun(own, others) || null,
      slashPath(tab.path),
      `(${k + 1})`,
    );
    return list;
  });
  const at = tabs.map(() => 0);
  const suffix = (k: number): string | null =>
    candidates[k]?.[at[k] ?? 0] ?? null;
  const label = (k: number): string => {
    const s = suffix(k);
    const name = tabs[k]?.name ?? "";
    return shown(s === null ? name : `${name} ${s}`);
  };
  for (;;) {
    const labels = at.map((_, k) => label(k));
    const count = new Map<string, number>();
    for (const l of labels) count.set(l, (count.get(l) ?? 0) + 1);
    const moving = at.flatMap((index, k) =>
      index < (candidates[k]?.length ?? 0) - 1 &&
      (count.get(labels[k] ?? "") ?? 0) > 1
        ? [k]
        : [],
    );
    if (moving.length === 0) break;
    for (const k of moving) at[k] = (at[k] ?? 0) + 1;
  }
  return tabs.map((_, k) => suffix(k));
}

export function tabViews(
  tabs: readonly { identity: string; path: string; name: string }[],
  recents:
    | readonly { path: string; name: string; alias?: string }[]
    | undefined,
): TabView[] {
  const rows = recents ?? [];
  const base = tabs.map((tab) => {
    const at = fold(tab.path);
    const row = rows.find((r) => fold(r.path) === at);
    return {
      identity: tab.identity,
      name: row?.alias?.trim() || tab.name,
      path: tab.path,
      rowPath: row ? row.path : tab.path,
    };
  });
  const found = suffixes(base);
  return base.map(({ identity, name, rowPath }, i) => ({
    identity,
    name,
    suffix: found[i] ?? null,
    rowPath,
  }));
}

/** A tab cell's minimum width in rem; also the cell class's `min-w`. */
export const TAB_MIN_REM = 6;
/** The + button's width in rem. */
export const PLUS_REM = 2;
/** The provisional slot's minimum width in rem. */
export const SLOT_MIN_REM = 6;
/** The "N more" button's width in rem. */
export const MORE_REM = 5;

/** Which tabs show and which fold into "N more". The slot and + never fold, and
 *  the current tab always shows, taking the last visible cell when past the cut. */
export function foldTabs(input: {
  width: number | null;
  rem: number;
  count: number;
  currentIndex: number;
  hasSlot: boolean;
}): { visible: number[]; folded: number[] } {
  const { width, rem, count, currentIndex, hasSlot } = input;
  const all = Array.from({ length: count }, (_, i) => i);
  if (width === null || count === 0) return { visible: all, folded: [] };
  const fixed = (PLUS_REM + (hasSlot ? SLOT_MIN_REM : 0)) * rem;
  const cell = TAB_MIN_REM * rem;
  if (count * cell + fixed <= width) return { visible: all, folded: [] };
  const fit = Math.floor((width - fixed - MORE_REM * rem) / cell);
  const shown = Math.min(count, Math.max(1, fit));
  const visible = all.slice(0, shown);
  if (currentIndex >= shown && currentIndex < count)
    visible[shown - 1] = currentIndex;
  const kept = new Set(visible);
  return { visible, folded: all.filter((i) => !kept.has(i)) };
}

/** The next or previous tab, wrapping. A base of -1 (no tab) goes to the first
 *  for +1 and the last for -1. -1 with no tabs. */
export function stepTab(
  count: number,
  baseIndex: number,
  delta: 1 | -1,
): number {
  if (count <= 0) return -1;
  if (baseIndex < 0 || baseIndex >= count) return delta === 1 ? 0 : count - 1;
  return (baseIndex + delta + count) % count;
}

/** Roving focus over the strip's items; clamps at both ends. */
export function rovingTarget(
  key: "ArrowLeft" | "ArrowRight" | "Home" | "End",
  index: number,
  count: number,
): number {
  if (count <= 0) return -1;
  const last = count - 1;
  const at = Math.min(Math.max(index, 0), last);
  const next: Record<typeof key, number> = {
    ArrowLeft: Math.max(0, at - 1),
    ArrowRight: Math.min(last, at + 1),
    Home: 0,
    End: last,
  };
  return next[key];
}

/** Where focus goes when a visible tab closes: the next tab on the right, else
 *  the one on the left, else "keep", else "plus", else "outside". */
export function closeFocusTarget(input: {
  visible: readonly string[];
  closing: string;
  hasKeep: boolean;
  hasPlus: boolean;
}): string {
  const { visible, closing, hasKeep, hasPlus } = input;
  const at = visible.indexOf(closing);
  if (at !== -1) {
    const right = visible[at + 1];
    if (right !== undefined) return right;
    const left = visible[at - 1];
    if (left !== undefined) return left;
  }
  if (hasKeep) return "keep";
  if (hasPlus) return "plus";
  return "outside";
}

/** The index of the visible cell under `pointerX`, cells in left-to-right order:
 *  before the first is 0, past the last is the last. -1 with no cells. */
export function dropIndex(
  pointerX: number,
  cells: readonly { left: number; width: number }[],
): number {
  if (cells.length === 0) return -1;
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    if (cell !== undefined && pointerX < cell.left + cell.width) return i;
  }
  return cells.length - 1;
}
