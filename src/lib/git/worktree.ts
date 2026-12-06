import { deleteFactsOf } from "@/lib/git/api/branches";
import { invoke } from "@/lib/tauri/invoke";

/** A git worktree: an isolated branch checkout (used for agent sessions). */
export interface WorktreeInfo {
  /** Short session id (also the worktree directory name). */
  id: string;
  /** Absolute path to the worktree checkout. */
  path: string;
  /** The session branch (`gd/session/<id>`), or "" if detached. */
  branch: string;
  /** The commit the worktree was created from — base for the cumulative
   *  `base..HEAD` session diff. Resolved by create; "" from list. */
  base: string;
}

/** Creates a throwaway worktree off `baseRef` (default HEAD) on a fresh
 *  `gd/session/<id>` branch, for an agent session to run inside. */
export const createWorktree = (repoPath: string, baseRef?: string) =>
  invoke<WorktreeInfo>("git_worktree_create", {
    repoPath,
    baseRef: baseRef ?? null,
  });

/** Lists the repo's worktrees (for discovering orphans to clean up). */
export const listWorktrees = (repoPath: string) =>
  invoke<WorktreeInfo[]>("git_worktree_list", { repoPath });

/** A user-facing worktree (richer than `WorktreeInfo`): used by the worktree
 *  manager. Agent-session worktrees are filtered out by the backend and never
 *  appear here. */
export interface UserWorktree {
  /** Absolute path to the checkout (forward slashes, as git reports it). */
  path: string;
  /** Checked-out branch, or "" when detached. */
  branch: string;
  /** The worktree's HEAD commit sha (full). */
  head: string;
  /** The repo's main worktree (listed first); can't be removed. */
  isMain: boolean;
  /** Detached HEAD — no branch checked out. */
  isDetached: boolean;
  /** `git worktree lock`ed — blocks remove without force. */
  isLocked: boolean;
  /** Lock reason, when one was given (else ""). */
  lockReason: string;
  /** Epoch ms of the worktree's last git activity, probed from its index file's
   *  mtime with HEAD as the fallback. null when neither is readable. */
  lastActivityMs: number | null;
}

/** Lists the repo's *user* worktrees for the worktree manager — every checkout
 *  except the agent-session ones, which are app-internal and protected. The
 *  backend prunes stale entries first; `prune: false` skips that for a passive
 *  read. Only that case sends the key: every other call sends `{ repoPath }`. */
export const listUserWorktrees = (
  repoPath: string,
  opts?: { prune?: boolean },
) =>
  invoke<UserWorktree[]>(
    "git_worktree_list_user",
    opts?.prune === false ? { repoPath, prune: false } : { repoPath },
  );

/** Creates a user worktree at `path`. `newBranch` branches a fresh `branch` off
 *  `baseRef` (default HEAD); otherwise it checks out the existing `branch`.
 *  Rejects loudly when the branch is already checked out elsewhere. */
export const addUserWorktree = (
  repoPath: string,
  path: string,
  branch: string,
  newBranch: boolean,
  baseRef?: string,
) =>
  invoke<void>("git_worktree_add_user", {
    repoPath,
    path,
    branch,
    newBranch,
    baseRef: baseRef ?? null,
  });

/** Renames (moves) a user worktree from `fromPath` to `toPath`
 *  (`git worktree move`). Rejects the main worktree, an existing target, or a
 *  locked worktree (git's own message). */
export const moveUserWorktree = (
  repoPath: string,
  fromPath: string,
  toPath: string,
) => invoke<void>("git_worktree_move", { repoPath, fromPath, toPath });

/** Locks a worktree (`git worktree lock`) so git won't prune/move/remove it
 *  without force. `reason` is optional and shown back to the user. */
export const lockWorktree = (repoPath: string, path: string, reason?: string) =>
  invoke<void>("git_worktree_lock", { repoPath, path, reason: reason ?? null });

/** Unlocks a previously locked worktree. */
export const unlockWorktree = (repoPath: string, path: string) =>
  invoke<void>("git_worktree_unlock", { repoPath, path });

/** Repairs worktree links (`git worktree repair`) after the repo folder was
 *  moved or renamed. Safe + idempotent. */
export const repairWorktrees = (repoPath: string) =>
  invoke<void>("git_worktree_repair", { repoPath });

/** What a removal did with the branch it was asked to delete. The spared arms
 *  mean the branch is still there: it gained commits since the removal began
 *  (`sparedMoved`), or its tip couldn't be read or git refused the delete
 *  (`sparedUnreadable`). `notRequested`: no branch passed, or already gone. */
export type BranchCleanup =
  | "deleted"
  | "sparedMoved"
  | "sparedUnreadable"
  | "notRequested";

/** Mirrors `WorktreeRemoveOutcome` in `src-tauri/src/git/worktree.rs`. */
export interface WorktreeRemoveOutcome {
  branchCleanup: BranchCleanup;
  /** The commit the deleted branch pointed at; non-null exactly when branchCleanup is "deleted". */
  branchTip: string | null;
  /** The deleted branch's Keep local mark; non-null exactly when branchCleanup is "deleted". */
  branchKeptLocal: boolean | null;
  /** The deleted branch's upstream; null unless it was deleted with one. */
  branchUpstream: string | null;
  /** Non-null only when `expectedBranchTip` was sent and the branch pointed elsewhere
   *  before the removal began: nothing was removed, the worktree is still there. */
  tipMoved: { expected: string; actual: string } | null;
}

/** Removes a session worktree and (when given) deletes its branch, unless the
 *  branch moved since. `force` is required to drop a worktree with
 *  uncommitted changes. `expectedBranchTip` (full object id, only with a
 *  non-null `branch`) pins the delete; the key is sent only when it is a
 *  string, so a caller without a pin sends no `expectedBranchTip`. The deleted
 *  branch's Keep local mark is normalized like a plain delete's. */
export const removeWorktree = async (
  repoPath: string,
  path: string,
  branch: string | null,
  force: boolean,
  expectedBranchTip?: string | null,
): Promise<WorktreeRemoveOutcome> => {
  const out = await invoke<WorktreeRemoveOutcome>(
    "git_worktree_remove",
    typeof expectedBranchTip === "string"
      ? { repoPath, path, branch, force, expectedBranchTip }
      : { repoPath, path, branch, force },
  );
  const facts = deleteFactsOf({
    keptLocal: out.branchKeptLocal,
    upstream: out.branchUpstream,
  });
  return {
    ...out,
    branchKeptLocal: out.branchCleanup === "deleted" ? facts.keptLocal : null,
    branchUpstream: facts.upstream,
  };
};

/** Mirrors `WorktreeRemoveRefusal` in `src-tauri/src/git/worktree.rs`. Each axis
 *  is one of git's own unforced `worktree remove` refusals; null means that axis
 *  couldn't be read. A refusal is certain only when some axis is `true`. */
export interface WorktreeRemoveRefusal {
  locked: boolean | null;
  dirty: boolean | null;
  submodules: boolean | null;
}

/** Reads whether git's unforced `worktree remove`, run against `repoPath`, would
 *  refuse the linked worktree at `path` (its own folder). Rejects when `path` is
 *  no linked worktree, or is one of another repository. */
export const worktreeRemoveRefusal = (repoPath: string, path: string) =>
  invoke<WorktreeRemoveRefusal>("git_worktree_remove_refusal", {
    repoPath,
    path,
  });

/** Prunes stale worktree admin entries (e.g. after a crash). */
export const pruneWorktrees = (repoPath: string) =>
  invoke<void>("git_worktree_prune", { repoPath });

/** Opens a promote's window: until {@link endPromoteWindow}, GitDesktop's MCP
 *  server refuses branch, stash and history changes in this repository.
 *  Resolves to the token to close it with, or null when no marker could be
 *  placed (the promote then runs unmarked); rejects when another promote or an
 *  MCP branch change holds the repository. */
export const beginPromoteWindow = (repoPath: string, branch: string) =>
  invoke<string | null>("git_promote_begin", { repoPath, branch });

/** Re-stamps an open promote window's age, so a long removal leg can't run it
 *  past the expiry that bounds a stranded one. */
export const touchPromoteWindow = (token: string) =>
  invoke<void>("git_promote_touch", { token });

/** Closes the window {@link beginPromoteWindow} opened. */
export const endPromoteWindow = (token: string) =>
  invoke<void>("git_promote_end", { token });

/** Re-creates a kept session's worktree, checking out its EXISTING branch at
 *  `path` so the user can resume work (the branch already holds the kept work). */
export const resumeWorktree = (
  repoPath: string,
  path: string,
  branch: string,
) => invoke<void>("git_worktree_resume", { repoPath, path, branch });

/** Stages everything (incl. untracked) in a worktree and commits it. Returns
 *  the new commit hash, or null when the agent changed nothing. Used to commit
 *  each agent turn as a checkpoint. */
export const commitWorktreeAll = (worktreePath: string, message: string) =>
  invoke<string | null>("git_worktree_commit_all", { worktreePath, message });

/** Collapses a session branch's per-turn commits since `base` into one commit.
 *  Returns false when HEAD is already at base. Used by Keep when squashing. */
export const squashWorktree = (
  worktreePath: string,
  base: string,
  message: string,
) => invoke<boolean>("git_worktree_squash", { worktreePath, base, message });
