import type { CommitSummary } from "./history";

export interface BranchHead {
  name: string | null;
  detached: boolean;
  oid: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** The upstream is configured but its remote-tracking ref is gone (e.g. the
   *  remote branch was deleted after a PR merge). Treat like "no upstream" for
   *  decisions: offer Publish over Push/Pull, allow undo-commit, don't demand a
   *  force-push on amend. */
  upstreamGone: boolean;
  /** The upstream's remote (`%(upstream:remotename)`); null when untracked,
   *  detached/unborn, a local (`.`) upstream, or the tracking read failed. */
  upstreamRemote: string | null;
  /** The upstream branch's name on its remote (`refs/heads/` stripped); null for
   *  a non-branch upstream (`refs/pull/N/head`) or when `upstreamRemote` is null. */
  upstreamBranch: string | null;
  /** A bare `git push` would be refused because the branch upstream has a
   *  different name (push.default unset/simple, pushed to the upstream's own
   *  remote, no push refspec). When true, `upstreamRemote` and `upstreamBranch`
   *  are both set. False on a mirror push remote, where Rust refuses every push
   *  (`pushRemoteIsMirror`) before git runs. */
  pushNameMismatch: boolean;
  /** Whether `upstreamBranch` is its remote's default branch; probed only while
   *  `pushNameMismatch`, null = unknown. */
  upstreamIsRemoteDefault: boolean | null;
  /** The remote a BARE push lands on: `%(push…)` read with the push config
   *  where that changes the answer (matching, triangular `simple`), so a git
   *  without the atoms may still carry a config-derived destination. null when
   *  unresolvable (a push remote with its own push refspecs, where git's bare
   *  push runs as configured, or a mirror, where every app push is refused) or
   *  there is no upstream. A destination that is the branch's own same-named
   *  live upstream reads no config, so it stays set even on a mirror remote.
   *  Set together with `pushBranch`. */
  pushRemote: string | null;
  /** The branch a bare push would create or update on `pushRemote`; null when
   *  unresolvable. */
  pushBranch: string | null;
}

export interface Branch {
  name: string;
  isCurrent: boolean;
  upstream: string | null;
  /** ISO-8601 committer date of the branch tip (for recency sorting). */
  lastCommitDate: string;
  /** Hidden from the branch dropdown (a personal, local-config flag). */
  archived: boolean;
  /** Commits this branch is ahead of its own upstream. 0 when the branch is
   *  untracked, its upstream is gone, or the two are in sync. */
  upstreamAhead: number;
  /** Commits this branch is behind its own upstream — drives the
   *  "Update from {upstream}" action. 0 when untracked, gone, or in sync. */
  upstreamBehind: number;
  /** The upstream is configured but its remote-tracking ref is gone (e.g. the
   *  remote branch was deleted after a PR merge). Read as "no upstream" for
   *  pushed-ness decisions. */
  upstreamGone: boolean;
  /** The remote of the branch's upstream (git's `%(upstream:remotename)`), e.g.
   *  `origin` — null when untracked. A named push goes to it only when no push
   *  remote is configured (the rule: explicit remote, else `pushRemote`, else
   *  `pushDefault`, else this while the upstream is live, else origin), so the
   *  destination comes from {@link Branch.namedPushRemote}; never re-derive it
   *  from the upstream string. */
  upstreamRemote: string | null;
  /** The upstream's ref on its remote (`%(upstream:remoteref)`, e.g.
   *  `refs/heads/main`); null when untracked. Cross-name decisions read this,
   *  never the short `upstream` string (remote names may contain `/`). */
  upstreamRemoteRef: string | null;
  /** Marked Keep local (`branch.<name>.gitdesktopLocalOnly`, as the Rust push
   *  guard reads it): GitDesktop and its MCP server refuse to push or publish it. */
  keepLocal: boolean;
  /** The agent session whose mark (`branch.<name>.gitdesktopSession`) the
   *  branch carries; null when none. Absent = unknown. */
  session?: string | null;
  /** The live upstream is its remote's default branch; false for no, unknown,
   *  gone, a local `.` upstream, or none. */
  upstreamIsRemoteDefault: boolean;
  /** Where a push of this branch naming no remote lands, as the backend's own
   *  push routing resolves it: both names set together, or both null/absent
   *  (unknown: an older backend or a failed routing read). */
  namedPushRemote?: string | null;
  namedPushBranch?: string | null;
  /** The backend would refuse that push for a routing reason (an unusable push
   *  remote, a mirror, a session destination). Absent = unknown. */
  namedPushRefused?: boolean;
  /** The branch was renamed from the differently named branch it still tracks
   *  on its upstream remote (read from its reflog). Absent reads false. Read by
   *  the switcher's PR chip, the header's pull request number, an agent session's
   *  pull request, and `createsOwnName` for a pull request's first push. */
  renamedFromUpstream?: boolean;
}

/** A branch that exists on a remote but not locally — offered in the switcher so
 *  it can be checked out (which creates a local tracking branch). */
export interface RemoteBranch {
  /** Short branch name, without the remote prefix (e.g. `feature/x`). */
  name: string;
  /** The remote it lives on (e.g. `origin`). */
  remote: string;
  /** ISO-8601 committer date of the branch tip (for recency sorting). */
  lastCommitDate: string;
  /** The tracking ref's commit id as this list read it; a Delete leases on it.
   *  The backend refuses a Delete whose tip is absent or empty: nothing is
   *  deleted without a tip to lease on. */
  tip?: string;
}

/**
 * Evidence for telling a server-side REWRITE of a branch's upstream (a remote
 * rebase or force-push — GitHub's "Update branch → rebase") apart from ordinary
 * two-sided divergence. The two want opposite remedies, so the app measures
 * rather than guesses.
 *
 * `remoteRewritten` answers one narrow question: is the upstream tip absent from
 * this branch's own reflog. That is NOT proof of a rewrite on its own — ordinary
 * divergence looks identical — so only the pair `remoteRewritten === true &&
 * localOnly === 0` (nothing local lacks a patch-twin upstream) may unlock a
 * reset-to-upstream offer. `null` means nothing was provable and every surface
 * must render exactly what it renders without this data.
 */
export interface BranchRewriteStatus {
  remoteRewritten: boolean | null;
  /** Commits on the branch with no patch-equivalent upstream — exactly the work
   *  a reset to the upstream would destroy. */
  localOnly: number;
  /** Commits on the upstream with no patch-equivalent locally. */
  remoteOnly: number;
  /** Commits matched by patch id. Counts BOTH sides of each pair, so a clean
   *  N-commit rebase reports `2 * N` — never render it as a commit count. */
  patchEqual: number;
  /** The upstream's short name (e.g. `origin/feature`). */
  upstream: string | null;
  /** The upstream tip's sha — a confirmed reset targets this commit, so it can
   *  only land on the state the user was shown. */
  upstreamTip: string | null;
  /** The branch's own tip when the status was measured — a confirmed reset pins it
   *  and the backend refuses if the branch has moved off it since. */
  localTip: string | null;
}

/** A local branch's ahead/behind counts vs. the default branch. */
export interface BranchDivergence {
  name: string;
  /** Commits on this branch the default branch doesn't have. */
  ahead: number;
  /** Commits on the default branch this branch doesn't have. */
  behind: number;
}

export interface MergePreview {
  /** "up-to-date" (already merged) · "fast-forward" · "clean" (merge commit, no
   *  conflicts) · "conflict" · "unknown" (couldn't predict — old git/error). */
  status: "up-to-date" | "fast-forward" | "clean" | "conflict" | "unknown";
  /** Conflicting file paths when `status` is "conflict" (may be empty). */
  conflicts: string[];
}

/** `git_merge_preview`'s answer for the branch picker: `MergePreview`'s statuses
 *  plus "unrelated" (no commit in common with HEAD). `replayCount` (the most a
 *  rebase would replay: HEAD's commits, merges left out only while
 *  `rebase.rebaseMerges` is unset or false) is sent only with "unrelated";
 *  `shallow` only with "unrelated" and only when its read answered, so readers
 *  test `shallow === true` and an absent key reads as not shallow. */
export interface BranchMergePreview {
  status: MergePreview["status"] | "unrelated";
  conflicts: string[];
  replayCount?: number;
  shallow?: boolean;
  /** Sent only with "unrelated", and only when its read answered: whether the
   *  allow-unrelated-histories flag is effective in HEAD's merge options
   *  (`branch.<name>.mergeoptions`); false too when those options give a
   *  commit message git stops as empty, or one that holds only whitespace.
   *  Readers test `mergeAllowed === true`. */
  mergeAllowed?: boolean;
  /** Sent only with "unrelated": true when the fast-forward policy before
   *  command-line flags reads "only" as the backend reads it (an unreadable
   *  policy reads true), so a merge without `--no-ff` is held even when
   *  `mergeAllowed`. A strategy that never fast-forwards (`-s ours` or
   *  `-s subtree`, or `pull.twohead` naming either) is not read here and lifts
   *  the refusal in git. The dialog's "Always create a merge commit" option
   *  overrides it. */
  mergeFfOnly?: boolean;
}

/** `git_merge_ancestry`'s answer for the picker's Rebase: whether HEAD and the
 *  branch share a commit, read without predicting a merge. "unborn" is a HEAD
 *  with no commit, "missing" a picked branch that no longer resolves to one, and
 *  "unknown" every other read that answered neither way. `replayCount` (the most
 *  a rebase would replay, counted as on `BranchMergePreview`) and `shallow` ride
 *  only "unrelated", each absent when its own read failed. `pin` rides every
 *  "unrelated" answer and is what a confirmed Rebase sends back with its run. */
export interface BranchAncestry {
  status: "unrelated" | "related" | "unborn" | "missing" | "unknown";
  replayCount?: number;
  shallow?: boolean;
  pin?: RebasePin;
}

/** What a Rebase confirm rested on: HEAD's branch (`null` = detached at
 *  `headTip`) and commit, and the picked branch's commit. The backend re-reads
 *  all three under its lock and refuses the run with `REBASE_PIN_STALE:<reason>`
 *  on any difference. */
export interface RebasePin {
  headBranch: string | null;
  headTip: string;
  ontoTip: string;
}

export interface BranchComparison {
  /** On `compare` but not `base` — what a PR would introduce. */
  ahead: CommitSummary[];
  /** On `base` but not `compare` — what `compare` is missing. */
  behind: CommitSummary[];
}

/** The revs a three-dot compare's whole-file reads pair with its diff. */
export interface CompareSides {
  /** The fork point — the old side (not `base`'s tip). */
  mergeBase: string;
  /** `compare` as the diff resolved it: a branch shadowed by a same-named tag
   *  comes back as its full ref. Read the new side here, never at the bare name. */
  compareRev: string;
}
