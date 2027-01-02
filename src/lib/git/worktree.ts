import { deleteFactsOf } from "@/lib/git/api/branches";
import { type AppError, invoke } from "@/lib/tauri/invoke";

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
 *  except the agent-session ones, which are app-internal and protected.
 *  `prune: true` first removes the records of worktrees whose folder is missing,
 *  one on an unplugged drive included, so only a surface or a press that acts on
 *  branches or worktrees passes it. Required, so a passive read can't prune by
 *  omission. Only `false` is sent: the backend prunes without the key. */
export const listUserWorktrees = (
  repoPath: string,
  { prune }: { prune: boolean },
) =>
  invoke<UserWorktree[]>(
    "git_worktree_list_user",
    prune ? { repoPath } : { repoPath, prune: false },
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
  "deleted" | "sparedMoved" | "sparedUnreadable" | "notRequested";

/** Mirrors `WorktreeRemoveOutcome` in `src-tauri/src/git/worktree.rs`. */
export interface WorktreeRemoveOutcome {
  branchCleanup: BranchCleanup;
  /** The commit the deleted branch pointed at; non-null exactly when branchCleanup is "deleted". */
  branchTip: string | null;
  /** The deleted branch's Keep local mark; non-null exactly when branchCleanup is "deleted". */
  branchKeptLocal: boolean | null;
  /** The deleted branch's upstream; null unless it was deleted with one. */
  branchUpstream: string | null;
  /** The agent session the deleted branch was marked with (its id), read under the
   *  delete's own lock; null unless it was deleted with one. */
  branchSession: string | null;
  /** Non-null only when `expectedBranchTip` was sent and the branch pointed elsewhere
   *  before the removal began: nothing was removed, the worktree is still there. */
  tipMoved: { expected: string; actual: string } | null;
}

/** The worktree a user saw when they chose to remove it: `branch` is "" for a detached
 *  one, which `head` then tells apart. Mirrors `ShownWorktree` in
 *  `src-tauri/src/git/worktree.rs`. */
export interface ShownWorktree {
  branch: string;
  head: string;
}

/** Which try a removal is, when a second one follows a first that a file in use stopped.
 *  Mirrors `RemovalTurn` in `src-tauri/src/git/worktree.rs`. */
export type RemovalTurn = "first" | "second";

/** Removes a session worktree and (when given) deletes its branch, unless the
 *  branch moved since. `force` is required to drop a worktree with
 *  uncommitted changes. `expectedBranchTip` (full object id, only with a
 *  non-null `branch`) pins the delete; the key is sent only when it is a
 *  string, so a caller without a pin sends no `expectedBranchTip`. `turn` "second"
 *  finishes a removal whose "first" one a file in use stopped: over an unlisted folder
 *  with files the backend then asks unless it knows all of it as what that one left. A
 *  caller that won't come back sends none.
 *  With `shown`, another worktree that is at `path` by now stays, forced or not, and the
 *  call rejects with `invalidArgument`. The deleted branch's Keep local mark is
 *  normalized like a plain delete's. */
export const removeWorktree = async (
  repoPath: string,
  path: string,
  branch: string | null,
  force: boolean,
  expectedBranchTip?: string | null,
  turn?: RemovalTurn,
  shown?: ShownWorktree,
): Promise<WorktreeRemoveOutcome> => {
  const out = await invoke<WorktreeRemoveOutcome>("git_worktree_remove", {
    repoPath,
    path,
    branch,
    force,
    ...(typeof expectedBranchTip === "string" ? { expectedBranchTip } : {}),
    ...(turn ? { turn } : {}),
    ...(shown ? { shown } : {}),
  });
  const facts = deleteFactsOf({
    keptLocal: out.branchKeptLocal,
    upstream: out.branchUpstream,
  });
  return {
    ...out,
    branchKeptLocal: out.branchCleanup === "deleted" ? facts.keptLocal : null,
    branchUpstream: facts.upstream,
    branchSession:
      typeof out.branchSession === "string" ? out.branchSession : null,
  };
};

/** Mirrors `WorktreeRemoveRefusal` in `src-tauri/src/git/worktree.rs`. Each axis is
 *  one of git's own unforced `worktree remove` refusals; null means that axis
 *  couldn't be read. A refusal is certain only when some axis is `true`, or over a
 *  `leftover` with files, which the app refuses by itself. git's `validate_worktree`
 *  check, between the lock and submodules, has no axis. */
export interface WorktreeRemoveRefusal {
  locked: boolean | null;
  /** What git prints after "lock reason: " ("" for a lock without one); null
   *  when unlocked, or when git's words for the reason couldn't be named. */
  lockReason: string | null;
  dirty: boolean | null;
  submodules: boolean | null;
  /** What a folder that git lists as no worktree holds; absent for a listed one.
   *  Every axis is then null. */
  leftover?: "empty" | "files";
}

/** Reads whether git's unforced `worktree remove`, run against `repoPath`, would
 *  refuse the linked worktree at `path` (its own folder). A folder there without a
 *  record, or whose record lost its `gitdir`, answers with `leftover`, and a copied
 *  worktree folder, whose `.git` names this repository's record, with every axis null.
 *  Anything else that is no linked worktree of this repository rejects. */
export const worktreeRemoveRefusal = (repoPath: string, path: string) =>
  invoke<WorktreeRemoveRefusal>("git_worktree_remove_refusal", {
    repoPath,
    path,
  });

/** The refusal the backend answers a removal of the worktree at `path` with, forced
 *  or not, while another worktree would go with its folder; null when nothing is in
 *  the way. Rejects when it couldn't be asked. */
export const worktreeNestedRefusal = (repoPath: string, path: string) =>
  invoke<AppError | null>("git_worktree_nested_refusal", { repoPath, path });

const LOCK_OVERRIDE = "use 'remove -f -f' to override or unlock first";

/** `is_eol_warning` in src-tauri/src/git/runner.rs. */
const EOL_WARNING =
  /will be replaced by CRLF|will be replaced by LF|original line endings in your working directory/;

/** The backend's `AppError::Git` for a failed run whose stderr was `raw`:
 *  `strip_eol_warnings` (git/runner.rs: line-ending advisories dropped, lines
 *  rejoined without the final newline), then `git_message` (error.rs) as the
 *  message. */
function gitError(raw: string, code: number): AppError {
  const lines = raw.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const stderr = lines
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
    .filter((line) => !EOL_WARNING.test(line))
    .join("\n");
  const trimmed = stderr.trim();
  return {
    kind: "git",
    message: trimmed || `git exited with code ${code}`,
    code,
    stderr,
  };
}

/** The backend's removal answers these words by itself over an unlisted folder with
 *  files (`remove_worktree_after`, git/worktree.rs), so both sides change together. */
const UNCOMMITTED = "contains modified or untracked files";
const uncommittedText = (path: string) =>
  `fatal: '${path}' ${UNCOMMITTED}, use --force to delete it`;

/** Whether a refusal of {@link worktreeRemoveRefusalError} is about files that no commit
 *  has, for a caller that has better words for it than git. */
export const isUncommittedRefusal = (refusal: AppError): boolean =>
  refusal.kind === "git" && refusal.message.includes(UNCOMMITTED);

/** What the backend rejects with when git 2.51.1 refuses `worktree remove <path>`
 *  for the first axis git checks (locked, then submodules, then dirty; git's
 *  `validate_worktree` between the lock and submodules isn't mirrored) that
 *  `refusal` reads true: git's stderr as `gitError` serializes it. Null when no
 *  axis refuses, or when an axis git checks first couldn't be read, since git may
 *  refuse there in other words. A locked axis also needs the read's `lockReason`
 *  (never the list's, which before git 2.36 is the plain listing's quoted text);
 *  without it the refusal is null. A folder with files that git doesn't list answers
 *  as a dirty one, as the backend's own unforced removal does: git can't check it. */
export function worktreeRemoveRefusalError(
  path: string,
  refusal: WorktreeRemoveRefusal,
): AppError | null {
  const { lockReason } = refusal;
  const refused = (text: string): AppError => gitError(`${text}\n`, 128);
  // Ours, not git's: the backend's filter would drop it for a path that reads like a
  // line-ending advisory.
  if (refusal.leftover === "files") {
    const message = uncommittedText(path);
    return { kind: "git", message, code: 128, stderr: message };
  }
  if (refusal.locked !== false)
    return refusal.locked === true && lockReason !== null
      ? refused(
          lockReason
            ? `fatal: cannot remove a locked working tree, lock reason: ${lockReason}\n${LOCK_OVERRIDE}`
            : `fatal: cannot remove a locked working tree;\n${LOCK_OVERRIDE}`,
        )
      : null;
  if (refusal.submodules !== false)
    return refusal.submodules === true
      ? refused(
          "fatal: working trees containing submodules cannot be moved or removed",
        )
      : null;
  return refusal.dirty === true ? refused(uncommittedText(path)) : null;
}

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
