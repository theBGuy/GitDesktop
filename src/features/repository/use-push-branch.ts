import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { upstreamBranchName } from "@/lib/git/push-tracking";
import {
  BRANCH_PUSH_ACTIVE_MESSAGE,
  BRANCH_PUSH_ELSEWHERE_MESSAGE,
  branchPushHoldReason,
  headerDetectionFor,
  refuseWhileBranchPushes,
  refuseWhilePushRuns,
  useForgeStatus,
  useHeaderDetection,
  usePendingBranchPushes,
  usePendingPublishes,
  usePush,
  useRemotes,
} from "@/lib/git/queries";
import { type Branch, type ForgeStatus, providerLabel } from "@/lib/git/types";
import {
  OFFLINE_WRITE_REASON,
  refuseWhileOffline,
  useOfflineHold,
} from "@/lib/offline-writes";
import { landedIn, refuseIfSwitched } from "@/lib/stores/notifications";
import { toastError } from "@/lib/toast";
import {
  isLocalUpstream,
  type PushOutcome,
  pushOutcome,
  pushSuccessCopy,
  willPublish,
} from "./branch-sync-state";
import {
  PUBLISH_HOLD_REASON,
  refuseWhilePublishing,
} from "./PublishPendingBanner";
import {
  keptLocalReason,
  type RowUpstreamFacts,
  rowNameMismatch,
  rowPushTarget,
} from "./sync-controls-state";

/** A list row's upstream facts for the shared indicator and menu derivations. */
export function rowUpstreamFacts(b: Branch): RowUpstreamFacts {
  return { ...b, upstreamBranch: upstreamBranchName(b.upstreamRemoteRef) };
}

/** The remote of the branch's live upstream (the one `push` sends to and hands
 *  to `done`), or null: none, a gone one, or a local (`.`) one. */
export function upstreamRemoteOf(b: Branch): string | null {
  return willPublish(b) || isLocalUpstream(b.upstreamRemote)
    ? null
    : b.upstreamRemote;
}

/** What a sentence calls the place a branch is pushed to: the provider's label
 *  only for origin once the forge status has answered with a provider it
 *  identified, else the remote's name. Never `providerLabel` of an unread or
 *  unknown provider, which reads "GitHub". */
export function remotePlaceName(
  remote: string,
  forge: Pick<ForgeStatus, "provider"> | null | undefined,
): string {
  const provider = forge?.provider ?? null;
  return remote === "origin" && provider !== null
    ? providerLabel(provider)
    : remote;
}

export type PushHoldKind =
  | "keptLocal"
  | "publishing"
  | "pushing"
  | "offline"
  | "unpublished"
  | "elsewhere"
  | "behind";

/** What the row itself can't say about a push of it. */
export interface PushHoldFacts {
  publishing: boolean;
  /** A push that would refuse this one, or a check that ends in one. */
  pushing: boolean;
  offline: boolean;
  /** The configured remotes; undefined while they aren't read. */
  remotes: readonly string[] | undefined;
}

/** Why a plain push of the row to its live upstream is held, the first that
 *  holds; null when nothing does. Unread remotes prove no upstream missing, so
 *  the row's own remote then counts as configured. */
export function pushHoldKindOf(
  branch: Branch,
  live: PushHoldFacts,
): PushHoldKind | null {
  const remote = upstreamRemoteOf(branch);
  if (branch.keepLocal) return "keptLocal";
  if (live.publishing) return "publishing";
  if (live.pushing) return "pushing";
  if (live.offline) return "offline";
  if (remote === null) return "unpublished";
  const remotes = live.remotes ?? [remote];
  if (!remotes.includes(remote)) return "unpublished";
  const row = rowUpstreamFacts(branch);
  const target = rowPushTarget(row);
  if (
    target.kind === "refused" ||
    (target.kind === "to" && !target.toUpstream) ||
    // A push names a branch, so an upstream that is none is never its target.
    row.upstreamBranch === null ||
    rowNameMismatch(row, remotes) !== null
  )
    return "elsewhere";
  return branch.upstreamBehind > 0 ? "behind" : null;
}

/** Each hold's sentence. `pushing` is the running push's own reason, `place`
 *  the upstream's {@link remotePlaceName}. */
export const PUSH_HOLD_REASON: Record<
  PushHoldKind,
  (o: {
    branch: string;
    pushing: string;
    place: string;
    behind: number;
  }) => string
> = {
  keptLocal: (o) => keptLocalReason(o.branch, "push"),
  publishing: () => PUBLISH_HOLD_REASON,
  pushing: (o) => o.pushing,
  offline: () => OFFLINE_WRITE_REASON,
  unpublished: () =>
    "This branch isn't on a remote yet. Create a pull request, or publish it from the branch menu.",
  elsewhere: () =>
    "This branch pushes to another name or remote. Push it from the branch menu.",
  behind: (o) =>
    `${o.place} has ${o.behind} commit${o.behind === 1 ? "" : "s"} this session doesn't have.`,
};

interface PushDone {
  /** The success toast's title in place of the default copy; gets the remote
   *  the push named. */
  done?: (remote: string) => string;
}

/** Pushes a branch of `repoPath` by name, so it needn't be checked out there. */
export function usePushBranch(
  repoPath: string,
  own?: {
    /** The caller's own check that will end in a push (the branch menu's fork-PR
     *  detection), asked at each call: a change of it alone re-renders nothing. */
    detecting?: () => boolean;
  },
): {
  /** A plain push of `branch` to its live upstream. Refuses with `holdOf`'s
   *  sentence, never publishes, and resolves true only when the push landed. */
  push(branch: Branch, opts?: PushDone): Promise<boolean>;
  /** Why `push` would refuse right now, or null. */
  holdOf(branch: Branch): string | null;
  /** The branch menu's own entry, for the pushes whose remote, outcome and
   *  tracking it decided. */
  runPushBranch(
    branch: Branch,
    remote: string | undefined,
    outcome: PushOutcome,
    retrack?: boolean,
    tracks?: boolean,
    remoteBranch?: string,
    opts?: PushDone,
  ): Promise<boolean>;
} {
  const queryClient = useQueryClient();
  const pushMutation = usePush(repoPath);
  const pendingPushes = usePendingBranchPushes(repoPath, { foreign: true });
  const pendingPublishes = usePendingPublishes(repoPath);
  const headerDetect = useHeaderDetection(repoPath);
  const offlineHold = useOfflineHold();
  const remotes = useRemotes(repoPath).data;
  const forge = useForgeStatus(repoPath).data;
  const detecting = own?.detecting;

  // One push at a time, re-checked where the push fires: the backend would queue
  // it behind a running one for up to a minute. A check that ends in a push
  // counts, the sync bar's as well as the caller's own.
  function pushAlreadyActive(): boolean {
    if (headerDetectionFor(repoPath) !== null || detecting?.() === true) {
      toast.info(BRANCH_PUSH_ACTIVE_MESSAGE);
      return true;
    }
    return refuseWhilePushRuns(queryClient, repoPath);
  }

  function holdOf(branch: Branch): string | null {
    // This checkout's pushes hold whatever they send, another worktree's only
    // the branch it sends: what runPushBranch refuses.
    const ownPushes = pendingPushes.filter((p) => !p.foreign);
    const here =
      ownPushes.length > 0 || headerDetect !== null || detecting?.() === true;
    const kind = pushHoldKindOf(branch, {
      publishing: pendingPublishes.length > 0,
      pushing:
        here ||
        pendingPushes.some(
          (p) => p.foreign && (p.branch ?? p.startedOn) === branch.name,
        ),
      offline: offlineHold !== undefined,
      remotes,
    });
    if (kind === null) return null;
    return PUSH_HOLD_REASON[kind]({
      branch: branch.name,
      pushing: here
        ? branchPushHoldReason(ownPushes.some((p) => p.paused))
        : BRANCH_PUSH_ELSEWHERE_MESSAGE,
      place: remotePlaceName(upstreamRemoteOf(branch) ?? "origin", forge),
      behind: branch.upstreamBehind,
    });
  }

  // `outcome` is decided before the push from last-fetch presence: the push
  // IPC reports no created-vs-updated signal. `tracks`: whether the push sets
  // or keeps this branch's tracking (false for a copy to another remote).
  // `remoteBranch` pins the destination branch and turns off `-u` in the
  // backend, so publishes leave it unset. Resolves true only when the push
  // mutation resolved.
  async function runPushBranch(
    branch: Branch,
    remote: string | undefined,
    outcome: PushOutcome,
    retrack = false,
    tracks = true,
    remoteBranch?: string,
    opts?: PushDone,
  ): Promise<boolean> {
    // The branch menu's "Publish anyway" and its detection's fall-through land
    // here without passing its doPushBranch.
    if (
      refuseWhileOffline() ||
      pushAlreadyActive() ||
      refuseWhilePublishing(queryClient, repoPath)
    )
      return false;
    // With this checkout's own pushes refused above, only a sibling worktree's
    // can hold, and those are matched without this checkout's current branch.
    if (refuseWhileBranchPushes(queryClient, repoPath, branch.name, null))
      return false;
    const copyRemote = remote ?? "origin";
    // What the row's Push item named: its routed destination, else the upstream.
    const target = rowPushTarget(rowUpstreamFacts(branch));
    const pushedTo =
      target.kind === "to"
        ? `${target.remote}/${target.branch}`
        : branch.upstream;
    const done = opts?.done;
    const pushedIn = repoPath;
    try {
      await pushMutation.mutateAsync({
        setUpstream: retrack,
        branch: branch.name,
        remote,
        remoteBranch,
        creates: outcome === "created",
      });
      const { away } = landedIn(pushedIn);
      if (done) {
        toast.success(`${done(copyRemote)}${away}`);
        return true;
      }
      const copy = pushSuccessCopy({
        outcome,
        branch: branch.name,
        remote: copyRemote,
        tracks,
        away,
      });
      if (copy) toast.success(copy.title, { description: copy.description });
      else toast.success(`Pushed ${branch.name} to ${pushedTo}${away}`);
      return true;
    } catch (e) {
      toastError(e);
      return false;
    }
  }

  async function push(branch: Branch, opts?: PushDone): Promise<boolean> {
    // The mutation builds from the live repository's options, and a caller may
    // get here after an await.
    if (
      refuseIfSwitched(
        repoPath,
        "nothing was pushed",
        "before the push started",
      )
    )
      return false;
    const held = holdOf(branch);
    if (held !== null) {
      toast.info(held);
      return false;
    }
    return runPushBranch(
      branch,
      upstreamRemoteOf(branch) ?? undefined,
      pushOutcome({
        willPublish: false,
        create: undefined,
        presence: undefined,
      }),
      false,
      true,
      undefined,
      opts,
    );
  }

  return { push, holdOf, runPushBranch };
}
