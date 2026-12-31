import { invoke } from "@/lib/tauri/invoke";
import type { MergePreview, RemoteLens } from "../types";

export type MergeStrategy = "merge" | "squash" | "rebase" | "fast_forward";

/** Outcome of starting or finishing a local-PR merge: `merged` committed; `conflicts`
 *  paused in an isolated worktree for the user to resolve, without touching their
 *  branch or working tree (the worktree fields feed finish/abort). `already-merged`
 *  answers a start only: the head was already part of the base, so nothing was
 *  written and no worktree was made. */
export interface LocalPrMergeOutcome {
  status: "merged" | "conflicts" | "already-merged";
  conflicts: string[];
  /** The base tip after a successful merge (informational). */
  baseTip: string;
  /** The detached worktree holding the in-progress merge; null when merged clean. */
  worktreePath: string | null;
  /** The worktree's id, passed to finish; null when merged clean. */
  worktreeId: string | null;
  /** The oplog entry id, passed to finish/abort. */
  opId: string | null;
  /** The checkout path that entry is filed under, passed to finish/abort: records are
   *  shared by every checkout of the repository, the journal is keyed per checkout. */
  journalRepo: string;
}

/** Merges `approvedCommit`, a full object id, and refuses when `head` is on another
 *  commit. With `alreadyMergedOnly` it writes no commit: it refuses unless `base` already
 *  holds the approved one. */
export const gitMergeLocalPr = (
  repoPath: string,
  base: string,
  head: string,
  message: string,
  strategy: MergeStrategy,
  approvedCommit: string,
  alreadyMergedOnly: boolean,
) =>
  invoke<LocalPrMergeOutcome>("git_merge_local_pr", {
    repoPath,
    base,
    head,
    message,
    strategy,
    approvedCommit,
    alreadyMergedOnly,
  });

/** The commit the local branch `head` is on, read the way the merge reads it; null when
 *  there is no such branch. Rejects when git can't answer. */
export const gitLocalPrHeadTip = (repoPath: string, head: string) =>
  invoke<string | null>("git_local_pr_head_tip", { repoPath, head });

/** Commits a paused local-PR merge once its conflicts are resolved (staged) in the
 *  worktree at `worktreePath`. May itself return `conflicts` again for a multi-step
 *  rebase that re-pauses (in the same worktree). */
export const gitFinishLocalPrMerge = (
  repoPath: string,
  base: string,
  strategy: MergeStrategy,
  message: string,
  worktreePath: string,
  worktreeId: string,
  opId: string | null,
  journalRepo: string | null,
) =>
  invoke<LocalPrMergeOutcome>("git_finish_local_pr_merge", {
    repoPath,
    base,
    strategy,
    message,
    worktreePath,
    worktreeId,
    opId,
    journalRepo,
  });

/** What an abort did: `removed` = nothing this repository can remove backs the
 *  record any more (a path that is not one of its minted leaves is not its to
 *  remove, even one git still lists), false on a failed registry read or when a
 *  leaf of ours survived the removal; `closed` = the abort ended the merge, false
 *  when the entry was already closed as done while no registered worktree of ours
 *  backed it, and whenever `removed` is false (the entry is then left open). An
 *  abort refused while a finish or another abort holds the entry, or whose held
 *  claim the journal could not re-assert, rejects instead, having removed nothing. */
export interface LocalPrMergeAbortOutcome {
  removed: boolean;
  closed: boolean;
}

/** Rolls a paused local-PR merge back by deleting the merge worktree — the user's
 *  branch and working tree were never touched, so nothing else to undo. */
export const gitAbortLocalPrMerge = (
  repoPath: string,
  worktreePath: string,
  opId: string | null,
  journalRepo: string | null,
) =>
  invoke<LocalPrMergeAbortOutcome>("git_abort_local_pr_merge", {
    repoPath,
    worktreePath,
    opId,
    journalRepo,
  });

/** Outcome of starting or finishing a local PR's branch update (its base merged INTO
 *  its head): `updated` moved the head and left no worktree; `conflicts` paused in an
 *  isolated worktree whose fields, with `opId` and `journalRepo`, feed finish and
 *  discard. */
export interface LocalPrUpdateOutcome {
  status: "updated" | "conflicts";
  conflicts: string[];
  /** The head's new tip when updated; the tip the update started from on conflicts. */
  headTip: string;
  worktreePath: string | null;
  worktreeId: string | null;
  /** The journal entry the finish reads its anchor from; always present. */
  opId: string;
  /** The checkout path that entry is filed under (the journal is keyed per checkout). */
  journalRepo: string;
}

/** `updated` when the update had already landed (its resolved commit is on the head,
 *  even if no finish reported it): the caller treats it as a finish. */
export interface LocalPrDiscardOutcome {
  status: "discarded" | "updated";
}

/** Merges a local PR's base INTO its head in a hidden detached worktree. A clean merge
 *  moves the head at once (fast-forwarding a checked-out head's working tree); on
 *  conflicts the user's branch and working tree are untouched while they resolve. */
export const gitUpdateLocalPrHead = (
  repoPath: string,
  base: string,
  head: string,
) =>
  invoke<LocalPrUpdateOutcome>("git_update_local_pr_head", {
    repoPath,
    base,
    head,
  });

/** Commits a paused update's staged resolution and moves the head to it. No refusal
 *  removes the worktree or closes the entry, so the update stays retryable or
 *  discardable; one about the update itself that a retry cannot clear says to
 *  discard it and start again. */
export const gitFinishLocalPrUpdate = (
  repoPath: string,
  base: string,
  head: string,
  worktreePath: string,
  worktreeId: string,
  opId: string,
  journalRepo: string,
) =>
  invoke<LocalPrUpdateOutcome>("git_finish_local_pr_update", {
    repoPath,
    base,
    head,
    worktreePath,
    worktreeId,
    opId,
    journalRepo,
  });

/** Throws a paused update away. Once the repository resolves, and unless the
 *  update landed (by the journal, or by an unfinished entry's worktree commit;
 *  it then answers updated), it refuses while a finish holds the entry, or when
 *  its close could not be saved while a fresh read still finds the entry
 *  unfinished; a retry clears the entry once the journal can be written again.
 *  A journal unreadable from the start rules nothing out: the discard then
 *  answers discarded without removing a registered worktree. */
export const gitDiscardLocalPrUpdate = (
  repoPath: string,
  head: string,
  worktreePath: string,
  worktreeId: string,
  opId: string,
  journalRepo: string,
) =>
  invoke<LocalPrDiscardOutcome>("git_discard_local_pr_update", {
    repoPath,
    head,
    worktreePath,
    worktreeId,
    opId,
    journalRepo,
  });

/** Closes this checkout's unfinished update and paused merge journal entries whose
 *  id is not kept, but for one whose resolve worktree may still be there: its finish
 *  needs the entry open. Resolves to how many it closed. */
export const gitCloseAbandonedLocalPrUpdates = (
  repoPath: string,
  keepOpIds: string[],
) =>
  invoke<number>("git_close_abandoned_local_pr_updates", {
    repoPath,
    keepOpIds,
  });

/** Outcome of merging a remote PR's base INTO its head branch: `pushed` merged clean
 *  and the head branch was updated on the forge (never force); `conflicts` paused in
 *  an isolated worktree for the user to resolve (its fields feed finish/abort). */
export interface RemotePrResolveOutcome {
  status: "pushed" | "conflicts";
  /** May be EMPTY on a `conflicts` outcome that re-attached to an existing worktree
   *  whose conflicts are all resolved already — Finish is the next step, not a fault. */
  conflicts: string[];
  /** The detached worktree holding the paused merge; null when it pushed clean. */
  worktreePath: string | null;
  /** The worktree's id, passed to finish; null when it pushed clean. */
  worktreeId: string | null;
  /** The head branch's new tip after a successful push (informational). */
  pushedSha: string | null;
}

/** An existing resolve worktree, as returned by {@link gitFindRemotePrResolve}. The id
 *  is backend-owned — never derived from the path. */
export interface RemotePrResolveHandle {
  worktreePath: string;
  worktreeId: string;
}

/** Merges the lens remote's `<base>` into the PR's head branch in a hidden detached
 *  worktree — the user's branch and working tree are untouched. Idempotent: an existing
 *  resolve worktree for this PR+lens comes back as `conflicts` instead of a duplicate. */
export const gitMergeRemotePr = (
  repoPath: string,
  number: number,
  base: string,
  head: string,
  message: string | null,
  lens: RemoteLens,
) =>
  invoke<RemotePrResolveOutcome>("git_merge_remote_pr", {
    repoPath,
    number,
    base,
    head,
    message,
    lens,
  });

/** Commits a paused remote-PR resolution and pushes the head branch. Errors while any
 *  conflict is unresolved, and errors KEEPING the worktree if the remote head moved. */
export const gitFinishRemotePrResolve = (
  repoPath: string,
  head: string,
  worktreePath: string,
  worktreeId: string,
  message: string | null,
  lens: RemoteLens,
) =>
  invoke<RemotePrResolveOutcome>("git_finish_remote_pr_resolve", {
    repoPath,
    head,
    worktreePath,
    worktreeId,
    message,
    lens,
  });

/** Discards a paused remote-PR resolution by deleting its worktree — nothing was
 *  pushed and the user's branch was never touched, so nothing else to undo. */
export const gitAbortRemotePrResolve = (
  repoPath: string,
  worktreePath: string,
) => invoke<void>("git_abort_remote_pr_resolve", { repoPath, worktreePath });

/** The existing resolve worktree for this PR under this lens, or null — lets the view
 *  offer to resume a resolution left behind by an earlier session. */
export const gitFindRemotePrResolve = (
  repoPath: string,
  number: number,
  lens: RemoteLens,
) =>
  invoke<RemotePrResolveHandle | null>("git_find_remote_pr_resolve", {
    repoPath,
    number,
    lens,
  });

/** In-memory prediction of whether merging `head` into `base` will conflict, for
 *  the pre-merge preview line. Reuses the existing `MergePreview` shape. */
export const gitConflictPreview = (
  repoPath: string,
  base: string,
  head: string,
) => invoke<MergePreview>("git_conflict_preview", { repoPath, base, head });
