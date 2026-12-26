import { withAppStoreLock } from "@/lib/app-store-lock";
import { validateRepo } from "@/lib/git/api";
import { normPath } from "@/lib/git/path";
import {
  peekRepoIdentity,
  repoIdentityStrict,
  repoIdentityUnmemoized,
} from "@/lib/git/repo-identity";
import { listUserWorktrees, type UserWorktree } from "@/lib/git/worktree";
import { isBareMainRow } from "@/lib/git/worktree-default-path";
import {
  memoizedStoreLoader,
  reloadToleratingEmptyStore,
} from "@/lib/plugin-store";
import { writeWithRollback } from "@/lib/plugin-store-rollback";
import { isAppError } from "@/lib/tauri/invoke";
import {
  carryCells,
  closeOtherTabs,
  closeTab,
  closeTabAt,
  folderName,
  healTab,
  insertOrHeal,
  moveTab,
  namesGitFolder,
  parseTabs,
  type RepoTabEntry,
  rehomeTabs,
  retargetTab,
  sameTabs,
  type TabChange,
  tabWithIdentity,
} from "./list";

// The kept repositories, one tab per repository identity, in strip order. Must
// not import "@/lib/stores/ui", directly or transitively (the UI store imports
// this module at runtime), and does no work at import.
//
// Write model: `base` is the list last read from disk, and every mutation is a
// pure change. A change joins `pending` and the view (pending applied over base)
// is published at once; its write then re-reads disk under the store lock and
// applies the same change to what it finds, so another instance's tabs and a
// change issued before the load lands are merged, never overwritten. No write
// ever saves the in-memory view.

export type { RepoTabEntry } from "./list";

const STORE_FILE = "repo-tabs.json";
const TABS_KEY = "tabs";
const getStore = memoizedStoreLoader(STORE_FILE);

/** How long first paint may wait on the launch load. It runs from the load's start
 *  at module import, not from the first render, so the render sees less of it. */
export const REPO_TABS_LOAD_BOUND_MS = 1000;

let opChain: Promise<unknown> = Promise.resolve();
function serialize<T>(op: () => Promise<T>): Promise<T> {
  const run = opChain.then(op, op);
  opChain = run.catch(() => undefined);
  return run;
}

let base: readonly RepoTabEntry[] = [];
// Object tokens, so a settling write removes exactly its own change.
const pending: { change: TabChange }[] = [];
let snapshot: readonly RepoTabEntry[] = [];
// Each listed tab's cell number, aligned with `snapshot`. Numbers are never reused,
// so a capture of a cell that left the list simply stops matching.
let cells: readonly number[] = [];
let lastCell = 0;
const mintCell = () => ++lastCell;
// Set only for the synchronous publish inside retargetRepoTab, so the replacing tab
// takes the replaced tab's cell.
let move: { from: string; to: string } | null = null;
/** How a delivered list came about. `change` names the tab change whose view this
 *  is: its optimistic publish, and its undo after a failed save, which also sets
 *  `rollback`. Every other publish carries no `change`. */
export interface TabsDelivery {
  rollback: boolean;
  change?: number;
}
// Each mutate call's id, so a store keyed on deliveries can tell its changes apart.
let lastChange = 0;
// The ids of changes whose save failed, recorded before their undo publishes.
const failedChanges = new Set<number>();
// When a load or successful save last read each tab from another window (one the
// saved list before it lacked), or the saved list last dropped it for any cause,
// as the `lastChange` of that moment, keyed by normPath. A tab that leaves and
// never returns fails the still-saved check; one that leaves and returns, by any
// write, is caught at the leaving; one another window adds is caught at its
// arrival. The only unnoted return is this window's own write of a tab its saved
// list lacked, so an own add followed by a failed close restores, unless a save
// that landed after the close was made dropped the tab first.
const membershipNotes = new Map<string, number>();

/** Replaces the saved list with `next`, noting each identity in `read` that the
 *  saved list lacks (a tab another window added) and each one the saved list has
 *  that `next` lacks (a tab that left). `read` is the disk list a load or a
 *  successful save read; a failed save notes nothing. */
function setBase(
  next: readonly RepoTabEntry[],
  read: readonly RepoTabEntry[],
): void {
  const had = new Set(base.map((tab) => normPath(tab.identity)));
  for (const tab of read) {
    const key = normPath(tab.identity);
    if (!had.has(key)) membershipNotes.set(key, lastChange);
  }
  const keeps = new Set(next.map((tab) => normPath(tab.identity)));
  for (const key of had)
    if (!keeps.has(key)) membershipNotes.set(key, lastChange);
  base = next;
}

/** True only when all of these hold: `change`'s save failed, the saved list, as
 *  this window last loaded or saved it, has `identity`, and no load or save here
 *  noted `identity` arriving from another window or leaving the saved list since
 *  `change` was made. A store that parked a tab's state under `change` asks this
 *  before a rollback restores it. */
export function removalUndone(
  identity: string,
  change: number | undefined,
): boolean {
  if (change === undefined || !failedChanges.has(change)) return false;
  const key = normPath(identity);
  const noted = membershipNotes.get(key);
  if (noted !== undefined && noted >= change) return false;
  return base.some((tab) => normPath(tab.identity) === key);
}
const listeners = new Set<
  (tabs: readonly RepoTabEntry[], delivery?: TabsDelivery) => void
>();

/** Recomputes the view and delivers it when it differs from the last one, so
 *  React keeps one reference between changes. The cells follow before any
 *  listener runs. */
function publish(delivery: TabsDelivery = { rollback: false }): void {
  const next = pending.reduce<readonly RepoTabEntry[]>(
    (tabs, p) => p.change(tabs),
    base,
  );
  if (sameTabs(next, snapshot)) return;
  cells = carryCells(snapshot, cells, next, move, mintCell);
  snapshot = next;
  for (const listener of [...listeners]) {
    try {
      listener(next, delivery);
    } catch (error) {
      console.error("[repo-tabs] a change listener threw", error);
    }
  }
}

export function getRepoTabs(): readonly RepoTabEntry[] {
  return snapshot;
}

/** Whether the tab listed with `identity` at this call is still listed. It reads
 *  that tab's cell, so it follows a move and a re-point and is false for a tab
 *  closed and added again; always false when no tab has `identity` now. */
export function tabInstanceListed(identity: string): () => boolean {
  const tab = tabWithIdentity(snapshot, identity);
  const cell =
    tab === undefined ? null : (cells[snapshot.indexOf(tab)] ?? null);
  return () => listedTab(cell) !== null;
}

// The identity memo's latest answer per checkout that named a tab, keyed by normPath:
// the memo is keyed by a path's exact spelling, and the app spells one folder several
// ways. Memory only, and it holds identities, so a closed tab simply stops matching.
const matchedCheckouts = new Map<string, string>();

/** Synchronous, memory only. Matches `path` against each tab's `path` (normPath), then
 *  `peekRepoIdentity(path)` against each tab's identity: when the memo answers, that
 *  answer decides, since a checkout path can be reused for another repository. The
 *  path itself (normPath) is the resolver's no-identity fallback, so it counts as no
 *  answer. Only then, the checkouts this session matched to a tab (normPath). null when
 *  none matches. */
export function tabForPath(path: string | null): RepoTabEntry | null {
  return tabKnownForPath(path) ?? null;
}

/** tabForPath's three answers kept apart: the tab, null (known to have none), or
 *  undefined when memory cannot tell (no path match, no identity answer other than
 *  the raw-path fallback, no checkout matched this session). */
export function tabKnownForPath(
  path: string | null,
): RepoTabEntry | null | undefined {
  if (path === null) return null;
  const at = normPath(path);
  const byPath = snapshot.find((t) => normPath(t.path) === at);
  if (byPath) return byPath;
  const identity = peekRepoIdentity(path);
  if (identity !== undefined && normPath(identity) !== at) {
    const byIdentity = tabWithIdentity(snapshot, identity);
    if (byIdentity) matchedCheckouts.set(at, identity);
    else matchedCheckouts.delete(at);
    return byIdentity ?? null;
  }
  const matched = matchedCheckouts.get(at);
  return matched === undefined
    ? undefined
    : (tabWithIdentity(snapshot, matched) ?? null);
}

/** Called with the new list after every change, never at subscribe time. A change's
 *  optimistic delivery carries its `change` id, and the undo of its failed save
 *  carries the same id with `rollback: true`, though an undo that leaves the list
 *  as it was delivers nothing. A delivery omits an identity only when no tab has
 *  that identity any more. */
export function onRepoTabsChange(
  listener: (tabs: readonly RepoTabEntry[], delivery?: TabsDelivery) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// The bounded signal first paint waits on, separate from `loaded` (the load read
// the file): it flips once, and the bound's timer touches no store.
let settled = false;
const settledListeners = new Set<() => void>();
let bound: ReturnType<typeof setTimeout> | null = null;

function settleLoad(): void {
  if (settled) return;
  settled = true;
  if (bound !== null) clearTimeout(bound);
  bound = null;
  const fire = [...settledListeners];
  settledListeners.clear();
  for (const listener of fire) {
    try {
      listener();
    } catch (error) {
      console.error("[repo-tabs] a load listener threw", error);
    }
  }
}

/** True once the launch load settled (success or failure), a write succeeded, or
 *  REPO_TABS_LOAD_BOUND_MS passed since the load started. Never goes back to false. */
export function repoTabsLoadSettled(): boolean {
  return settled;
}

export function onRepoTabsLoadSettled(listener: () => void): () => void {
  if (!settled) settledListeners.add(listener);
  return () => {
    settledListeners.delete(listener);
  };
}

let loaded = false;
let loading: Promise<void> | null = null;
const LOADED: Promise<void> = Promise.resolve();

/** True once a load read the file or a write succeeded. Unlike
 *  repoTabsLoadSettled(), the load's bound never turns it true. */
export function repoTabsRead(): boolean {
  return loaded;
}

/** Starts or joins the launch load. Never rejects. */
export function loadRepoTabs(): Promise<void> {
  if (loaded) return LOADED;
  if (loading === null) {
    if (!settled && bound === null)
      bound = setTimeout(settleLoad, REPO_TABS_LOAD_BOUND_MS);
    const attempt: Promise<void> = serialize(async () => {
      try {
        const store = await getStore();
        const value = await store.get<unknown>(TABS_KEY);
        if (value !== undefined && !Array.isArray(value))
          console.warn("[repo-tabs] the stored tab list isn't a list", value);
        const loadedTabs = parseTabs(value);
        setBase(loadedTabs, loadedTabs);
        loaded = true;
        publish();
      } catch (error) {
        console.warn("[repo-tabs] couldn't load the tab list", error);
      }
    }).then(() => {
      settleLoad();
      // A failed load is forgotten, so the next call reads afresh.
      if (!loaded && loading === attempt) loading = null;
    });
    loading = attempt;
  }
  return loading;
}

/** Applies `change` to the view now, then to the list on disk. Resolves with the
 *  saved list; a failed write takes the change back out and rejects. */
function mutate(change: TabChange): Promise<readonly RepoTabEntry[]> {
  const id = ++lastChange;
  const token = { change };
  pending.push(token);
  publish({ rollback: false, change: id });
  return serialize(async () => {
    try {
      const store = await getStore();
      let read: readonly RepoTabEntry[] = [];
      const saved = await withAppStoreLock(STORE_FILE, async () => {
        await reloadToleratingEmptyStore(store);
        return writeWithRollback(store, async () => {
          const disk = parseTabs(await store.get<unknown>(TABS_KEY));
          read = disk;
          const next = change(disk);
          if (sameTabs(next, disk)) return disk;
          await store.set(
            TABS_KEY,
            next.map(({ identity, path, name }) => ({ identity, path, name })),
          );
          await store.save();
          return next;
        });
      });
      // One step and one delivery, so no intermediate list is ever published.
      setBase(saved, read);
      loaded = true;
      pending.splice(pending.indexOf(token), 1);
      publish();
      settleLoad();
      return saved;
    } catch (error) {
      failedChanges.add(id);
      pending.splice(pending.indexOf(token), 1);
      publish({ rollback: true, change: id });
      throw error;
    }
  });
}

/** Runs a void mutation unless it changes nothing in the view; true when it ran. */
function mutateVoid(change: TabChange): boolean {
  if (sameTabs(change(snapshot), snapshot)) return false;
  mutate(change).catch((error: unknown) => {
    console.warn("[repo-tabs] couldn't save the tab list", error);
  });
  return true;
}

/** Rejects when the resolver answers the input path, its answer for a folder that
 *  isn't a repository. */
async function strictIdentityOf(path: string): Promise<string> {
  const identity = await repoIdentityStrict(path);
  if (identity === path) throw new Error(`${path} is not a git repository.`);
  return identity;
}

// Non-pruning: resolving a tab entry has no business pruning stale worktrees.
const entryWorktrees = (path: string) =>
  listUserWorktrees(path, { prune: false });

/** Whether git's main row names no checkout: it is the Git folder itself, or bare. Git
 *  lists a bare repository in a folder named `.git` at that folder's parent, so the
 *  path alone can't tell. Such a row can't be opened. */
const noMainCheckout = (main: UserWorktree, identity: string) =>
  normPath(main.path) === normPath(identity) || isBareMainRow(main);

function entryFrom(
  repo: { path: string; name: string },
  identity: string,
  worktrees: readonly UserWorktree[],
): RepoTabEntry {
  const main = worktrees.find((w) => w.isMain);
  if (!main) throw new Error(`Couldn't find the main folder of ${repo.name}.`);
  const at = normPath(main.path);
  const asked = normPath(repo.path);
  // With no main checkout the asked one stands in, but only while the list names it:
  // the list leaves out an agent session's worktree, whose folder gets deleted, and a
  // tab left on the main row is one healRepoTab can still correct.
  const standsIn =
    noMainCheckout(main, identity) &&
    worktrees.some((w) => normPath(w.path) === asked);
  // The caller's spelling for a main checkout, the spelling recents rows use.
  return at === asked || standsIn
    ? { identity, path: repo.path, name: repo.name }
    : {
        identity,
        path: main.path,
        name: folderName(main.path) || main.path,
      };
}

/** Rejects, changing nothing, when identity cannot be resolved (an IPC failure, or the
 *  resolver answering the raw path) or its worktree list has no main row. A
 *  repository that already has a tab returns that tab unchanged. A new tab goes at the
 *  end, and the promise resolves once it is saved. */
export async function addRepoTab(repo: {
  path: string;
  name: string;
}): Promise<RepoTabEntry> {
  if (!repo || !nonEmpty(repo.path) || !nonEmpty(repo.name))
    throw new Error("A tab needs a repository folder and name.");
  const identity = await strictIdentityOf(repo.path);
  // Awaited first, so no delivery can precede the disk tabs.
  await loadRepoTabs();
  const existing = tabWithIdentity(snapshot, identity);
  if (existing) return existing;
  const entry = entryFrom(repo, identity, await entryWorktrees(repo.path));
  const saved = await mutate(insertOrHeal(entry));
  return tabWithIdentity(saved, identity) ?? entry;
}

/** addRepoTab's resolution without its write. `name` defaults to the folder's name.
 *  It always reads the worktree list beside the identity, and either rejection rejects
 *  it: it can reject for a repository that already has a tab, where addRepoTab returns
 *  that tab before any worktree read, and its error can be the worktree read's. */
export async function resolveTabEntry(repo: {
  path: string;
  name?: string;
}): Promise<RepoTabEntry> {
  if (!repo || !nonEmpty(repo.path))
    throw new Error("A tab needs a repository folder.");
  const named = {
    path: repo.path,
    name: repo.name || folderName(repo.path) || repo.path,
  };
  const [identity, worktrees] = await Promise.all([
    strictIdentityOf(repo.path),
    entryWorktrees(repo.path),
  ]);
  return entryFrom(named, identity, worktrees);
}

/** Whether `tab`'s folder is no longer a checkout of its repository: missing, inside
 *  another root, or another repository's now. False when git couldn't tell (another
 *  error kind, or the resolver answering the raw path); rejects when the identity can't
 *  be read. */
async function folderGone(tab: RepoTabEntry): Promise<boolean> {
  const at = normPath(tab.path);
  try {
    const { root } = await validateRepo(tab.path);
    if (normPath(root) !== at) return true;
  } catch (error) {
    return isAppError(error) && error.kind === "notARepo";
  }
  const identity = normPath(await repoIdentityUnmemoized(tab.path));
  return identity !== at && identity !== normPath(tab.identity);
}

/** Corrects, in place, a saved tab at the wrong folder, once a checkout of its
 *  repository is on screen: its Git folder, git's main row while that is no checkout, a
 *  linked worktree while the main checkout is known, or a folder that is gone. The list
 *  can't tell a folder is gone, since asked from a linked worktree it leaves out a
 *  separate Git folder's main checkout, so a folder it doesn't name is asked about
 *  itself; that also keeps such a tab from moving back off its main checkout. So is a
 *  locked worktree, which the list names even once its folder is gone. Reads no identity
 *  while no tab is listed, and the worktree list only for a landing outside the tab's own
 *  folder. Never rejects. */
export async function healRepoTab(repo: {
  path: string;
  name: string;
}): Promise<void> {
  try {
    await loadRepoTabs();
    if (snapshot.length === 0) return;
    const identity = await strictIdentityOf(repo.path);
    const tab = tabWithIdentity(snapshot, identity);
    if (!tab) return;
    const folder = normPath(tab.path);
    if (folder === normPath(repo.path)) return;
    const worktrees = await entryWorktrees(repo.path);
    const main = worktrees.find((w) => w.isMain);
    if (!main) return;
    const listed = worktrees.find((w) => normPath(w.path) === folder);
    const atMainRow = normPath(main.path) === folder;
    const noMain = noMainCheckout(main, identity);
    if (!namesGitFolder(tab) && !(atMainRow && noMain)) {
      const keeps = listed
        ? atMainRow || (noMain && !(listed.isLocked && (await folderGone(tab))))
        : !(await folderGone(tab));
      if (keeps) return;
    }
    mutateVoid(healTab(entryFrom(repo, identity, worktrees), tab.path));
  } catch {
    // The user asked for nothing, and the next landing tries again.
  }
}

const retargetListeners = new Set<
  (e: { from: RepoTabEntry; to: RepoTabEntry }) => void
>();

/** Called synchronously inside retargetRepoTab, once per call that changed the view,
 *  after the view's delivery and before it returns. */
export function onRepoTabRetargeted(
  listener: (e: { from: RepoTabEntry; to: RepoTabEntry }) => void,
): () => void {
  retargetListeners.add(listener);
  return () => {
    retargetListeners.delete(listener);
  };
}

/** Applies retargetTab to the view now and to the disk list under the store lock.
 *  false, with no delivery, no event and no write, when the view would not change.
 *  A failed write takes the change back out. */
export function retargetRepoTab(
  fromIdentity: string,
  entry: RepoTabEntry,
): boolean {
  const from = tabWithIdentity(snapshot, fromIdentity);
  if (!from) return false;
  move = { from: from.identity, to: entry.identity };
  let changed: boolean;
  try {
    changed = mutateVoid(retargetTab(fromIdentity, entry));
  } finally {
    move = null;
  }
  if (!changed) return false;
  for (const listener of [...retargetListeners]) {
    try {
      listener({ from, to: entry });
    } catch (error) {
      console.error("[repo-tabs] a retarget listener threw", error);
    }
  }
  return true;
}

/** How long a retarget's lookup may hold a navigation. */
export const RETARGET_LOOKUP_BOUND_MS = 1000;

/** A request's departing cell: the tab the repository on screen had when the request
 *  was made. Captured synchronously; holds no store registration, so there is nothing
 *  to release. */
export interface DepartureCell {
  /** The folder on screen at the capture; null when nothing was open. */
  readonly path: string | null;
  /** "cell": resolved to a tab listed at the capture (it may have closed since).
   *  "none": resolved to no tab. "pending": memory could not tell and the identity
   *  read has not answered. Leaves "pending" once, never returns. */
  state(): "cell" | "none" | "pending";
  /** The captured cell's tab as listed NOW; null for "none" and "pending" and for a
   *  cell that left the list. A cell stays with its repository identity while any
   *  listed tab shows it (a move, a re-home that keeps it, a failed write taken back
   *  out) and follows a re-point of its tab to the new identity. It leaves the list
   *  when no tab shows that identity: a close, a disk re-apply that drops it, a heal
   *  or re-home to another identity, a failed re-point taken back out. A disk re-apply
   *  that refuses a re-point because another instance lists the target leaves the
   *  cell with the target's tab. */
  tab(): RepoTabEntry | null;
  /** Never rejects. Already resolved unless the capture was "pending"; then resolves
   *  when the identity read settles. */
  readonly settled: Promise<void>;
}

const RESOLVED: Promise<void> = Promise.resolve();

function listedTab(cell: number | null): RepoTabEntry | null {
  if (cell === null) return null;
  const i = cells.indexOf(cell);
  return i === -1 ? null : (snapshot[i] ?? null);
}

function resolvedDeparture(
  path: string | null,
  cell: number | null,
): DepartureCell {
  return {
    path,
    state: () => (cell === null ? "none" : "cell"),
    tab: () => listedTab(cell),
    settled: RESOLVED,
  };
}

/** Synchronous but for the read it may start, and never throws: it runs inside click
 *  handlers. Memory decides through tabKnownForPath; when it cannot, the identity read
 *  starts now and resolves against the list and cells as they were at this call, so a
 *  tab gained after the request never counts. The resolver's raw-path answer, a
 *  rejection, a synchronous throw and a non-promise answer all read as no tab. */
export function captureDeparture(fromPath: string | null): DepartureCell {
  try {
    if (snapshot.length === 0 || fromPath === null)
      return resolvedDeparture(fromPath, null);
    const known = tabKnownForPath(fromPath);
    if (known !== undefined) {
      const i = known === null ? -1 : snapshot.indexOf(known);
      return resolvedDeparture(fromPath, i === -1 ? null : (cells[i] ?? null));
    }
    const listed = snapshot;
    const listedCells = cells;
    let read: unknown;
    try {
      read = repoIdentityStrict(fromPath);
    } catch {
      return resolvedDeparture(fromPath, null);
    }
    if (!isThenable(read)) return resolvedDeparture(fromPath, null);
    let state: "cell" | "none" | "pending" = "pending";
    let cell: number | null = null;
    const settled = Promise.resolve(read)
      .then(
        (identity) => {
          if (
            typeof identity !== "string" ||
            normPath(identity) === normPath(fromPath)
          )
            return null;
          const key = normPath(identity);
          const i = listed.findIndex((t) => normPath(t.identity) === key);
          return i === -1 ? null : (listedCells[i] ?? null);
        },
        () => null,
      )
      .catch(() => null)
      .then((found) => {
        cell = found;
        state = found === null ? "none" : "cell";
      });
    return {
      path: fromPath,
      state: () => state,
      tab: () => listedTab(cell),
      settled,
    };
  } catch {
    return resolvedDeparture(fromPath, null);
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export interface RetargetPlan {
  /** Never rejects; resolves when the target lookup and the departure's read both
   *  settled, or RETARGET_LOOKUP_BOUND_MS after the plan was made. */
  settled: Promise<void>;
  /** The target's entry, a late answer included, while the departure's state is
   *  "cell"; else null. */
  entry: () => RepoTabEntry | null;
  /** The landing's one call, made inside its transition callback with the folder on
   *  screen as the landing found it. Re-points the request's cell to entry() and
   *  returns true only when entry() is non-null, the departure's tab() is non-null and
   *  is tabForPath(onScreen), `given` (a caller's own earlier capture of the same
   *  request), when passed, names that same tab, and retargetRepoTab accepts.
   *  Otherwise false, nothing changed. */
  land: (onScreen: string | null, given?: DepartureCell) => boolean;
}

/** Starts the lookup a retarget needs, or returns null synchronously. The rules that
 *  do not read the departure run first and make no IPC call: no tab listed, the
 *  departing path null, the two paths one folder, or the target known to have a tab.
 *  Only then is a path captured, so a null plan from those rules reads no identity; a
 *  capture is used as given. Mode "open" then returns null when the departure has no
 *  tab; mode "history" only when, besides, the target's tab state is known. A failed
 *  target read resolves to no entry; the lookup primes the identity memo. */
export function planRetarget(
  from: DepartureCell | string | null,
  target: { path: string; name?: string },
  mode: "open" | "history",
): RetargetPlan | null {
  if (snapshot.length === 0 || from === null) return null;
  const fromPath = typeof from === "string" ? from : from.path;
  if (fromPath === null) return null;
  if (normPath(fromPath) === normPath(target.path)) return null;
  const targetTab = tabKnownForPath(target.path);
  if (targetTab) return null;
  const departure = typeof from === "string" ? captureDeparture(from) : from;
  if (departure.state() === "none" && (mode === "open" || targetTab === null))
    return null;
  let resolved: RepoTabEntry | null = null;
  const lookup = resolveTabEntry(target).then(
    (found) => {
      resolved = found;
    },
    () => undefined,
  );
  const settled = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, RETARGET_LOOKUP_BOUND_MS);
    void Promise.all([lookup, departure.settled]).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  const entry = () => (departure.state() === "cell" ? resolved : null);
  const land = (onScreen: string | null, given?: DepartureCell): boolean => {
    const to = entry();
    const cellTab = departure.tab();
    if (to === null || cellTab === null || tabForPath(onScreen) !== cellTab)
      return false;
    if (given !== undefined && given.tab() !== cellTab) return false;
    return retargetRepoTab(cellTab.identity, to);
  };
  return { settled, entry, land };
}

function nonEmpty(v: unknown): v is string {
  return typeof v === "string" && v !== "";
}

/** How a tab write's save went: null when it saved or wrote nothing; else the
 *  error, with the change already taken back out of the view. */
export type TabSaveFailure = { error: unknown } | null;

const NOTHING_TO_SAVE: Promise<TabSaveFailure> = Promise.resolve(null);

/** mutate, answering how the save went instead of rejecting. */
function saveReporting(change: TabChange): Promise<TabSaveFailure> {
  return mutate(change).then(
    () => null,
    (error: unknown) => {
      console.warn("[repo-tabs] couldn't save the tab list", error);
      return { error };
    },
  );
}

/** Never rejects; writes nothing when the view would not change. */
export function closeRepoTab(identity: string): Promise<TabSaveFailure> {
  const change = closeTab(identity);
  return sameTabs(change(snapshot), snapshot)
    ? NOTHING_TO_SAVE
    : saveReporting(change);
}

/** Never rejects; writes nothing when the view would not change. */
export function closeOtherRepoTabs(identity: string): Promise<TabSaveFailure> {
  const change = closeOtherTabs(identity);
  return sameTabs(change(snapshot), snapshot)
    ? NOTHING_TO_SAVE
    : saveReporting(change);
}

/** Never rejects; writes nothing when the view would not change. */
export function moveRepoTab(
  identity: string,
  toIndex: number,
): Promise<TabSaveFailure> {
  const change = moveTab(identity, toIndex);
  return sameTabs(change(snapshot), snapshot)
    ? NOTHING_TO_SAVE
    : saveReporting(change);
}

/** Closes the tab whose own folder is `path`, on the disk list too: unlike the
 *  closes above it never skips on the view, which may lack the tab before the
 *  launch load; it runs on the write queue, behind a load in flight. Never
 *  rejects. */
export function closeRepoTabAt(path: string): Promise<TabSaveFailure> {
  return saveReporting(closeTabAt(path));
}

/** Relocate hook for repo-data-migration.ts. Never rejects. */
export async function rehomeRepoTabs(
  oldPath: string,
  newPath: string,
  newKey: string,
): Promise<void> {
  try {
    // Read before the lock, whose hold must stay short.
    const moved = await mainCheckoutOf(newPath, newKey);
    // A key equal to the path is the resolver's no-identity fallback, never a
    // tab identity: the tab keeps its own until an add heals it.
    await mutate(
      rehomeTabs(oldPath, moved, newKey === newPath ? null : newKey),
    );
  } catch (error) {
    console.warn(
      "[repo-tabs] couldn't move a relocated repository's tab",
      error,
    );
  }
}

/** The relocated repository's main folder (the relocate may have picked a linked
 *  worktree), or `newPath` itself when the list names no other main checkout. */
async function mainCheckoutOf(
  newPath: string,
  newKey: string,
): Promise<{ path: string; name: string }> {
  let path = newPath;
  try {
    const worktrees = await listUserWorktrees(newPath, { prune: false });
    const main = worktrees.find((w) => w.isMain);
    if (
      main &&
      normPath(main.path) !== normPath(newPath) &&
      !noMainCheckout(main, newKey)
    )
      path = main.path;
  } catch {
    // The folder the relocate picked stands in.
  }
  return { path, name: folderName(path) || path };
}

/** Test-only: waits for every queued write, then forgets the list (base and its
 *  membership notes, pending and failed changes, the view and its cells, the
 *  matched checkouts, the load state). Keeps every listener and the cell counter,
 *  so no earlier capture matches again; delivers nothing, and leaves the bounded
 *  load signal as it is. */
export async function __resetRepoTabsForTests(): Promise<void> {
  let tail: Promise<unknown>;
  do {
    tail = opChain;
    await tail;
  } while (tail !== opChain);
  base = [];
  pending.length = 0;
  failedChanges.clear();
  membershipNotes.clear();
  snapshot = [];
  cells = [];
  matchedCheckouts.clear();
  loaded = false;
  loading = null;
}
