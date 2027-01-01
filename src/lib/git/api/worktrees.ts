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
 *  paused merge's `pendingMerge.worktreePath` (as it came from the merge outcome) AND every
 *  open local PR's unfinished update worktree path, which stay whatever is in them.
 *  Best-effort housekeeping, run once on repo open. */
export const gitCleanupOrphanedResolveWorktrees = (
  repoPath: string,
  keepPaths: string[],
) =>
  invoke<void>("git_cleanup_orphaned_resolve_worktrees", {
    repoPath,
    keepPaths,
  });
