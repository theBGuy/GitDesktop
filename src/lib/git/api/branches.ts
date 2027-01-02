import { invoke } from "@/lib/tauri/invoke";
import type {
  Branch,
  BranchAncestry,
  BranchDivergence,
  BranchMergePreview,
  BranchRewriteStatus,
  RebasePin,
  RemoteBranch,
  RemoteBranchPulls,
  RemoteRenameCheck,
  RemoteRenameOutcome,
} from "../types";

export const gitBranches = (repoPath: string) =>
  invoke<Branch[]>("git_branches", { repoPath });

export const gitRemoteBranches = (repoPath: string) =>
  invoke<RemoteBranch[]>("git_remote_branches", { repoPath });

/** `noGuess` refuses a name that is no local branch. Without it git makes that branch from
 *  the one remote that has the name. */
export const gitCheckoutBranch = (
  repoPath: string,
  name: string,
  { noGuess = false }: { noGuess?: boolean } = {},
) =>
  invoke<void>("git_checkout_branch", {
    repoPath,
    name,
    ...(noGuess ? { noGuess } : {}),
  });

export const gitCheckoutRemoteBranch = (
  repoPath: string,
  remote: string,
  name: string,
) => invoke<void>("git_checkout_remote_branch", { repoPath, remote, name });

export const gitCreateBranch = (
  repoPath: string,
  name: string,
  checkout: boolean,
  startPoint?: string,
  noTrack?: boolean,
) =>
  invoke<void>("git_create_branch", {
    repoPath,
    name,
    checkout,
    startPoint: startPoint ?? null,
    noTrack: noTrack ?? false,
  });

export const gitSetBranchArchived = (
  repoPath: string,
  name: string,
  archived: boolean,
) => invoke<void>("git_set_branch_archived", { repoPath, name, archived });

export const gitSetBranchKeepLocal = (
  repoPath: string,
  name: string,
  keepLocal: boolean,
) => invoke<void>("git_set_branch_keep_local", { repoPath, name, keepLocal });

/** Marks a restored branch as `session`'s again. Rejects for a name that is an agent
 *  session's own or carries another session's mark; a branch that isn't there gets none. */
export const gitSetBranchSession = (
  repoPath: string,
  name: string,
  session: string,
) => invoke<void>("git_set_branch_session", { repoPath, name, session });

/** What a completed rename reports beyond success. */
export interface RenameBranchOutcome {
  /** Set when the branch was renamed but its local pull requests couldn't all be
   *  moved to the new name; shown as the success toast's description. */
  warning: string | null;
}

export const gitRenameBranch = (
  repoPath: string,
  oldName: string,
  newName: string,
) =>
  invoke<RenameBranchOutcome>("git_rename_branch", {
    repoPath,
    oldName,
    newName,
  });

/** Whether `oldName` can also be renamed on `remote`: local checks first, then
 *  one live read of the remote. `newName` is null while there is none. */
export const gitRemoteRenameCheck = (
  repoPath: string,
  oldName: string,
  newName: string | null,
  remote: string,
) =>
  invoke<RemoteRenameCheck>("git_remote_rename_check", {
    repoPath,
    oldName,
    newName,
    remote,
  });

/** Renames `oldName` here, pushes `newName` to `remote` and deletes
 *  `remote`/`oldName` under a lease on `expectedOldTip` (the check's tip). */
export const gitRenameBranchRemote = (
  repoPath: string,
  oldName: string,
  newName: string,
  remote: string,
  expectedOldTip: string | null,
) =>
  invoke<RemoteRenameOutcome>("git_rename_branch_remote", {
    repoPath,
    oldName,
    newName,
    remote,
    expectedOldTip,
  });

/** Open pull or merge requests headed on `branch` of `remote`, in that
 *  repository and its parent. */
export const forgePrsOnRemoteBranch = (
  repoPath: string,
  remote: string,
  branch: string,
) =>
  invoke<RemoteBranchPulls>("forge_prs_on_remote_branch", {
    repoPath,
    remote,
    branch,
  });

/** What a local branch delete did. `tip` is the commit the branch pointed at
 *  when it was deleted (a lowercase full id); `keptLocal`, `upstream` and `session`
 *  are the Keep local mark, upstream and agent session's mark (its id) the delete
 *  removed, read under its own lock.
 *  `tipMoved` comes back only when an `expectedTip` was sent and the branch
 *  pointed elsewhere: nothing was deleted. */
export type DeleteBranchOutcome =
  | {
      status: "deleted";
      tip: string;
      keptLocal: boolean;
      upstream: string | null;
      session: string | null;
    }
  | { status: "tipMoved"; expected: string; actual: string };

/** Deletes a local branch. With `expectedTip` (a full object id) the delete
 *  happens only while the branch still points there. The delete also removes
 *  the branch's whole `branch.<name>` config section; a "deleted" answer
 *  carries what it removed, normalized so a malformed Keep local mark reads as
 *  marked. */
export const gitDeleteBranch = async (
  repoPath: string,
  name: string,
  expectedTip?: string,
): Promise<DeleteBranchOutcome> => {
  const out = await invoke<DeleteBranchOutcome>("git_delete_branch", {
    repoPath,
    name,
    expectedTip: expectedTip ?? null,
  });
  if (out.status !== "deleted") return out;
  const session = typeof out.session === "string" ? out.session : null;
  return { ...out, ...deleteFactsOf(out), session };
};

/** Deletes `name` on `remote`, leased on `expectedTip` (a full commit id): a
 *  remote branch that moved since is not deleted and, once the backend's
 *  refusals pass, one already gone answers Ok. The backend refuses an absent
 *  or empty tip rather than delete unleased. */
export const gitDeleteRemoteBranch = (
  repoPath: string,
  remote: string,
  name: string,
  expectedTip: string | undefined,
) =>
  invoke<void>("git_delete_remote_branch", {
    repoPath,
    remote,
    name,
    expectedTip: expectedTip ?? null,
  });

export const gitDefaultBranch = (repoPath: string) =>
  invoke<string | null>("git_default_branch", { repoPath });

/** Conflict-auto-resolve strategy for a merge: "none" stops on conflicts,
 *  "ours"/"theirs" auto-resolve conflicting hunks via `-X`. */
export type MergeConflictStrategy = "none" | "ours" | "theirs";

export const gitMerge = (
  repoPath: string,
  branch: string,
  squash: boolean,
  noFf: boolean,
  strategy: MergeConflictStrategy,
) => invoke<void>("git_merge", { repoPath, branch, squash, noFf, strategy });

export const gitMergePreview = (
  repoPath: string,
  branch: string,
  strategy: MergeConflictStrategy,
) =>
  invoke<BranchMergePreview>("git_merge_preview", {
    repoPath,
    branch,
    strategy,
  });

export const gitMergeAncestry = (repoPath: string, branch: string) =>
  invoke<BranchAncestry>("git_merge_ancestry", { repoPath, branch });

// The key is always sent: a pinned run and an unpinned one differ only in it.
export const gitRebase = (repoPath: string, branch: string, pin?: RebasePin) =>
  invoke<void>("git_rebase", { repoPath, branch, pin: pin ?? null });

/** Rebases the current branch onto `newBase`, replaying only the commits after
 *  `oldBase` (`oldBase..HEAD`) — the "branched off the wrong branch" fix. */
export const gitRebaseOnto = (
  repoPath: string,
  newBase: string,
  oldBase: string,
) => invoke<void>("git_rebase_onto", { repoPath, newBase, oldBase });

export const gitBranchDivergence = (repoPath: string, base: string) =>
  invoke<BranchDivergence[]>("git_branch_divergence", { repoPath, base });

/** Whether `branch`'s upstream was rewritten under it, and what a reset to that
 *  upstream would cost. Read-only (ref and history reads only). */
export const gitBranchRewriteStatus = (repoPath: string, branch: string) =>
  invoke<BranchRewriteStatus>("git_branch_rewrite_status", {
    repoPath,
    branch,
  });

/** Points `branch` at its upstream's tip without checking it out. Refuses when
 *  the branch is checked out anywhere (naming the worktree, or pointing at the
 *  sync controls for the current branch — that arm takes `gitReset` (commit-ops.ts)
 *  in `"hard"` mode, which moves the working tree too), and when it is being
 *  rebased or bisected anywhere, listed for a stacked rebase, or being updated.
 *
 *  Two measured shas pin it. `expectedTip` is the upstream tip the user was
 *  shown: the backend refuses unless the upstream still sits there, checked in
 *  the same ref transaction that moves the branch, so a background fetch can't
 *  redirect the reset or slip in before the move. `expectedLocalTip` is the
 *  branch's own tip then: the backend refuses if the branch itself moved, so a
 *  commit landed meanwhile is never dropped. After the move, a bisect casts no
 *  vote of its own (it records only the branch name); a worktree it hasn't yet
 *  detached still counts as a checkout. The call resolves, naming nothing, when
 *  every other use that appeared meanwhile saw the new tip. When all of them
 *  saw the old tip, it moves the branch back and rejects. Any other mix (old
 *  beside new, or a use that saw neither tip or records none) rejects naming
 *  every use and leaves the reset in place. When a use can't be checked or the
 *  move back fails, it rejects with the branch left at the new tip, or where
 *  another writer put it. */
export const gitBranchResetToUpstream = (
  repoPath: string,
  branch: string,
  expectedTip: string,
  expectedLocalTip: string,
) =>
  invoke<void>("git_branch_reset_to_upstream", {
    repoPath,
    branch,
    expectedTip,
    expectedLocalTip,
  });

export interface MergePair {
  base: string;
  head: string;
}

export interface BranchMergeState {
  /** `head` is fully merged into `base` (nothing left to merge). */
  merged: boolean;
  /** The `head` branch still exists locally. True also when git can't read it, since
   *  false closes the PR and discards its unfinished update. */
  headExists: boolean;
}

/** Per pair: whether `head` is merged into `base`, and whether `head` exists. */
export const gitBranchMergeStates = (repoPath: string, pairs: MergePair[]) =>
  invoke<BranchMergeState[]>("git_branch_merge_states", { repoPath, pairs });

/** What an update did. `holder` is the other checkout the update ran inside (the
 *  `worktree list --porcelain` path spelling) when another checkout holds the
 *  branch, else null. */
export type UpdateBranchOutcome = {
  outcome: "merge" | "up-to-date" | "fast-forward";
  holder: string | null;
};

export const gitUpdateBranchFrom = (
  repoPath: string,
  branch: string,
  base: string,
) =>
  invoke<UpdateBranchOutcome>("git_update_branch_from", {
    repoPath,
    branch,
    base,
  });

/** Current tip SHA of each requested local branch (one for-each-ref call).
 *  Rejects when git fails, so an omitted name means git listed the refs without
 *  it. */
export const gitBranchTips = (repoPath: string, branches: string[]) =>
  invoke<Record<string, string>>("git_branch_tips", { repoPath, branches });

/** A name's tip from a {@link gitBranchTips} answer, or undefined when the read
 *  omitted it: the answer is a plain object, so an omitted name that matches an
 *  `Object.prototype` key (`constructor`, `__proto__`) would index an inherited
 *  member. */
export const tipOf = (
  tips: Readonly<Record<string, string>>,
  name: string,
): string | undefined => {
  const tip: unknown = Object.hasOwn(tips, name) ? tips[name] : undefined;
  return typeof tip === "string" ? tip : undefined;
};

/** A delete's Keep local mark and upstream as the wire sent them, made real
 *  values: a mark that isn't a boolean reads as marked, since a Restore that
 *  re-marks Keep local can't publish the branch by mistake. */
export const deleteFactsOf = (wire: {
  keptLocal?: unknown;
  upstream?: unknown;
}): { keptLocal: boolean; upstream: string | null } => ({
  keptLocal: typeof wire.keptLocal === "boolean" ? wire.keptLocal : true,
  upstream: typeof wire.upstream === "string" ? wire.upstream : null,
});

/** "clean": every change on the branch reached the base, at its tip or in a
 *  first-parent commit of its history, or the branch is an older version of a
 *  merged pull request whose final head passes the same check.
 *  "changes": merging into the base tip wrote another tree or conflicted, and
 *  no other route cleared it, which doesn't prove the branch was never merged.
 *  "unknown": the check couldn't decide; never read as clean. */
export type ContentVerdict = "clean" | "changes" | "unknown";

/** The commit content verdicts compare against. `refName` is the short display
 *  form ("main" / "origin/main"); `tree` is `sha`'s tree, resolved once. */
export interface ContentCheckBase {
  refName: string;
  sha: string;
  tree: string;
}

export interface BranchContentMerged {
  branch: string;
  verdict: ContentVerdict;
  /** The tip the verdict was computed for; null when the branch didn't resolve. */
  headSha: string | null;
  /** The base-history commit that cleared the check, for the branch or its PR
   *  head; null for any clean at the base tip, and whenever not clean. Never the
   *  base tip itself, so it is never a stand-in for the base sha. The first
   *  candidate, in search order, whose tree holds the branch's changes: usually
   *  the commit they landed in, but a later commit that also holds them when the
   *  landing wasn't a candidate or ranked behind it. */
  landedIn: string | null;
  /** True only when the clean came through the merged pull request's head. */
  viaPrHead: boolean;
}

/** Why an open has no base: a configured merge driver, merge.default or
 *  merge.renormalize (checked in that order), an unreadable config, git older
 *  than 2.38, a git version that can't be read, or neither side resolving. */
export type ContentCheckOff =
  | "mergeDriver"
  | "mergeDefault"
  | "mergeRenormalize"
  | "configUnreadable"
  | "gitTooOld"
  | "gitVersionUnreadable"
  | "noBase";

/** Exactly one of `base` and `offReason` is non-null. */
export interface ContentCheckBaseRead {
  base: ContentCheckBase | null;
  offReason: ContentCheckOff | null;
}

/** The newer of the default branch and its remote-tracking counterpart, or why
 *  the check is off. */
export const gitContentCheckBase = (repoPath: string, defaultBranch: string) =>
  invoke<ContentCheckBaseRead>("git_content_check_base", {
    repoPath,
    defaultBranch,
  });

/** One branch's verdict against a base from {@link gitContentCheckBase}. A git
 *  failure never reads clean: it reads "unknown", or keeps the base-tip run's
 *  "changes" when a later route fails; it rejects only on invalid input.
 *  `prHead` is the head of the branch's merged pull request, lowercase hex or
 *  null: callers validate it, so nothing relies on the backend ignoring a bad
 *  one. */
export const gitBranchContentMerged = (
  repoPath: string,
  baseSha: string,
  baseTree: string,
  branch: string,
  prHead: string | null,
) =>
  invoke<BranchContentMerged>("git_branch_content_merged", {
    repoPath,
    baseSha,
    baseTree,
    branch,
    prHead,
  });
