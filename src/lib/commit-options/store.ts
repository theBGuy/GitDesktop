import { withAppStoreLock } from "@/lib/app-store-lock";
import { repoIdentityStrict } from "@/lib/git/repo-identity";
import {
  memoizedStoreLoader,
  reloadToleratingEmptyStore,
  type StoreFile,
} from "@/lib/plugin-store";
import { writeWithRollback } from "@/lib/plugin-store-rollback";

// The commit options a repository remembers, in app data (never committed), keyed
// by the repository identity (git-common-dir) so every linked worktree shares them.
// Reads and writes both REJECT rather than fall back: a failure read as the
// defaults would show, and commit with, a sign-off the repository has on as off.

export interface CommitOptions {
  /** Add `Signed-off-by` to every commit. */
  signoff: boolean;
  /** Push the branch once a commit lands. */
  pushAfterCommit: boolean;
}

export type CommitOptionName = keyof CommitOptions;

/** Field by field, so one bad value never drops the other option. No saved record
 *  reads as both off. */
export function normalizeCommitOptions(saved: unknown): CommitOptions {
  const obj =
    saved !== null && typeof saved === "object"
      ? (saved as Partial<Record<CommitOptionName, unknown>>)
      : {};
  return {
    signoff: obj.signoff === true,
    pushAfterCommit: obj.pushAfterCommit === true,
  };
}

const STORE_FILE = "commit-options.json";
const getStore = memoizedStoreLoader(STORE_FILE);

// Serializes this module's reads and writes in-process; the cross-instance store
// lock inside each covers the other processes.
let opChain: Promise<unknown> = Promise.resolve();
function serialize<T>(op: () => Promise<T>): Promise<T> {
  const run = opChain.then(op, op);
  opChain = run.catch(() => undefined);
  return run;
}

/** The record's key, or a rejection. The resolver answers the path itself only
 *  for a folder that is missing or holds no repository, so there is no record to
 *  read "off" from. */
async function recordKey(repo: string): Promise<string> {
  const identity = await repoIdentityStrict(repo);
  if (identity === repo)
    throw new Error("This folder can't be read as a Git repository right now.");
  return identity;
}

/** The record as the re-read that answered `file` left it. A deleted file holds none,
 *  whatever memory still has; an empty one keeps memory's, since the plugin truncates
 *  the file to save it, so a crash or a full disk leaves zero bytes and memory may hold
 *  the only copy. */
async function savedOptions(
  file: StoreFile,
  repo: string,
  id: string,
): Promise<CommitOptions> {
  if (file === "missing") return normalizeCommitOptions(undefined);
  const store = await getStore();
  // A relocation that couldn't read the identity filed the record under the folder's
  // path; the next save moves it.
  return normalizeCommitOptions(
    (await store.get(id)) ?? (await store.get(repo)),
  );
}

/** A repository's remembered options, read from DISK. Rejects when its identity
 *  or the store can't be read. */
export function loadCommitOptions(repo: string): Promise<CommitOptions> {
  return serialize(async () => {
    const id = await recordKey(repo);
    const store = await getStore();
    // Under the writers' lock: a reload replaces the shared cache, which an
    // in-lock writer (the relocate migration) may have staged.
    return withAppStoreLock(STORE_FILE, async () => {
      const file = await reloadToleratingEmptyStore(store);
      return savedOptions(file, repo, id);
    });
  });
}

/** Saves ONE option, over the record as disk holds it now: a whole record
 *  composed from a cached copy would undo another window's, or an overlapping
 *  write's, change to the other option. Rejects when nothing was saved. */
export function saveCommitOption(
  repo: string,
  name: CommitOptionName,
  value: boolean,
): Promise<void> {
  return serialize(async () => {
    const id = await recordKey(repo);
    const store = await getStore();
    await withAppStoreLock(STORE_FILE, async () => {
      const file = await reloadToleratingEmptyStore(store);
      return writeWithRollback(store, async () => {
        // The save writes all of memory, and every repository's options went with the file.
        if (file === "missing") await store.clear();
        const saved = await savedOptions(file, repo, id);
        await store.set(id, { ...saved, [name]: value });
        await store.delete(repo);
        await store.save();
      });
    });
  });
}
