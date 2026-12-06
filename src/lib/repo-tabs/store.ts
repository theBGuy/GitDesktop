import { withAppStoreLock } from "@/lib/app-store-lock";
import { normPath } from "@/lib/git/path";
import { peekRepoIdentity, repoIdentityStrict } from "@/lib/git/repo-identity";
import { listUserWorktrees } from "@/lib/git/worktree";
import {
  memoizedStoreLoader,
  reloadToleratingEmptyStore,
} from "@/lib/plugin-store";
import { writeWithRollback } from "@/lib/plugin-store-rollback";
import {
  closeOtherTabs,
  closeTab,
  folderName,
  insertOrHeal,
  moveTab,
  parseTabs,
  type RepoTabEntry,
  rehomeTabs,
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
const listeners = new Set<(tabs: readonly RepoTabEntry[]) => void>();

/** Recomputes the view and delivers it when it differs from the last one, so
 *  React keeps one reference between changes. */
function publish(): void {
  const next = pending.reduce<readonly RepoTabEntry[]>(
    (tabs, p) => p.change(tabs),
    base,
  );
  if (sameTabs(next, snapshot)) return;
  snapshot = next;
  for (const listener of [...listeners]) {
    try {
      listener(next);
    } catch (error) {
      console.error("[repo-tabs] a change listener threw", error);
    }
  }
}

export function getRepoTabs(): readonly RepoTabEntry[] {
  return snapshot;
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
    ? null
    : (tabWithIdentity(snapshot, matched) ?? null);
}

/** Called with the new list after every change, never at subscribe time. A delivery
 *  omits an identity only when no tab has that identity any more. */
export function onRepoTabsChange(
  listener: (tabs: readonly RepoTabEntry[]) => void,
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
        base = parseTabs(value);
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
  const token = { change };
  pending.push(token);
  publish();
  return serialize(async () => {
    try {
      const store = await getStore();
      const saved = await withAppStoreLock(STORE_FILE, async () => {
        await reloadToleratingEmptyStore(store);
        return writeWithRollback(store, async () => {
          const disk = parseTabs(await store.get<unknown>(TABS_KEY));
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
      base = saved;
      loaded = true;
      pending.splice(pending.indexOf(token), 1);
      publish();
      settleLoad();
      return saved;
    } catch (error) {
      pending.splice(pending.indexOf(token), 1);
      publish();
      throw error;
    }
  });
}

/** Runs a void mutation unless it changes nothing in the view. */
function mutateVoid(change: TabChange): void {
  if (sameTabs(change(snapshot), snapshot)) return;
  mutate(change).catch((error: unknown) => {
    console.warn("[repo-tabs] couldn't save the tab list", error);
  });
}

/** Rejects, changing nothing, when identity cannot be resolved (an IPC failure, or the
 *  resolver answering the raw path) or the main checkout cannot be determined. A
 *  repository that already has a tab returns that tab unchanged. A new tab goes at the
 *  end, and the promise resolves once it is saved. */
export async function addRepoTab(repo: {
  path: string;
  name: string;
}): Promise<RepoTabEntry> {
  if (!repo || !nonEmpty(repo.path) || !nonEmpty(repo.name))
    throw new Error("A tab needs a repository folder and name.");
  const identity = await repoIdentityStrict(repo.path);
  // The resolver answers the input path for a folder that isn't a repository.
  if (identity === repo.path)
    throw new Error(`${repo.path} is not a git repository.`);
  // Awaited first, so no delivery can precede the disk tabs.
  await loadRepoTabs();
  const existing = tabWithIdentity(snapshot, identity);
  if (existing) return existing;
  // Non-pruning: an add has no business pruning stale worktrees.
  const worktrees = await listUserWorktrees(repo.path, { prune: false });
  const main = worktrees.find((w) => w.isMain);
  if (!main) throw new Error(`Couldn't find the main folder of ${repo.name}.`);
  // The caller's spelling for a main checkout, the spelling recents rows use.
  const entry: RepoTabEntry =
    normPath(main.path) === normPath(repo.path)
      ? { identity, path: repo.path, name: repo.name }
      : {
          identity,
          path: main.path,
          name: folderName(main.path) || main.path,
        };
  const saved = await mutate(insertOrHeal(entry));
  return tabWithIdentity(saved, identity) ?? entry;
}

function nonEmpty(v: unknown): v is string {
  return typeof v === "string" && v !== "";
}

export function closeRepoTab(identity: string): void {
  mutateVoid(closeTab(identity));
}

export function closeOtherRepoTabs(identity: string): void {
  mutateVoid(closeOtherTabs(identity));
}

export function moveRepoTab(identity: string, toIndex: number): void {
  mutateVoid(moveTab(identity, toIndex));
}

/** Relocate hook for repo-data-migration.ts. Never rejects. */
export async function rehomeRepoTabs(
  oldPath: string,
  newPath: string,
  newKey: string,
): Promise<void> {
  try {
    // Read before the lock, whose hold must stay short.
    const moved = await mainCheckoutOf(newPath);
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

/** The relocated repository's main folder, or `newPath` itself when the list
 *  can't name another one (the relocate may have picked a linked worktree). */
async function mainCheckoutOf(
  newPath: string,
): Promise<{ path: string; name: string }> {
  let path = newPath;
  try {
    const worktrees = await listUserWorktrees(newPath, { prune: false });
    const main = worktrees.find((w) => w.isMain);
    if (main && normPath(main.path) !== normPath(newPath)) path = main.path;
  } catch {
    // The folder the relocate picked stands in.
  }
  return { path, name: folderName(path) || path };
}
