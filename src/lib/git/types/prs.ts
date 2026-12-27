import { FULL_OID_RE } from "../oid.ts";
import type { ForgeProvider, ForgeUserRef, RepoLabel } from "./forge";
import type { CompletedReviewerWithState, PrThreadOut } from "./pr-reviews";

export interface PrPollInfo {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  author: string;
  reviewDecision: string;
  /** Check rollup of the head commit: SUCCESS/FAILURE/ERROR/PENDING/EXPECTED/"",
   *  or CANCELLED when the confirm finds cancelled runs and nothing failed or
   *  still in flight (GitHub only). */
  checksState: string;
  /** True when `checksState` is a red rollup this poll could not confirm against
   *  the head's latest runs, so it may flip back next poll: the poller holds the
   *  previous state for up to `MAX_UNCONFIRMED_POLLS` polls instead of notifying.
   *  GitHub only (false elsewhere). */
  checksUnconfirmed: boolean;
  /** Head commit SHA — drives pr-sync detection for remote PRs. */
  headSha: string;
  /** Conversation-comment count — a rise between polls = a new comment. GitHub
   *  only (0 for GitLab/Bitbucket in v1). */
  commentCount: number;
  /** Login of the latest comment's author — used to suppress a "new comment"
   *  notification for your own comment. GitHub only ("" elsewhere in v1). */
  lastCommentAuthor: string;
  /** Submitted-review count — a rise without a `reviewDecision` change =
   *  a plain "commented" review. GitHub only (0 for GitLab/Bitbucket in v1). */
  reviewCount: number;
  /** Login of the latest review's author — used to suppress a "new review"
   *  notification for your own review. GitHub only ("" elsewhere in v1). */
  lastReviewAuthor: string;
  /** Node id of the latest review — the same id its card carries in the detail
   *  view, so a review notification can land on that card. GitHub only ("" for
   *  GitLab/Bitbucket in v1). */
  lastReviewId: string;
  /** Logins currently requested to review — you newly appearing here fires a
   *  "review requested" notification. GitHub only (empty elsewhere in v1). */
  reviewRequests: string[];
  /** Head branch name ("" when the provider can't supply it). */
  headRefName: string;
  /** Base/target branch name ("" when the provider can't supply it). */
  baseRefName: string;
  /** ISO-8601 timestamp of when the PR was opened; "" when the provider didn't
   *  supply it. Drives the missed-open catch-up's recency window (an empty or
   *  unparsable value fails closed — the PR isn't caught up). */
  createdAt: string;
}

/** Where one PR's head branch lives — the targeted read behind opening a PR in
 *  the worktree that has it checked out. Both fields are "" when unknown (a
 *  deleted fork answers "" rather than failing), and a resolver must require
 *  `headRepoFullName` to match the PR's own repo before trusting `headRefName`:
 *  branch names collide freely across forks. */
export interface PrHeadRef {
  headRefName: string;
  headRepoFullName: string;
}

/** One pull-request task (Bitbucket's PR checklist). `id`/`commentId` are numeric
 *  server ids serialized as Strings (u64-precision rule); `state` is
 *  `"UNRESOLVED"` | `"RESOLVED"`. `creator`/`resolvedBy` are display names (task
 *  user objects carry no username). */
export interface PrTask {
  id: string;
  /** "UNRESOLVED" | "RESOLVED" */
  state: string;
  /** The task text (`content.raw`). */
  text: string;
  /** The creator's display name (falls back to nickname, then ""). */
  creator: string;
  createdOn: string;
  /** Who resolved it, or null while unresolved. */
  resolvedBy: string | null;
  /** The PR comment this task is attached to, or null for a standalone task. */
  commentId: string | null;
  /** The task's web URL, or "". */
  url: string;
}

/** A merge/pull request's approval summary — who approved and whether the viewer did.
 *  Produced by GitLab and Bitbucket (not GitHub, which approves via its Review menu);
 *  read by the approve/unapprove toggle and Request-changes control
 *  (`implemented.mrApprove` / `implemented.mrRequestChanges`). */
export interface ApprovalState {
  /** Whether the viewer has approved — the toggle's driver (Approve ↔ Revoke). */
  viewerHasApproved: boolean;
  /** Usernames who have approved, for an "Approved by …" summary. */
  approvedBy: string[];
  /** Required approvals — a Premium approval-rules concept; 0 on Free. */
  approvalsRequired: number;
  /** Approvals still needed (0 on Free). */
  approvalsLeft: number;
  /** Whether the viewer holds a "requested changes" reviewer state — the
   *  Request-changes control's pressed state. Cleared by approving (or removing
   *  yourself as a reviewer on GitLab); the direct undo is Premium-only. */
  viewerRequestedChanges: boolean;
}

/** A GitLab MR's merge/auto-merge state — the auto-merge (merge-when-pipeline-
 *  succeeds) control's driver. Only GitLab produces it (`implemented.mrAutoMerge`);
 *  GitHub has no in-app PR auto-merge. */
export interface GitLabMrMergeState {
  /** Whether merge-when-pipeline-succeeds is armed on the MR. */
  autoMergeEnabled: boolean;
  /** GitLab's detailed_merge_status ("mergeable", "ci_still_running", "checking", …). */
  detailedMergeStatus: string;
  /** Head pipeline status ("running", "pending", "success", …); "" when the MR has no pipeline. */
  pipelineStatus: string;
  /** Head pipeline web URL; "" when no pipeline. */
  pipelineUrl: string;
  /** GitLab holds the MR in `locked` while a merge runs. Absent from an answer
   *  that predates the field: reads as not locked. */
  locked?: boolean;
  /** The MR's neutral state ("OPEN", "MERGED", "CLOSED", "MERGING" while locked);
   *  "" when GitLab sent none, absent from an older answer. */
  state?: string;
}

/** A commit message a merge writes: one-line `title`; `body` may be "". */
export interface MergeMessage {
  title: string;
  body: string;
}
export type MergeCommitKind = "squash" | "merge";
/** Why a merge writes no message to edit. `alreadyMerged` comes only from the
 *  local merge plan (a head already part of its base); the forge never sends it. */
export type NoMergeMessageReason =
  "rebase" | "fastForward" | "stacked" | "gitlabFastForward" | "alreadyMerged";
export interface MergeMessageCommit {
  kind: MergeCommitKind;
  /** `null` = the forge's default text is unknown. */
  message: MergeMessage | null;
  /** `true` = the forge's own default; `false` = a locally composed draft. */
  exact: boolean;
}
/** The commits a merge writes, in the forge's order (squash, then merge);
 *  `reason` is set exactly when `commits` is empty. */
export interface MergeMessageDefaults {
  commits: MergeMessageCommit[];
  reason: NoMergeMessageReason | null;
  /** The head commit the defaults were read at, from the same forge answer;
   *  absent or null when unknown (Bitbucket, older backends). */
  headSha?: string | null;
}

export interface PrRef {
  number: number;
  url: string;
  /** Staged images a create posted the item without; only the issue and PR
   *  creates send it, so read it through `failedAttachmentsOf`. */
  failedAttachments?: string[];
}

/** A create's outcome (`forge_issue_create`, `forge_pr_create`). `number` is 0
 *  when the item exists but its number couldn't be read. `followupError` is the
 *  forge's reason when the item exists but its metadata step failed; read it
 *  through `followupErrorOf`, since older backends and mocks omit it. */
export interface CreatedRef extends PrRef {
  followupError?: string | null;
}

/** An edit's outcome (`forge_issue_edit`, `forge_pr_edit`; older backends
 *  answer nothing). `body` is the saved description, set only on a partial
 *  save; read both through `failedAttachmentsOf` / `savedBodyOf`. */
export interface EditOutcome {
  failedAttachments?: string[];
  body?: string | null;
}

// Defined beside the import-free reference rules so their node tests share it.
export type { AttachmentRefs } from "@/lib/attachments/references";

/** A comment post's outcome: the staged images it posted without. Read
 *  through `failedAttachmentsOf`, since older backends and mocks answer null. */
export interface CommentOutcome {
  failedAttachments: string[];
}

/** One team the viewer belongs to. `slug` is org-qualified ("org/slug") — the form
 *  `RemoteListFilter.teams` (remote-lens.ts) carries; `name` is the display label. */
export interface TeamRef {
  slug: string;
  name: string;
}

/** The viewer's teams for the team-review filter. `missingScope` true means the
 *  token can't read team membership, so `teams` is empty for want of permission
 *  rather than membership — the UI says so instead of showing an empty picker. */
export interface MyTeams {
  teams: TeamRef[];
  missingScope: boolean;
}

/** A PR's membership in a stack — a linear chain where each PR targets the one
 *  below it. Absent/null means unstacked. Provenance differs per forge and `id`
 *  carries it: GitHub's is native (numeric id) and keeps merged members, so
 *  `size` never shrinks; GitLab's is inferred over OPEN MRs ("mr-<iid>" id), so
 *  a merged layer leaves the chain and both `position` and `size` shrink — and a
 *  two-MR chain losing one stops being marked at all. Bitbucket has no stacks. */
export interface PrStackInfo {
  /** Stack identity: GitHub stack number as a string; GitLab "mr-<iid>". */
  id: string;
  /** 1 = bottom of the stack (merges first). */
  position: number;
  size: number;
}

/** One member of a stack, for the detail view's Stack section. On GitHub merging
 *  a member atomically merges every still-open member below it, bottom-up; GitLab
 *  merges that MR alone and retargets the next, so nothing cascades there. */
export interface PrStackMember {
  number: number;
  title: string;
  /** "open" | "merged" | "closed" */
  state: string;
  position: number;
  headRefName: string;
  baseRefName: string;
}

/** What a stack create/add write returns: the stack it landed on and the members
 *  the forge confirmed, so the caller reports the forge's truth rather than the
 *  set it asked for (GitHub can reorder or reject a member). */
export interface StackWriteOutcome {
  stackNumber: number;
  /** Member PR numbers, bottom→top, as the forge confirmed them. */
  members: number[];
}

export interface PrInfo {
  number: number;
  url: string;
  title: string;
  baseRefName: string;
  headRefName: string;
  isDraft: boolean;
  state: string;
  author: { login: string } | null;
  labels: { name: string }[];
  /** ISO-8601 timestamp of when the PR was opened; "" when the source didn't
   *  supply it. Populated by all three providers — drives the list row's age. */
  createdAt: string;
  /** The PR head commit's SHA, filled by all three providers' unfiltered list
   *  reads (Bitbucket's `source.commit.hash` may be a 12-char short hash); ""
   *  when a read didn't supply one, as GitHub's filtered search doesn't.
   *  Bitbucket's per-commit CI-status probe keys on it; GitHub/GitLab CI keys on
   *  PR number / MR iid instead. */
  headSha: string;
  /** Stack membership, driving the row's position badge. Null/absent = unstacked. */
  stack?: PrStackInfo | null;
  /** Whether this row's stack membership went unread, making its `stack`
   *  unreliable: true = a row showing no stack may still be stacked; absent or
   *  false = it was read (no stack is a real answer). GitHub sets it on every row
   *  when the list's stack probe fails; GitLab also on rows its chain inference
   *  doesn't read (past the first open page, or a filtered page's rows). */
  stackUnknown?: boolean;
  /** True when the head branch lives in ANOTHER repository — a fork PR, which can
   *  never be a stack member. Absent/false = same-repo. */
  crossRepository?: boolean;
}

/** One `forge_pr_list_page` read: the rows plus whether the read stopped at its
 *  horizon. `capped` is true when the read stopped early: GitLab's closed, merged,
 *  unmerged and open list walks when their row horizon clamped the limit, and
 *  GitHub's unfiltered Closed list when it reached its page cap before filling the
 *  requested limit. Every other read says false. */
export interface PrListPage {
  rows: PrInfo[];
  capped: boolean;
}

/** The rows of a cached list page in either shape the `pr-list` prefix holds:
 *  `usePrList` caches bare arrays and `usePrListPage` caches `PrListPage`
 *  structs, so every raw reader of that prefix's data extracts through this.
 *  Undefined for anything else. */
export function listPageRows<R>(
  page: R[] | { rows: R[] } | undefined,
): R[] | undefined {
  if (Array.isArray(page)) return page;
  return page && Array.isArray(page.rows) ? page.rows : undefined;
}

/** A PR's rolled-up CI signal for the list-row icon. "none" = no checks; "neutral" =
 *  finished without a verdict (a cancelled pipeline). On GitHub it comes only from
 *  the red-row confirm, since GitHub's own rollup enum folds cancelled into FAILURE
 *  (see `rollup_state_to_ci`). */
export type CiStatus = "passing" | "failing" | "pending" | "none" | "neutral";

/** One PR's CI rollup keyed by number — the PR-list row-icon hydration payload.
 *  Provider-neutral (GitHub statusCheckRollup, GitLab headPipeline, Bitbucket a
 *  per-commit statuses probe); fetched separately from the list (see
 *  `forgePrListCi`). */
export interface PrCiStatus {
  number: number;
  ciStatus: CiStatus;
}

export interface PrCommitOut {
  oid: string;
  headline: string;
  date: string;
  author: string;
  /** The commit message body (below the headline); "" when the commit has none. */
  messageBody: string;
}

/** One comment on a commit (GitHub commit comment / GitLab commit note). A plain
 *  commit comment carries no `path`/`line`/`position`; a diff-anchored one does. */
export interface CommitCommentOut {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  /** Whether the signed-in user wrote it (only their own comments are editable). */
  viewerDidAuthor: boolean;
  /** File path an inline comment anchors to; null for a plain commit comment. */
  path: string | null;
  /** 1-based line an inline comment anchors to; null when not anchored. */
  line: number | null;
  /** First line of a multi-line range (1-based); null for a single-line comment
   *  (GitLab only — GitHub/Bitbucket are always null). */
  startLine: number | null;
  /** Diff position an inline comment anchors to; null when not anchored. */
  position: number | null;
}

export interface PrFileOut {
  path: string;
  additions: number;
  deletions: number;
}

export interface PrCheckOut {
  name: string;
  status: string;
  /** The check's link: a CheckRun `detailsUrl` or a StatusContext `targetUrl`,
   *  whichever GitHub supplied. Absent when neither did. */
  detailsUrl?: string;
  /** GitHub Actions run id, parsed from a `.../actions/runs/<runId>/…` details
   *  URL. Kept as a string — run/job ids exceed JS's safe-integer range. Absent
   *  for non-Actions checks (external CI, or a StatusContext). */
  runId?: string;
  /** GitHub Actions job id, parsed from `.../actions/runs/<runId>/job/<jobId>`.
   *  Absent when the URL has no job segment (or isn't an Actions URL). GitLab
   *  doesn't parse at all — its jobs API reports the job's own id directly. */
  jobId?: string;
  /** When the check began — a CheckRun `startedAt`, or a StatusContext's creation
   *  time, which gh reports under this same key. Absent only when the rollup
   *  carried no real time. */
  startedAt?: string;
  /** CheckRun `completedAt`. A StatusContext reports no completion at all, so start
   *  time is the only key both rollup arms can be ordered by. */
  completedAt?: string;
  /** The GitHub Actions workflow a CheckRun belongs to. Absent for a StatusContext,
   *  a third-party check run, and every GitLab or Bitbucket row; consumers keying
   *  a check's identity on it fall back to the name alone there. */
  workflow?: string;
}

/** How a pull request merges into its base, as the FORGE reports it. "checking" =
 *  the forge hasn't finished computing (GitHub computes asynchronously and the read
 *  itself primes it, so the caller re-polls); "unavailable" = no server truth to be
 *  had (a non-open PR, or Bitbucket). */
export type PrMergeabilityState =
  "conflicting" | "mergeable" | "checking" | "unavailable";

export interface PrMergeability {
  state: PrMergeabilityState;
  /** The provider's own wording behind the state, when it supplies one. */
  detail: string | null;
}

/** What the page knows of a PR's head, as `pr_checkout_plan` takes it; null is not
 *  known. */
export interface PrPlanHead {
  headRefName: string;
  crossRepository: boolean | null;
  headRepositoryOwner: string | null;
  /** {@link PrDetails.headRepository}. */
  headRepository: string | null;
  /** `owner/name` as the forge names `origin` now; its URL can hold an older name. */
  originRepository: string | null;
}

/** Where Checkout of a PR would land. KEEP IN SYNC with `PrCheckoutPlan` in
 *  git/pr_checkout.rs. */
export interface PrCheckoutPlan {
  /** HEAD's branch; null when detached. */
  current: string | null;
  /** The local branch Checkout would land on; null when it would refuse, and for a
   *  fork whose owner isn't known. */
  landsOn: string | null;
  /** Checkout would leave you on `current`. */
  checkedOut: boolean;
  /** `current` has one of the two names a checkout of this PR uses. */
  currentIsNamedLikeIt: boolean;
  /** The local branch the worktree checkout would use, or would refuse; null when that
   *  is the user's own, and for a fork whose owner isn't known. */
  worktreeBranch: string | null;
}

export interface PrDetails {
  /** GraphQL node id, used by the label mutations. */
  id: string;
  number: number;
  title: string;
  body: string;
  author: string;
  /** The author's avatar URL when the provider supplies one (GitLab/Bitbucket).
   *  Empty for GitHub, where it's login-derived on the frontend. */
  authorAvatarUrl: string;
  state: string;
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  additions: number;
  deletions: number;
  url: string;
  commits: PrCommitOut[];
  files: PrFileOut[];
  reviews: PrThreadOut[];
  comments: PrThreadOut[];
  checks: PrCheckOut[];
  /** True when the checks read failed or may be incomplete — never present
   *  `checks` as complete. A partial list may be retained; an empty one is a
   *  missing list, not a PR without checks. GitLab and Bitbucket only; GitHub
   *  reads its checks in the same call as the PR itself, so always false. */
  checksUnknown: boolean;
  /** True when the checks read succeeded but hit a pagination cap, so `checks`
   *  may be partial (an exact-cap list can be complete); a refetch returns the
   *  same list. Implies `checksUnknown`; a failed read is unknown but never
   *  truncated. GitHub: always false. */
  checksTruncated: boolean;
  /** True when the comments read failed or may be incomplete — never
   *  present `comments` as complete. A partial list may be retained, and a local
   *  optimistic append may transiently appear. GitLab and Bitbucket: a failed or
   *  capped read. GitHub: a failed REST top-up past 100 comments, which keeps
   *  the GraphQL rows. */
  commentsUnknown: boolean;
  /** True when the comments read succeeded but hit a pagination cap, so
   *  `comments` may be partial (an exact-cap list can be complete, and filtering
   *  can leave it empty); a refetch returns the same list. Implies
   *  `commentsUnknown`; a failed read is unknown but never truncated.
   *  GitHub: always false. */
  commentsTruncated: boolean;
  /** True when the commits read failed or may be incomplete — never present
   *  `commits` as complete. A partial list may be retained. GitLab and
   *  Bitbucket: a failed or capped read. GitHub: a failed REST top-up past 100
   *  commits (the GraphQL rows are kept) or the 250-commit REST ceiling. */
  commitsUnknown: boolean;
  /** True when the commits read succeeded but hit a pagination cap, so `commits`
   *  may be partial (an exact-cap list can be complete); a refetch returns the
   *  same list. Implies `commitsUnknown`; a failed read is unknown but never
   *  truncated. GitHub: set at the 250-commit REST ceiling. */
  commitsTruncated: boolean;
  /** The PR's head commit. GitHub's `headRefOid`, GitLab's MR `sha` (newest
   *  commit as fallback), Bitbucket's newest commit (its PR source hash is
   *  abbreviated); null when none could be read. GitHub lists commits
   *  oldest-first under a cap, so the list's tail is not the head there. */
  headSha: string | null;
  /** The pull request's stored base commit (GitHub `baseRefOid`, GitLab
   *  `diff_refs.base_sha`), not the live base tip; null or absent where the forge
   *  names none. An identity for the diff read, never a merge base to compute with. */
  baseSha?: string | null;
  /** True when the files read failed or may be incomplete — never present
   *  `files` as complete. A partial list may be retained; an empty one is a
   *  missing list, not a PR without changed files. */
  filesUnknown: boolean;
  /** True when the files read succeeded but hit a pagination cap, so `files`
   *  may be partial (an exact-cap list can be complete); a refetch returns the
   *  same list. Implies `filesUnknown`; a failed read is unknown but never
   *  truncated. */
  filesTruncated: boolean;
  /** True when the reviewer-verdict read failed or may be incomplete — never
   *  present reviewer verdicts (`completedReviewers`, or on GitHub the chips
   *  derived from `reviews`) as complete, nor an assigned reviewer without a
   *  verdict as pending. `reviewers` itself stays complete. GitLab: a failed
   *  verdict read; false with no assigned reviewers. GitHub: a failed reviews
   *  top-up, leaving `reviews` with only the 100 GraphQL rows. Bitbucket: always
   *  false. */
  reviewersUnknown: boolean;
  labels: RepoLabel[];
  /** Assignees. GitHub and GitLab both fill this (the MR/PR-assignees picker is
   *  wired for both, `implemented.mrAssignees`); Bitbucket leaves it empty. Each
   *  carries an avatar (GitLab supplies it; GitHub is login-derived). */
  assignees: ForgeUserRef[];
  /** The reviewer list. All three providers fill this when `implemented.mrReviewers`
   *  is true; the id is the provider's stable handle (GitHub login, GitLab username,
   *  Bitbucket the braced account uuid), the label the display name, never the id. */
  reviewers: ForgeUserRef[];
  /** Reviewers who have submitted a verdict, supplied by the backend for providers
   *  that don't populate `reviews` (GitLab approvals, Bitbucket participant states).
   *  GitHub derives its completed reviewers on the frontend from `reviews`, so it
   *  leaves this empty. */
  completedReviewers: CompletedReviewerWithState[];
  /** Whether the repository allows the merge-commit method (server-side setting of
   *  the repo the PR lives in — its base/parent repo on a fork). GitHub only; `null`
   *  = unknown — do not gate on `null`. The merge-method picker pre-disables an
   *  option only when its flag is explicitly `false`. */
  mergeCommitAllowed: boolean | null;
  /** Whether the repository allows the squash-merge method. GitHub only; `null` =
   *  unknown — do not gate on `null`. */
  squashMergeAllowed: boolean | null;
  /** Whether the repository allows the rebase-merge method. GitHub only; `null` =
   *  unknown — do not gate on `null`. */
  rebaseMergeAllowed: boolean | null;
  /** Stack membership. Null/absent = unstacked (the Stack section renders nothing). */
  stack?: PrStackInfo | null;
  /** Every member of `stack`, bottom-first; empty when the PR is unstacked. */
  stackMembers: PrStackMember[];
  /** True when the stack probe itself FAILED, so a null `stack` above means
   *  "unknown", not "known unstacked" — the two are not interchangeable on a
   *  merge path that can cascade. GitHub-only this wave (only GitHub cascades);
   *  the GitLab and Bitbucket arms always report false. */
  stackUnknown: boolean;
  /** True when `stack` is known but the member lookup FAILED, so an empty
   *  `stackMembers` is a missing list, not a one-PR stack. GitHub only; the
   *  GitLab and Bitbucket arms always report false. */
  membersUnknown: boolean;
  /** How this PR merges into its base. Optional: rows cached by a session that
   *  predates the field deserialize without it — treat absent as unknown. */
  mergeability?: PrMergeability;
  /** The head branch lives in ANOTHER repository (a fork PR), so the local
   *  resolve flow has nowhere it may push. Optional for the same cache reason;
   *  absent is treated as not-a-fork (the push itself refuses non-fast-forward). */
  crossRepository?: boolean;
  /** The base repo's maintainers may push to the fork's head branch ("allow edits
   *  by maintainers"). GitHub only; absent/null = unknown, which must not be read
   *  as a denial. */
  maintainerCanModify?: boolean | null;
  /** The head repository owner: GitHub's login, Bitbucket's workspace slug.
   *  Absent/null = unknown (a deleted fork, a row cached before the field, and
   *  always on GitLab); never read as "same repository". */
  headRepositoryOwner?: string | null;
  /** `owner/name` as GitHub names the head's repository now, which a branch's
   *  tracking URL can predate. Absent/null when that repository is gone, in a row
   *  cached before the field, and always on GitLab and Bitbucket. */
  headRepository?: string | null;
  /** The conversation is locked: GitHub's `locked`, GitLab's
   *  `discussion_locked`; always false on Bitbucket, which has no lock. Optional
   *  for the same cache reason; only `=== true` renders the badge. */
  locked?: boolean;
  /** GitHub only: the lock read failed or answered without a readable `locked`,
   *  so `locked` reads false without being an answer. Always false on GitLab and
   *  Bitbucket. */
  lockUnknown?: boolean;
  /** GitHub's lock reason (off_topic/resolved/spam/too_heated) or null; always
   *  null on GitLab and Bitbucket. */
  activeLockReason?: string | null;
  /** Whether the viewer may add to the conversation. False only on an
   *  affirmative forge answer: GitHub derives it from a locked PR plus READ
   *  permission, GitLab from a locked MR's `createNote` permission. Absent/null =
   *  unknown, which keeps the composer live; always null on Bitbucket. */
  viewerCanComment?: boolean | null;
  /** Whether the viewer may react. GitHub's `viewerCanReact` verbatim (a lock
   *  turns reactions off for everyone); GitLab mirrors `viewerCanComment`;
   *  always null on Bitbucket. Absent/null = unknown. */
  viewerCanReact?: boolean | null;
  /** The MR/PR's own delete-source-branch-on-merge choice, set on the forge's
   *  website: GitLab's `force_remove_source_branch`, Bitbucket's
   *  `close_source_branch`. Absent/null on GitHub (no per-PR flag) and when unread
   *  or not a boolean. */
  deleteSourceBranch?: boolean | null;
}

/** Copy of GitHub's refusal to comment on an ARCHIVED pull request (a per-PR
 *  archive with no read signal). Byte-identical to `GH_PR_ARCHIVED_READONLY` in
 *  src-tauri/src/github/pr.rs, which `gh_pr_comment` returns as an
 *  `AppError::Gh` whose message carries no Display lead. */
export const PR_ARCHIVED_READONLY_MESSAGE =
  "This pull request is archived, so its conversation is read-only.";

const PR_LOCKED_COMMENT_REASONS: Partial<Record<ForgeProvider, string>> = {
  github: "This conversation is locked, so only collaborators can comment.",
  gitlab: "This conversation is locked, so only project members can comment.",
};
const PR_LOCKED_COMMENT_FALLBACK =
  "This conversation is locked, so you can't comment on it.";
const PR_REACTIONS_OFF_REASONS: Partial<Record<ForgeProvider, string>> = {
  github: "Reactions are turned off for this pull request.",
  gitlab: "Reactions are turned off for this merge request.",
};
const PR_REACTIONS_OFF_FALLBACK =
  "Reactions are turned off for this conversation.";

/** Why the PR conversation's composer and reactions are read-only, each null
 *  while live. Only an affirmative forge answer or a latched archived refusal
 *  holds; an unknown or unreadable lock keeps both live. */
export function prConversationHold(
  pr:
    | Pick<PrDetails, "locked" | "viewerCanComment" | "viewerCanReact">
    | undefined,
  archivedLatched: boolean,
  provider: ForgeProvider | null | undefined,
): { composer: string | null; reactions: string | null } {
  if (archivedLatched)
    return {
      composer: PR_ARCHIVED_READONLY_MESSAGE,
      reactions: PR_ARCHIVED_READONLY_MESSAGE,
    };
  const composer =
    pr?.locked === true && pr.viewerCanComment === false
      ? ((provider && PR_LOCKED_COMMENT_REASONS[provider]) ??
        PR_LOCKED_COMMENT_FALLBACK)
      : null;
  const reactions =
    pr?.viewerCanReact === false
      ? ((provider && PR_REACTIONS_OFF_REASONS[provider]) ??
        PR_REACTIONS_OFF_FALLBACK)
      : composer;
  return { composer, reactions };
}

/** The PR's head commit: the forge-reported `headSha`, falling back to the
 *  commits tail only when the forge supplied none. On GitHub that tail is the
 *  head only while the oldest-first list is complete. */
export function prHeadSha(
  pr: Pick<PrDetails, "headSha" | "commits">,
): string | undefined {
  return pr.headSha || pr.commits.at(-1)?.oid;
}

/** The comparison a pull request's diff read is tied to: its head, its base branch
 *  and, when the forge names one as a full id, its base commit. Full ids are
 *  lowercased once here, so a case-only change never re-keys the read; branch
 *  names stay exact. */
export interface PrDiffTarget {
  head: string | null;
  baseRef: string;
  baseSha: string | null;
  /** Whether a read by number, for a record naming no full head, stands as
   *  proven: only on Bitbucket, whose record abbreviates its head. Elsewhere a
   *  missing or short head holds the review actions until one is named, and an
   *  absent flag reads as that hold. */
  byNumberProven?: boolean;
}

/** A record served from Bitbucket Cloud, the only Bitbucket host the backend
 *  routes to; any other or unreadable URL fails toward the hold. */
function bitbucketRecord(url: unknown): boolean {
  if (typeof url !== "string") return false;
  try {
    return new URL(url).hostname === "bitbucket.org";
  } catch {
    return false;
  }
}

const canonicalOid = (oid: string) =>
  FULL_OID_RE.test(oid) ? oid.toLowerCase() : oid;

/** The diff target's head is `pr.headSha`, the backend's: GitLab and Bitbucket
 *  fall back to their newest-first list's newest commit (a partial first page
 *  still names the head), GitHub's never does. The commits tail below, read in
 *  GitHub's oldest-first order, counts only from a complete list, since a
 *  capped list's tail is an older commit a by-sha compare would prove; else the
 *  head stays unnamed and the review actions hold. */
export function prDiffTarget(
  pr: Pick<
    PrDetails,
    | "headSha"
    | "commits"
    | "commitsUnknown"
    | "commitsTruncated"
    | "baseRefName"
    | "baseSha"
    | "url"
  >,
): PrDiffTarget {
  const listComplete = !pr.commitsUnknown && !pr.commitsTruncated;
  const head =
    pr.headSha || (listComplete ? pr.commits.at(-1)?.oid : undefined);
  return {
    head: head === undefined ? null : canonicalOid(head),
    baseRef: pr.baseRefName,
    baseSha:
      typeof pr.baseSha === "string" && FULL_OID_RE.test(pr.baseSha)
        ? pr.baseSha.toLowerCase()
        : null,
    byNumberProven: bitbucketRecord(pr.url),
  };
}

/** How far a pull request's head has drifted from its base — the update-branch
 *  affordance's driver (`behindBy > 0` means the base has moved on). */
export interface PrBaseDivergence {
  aheadBy: number;
  behindBy: number;
}

/** An open fork PR whose head commit a local branch already contains — the
 *  maintainer is holding that contributor's work locally. */
export interface ForkPrMatch {
  number: number;
  title: string;
  url: string;
  /** The branch name ON THE FORK — the push destination, which may differ from
   *  the local branch's name. */
  headRefName: string;
  headRepoOwner: string;
  headRepoName: string;
  /** The forge host of origin's URL (as Rust `remote_host` reads it), the host
   *  the head repository lives on. An empty host matches no destination. */
  headRepoHost: string;
  /** "Allow edits by maintainers"; unknown degrades to false, so the caller
   *  disables the push-to-fork route rather than promising a push that would 403. */
  maintainerCanModify: boolean;
  /** Local commits on top of the PR head (0 = nothing new to push). */
  aheadCount: number;
}
