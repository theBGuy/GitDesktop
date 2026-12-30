import { isMoveOpenTo } from "@/lib/open-moves";
import { reloadLocalPrs } from "@/lib/pulls/local";
import { queryClient } from "@/lib/query-client";
import { loadSettings } from "@/lib/settings/api";
import { invoke } from "@/lib/tauri/invoke";
import type { RebasePin } from "../types";

/** With `fastForwardBehind` on, moves each local branch that is only behind the
 *  remote branch of its own name that it tracks up to it, unless a relocate may
 *  still have records to bring there: an approval that holds a branch back can
 *  be among them. A move clears the approval of the local pull requests on the
 *  branch, which are then read again: an open page shows the cached one until
 *  then. Always resolves: it follows a fetch or pull that already succeeded, and
 *  a failure here must not make that one read as failed. */
export const gitFastForwardBehind = async (repoPath: string): Promise<void> => {
  try {
    const { fastForwardBehind } = await loadSettings();
    if (fastForwardBehind !== true || isMoveOpenTo(repoPath)) return;
    const { approvalsCleared } = await invoke<{
      moved: number;
      approvalsCleared: boolean;
    }>("git_fast_forward_behind", { repoPath });
    if (!approvalsCleared) return;
    await reloadLocalPrs();
    // Not awaited: the fetch doesn't wait for an open page's refetch.
    void queryClient.invalidateQueries({ queryKey: ["local-prs"] });
  } catch {
    // Branches that didn't move stay behind, and their counts still show it. A
    // failed reload leaves the last known local pull requests.
  }
};

export const gitFetch = async (repoPath: string) => {
  await invoke<void>("git_fetch", { repoPath });
  await gitFastForwardBehind(repoPath);
};

/** Fetch a single named remote (`git fetch --prune --no-prune-tags <remote>`),
 *  unlike {@link gitFetch}, which reads the remote of the branch you're on, or
 *  every remote when Git's `fetch.all` is on.
 *  Used to sync a fork's `upstream` from any branch. It moves no local branch:
 *  some callers are reads that invalidate nothing afterwards, so one that wants
 *  the move calls {@link gitFastForwardBehind} itself. */
export const gitFetchRemote = (repoPath: string, remote: string) =>
  invoke<void>("git_fetch_remote", { repoPath, remote });

/** The default branch name (e.g. `"main"`) of a named remote — the branch a
 *  fork's upstream sync targets. Resolves the local remote HEAD, doing one
 *  network call to set it if unknown. */
export const gitRemoteDefaultBranch = (repoPath: string, remote: string) =>
  invoke<string>("git_remote_default_branch", { repoPath, remote });

/** Pull mode: fast-forward only (default), or reconcile a diverged branch. */
export type PullMode = "ffOnly" | "rebase" | "merge";

export const gitPull = async (repoPath: string, mode: PullMode = "ffOnly") => {
  await invoke<void>("git_pull", { repoPath, mode });
  await gitFastForwardBehind(repoPath);
};

/**
 * What a stash → run → reapply compound did. Each command below stashes
 * (including untracked files), runs its operation, then puts its own stash entry
 * back — reporting which of those steps landed rather than collapsing to a bare
 * success/failure, so the UI can say where the user's changes ended up.
 *
 * `stderr` on the failure variants is the underlying git output; the stash is
 * retained in every variant that names it, and is the user's safety net.
 *
 * `lostStash` is the full object id of an entry that left the stash list and
 * couldn't be stored back; absent when none did. On `reapplied` and
 * `opFailedRestored` it is one that this operation didn't make: another
 * worktree's or program's, or an older one of the user's. On every other variant
 * it is the operation's own, so the stash that variant names is not in the list.
 *
 * `unidentified` (on `stashedOnly`, `reapplyConflicted` and `opFailedStashKept`)
 * = the app couldn't tell which entry is its own, and the one on top can be another
 * worktree's: no text may tell the user to pop one or say that "the stash" holds
 * their changes. Never true together with `lostStash` or `conflicted`.
 */
export type AutostashOutcome =
  /** Tree was clean at stash time; the operation ran plainly. */
  | { kind: "nothingStashed" }
  /** Switch with `reapply: false` — stash kept deliberately, nothing put back. */
  | { kind: "stashedOnly"; unidentified: boolean; lostStash?: string }
  /** stash → run → reapply, all clean. */
  | { kind: "reapplied"; lostStash?: string }
  /** The changes are back, but their staged versions are only in the kept stash. */
  | { kind: "reappliedWithoutStaging"; stderr: string; lostStash?: string }
  /** The operation succeeded but the put-back failed, or wasn't tried because the
   *  entry is `unidentified`; the stash is kept.
   *  `conflicted` = it left unmerged paths to resolve; false = nothing to
   *  resolve, though the tracked changes can be back. `stashSha` = the kept
   *  backup entry's full object id; null unless the put-back left conflicts,
   *  brought every untracked file back, and the entry is on top of the list
   *  afterwards. `holdsStaged` = the entry holds versions that were staged,
   *  whether or not `stashSha` names it; false when it couldn't be read. */
  | {
      kind: "reapplyConflicted";
      stderr: string;
      conflicted: boolean;
      stashSha: string | null;
      holdsStaged: boolean;
      unidentified: boolean;
      lostStash?: string;
    }
  /** The operation failed cleanly and the changes were restored. */
  | { kind: "opFailedRestored"; stderr: string; lostStash?: string }
  /** The operation failed and the stash is kept. `inProgress` = it left
   *  in-progress state, so ConflictBanner offers Continue/Abort; false = the
   *  changes couldn't be put back in full, and there is no banner.
   *  `holdsStaged` as above. `restored` = the working files are back and only
   *  the staged versions stayed in the stash. */
  | {
      kind: "opFailedStashKept";
      stderr: string;
      inProgress: boolean;
      holdsStaged: boolean;
      restored: boolean;
      unidentified: boolean;
      lostStash?: string;
    };

/** Whether the operation inside a compound succeeded: a failed one resolves with
 *  its outcome rather than rejecting. */
const operationLanded = ({ kind }: AutostashOutcome) =>
  kind !== "opFailedRestored" && kind !== "opFailedStashKept";

export const gitPullAutostash = async (
  repoPath: string,
  mode: PullMode = "ffOnly",
) => {
  const outcome = await invoke<AutostashOutcome>("git_pull_autostash", {
    repoPath,
    mode,
  });
  if (operationLanded(outcome)) await gitFastForwardBehind(repoPath);
  return outcome;
};

/** `into` names the branch that has to be checked out: with another one there it rejects and
 *  stashes nothing. Without it the merge goes into whatever is checked out. */
export const gitMergeAutostash = (
  repoPath: string,
  branch: string,
  into?: string,
) =>
  invoke<AutostashOutcome>("git_merge_autostash", {
    repoPath,
    branch,
    into: into ?? null,
  });

// The key is always sent, as `gitRebase` sends it.
export const gitRebaseAutostash = (
  repoPath: string,
  branch: string,
  pin?: RebasePin,
) =>
  invoke<AutostashOutcome>("git_rebase_autostash", {
    repoPath,
    branch,
    pin: pin ?? null,
  });

export const gitRebaseOntoAutostash = (
  repoPath: string,
  newBase: string,
  oldBase: string,
) =>
  invoke<AutostashOutcome>("git_rebase_onto_autostash", {
    repoPath,
    newBase,
    oldBase,
  });

/** `noGuess` as in `gitCheckoutBranch`, asked before anything is stashed. It is about a
 *  local branch, so it goes with a null `remote` alone. */
export const gitSwitchAutostash = (
  repoPath: string,
  name: string,
  remote: string | null,
  reapply: boolean,
  { noGuess = false }: { noGuess?: boolean } = {},
) =>
  invoke<AutostashOutcome>("git_switch_autostash", {
    repoPath,
    name,
    remote,
    reapply,
    ...(noGuess && remote === null ? { noGuess } : {}),
  });

/** One commit a rebase pull would rewrite away (mirrors the Rust
 *  `DroppedCommit` in git/pull_guard.rs). */
export interface DroppedCommit {
  sha: string;
  subject: string;
  author: string;
  authorDate: string;
}

/** The structured refusal a rebase pull throws when the upstream was rewritten
 *  and replaying would rewrite local commits away. Wire shape pinned by the Rust
 *  test `pull_rebase_would_drop_serializes_to_the_pinned_wire_shape` (error.rs);
 *  narrow a thrown value to it with `isPullWouldDrop` (lib/error-summary.ts).
 *
 *  Deliberately outside the `AppError` union: its `kind` carries a payload no
 *  generic error presenter reads, and every consumer reaches it through the
 *  classifier instead. */
export interface PullWouldDrop {
  kind: "pullRebaseWouldDrop";
  message: string;
  /** Short local branch name (`main`). */
  branch: string;
  /** Short upstream name (`origin/main`). */
  upstream: string;
  /** The local branch's tip when the guard ran — the decision's `expectedTip`. */
  branchTip: string;
  /** The upstream tip a rebase would land on. */
  newTip: string;
  /** The commit the branch and the upstream share. Informational: Keep rebases
   *  from `newTip`, so git skips any commit whose change the upstream already
   *  holds. */
  mergeBase: string;
  /** Base ABOVE them, so a rebase from it leaves them behind — `drop`. */
  forkPoint: string;
  commits: DroppedCommit[];
}

/** The structured refusal a rebase pull throws when the upstream shares no
 *  history with the branch and git has no fork point for it, so a bare rebase
 *  would replay every local commit onto it. Wire shape pinned by error.rs's
 *  tests; narrow a thrown value to it with `isPullWouldReplay`
 *  (lib/error-summary.ts). It is answered through `gitPullRebaseDecided` with
 *  `keepBase` and `dropBase` both set to `newTip`, the pair the backend reads
 *  as this replay. */
export interface PullWouldReplay {
  kind: "pullRebaseWouldReplay";
  message: string;
  /** Short local branch name (`main`). */
  branch: string;
  /** Short upstream name (`origin/main`). */
  upstream: string;
  /** The upstream remote's URL with any login masked; null for a local
   *  upstream or an unreadable URL. */
  remoteUrl: string | null;
  /** The local branch's tip when the guard ran — the decision's `expectedTip`. */
  branchTip: string;
  /** The upstream tip the replay lands on. */
  newTip: string;
  /** The most commits the rebase would replay, at least one: merges included
   *  when `rebase.rebaseMerges` may recreate them. Git skips any commit whose
   *  change the upstream already holds. */
  count: number;
  /** Whether the repository is a shallow clone, false when that read failed. */
  shallow: boolean;
}

/** The user's answer to the pull guard. Mirrors the two words Rust's
 *  `decided_base` accepts; anything else is refused there. */
export type PullDecision = "keep" | "drop";

/** What a decided pull rebases against. Every SHA is copied verbatim off the
 *  refusal that raised the question — the app auto-fetches in the background,
 *  so re-deriving any of them would answer about a different state than the
 *  user was shown. Keep sends `newTip` as `keepBase`, Drop's `dropBase` is the
 *  refusal's `forkPoint`, and a replay sends `newTip` for both. */
export interface PullDecisionShas {
  /** The branch the guard asked about, so the answer can only ever land on it. */
  branch: string;
  decision: PullDecision;
  newTip: string;
  keepBase: string;
  dropBase: string;
  expectedTip: string;
}

/** Phase B of a guarded rebase pull. Rejects with a `PULL_DECISION_STALE`
 *  message when the branch moved since the guard ran. */
export const gitPullRebaseDecided = async (
  repoPath: string,
  decided: PullDecisionShas,
) => {
  await invoke<void>("git_pull_rebase_decided", {
    repoPath,
    branch: decided.branch,
    decision: decided.decision,
    newTip: decided.newTip,
    keepBase: decided.keepBase,
    dropBase: decided.dropBase,
    expectedTip: decided.expectedTip,
  });
  await gitFastForwardBehind(repoPath);
};

export const gitPullRebaseDecidedAutostash = async (
  repoPath: string,
  decided: PullDecisionShas,
) => {
  const outcome = await invoke<AutostashOutcome>(
    "git_pull_rebase_decided_autostash",
    {
      repoPath,
      branch: decided.branch,
      decision: decided.decision,
      newTip: decided.newTip,
      keepBase: decided.keepBase,
      dropBase: decided.dropBase,
      expectedTip: decided.expectedTip,
    },
  );
  if (operationLanded(outcome)) await gitFastForwardBehind(repoPath);
  return outcome;
};

/** Which guarantee a completed push actually ran under (mirrors the Rust
 *  `PushGuard` in git/remote/push.rs). Only meaningful when `force` is set: a
 *  non-force push has no lease to degrade and reports the neutral
 *  `"leaseAndIncludes"`. The two `leaseOnly*` values mean the push landed with
 *  `--force-with-lease` alone, so a caller announcing it must not claim the
 *  stronger `--force-if-includes` protection. */
export type PushGuard =
  | "leaseAndIncludes"
  | "leaseOnlyOldGit"
  | "leaseOnlyNoReflog"
  | "leasePinnedNoTrackingReflog";

/** What the starter pinned and measured. `expectedBranch` is the branch HEAD
 *  must still be on (`"HEAD"` = detached), checked before every spawn;
 *  `expectedHead` (needs `expectedBranch`) is the full commit id HEAD must still
 *  be at; `creates` = the starter found the destination absent, so the backend
 *  leases the push to create-only; `updateOnly` = the push may only fast-forward
 *  a destination that is still where the tracking ref has it, never create one
 *  (needs `branch`, `remote` and `remoteBranch`; refused beside force,
 *  setUpstream or `creates`). */
export interface PushPins {
  expectedBranch?: string;
  expectedHead?: string;
  creates?: boolean;
  updateOnly?: boolean;
}

/** `remoteBranch` names the DESTINATION branch when it differs from the local
 *  one (pushing back to a fork PR's head); it requires both `branch` and
 *  `remote`, and never sets upstream. An explicit `remote` always wins over the
 *  branch's push configuration. */
export const gitPush = (
  repoPath: string,
  setUpstream: boolean,
  force = false,
  branch?: string,
  remote?: string,
  remoteBranch?: string,
  pins?: PushPins,
) =>
  invoke<PushGuard>("git_push", {
    repoPath,
    setUpstream,
    force,
    branch: branch ?? null,
    remote: remote ?? null,
    remoteBranch: remoteBranch ?? null,
    expectedBranch: pins?.expectedBranch ?? null,
    expectedHead: pins?.expectedHead ?? null,
    creates: pins?.creates ?? false,
    updateOnly: pins?.updateOnly ?? false,
  });
