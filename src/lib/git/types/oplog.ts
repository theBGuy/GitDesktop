export interface RepoOpState {
  merging: boolean;
  rebasing: boolean;
  cherryPicking: boolean;
  reverting: boolean;
  /** An interactive rebase is paused at an `edit` (vs a conflict). */
  editPaused: boolean;
  /** Why an in-progress rebase is stopped: "edit" | "pick" | "exec" |
   *  "break" | "merge" | "am" | "other"; null when no rebase is in progress.
   *  "am" is a stopped `git am`, which reports `rebasing` too. Render any value
   *  this build doesn't know as "other". */
  rebaseStop:
    | "edit"
    | "pick"
    | "exec"
    | "break"
    | "merge"
    | "am"
    | "other"
    | null;
}

export type RepoOp = "merge" | "rebase" | "cherry-pick" | "revert";

/** What an Abort would take besides the conflict resolutions: the files whose other
 *  edits go, from the repository's top and sorted, `null` where Git can't say. `keep`
 *  is how to keep them first; `nothing` when no named file is on disk any more. */
export interface OpAbortLosses {
  paths: string[] | null;
  keep: "unstage" | "copy" | "nothing";
}

/** What Continue did. `completed`: the operation went on or ended. `skipped`: the pick
 *  had nothing to commit and was skipped. `askToSkip`: found before anything ran, so
 *  nothing changed; `pick` is the full id of the pick a yes would skip, `paths` the files
 *  with unstaged or untracked work, from the repository's top, empty when they couldn't
 *  be read. `nothingStaged`: found after Git ran; the pick it stopped on is still
 *  paused, and the next Continue asks about it or skips it. `skipped` and
 *  `nothingStaged` speak for one pick: a longer sequence may have committed others. */
export type OpContinueOutcome =
  | { kind: "completed" }
  | { kind: "skipped" }
  | { kind: "askToSkip"; pick: string; paths: string[] }
  | { kind: "nothingStaged" };

/**
 * One journaled entry from GitDesktop's operation log (`oplog.rs`) — a risky compound
 * git op plus the state it started from, so an interrupted op can be traced or
 * recovered. `op`/`status` are typed as their known values but must be rendered
 * tolerantly (a future backend value must not crash the UI). Wire shape is camelCase.
 */
export interface OpLogEntry {
  id: string;
  op:
    | "merge_local_pr"
    | "cherry_pick_onto"
    | "rewrite_commits"
    | "rebase_edit"
    | "pull_rebase_drop"
    | "update_local_pr_head";
  /** Human label, e.g. "Squash-merge feature → main". */
  label: string;
  /** "paused" = handed to you mid-op (a stopped cherry-pick, a conflicted rebase
   *  pull, or a local PR update or into-base merge paused on conflicts),
   *  neither in-flight nor finished. "concluded" = that op ended outside the
   *  app, so the journal knows only that it is over (no finish time). */
  status: "pending" | "done" | "failed" | "dismissed" | "paused" | "concluded";
  /** ISO timestamp the op started. */
  startedAt: string;
  /** ISO timestamp the op finished, or null while still open. */
  finishedAt: string | null;
  /** The branch (or "HEAD" if detached) we were on before the op. */
  originalRef: string | null;
  /** Pre-op HEAD sha. */
  originalSha: string;
  /** The reset-rollback target tip, if one was captured. */
  preOpTip: string | null;
  /** Failure detail when `status === "failed"`. */
  error: string | null;
}
