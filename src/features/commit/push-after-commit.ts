import {
  barePushTarget,
  deriveSyncControls,
  type SyncHead,
} from "@/features/repository/sync-controls-state";
import { GIT_PUSH_TIMEOUT_MESSAGE } from "@/lib/error-summary";
import { branchPushHoldItemReason } from "@/lib/git/queries/push-writes";
import { isSessionBranchName } from "@/lib/git/ref-name";
import { OFFLINE_ITEM_REASON } from "@/lib/offline-writes";
import { type AppError, isAppError } from "@/lib/tauri/invoke";

// Whether a commit is followed by a push, and why not. Which presses are a plain
// push of a live upstream is read off the sync bar's own derivation, never
// decided again here.

export interface PushPlanInput {
  /** The status read's branch; undefined while that read has no answer. */
  head: SyncHead | undefined;
  /** Consulted only while `head` is undefined. */
  statusFailed: boolean;
  remotes: readonly string[] | undefined;
  /** Consulted only while `remotes` is undefined. */
  remotesFailed: boolean;
  keptLocal: boolean;
  /** HEAD's branch-list row tracks a local branch. The status gives no remote for
   *  that, nor for a failed upstream read, so only the row tells them apart. */
  localUpstream: boolean;
  amending: boolean;
  offline: boolean;
  /** A push in flight that would hold this one. */
  pushing: { paused: boolean } | null;
  publishing: boolean;
}

/** Why a commit isn't followed by a push. */
export type PushSkip =
  | "amend"
  | "session"
  | "keptLocal"
  | "reading"
  | "unread"
  | "noOrigin"
  | "detached"
  | "unpublished"
  | "otherName"
  | "behind"
  | "localUpstream"
  | "elsewhere"
  | "unresolved"
  | "offline"
  | "pushing"
  | "publishing";

interface PushSkipPlan {
  kind: "skip";
  why: PushSkip;
  /** The upstream the push would update, once everything but a passing hold has
   *  proven it. */
  target: string | null;
  /** `elsewhere`: where Push sends the branch. */
  to?: string;
  /** `pushing`: the push in flight waits for the connection. */
  paused?: boolean;
}

export type PushPlan =
  | { kind: "push"; remote: string; branch: string; target: string }
  | PushSkipPlan;

export function pushAfterCommitPlan(input: PushPlanInput): PushPlan {
  const { head } = input;
  const skip = (
    why: PushSkip,
    detail: Partial<PushSkipPlan> = {},
  ): PushSkipPlan => ({ kind: "skip", why, target: null, ...detail });

  if (input.amending) return skip("amend");
  const sync = deriveSyncControls({
    head,
    statusError: input.statusFailed,
    remotes: input.remotes,
    remotesError: input.remotesFailed,
    busy: input.pushing !== null || input.publishing,
    offlineHold: input.offline ? OFFLINE_ITEM_REASON : undefined,
    // Label detail only: none of these changes which push the button would run.
    remoteRebased: false,
    mixedRewrite: false,
    localAtRisk: 0,
    remoteNewExists: false,
    keptLocal: input.keptLocal,
    sessionHead: !!head?.name && isSessionBranchName(head.name),
  });
  if (sync.pushSessionReason !== undefined) return skip("session");
  if (sync.pushKeptLocalReason !== undefined) return skip("keptLocal");
  if (head === undefined)
    return skip(input.statusFailed ? "unread" : "reading");
  if (!sync.remotesKnown)
    return skip(input.remotesFailed ? "unread" : "reading");
  if (sync.noOrigin) return skip("noOrigin");
  if (sync.detached) return skip("detached");
  if (sync.pushLabel === "Publish branch") return skip("unpublished");
  if (sync.mismatch) return skip("otherName");
  // The new commit would make a branch that is behind diverge.
  if (sync.behindCount > 0) return skip("behind");
  if (head.upstreamRemote === "." || input.localUpstream)
    return skip("localUpstream");
  if (head.upstreamRemote == null) return skip("unread");
  const bare = barePushTarget(head);
  if (bare.kind === "unresolved") return skip("unresolved");
  const { remote, branch } = bare;
  const target = `${remote}/${branch}`;
  if (bare.kind === "elsewhere") return skip("elsewhere", { to: target });
  if (!sync.push.disabled) return { kind: "push", remote, branch, target };
  // A branch with no commits is on no remote, whatever its upstream says.
  if (head.oid === null) return skip("unpublished");
  // Only passing holds are left, in the order the write itself refuses them.
  if (input.offline) return skip("offline", { target });
  if (input.pushing !== null)
    return skip("pushing", { target, paused: input.pushing.paused });
  return skip("publishing", { target });
}

/** Why the branch or its remotes couldn't be judged. */
export const BRANCH_UNREAD = "couldn't read the branch";

interface SkipRow {
  /** The menu item's parenthesis, and the report's clause unless `clause` says
   *  it better for a push that was promised and then stopped. */
  reason: string | ((plan: PushSkipPlan) => string);
  clause?: string;
  /** A passing hold: the push is still promised, tried once the commit lands,
   *  and its failure reported. The others are the branch's own shape, which the
   *  menu explains, so nothing is tried or said. */
  passing: boolean;
}

const SKIPS: Record<PushSkip, SkipRow> = {
  amend: { reason: "not for an amend", passing: false },
  session: {
    reason: "an agent session's branch is never pushed",
    passing: false,
  },
  keptLocal: { reason: "this branch is kept local", passing: false },
  reading: { reason: "still reading the branch", passing: true },
  unread: { reason: BRANCH_UNREAD, passing: true },
  noOrigin: { reason: "this repository has no origin remote", passing: false },
  detached: {
    reason: "HEAD is detached",
    clause: "HEAD is detached now",
    passing: false,
  },
  unpublished: { reason: "this branch isn't published", passing: false },
  otherName: { reason: "the upstream has another name", passing: false },
  behind: { reason: "pull first", passing: false },
  localUpstream: { reason: "the upstream is a local branch", passing: false },
  elsewhere: { reason: (p) => `Push sends it to ${p.to}`, passing: false },
  unresolved: {
    reason: "couldn't tell where Push would send it",
    passing: false,
  },
  offline: { reason: OFFLINE_ITEM_REASON, passing: true },
  pushing: {
    reason: (p) => branchPushHoldItemReason(p.paused === true),
    clause: "another push is running",
    passing: true,
  },
  publishing: { reason: "a publish is running", passing: true },
};

/** The menu item's parenthesis; null when the push would run. */
export function pushSkipReason(plan: PushPlan): string | null {
  if (plan.kind === "push") return null;
  const { reason } = SKIPS[plan.why];
  return typeof reason === "string" ? reason : reason(plan);
}

/** What stopped a push that was promised; null when nothing did. */
export function pushSkipClause(plan: PushPlan): string | null {
  if (plan.kind === "push") return null;
  return SKIPS[plan.why].clause ?? pushSkipReason(plan);
}

/** Whether the commit is followed by a push attempt. */
export const attemptsPush = (plan: PushPlan): boolean =>
  plan.kind === "push" || SKIPS[plan.why].passing;

/** How HEAD left `branch` at `tip`, as the report's clause; null while it is
 *  still there. */
export function headMovedClause(
  head: Pick<SyncHead, "name" | "detached" | "oid">,
  branch: string,
  tip: string,
): string | null {
  if (head.detached) return "HEAD is detached now";
  if (head.name === null) return BRANCH_UNREAD;
  if (head.name !== branch) return `${head.name} is checked out now`;
  return head.oid === tip ? null : `${branch} has moved on since`;
}

// What git prints when the connection drops once a push's pack is on its way, over
// HTTP and a pipe alike, and `[remote failure]` for a ref the remote never
// answered for (measured on git 2.51.1). A drop before that prints neither.
const LOST_AFTER_SENDING =
  /^(?:fatal: the remote end hung up unexpectedly|send-pack: unexpected disconnect while reading sideband packet|\s*! \[remote failure\])/m;

const gitText = (e: AppError) =>
  e.kind === "git" ? (e.stderr ?? e.message) : "";

/** Whether a push that rejected may have reached the remote anyway: the push itself
 *  timed out (a local read before it gives the same kind with a shorter budget), or
 *  its connection dropped after sending. */
export const pushMayHaveLanded = (e: unknown): boolean =>
  isAppError(e) &&
  ((e.kind === "timeout" && e.message === GIT_PUSH_TIMEOUT_MESSAGE) ||
    LOST_AFTER_SENDING.test(gitText(e)));
