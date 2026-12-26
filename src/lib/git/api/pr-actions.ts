import { invoke } from "@/lib/tauri/invoke";
import type {
  ApprovalState,
  AttachmentRefs,
  CommentOutcome,
  ForgeUserList,
  GitLabMrMergeState,
  MergeMessage,
  MergeMessageDefaults,
  PrCheckoutPlan,
  PrPlanHead,
  PrTask,
  RemoteLens,
} from "../types";
import type { MergeStrategy } from "./pr-resolve";

/** Set a merge/pull request's assignees — GitHub + GitLab (`implemented.mrAssignees`);
 *  Bitbucket has no PR assignee concept. */
export const forgeMrSetAssignees = (
  repoPath: string,
  number: number,
  assignees: string[],
  lens: RemoteLens,
) =>
  invoke<void>("forge_mr_set_assignees", { repoPath, number, assignees, lens });

// MR comment, close/reopen, title/body edit and merge are provider-neutral, as are
// full reviews (see `forgePrReviewSubmit` in pr-reviews.ts). `asBot` posts as the
// configured GitLab review-bot identity instead of the signed-in user (other
// providers ignore it).
export const forgePrComment = (
  repoPath: string,
  number: number,
  body: string,
  asBot: boolean | undefined,
  lens: RemoteLens,
  attachments?: AttachmentRefs,
) =>
  invoke<CommentOutcome>("forge_pr_comment", {
    repoPath,
    number,
    body,
    asBot: asBot ?? null,
    lens,
    attachments: attachments ?? null,
  });

// MR approve/unapprove and request-changes are GitLab + Bitbucket controls (GitHub
// does both via its Review menu); the approvals read drives their states.
export const forgePrApprovals = (repoPath: string, number: number) =>
  invoke<ApprovalState>("forge_pr_approvals", { repoPath, number });

export const forgePrApprove = (
  repoPath: string,
  number: number,
  lens: RemoteLens,
) => invoke<void>("forge_pr_approve", { repoPath, number, lens });

export const forgePrUnapprove = (repoPath: string, number: number) =>
  invoke<void>("forge_pr_unapprove", { repoPath, number });

/** Request changes on an MR (adds the viewer as a reviewer when needed); a
 *  non-empty `body` is posted as a comment alongside. */
export const forgePrRequestChanges = (
  repoPath: string,
  number: number,
  body: string,
  lens: RemoteLens,
) => invoke<void>("forge_pr_request_changes", { repoPath, number, body, lens });

/** Revoke the viewer's requested-changes state — Bitbucket-only (its revoke works
 *  on every plan, making the control a true toggle; GitLab's undo is Premium). */
export const forgePrUnrequestChanges = (repoPath: string, number: number) =>
  invoke<void>("forge_pr_unrequest_changes", { repoPath, number });

/** Toggle a PR's draft state both ways, for all three providers. Bitbucket PUTs
 *  `draft`; GitLab shells `glab mr update --ready|--draft`; GitHub shells
 *  `gh pr ready [--undo]`. `lens` is GitHub-only (fork identity) — passed through
 *  and ignored by the GitLab/Bitbucket arms. */
export const forgePrSetDraft = (
  repoPath: string,
  number: number,
  draft: boolean,
  lens?: RemoteLens,
) => invoke<void>("forge_pr_set_draft", { repoPath, number, draft, lens });

/** Replace a PR's reviewer list (ids from `forgePrReviewerCandidates`) — all
 *  three providers (`implemented.mrReviewers`); create-time reviewers remain
 *  Bitbucket-only. */
export const forgePrSetReviewers = (
  repoPath: string,
  number: number,
  reviewers: string[],
  lens: RemoteLens,
) =>
  invoke<void>("forge_pr_set_reviewers", { repoPath, number, reviewers, lens });

/** Reviewer-picker candidates for a PR — Bitbucket: workspace members minus the
 *  user the server would reject. For an existing PR pass its number (the PR author
 *  is excluded); at create time pass `null` (no PR yet — the viewer is excluded). */
export const forgePrReviewerCandidates = (
  repoPath: string,
  number: number | null,
  lens: RemoteLens,
) =>
  invoke<ForgeUserList>("forge_pr_reviewer_candidates", {
    repoPath,
    number,
    lens,
  });

// Comment edit/delete are provider-neutral (GitHub via `gh`, GitLab via `glab`,
// Bitbucket via its API). `number` is the PR/MR (or issue) the comment lives on —
// GitLab/Bitbucket address the note by MR/issue + comment id, GitHub ignores it.
// No lens on the wire: GitHub addresses these writes by global node id (`repoPath`
// only picks the cwd/host) and the lens switcher is GitHub-only, so they are
// lens-free by construction; lens support on another forge must thread one.
export const forgePrEditComment = (
  repoPath: string,
  number: number,
  commentId: string,
  body: string,
) =>
  invoke<void>("forge_pr_edit_comment", { repoPath, number, commentId, body });

export const forgePrDeleteComment = (
  repoPath: string,
  number: number,
  commentId: string,
) => invoke<void>("forge_pr_delete_comment", { repoPath, number, commentId });

// Edit/delete a comment inside a file:line-anchored review thread (the same
// provider-neutral dispatch as the conversation ones; `commentId` is the thread
// comment's provider id).
export const forgePrEditReviewComment = (
  repoPath: string,
  number: number,
  commentId: string,
  body: string,
) =>
  invoke<void>("forge_pr_edit_review_comment", {
    repoPath,
    number,
    commentId,
    body,
  });

export const forgePrDeleteReviewComment = (
  repoPath: string,
  number: number,
  commentId: string,
) =>
  invoke<void>("forge_pr_delete_review_comment", {
    repoPath,
    number,
    commentId,
  });

/** GitHub `ReportedContentClassifiers` reasons for hiding a comment. */
export type MinimizeReason =
  "OFF_TOPIC" | "OUTDATED" | "RESOLVED" | "DUPLICATE" | "SPAM" | "ABUSE";

export const ghPrMinimizeComment = (
  repoPath: string,
  commentId: string,
  classifier: MinimizeReason,
) =>
  invoke<void>("gh_pr_minimize_comment", { repoPath, commentId, classifier });

export const ghPrUnminimizeComment = (repoPath: string, commentId: string) =>
  invoke<void>("gh_pr_unminimize_comment", { repoPath, commentId });

// GitHub-only and addressed by node id, so lens-free by construction.
/** Discards an unsubmitted (PENDING) review by its node id; only its author sees one. */
export const ghPrDiscardPendingReview = (repoPath: string, reviewId: string) =>
  invoke<void>("gh_pr_discard_pending_review", { repoPath, reviewId });

/** Outcome of an ACCEPTED forge merge (a failure rejects the invoke instead).
 *  `queued` means the forge took the merge but it is not confirmed merged
 *  (queued, waiting on its requirements, or GitHub hadn't reported it merged in
 *  time), so it must not be treated as landed. `cleanupWarning` carries the
 *  human-readable detail either way: on the merged path that the post-merge
 *  remote head-branch deletion failed (GitHub-only — GitLab and Bitbucket fold
 *  deletion into their atomic merge); on the queued path, why the merge isn't
 *  confirmed and the branch was left. `null` = nothing to add. */
export interface PrMergeOutcome {
  queued: boolean;
  cleanupWarning: string | null;
  /** True only when the merge went through GitHub's stack path, which merges or
   *  queues the open layers below it too; false on every other path and forge. */
  stacked: boolean;
}

// A merge is provider-neutral (GitHub via `gh pr merge`, GitLab via `glab`, Bitbucket over its
// API). `sha` binds it to the head the user loaded: GitLab checks it whenever one is sent, GitHub
// only beside a custom message, and a custom message on either needs one (GitHub: a full commit
// id); Bitbucket drops it. An absent message sends nothing, so the forge writes its own default;
// one the merge can't use is refused.
export const forgePrMerge = (
  repoPath: string,
  number: number,
  strategy: MergeStrategy,
  deleteBranch: boolean,
  sha: string | undefined,
  lens: RemoteLens,
  squashMessage?: MergeMessage,
  mergeMessage?: MergeMessage,
) =>
  invoke<PrMergeOutcome>("forge_pr_merge", {
    repoPath,
    number,
    strategy,
    deleteBranch,
    sha: sha ?? null,
    lens,
    squashMessage: squashMessage ?? null,
    mergeMessage: mergeMessage ?? null,
  });

// The read behind the merge dialog's message rows: one entry per commit the merge
// writes, with the forge's default text. An empty `commits` means the merge writes
// no commit that takes a message, and `reason` says why.
export const forgePrMergeMessageDefaults = (
  repoPath: string,
  number: number,
  strategy: MergeStrategy,
  lens: RemoteLens,
) =>
  invoke<MergeMessageDefaults>("forge_pr_merge_message_defaults", {
    repoPath,
    number,
    strategy,
    lens,
  });

// GitLab auto-merge (merge-when-pipeline-succeeds) — GitLab-only, gated on
// `implemented.mrAutoMerge`. The merge/pipeline state drives the arm affordance
// and the "auto-merge enabled" footer indicator.
export const forgeGlMrMergeState = (repoPath: string, number: number) =>
  invoke<GitLabMrMergeState>("forge_gl_mr_merge_state", { repoPath, number });

// Arm auto-merge with a strategy ("merge" | "squash"; "rebase" is rejected
// backend-side). `sha` is the same stale-view guard as a plain merge — GitLab
// 409s if the head moved. A custom message needs it here too. 405s only when no
// auto-merge strategy is available and the head pipeline isn't passing; a passing
// one merges immediately instead.
export const forgeGlMrAutoMerge = (
  repoPath: string,
  number: number,
  strategy: MergeStrategy,
  deleteBranch: boolean,
  sha?: string,
  squashMessage?: MergeMessage,
  mergeMessage?: MergeMessage,
) =>
  invoke<void>("forge_gl_mr_auto_merge", {
    repoPath,
    number,
    strategy,
    deleteBranch,
    sha: sha ?? null,
    squashMessage: squashMessage ?? null,
    mergeMessage: mergeMessage ?? null,
  });

export const forgeGlMrCancelAutoMerge = (repoPath: string, number: number) =>
  invoke<void>("forge_gl_mr_cancel_auto_merge", { repoPath, number });

export const forgePrClose = (
  repoPath: string,
  number: number,
  lens: RemoteLens,
) => invoke<void>("forge_pr_close", { repoPath, number, lens });

export const forgePrReopen = (
  repoPath: string,
  number: number,
  lens: RemoteLens,
) => invoke<void>("forge_pr_reopen", { repoPath, number, lens });

/** Merge (or `rebase`) the base branch into a PR's head — GitHub's
 *  "Update branch". Queued, not synchronous: GitHub answers 202 Accepted and runs
 *  the update afterwards, so resolving means accepted, not that the head has moved. */
export const ghPrUpdateBranch = (
  repoPath: string,
  number: number,
  rebase: boolean,
  lens: RemoteLens,
) => invoke<void>("gh_pr_update_branch", { repoPath, number, rebase, lens });

/** Approve a workflow run GitHub is holding for maintainer approval (a
 *  first-time contributor's fork PR). GitHub-only; the run read/rerun/cancel
 *  wrappers live in `lib/github/actions.ts`. */
export const forgeCiRunApprove = (
  repoPath: string,
  runId: number,
  lens?: RemoteLens,
) =>
  invoke<void>("forge_ci_run_approve", {
    repoPath,
    runId: String(runId),
    lens: lens ?? null,
  });

/** Check out a PR's head into its own worktree at `path`; a re-run on the PR's
 *  existing worktree fast-forwards it. `force` resets that worktree to the PR and
 *  carries `expectedHead`, the HEAD the divergence refusal measured, so a
 *  worktree that moved since refuses again instead of losing the newer work. */
export const ghPrCheckoutWorktree = (
  repoPath: string,
  number: number,
  lens: RemoteLens,
  path: string,
  force: boolean,
  expectedHead?: string,
) =>
  invoke<void>("gh_pr_checkout_worktree", {
    repoPath,
    number,
    lens,
    path,
    force,
    expectedHead: expectedHead ?? null,
  });

/** Checks out a PR's head in place, on every forge. Resolves to the local branch it
 *  landed on, which only the backend can name: it never moves a branch of the user's
 *  own that has the head's name. */
export const nativePrCheckout = (
  repoPath: string,
  number: number,
  lens: RemoteLens,
) => invoke<string>("native_pr_checkout", { repoPath, number, lens });

/** Where `nativePrCheckout` would land, from local reads alone: nothing is fetched and
 *  nothing is written. */
export const gitPrCheckoutPlan = (
  repoPath: string,
  number: number,
  lens: RemoteLens,
  head: PrPlanHead,
) =>
  invoke<PrCheckoutPlan>("pr_checkout_plan", { repoPath, number, lens, head });

/** The app's own engine for `ghPrCheckoutWorktree`: the same arguments, the
 *  same fast-forward re-run and the same divergence refusal. */
export const nativePrCheckoutWorktree = (
  repoPath: string,
  number: number,
  lens: RemoteLens,
  path: string,
  force: boolean,
  expectedHead?: string,
) =>
  invoke<void>("native_pr_checkout_worktree", {
    repoPath,
    number,
    lens,
    path,
    force,
    expectedHead: expectedHead ?? null,
  });

export interface FetchedPrHead {
  commit: string;
  branch: string;
  /** False also when the forge didn't say. */
  sameRepo: boolean;
  /** The files and folders of that commit that can start programs, a folder with a slash at
   *  its end. Always empty for a branch of the same repository. */
  runs: string[];
}

/** Fetches a PR's head without checking it out: no branch and no worktree is made. */
export const fetchPrHead = (
  repoPath: string,
  number: number,
  lens: RemoteLens,
) =>
  invoke<FetchedPrHead>("pr_head_fetch", {
    repoPath,
    number,
    lens,
  });

/** One commit a worktree reset would discard. */
export interface WorktreeDivergedCommit {
  sha: string;
  subject: string;
}

/** The worktree checkout's refusal (either route) when the PR's worktree holds
 *  commits the PR lacks. `head` is the worktree HEAD measured at the refusal; `commits` is
 *  newest first and capped, `more` marks the cut (there is no total); `dirty`
 *  means uncommitted changes to tracked files; `untracked` counts the untracked
 *  files at paths the PR tracks, which the reset overwrites. */
export interface WorktreeDiverged {
  kind: "worktreeDiverged";
  path: string;
  head: string;
  commits: WorktreeDivergedCommit[];
  more: boolean;
  dirty: boolean;
  untracked?: number;
}

/** How many commits a divergence lists before `more`; owned by the Rust
 *  `DIVERGED_COMMIT_CAP` in src-tauri/src/git/worktree.rs. */
export const DIVERGED_COMMIT_CAP = 20;

/** A full object id as the backend spells it: lowercase only, since a forced
 *  retry carrying any other spelling is refused. */
const LOWERCASE_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function isDivergedCommit(c: unknown): c is WorktreeDivergedCommit {
  if (typeof c !== "object" || c === null) return false;
  const r = c as Record<string, unknown>;
  return typeof r.sha === "string" && typeof r.subject === "string";
}

/** Whether a thrown value is the worktree-divergence refusal, narrowed to the
 *  payload the reset confirm reads. `head` goes back to the command as the forced
 *  retry's `expectedHead`, so it must be a full object id rather than trusted; a
 *  payload that can't answer reads as `false` and keeps the ordinary error. */
export function isWorktreeDiverged(e: unknown): e is WorktreeDiverged {
  if (typeof e !== "object" || e === null) return false;
  const r = e as Record<string, unknown>;
  if (r.kind !== "worktreeDiverged") return false;
  if (typeof r.path !== "string" || !r.path) return false;
  if (typeof r.head !== "string" || !LOWERCASE_OID_RE.test(r.head))
    return false;
  if (typeof r.more !== "boolean" || typeof r.dirty !== "boolean") return false;
  if (r.untracked !== undefined && typeof r.untracked !== "number")
    return false;
  return (
    Array.isArray(r.commits) &&
    r.commits.length >= 1 &&
    r.commits.every(isDivergedCommit)
  );
}

// ── Bitbucket PR tasks ───────────────────────────────────────────────────────

/** A PR's task checklist, in list order (Bitbucket-only — `implemented.prTasks`). */
export const forgeBbPrTasks = (repoPath: string, number: number) =>
  invoke<PrTask[]>("forge_bb_pr_tasks", { repoPath, number });

/** Create a PR task from free-text (empty text is rejected server-side). */
export const forgeBbPrTaskCreate = (
  repoPath: string,
  number: number,
  text: string,
) => invoke<PrTask>("forge_bb_pr_task_create", { repoPath, number, text });

/** Edit a PR task's text (`taskId` is the numeric server id as a String). */
export const forgeBbPrTaskEdit = (
  repoPath: string,
  number: number,
  taskId: string,
  text: string,
) =>
  invoke<PrTask>("forge_bb_pr_task_edit", { repoPath, number, taskId, text });

/** Resolve / unresolve a PR task. */
export const forgeBbPrTaskSetState = (
  repoPath: string,
  number: number,
  taskId: string,
  resolved: boolean,
) =>
  invoke<PrTask>("forge_bb_pr_task_set_state", {
    repoPath,
    number,
    taskId,
    resolved,
  });

/** Delete a PR task. */
export const forgeBbPrTaskDelete = (
  repoPath: string,
  number: number,
  taskId: string,
) => invoke<void>("forge_bb_pr_task_delete", { repoPath, number, taskId });
