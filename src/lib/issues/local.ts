import { withAppStoreLock } from "@/lib/app-store-lock";
import {
  mergeById,
  moveToIdentityKey,
  peekRepoIdentity,
  readsUnder,
  repoIdentity,
} from "@/lib/git/repo-identity";
import {
  memoizedStoreLoader,
  reloadToleratingEmptyStore,
} from "@/lib/plugin-store";
import { writeWithRollback } from "@/lib/plugin-store-rollback";
import { queryClient } from "@/lib/query-client";

export interface LocalIssueComment {
  id: string;
  body: string;
  createdAt: string;
  /** Collapsed in the conversation (local equivalent of GitHub's "hide"). */
  hidden?: boolean;
}

export type LocalIssueStatus = "open" | "closed";

export interface LocalIssue {
  id: string;
  title: string;
  body: string;
  status: LocalIssueStatus;
  /** Free-form labels (local issues aren't tied to the repo's GitHub labels). */
  labels: string[];
  comments: LocalIssueComment[];
  createdAt: string;
  closedAt?: string;
  /** Hidden from the list unless "Show archived" — a soft alternative to delete. */
  archived?: boolean;
}

// Personal app-data, keyed by repo path — never written into the repo itself.
const STORE_FILE = "local-issues.json";
const getStore = memoizedStoreLoader(STORE_FILE);

// Serialize every read-modify-write on this store (the lists and the reload too) through one
// in-process queue — mirrors the local-PR store. Without it two overlapping mutations each
// reload the SAME disk snapshot before either saves, and the later write drops the earlier
// one's change.
// writeAll force-saves (autosave is off for this store) so each reload sees a current one.
// Each mutation also takes the cross-instance store lock against out-of-process writers.
let opChain: Promise<unknown> = Promise.resolve();
/** Runs `op` once everything asked for before it is over, with the store open: an open can ask for
 *  the store lock itself, so none may happen under it. */
function serialize<T>(op: () => Promise<T>): Promise<T> {
  const next = async () => {
    await getStore();
    return op();
  };
  const run = opChain.then(next, next);
  // Keep the queue alive whether `op` fulfilled or rejected; callers still get `run`.
  opChain = run.catch(() => undefined);
  return run;
}

/** Reads every repository's list again, or only those that read under `key`. It never fails, and
 *  no operation may wait for it: the lists it starts wait in the queue. */
async function rereadLists(key?: string): Promise<void> {
  const predicate = key === undefined ? undefined : readsUnder(key);
  try {
    await queryClient.invalidateQueries({
      queryKey: ["local-issues"],
      predicate,
    });
  } catch {
    // The lists stay as they are until their next read.
  }
}

/** Runs a relocate's move of this store's records to `newKey` in the queue, as
 *  `queueLocalPrMove` in `@/lib/pulls/local` does, on the same terms: after one that worked, only
 *  the lists under `newKey` are read again, after one that failed every list. */
export function queueLocalIssueMove(
  newKey: string,
  move: (store: Awaited<ReturnType<typeof getStore>>) => Promise<void>,
): Promise<void> {
  const run = serialize(async () => move(await getStore()));
  void run.then(
    () => rereadLists(newKey),
    () => rereadLists(),
  );
  return run;
}

async function reloadRaw(): Promise<void> {
  await reloadToleratingEmptyStore(await getStore());
}

const withLabels = (i: LocalIssue): LocalIssue => ({
  ...i,
  labels: i.labels ?? [],
});

/** Keyed by the repo's worktree-stable identity (not its checkout path) so issues
 *  are shared across the main checkout and every worktree. This read-only path
 *  merges in any records still under a legacy checkout-path key (folded on the
 *  next mutation), so a worktree-created issue shows up right away. Read between two
 *  operations and by the newest identity, as `listLocalPrs` is, so it never shows a change
 *  that isn't saved. */
export async function listLocalIssues(repo: string): Promise<LocalIssue[]> {
  const identity = await repoIdentity(repo);
  return serialize(async () => {
    const store = await getStore();
    const id = peekRepoIdentity(repo) ?? identity;
    const primary = (await store.get<LocalIssue[]>(id)) ?? [];
    const legacy =
      id === repo ? [] : ((await store.get<LocalIssue[]>(repo)) ?? []);
    // Tolerate issues saved before the labels field existed.
    return mergeById(primary, legacy).map(withLabels);
  });
}

/** Identity store key for `repo` (`identity` resolved before the store lock), folding
 *  any legacy checkout-path records onto it, on every write as the local-PR store does.
 *  Call under the lock after `reloadRaw`. */
async function keyFor(repo: string, identity: string): Promise<string> {
  const store = await getStore();
  return moveToIdentityKey<LocalIssue[]>(store, repo, identity, mergeById);
}

async function readByKey(key: string): Promise<LocalIssue[]> {
  const store = await getStore();
  return ((await store.get<LocalIssue[]>(key)) ?? []).map(withLabels);
}

async function writeAll(key: string, issues: LocalIssue[]): Promise<void> {
  const store = await getStore();
  await store.set(key, issues);
  // Autosave is off for this store: only this save persists, before the next reload.
  await store.save();
}

/** Re-read `local-issues.json` from disk into the in-memory store. The MCP server
 *  (`--allow-write`) writes it out of process (create/comment/status); without a
 *  reload the next GUI mutation's save would clobber those writes.
 *  `ignoreDefaults` fully matches the store to disk (so external deletes drop).
 *  Registered in `@/lib/mcp-writable-stores` so the focus sweep makes external
 *  writes visible without a relaunch. */
export async function reloadLocalIssues(): Promise<void> {
  return serialize(async () => {
    await reloadToleratingEmptyStore(await getStore(), { isUnlocked: true });
  });
}

export async function createLocalIssue(
  repo: string,
  input: { title: string; body: string },
): Promise<LocalIssue> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    return withAppStoreLock(STORE_FILE, async () => {
      await reloadRaw();
      const store = await getStore();
      return writeWithRollback(store, async () => {
        const key = await keyFor(repo, identity);
        const issue: LocalIssue = {
          id: crypto.randomUUID(),
          title: input.title,
          body: input.body,
          status: "open",
          labels: [],
          comments: [],
          createdAt: new Date().toISOString(),
        };
        const all = await readByKey(key);
        await writeAll(key, [issue, ...all]);
        return issue;
      });
    });
  });
}

/** Apply `mutate` to the FRESH on-disk record for `id`, then persist — mirrors
 *  updateLocalPr so both local-entity stores share one reconcile-before-mutate shape.
 *  A `mutate` that returns the very record it was given writes no record change, though
 *  records still under an old key are moved. Throws if the issue no longer exists. */
export async function updateLocalIssue(
  repo: string,
  id: string,
  mutate: (issue: LocalIssue) => LocalIssue,
): Promise<LocalIssue> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    return withAppStoreLock(STORE_FILE, async () => {
      await reloadRaw();
      const store = await getStore();
      return writeWithRollback(store, async () => {
        const key = await keyFor(repo, identity);
        const all = await readByKey(key);
        const idx = all.findIndex((i) => i.id === id);
        if (idx === -1)
          throw new Error(
            `no local issue with id ${id} — it may have been deleted or belong to a different repository`,
          );
        const updated = mutate(all[idx]);
        if (updated === all[idx]) return updated;
        const next = [...all];
        next[idx] = updated;
        await writeAll(key, next);
        return updated;
      });
    });
  });
}

export async function deleteLocalIssue(
  repo: string,
  id: string,
): Promise<void> {
  return serialize(async () => {
    const identity = await repoIdentity(repo);
    await withAppStoreLock(STORE_FILE, async () => {
      await reloadRaw();
      const store = await getStore();
      return writeWithRollback(store, async () => {
        const key = await keyFor(repo, identity);
        const all = await readByKey(key);
        await writeAll(
          key,
          all.filter((i) => i.id !== id),
        );
      });
    });
  });
}
