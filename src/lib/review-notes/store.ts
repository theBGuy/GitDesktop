import { repoIdentity } from "@/lib/git/repo-identity";
import {
  memoizedStoreLoader,
  reloadToleratingEmptyStore,
} from "@/lib/plugin-store";
import { invoke } from "@/lib/tauri/invoke";
import { COLD_START } from "@/lib/test-mode";

/** A per-branch "Notes for reviewers" deposit, keyed by the repo's
 *  worktree-stable identity then the branch name. Written (out-of-process) by
 *  the MCP server's `set_review_notes`; the GUI's Create-PR dialogs only read
 *  (`getReviewNote`) and consume (`deleteReviewNote`) deposits. */
export interface ReviewNote {
  body: string;
  savedAt: string;
}

/** The branch → note map stored at a single identity key. The store's TOP-LEVEL
 *  keys are identity keys (no wrapper) — the layout of the file Rust owns
 *  (`src-tauri/src/review_notes.rs`), matching the local-prs precedent
 *  (`store.set(identityKey, …)`). */
type BranchNotes = Record<string, ReviewNote>;

// Outside cold-start the GUI reads and writes this file only through the locked
// `review_notes_*` Rust commands and never opens it in the plugin: the MCP server
// writes it too, so both go through one lock and no copy is held to write back later.
// Cold-start test mode aliases the FILE (`storeName`) while Rust always addresses
// the real one, so that mode alone keeps the plugin store, opened here.
const getStore = memoizedStoreLoader("review-notes.json");

// Every read and write on this store runs through one in-process queue, so a read
// answers only after the writes queued before it. Tauri runs commands
// concurrently, so Rust's own lock orders two writers but not two invokes; in
// cold-start mode the queue also keeps two read-modify-writes from reloading the
// same snapshot and dropping each other's change.
let opChain: Promise<unknown> = Promise.resolve();
function serialize<T>(op: () => Promise<T>): Promise<T> {
  const run = opChain.then(op, op);
  // Keep the queue alive whether `op` fulfilled or rejected; callers still get `run`.
  opChain = run.catch(() => undefined);
  return run;
}

/** Cold-start only: re-read the aliased file into the plugin store's memory. */
async function reloadStore(): Promise<void> {
  const store = await getStore();
  await reloadToleratingEmptyStore(store);
}

/** Brings this process's view of `review-notes.json` up to date with writes made
 *  out of process (the MCP server). Outside cold-start every read already goes to
 *  the file, so this resolves at once; in cold-start mode it reloads the plugin
 *  store, queued so it can't land between another op's read and its save. */
export async function reloadReviewNotes(): Promise<void> {
  if (!COLD_START) return;
  return serialize(reloadStore);
}

// This store has NO legacy checkout-path keys (it postdates identity-keying), so
// we key on the identity directly — no `foldIdentityKey` fold is needed.
async function keyFor(repo: string): Promise<string> {
  return repoIdentity(repo);
}

/** Write `branch`'s note (or clear it with `note === null`) for `repo`. Outside
 *  cold-start the write runs in Rust, under the cross-process lock the MCP
 *  server's writer also takes. */
async function writeBranch(
  repo: string,
  branch: string,
  note: ReviewNote | null,
): Promise<void> {
  // Cold-start mode writes the aliased file through the plugin store: routing to
  // Rust would leak throwaway onboarding state into the user's own notes, and that
  // mode has no second writer to race.
  if (COLD_START) {
    return writeBranchToStore(await keyFor(repo), branch, note);
  }
  if (note === null) {
    await invoke<void>("review_notes_delete_branch", {
      repoPath: repo,
      branch,
    });
  } else {
    // The Rust writer stamps its own savedAt — a save is a save, whatever the
    // caller's record said.
    await invoke<boolean>("review_notes_set_branch", {
      repoPath: repo,
      branch,
      body: note.body,
    });
  }
}

/** The plugin-store write, the cold-start path (see [`writeBranch`]). */
async function writeBranchToStore(
  key: string,
  branch: string,
  note: ReviewNote | null,
): Promise<void> {
  const store = await getStore();
  const branches = { ...((await store.get<BranchNotes>(key)) ?? {}) };
  if (note === null) {
    delete branches[branch];
  } else {
    branches[branch] = note;
  }
  // Mirror the Rust writer's semantics exactly: an emptied branch map DROPS the
  // identity key from the store (never a lingering empty object), so the two
  // processes agree on the file layout.
  if (Object.keys(branches).length === 0) {
    await store.delete(key);
  } else {
    await store.set(key, branches);
  }
  // Autosave is off for this store, so only this save persists the change;
  // the next serialized reload reads it back, not a pre-write snapshot.
  await store.save();
}

/** The reviewer note for `repo`'s `branch`, or null if none is stored. Read in
 *  the write queue, so it answers after every write queued before it from any
 *  checkout of the repo. Outside cold-start it reads the file in Rust, under the
 *  writers' locks, and rejects when that read fails. */
export async function getReviewNote(
  repo: string,
  branch: string,
): Promise<ReviewNote | null> {
  // Awaited before queueing: this identity spawn inside the queue would hold
  // every write behind it (outside cold-start the Rust read still resolves its
  // own inside the queue, by design), a write queued meanwhile still runs first,
  // and it fills the identity memo `consumeReviewNote` matches siblings against.
  const id = await repoIdentity(repo);
  return serialize(async () => {
    if (!COLD_START)
      return invoke<ReviewNote | null>("review_notes_get_branch", {
        repoPath: repo,
        branch,
      });
    const store = await getStore();
    const branches = await store.get<BranchNotes>(id);
    return branches?.[branch] ?? null;
  });
}

/** Removes the reviewer note for `repo`'s `branch` (no-op if absent). */
export async function deleteReviewNote(
  repo: string,
  branch: string,
): Promise<void> {
  return serialize(async () => {
    // Only the cold-start plugin write needs fresh memory first, or its copy would
    // clobber an external write; the Rust route reads the file itself, under the lock.
    if (COLD_START) await reloadStore();
    await writeBranch(repo, branch, null);
  });
}
