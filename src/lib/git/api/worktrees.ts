import { invoke } from "@/lib/tauri/invoke";

/** Hands a CLI review that reads the repository a detached checkout of `sha`, so
 *  it reads the reviewed files without moving the active branch: one reused
 *  worktree per repository, or a throwaway mint when that one is unavailable.
 *  Null only when the checkout is already at that commit (caller uses the repo
 *  root); rejects when the commit can't be prepared (object not local, or the
 *  checkout failed), and the caller stops the review. `withoutCodex` leaves the
 *  project's `.codex` out of the worktree, and answers null only when none is in
 *  the way in the checkout either. */
export const gitReviewWorktree = (
  repoPath: string,
  sha: string,
  withoutCodex?: boolean,
) =>
  invoke<string | null>("git_review_worktree", {
    repoPath,
    sha,
    withoutCodex,
  });

/** Releases the review workspace: the reused per-repo worktree is unclaimed, a
 *  throwaway mint is removed. Best-effort, idempotent. */
export const gitRemoveWorktree = (repoPath: string, worktreePath: string) =>
  invoke<void>("git_remove_worktree", { repoPath, worktreePath });

/** Reclaims leaked local-PR conflict worktrees: removes every hidden `gd-resolve-*`
 *  worktree whose path is NOT in `keepPaths` and that has nothing unfinished in it (the
 *  list of PRs can be lost, so a missing name alone removes nothing). Pass every active
 *  paused merge's `pendingMerge.worktreePath` (as it came from the merge outcome) AND the
 *  unfinished update's worktree path of every local PR that isn't closed or merged, an unknown
 *  status included. Those stay whatever is in them.
 *  Best-effort housekeeping, run once on repo open. */
export const gitCleanupOrphanedResolveWorktrees = (
  repoPath: string,
  keepPaths: string[],
) =>
  invoke<void>("git_cleanup_orphaned_resolve_worktrees", {
    repoPath,
    keepPaths,
  });

/** Why a kept checkout can't be carried on. */
export type KeptHoldWhy =
  | "noRecord"
  /** Its journal entry isn't paused any more, or the work of a paused one is no longer there
   *  to finish. */
  | "ended"
  | "unproven"
  | "branchGone"
  | "branchMoved"
  | "folderGone"
  | "unread";

export interface KeptCommit {
  id: string;
  subject: string;
}

/** What a local pull request that carries a kept checkout on again is made from. */
export interface KeptResume {
  kind: "update" | "merge";
  /** Null for an update. */
  strategy: "merge" | "squash" | "rebase" | null;
  base: string;
  head: string;
  opId: string;
  journalRepo: string;
  startedAt: string;
  /** The title and text git kept, for a plain merge alone. */
  message: string | null;
  /** The subject of the head branch's tip. */
  suggestedTitle: string | null;
}

/** A hidden `gd-resolve-*` worktree that the clean-up keeps, and what is in it. */
export interface KeptResolve {
  worktreePath: string;
  worktreeId: string;
  /** What this look found: the removal deletes only what still reads the same. */
  token: string;
  label: string | null;
  messageLine: string | null;
  startedAt: string | null;
  folderSince: string | null;
  inProgress: boolean;
  isFolderGone: boolean;
  conflicts: string[];
  /** Changed since git stopped, or new. */
  edited: string[];
  /** Changed against HEAD, exactly as git's merge left them. */
  merged: string[];
  /** One ending in "/" is a folder that is ignored whole. */
  ignored: string[];
  /** The newest 50 at most; `commitCount` counts all. */
  commits: KeptCommit[];
  commitCount: number;
  /** Why it can't be told whole; the removal is refused then. */
  unread: string | null;
  /** Exactly one of `resume` and `resumeHold` is set. */
  resume: KeptResume | null;
  resumeHold: { why: KeptHoldWhy; branch: string | null } | null;
}

/** The checkouts that {@link gitCleanupOrphanedResolveWorktrees} keeps though no record names
 *  them. Takes the same `keepPaths`, and as `keepOpIds` what
 *  `gitCloseAbandonedLocalPrUpdates` takes. Changes nothing. */
export const gitKeptResolves = (
  repoPath: string,
  keepPaths: string[],
  keepOpIds: string[],
) =>
  invoke<KeptResolve[]>("git_kept_resolves", {
    repoPath,
    keepPaths,
    keepOpIds,
  });

export type KeptRemovalStatus = "removed" | "changed" | "inUse";

/** Deletes one kept checkout with the work in it, only while it still is what `token` stands
 *  for. It ends no journal entry. */
export const gitRemoveKeptResolve = (
  repoPath: string,
  keepPaths: string[],
  worktreePath: string,
  token: string,
) =>
  invoke<{ status: KeptRemovalStatus }>("git_remove_kept_resolve", {
    repoPath,
    keepPaths,
    worktreePath,
    token,
  });
