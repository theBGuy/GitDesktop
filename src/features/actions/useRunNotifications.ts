import { useQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef } from "react";
import {
  forgeFeatureReady,
  repoStatusOptions,
  repoStatusPoll,
  useForgeStatus,
  useRemoteBranches,
  useRepoIdentity,
  useRepoStatus,
} from "@/lib/git/queries";
import type { RepoStatus } from "@/lib/git/types";
import { runNotifyOptions, type WorkflowRun } from "@/lib/github/actions";
import { emitNotification } from "@/lib/notifications/emit";
import { anyChannelOn } from "@/lib/notifications/overrides";
import {
  useNotificationOverrides,
  useRepoNotificationOverride,
} from "@/lib/notifications/queries";
import { useSettings } from "@/lib/settings/queries";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { isUnread } from "@/lib/unread-store";
import {
  acceptsAsPrime,
  notifyPollInterval,
  primeFrom,
  type RunNotifyPrime,
  runsToNotify,
} from "./run-notify-diff";
import { statusLabel } from "./status";

/** The branch the run poll and the header badge key on: the checked-out one. */
export function useRunNotifyBranch(repoPath: string): string | null {
  return useRepoStatus(repoPath).data?.branch.name ?? null;
}

/**
 * Whether run notifications deliver for this repo on any channel — undefined while
 * settings, the override store or the repo's identity (which keys its override)
 * are unresolved. A failed override read counts as resolved with no override; a
 * failed identity read counts as resolved too, falling back to the raw-path
 * override (`identity ?? repoPath`).
 */
export function useRunNotifyEnabled(repoPath: string): boolean | undefined {
  const settings = useSettings();
  const overrides = useNotificationOverrides();
  const identity = useRepoIdentity(repoPath);
  const override = useRepoNotificationOverride(repoPath);
  if (
    settings.data === undefined ||
    (overrides.data === undefined && !isUnread(overrides)) ||
    (identity.data === undefined && !identity.isError)
  )
    return undefined;
  return anyChannelOn(settings.data.notifications, override, ["actionRuns"]);
}

/**
 * Whether `branch` exists on a remote — a live upstream of the same name (see
 * {@link ciHeadOf}), or a same-named branch in the remote list. Runs are listed by
 * branch name, so neither the run poll nor the badge fetches without it. The list
 * is read through an ENABLED observer only while the branch has no such upstream
 * and the caller `needed` it (CI ready, or the forge status still resolving);
 * otherwise it serves whatever list is cached. A branch pushed without tracking
 * opens the gate as soon as the app's own push, fetch or pull refreshes the list;
 * a push from a terminal, on the first window focus at least 30 s
 * (`REMOTE_BRANCHES_STALE_TIME`) after the list's last read.
 */
export function useBranchOnRemote(
  repoPath: string,
  branch: string | null,
  needed: boolean,
): boolean {
  const status = useRepoStatus(repoPath);
  return useRemoteBranchGate(
    repoPath,
    branch,
    status.data === undefined ? undefined : ciHeadOf(status.data).upstream,
    needed,
  );
}

/** The CI gates' head: an upstream counts only as this branch's own name on a
 *  remote whose tracking branch git still has (a pruning fetch drops it). */
export function ciHeadOf(s: RepoStatus): {
  branch: string | null;
  upstream: boolean;
} {
  const name = s.branch.name ?? null;
  return {
    branch: name,
    upstream:
      name !== null &&
      s.branch.upstreamBranch === name &&
      !s.branch.upstreamGone,
  };
}

/** The remote-branch gate behind {@link useBranchOnRemote}, over a status read the
 *  caller owns: `upstream` is undefined until that read answered. */
function useRemoteBranchGate(
  repoPath: string,
  branch: string | null,
  upstream: boolean | undefined,
  needed: boolean,
): boolean {
  const remoteBranches = useRemoteBranches(
    repoPath,
    needed && branch !== null && upstream === false,
  );
  return (
    branch !== null &&
    (upstream === true ||
      (remoteBranches.data?.some((b) => b.name === branch) ?? false))
  );
}

/** A background watcher's hold on {@link useRunNotifications}. */
export interface RunNotifyWatch {
  /** The caller's own status read: undefined until it answered. */
  head: { branch: string | null; upstream: boolean } | undefined;
  /** A fixed poll interval that replaces the run-state ladder. */
  pollMs: number;
}

/**
 * Background poller for OS notifications on the current branch's workflow runs:
 * every 45s (8s while the newest run is active or a run of its push is in
 * progress; also while unfocused) it snapshots recent runs and notifies on each run
 * that finished with success or failure since the last poll; a run it never saw
 * active only when the two polls are adjacent. The first poll fetched after it
 * enables for a repo and branch only primes the snapshot. It is the one interval
 * owner of the shared runs read the header badge also renders.
 *
 * With `watch` (a hidden tab's watcher) the head comes from the caller's status
 * read and the poll runs at `watch.pollMs`: the hook's own status observer stays
 * mounted but disabled, so hook order is fixed and no 5 s status poll runs.
 */
export function useRunNotifications(repoPath: string, watch?: RunNotifyWatch) {
  const gh = useForgeStatus(repoPath);
  const status = useQuery({
    ...repoStatusOptions(repoPath),
    ...repoStatusPoll,
    enabled: watch === undefined,
  });
  const own = status.data === undefined ? undefined : ciHeadOf(status.data);
  // Fields only: a watcher hands a new `watch` object every render.
  const head = watch !== undefined ? watch.head : own;
  const branch = head?.branch ?? null;
  const pollMs = watch?.pollMs;
  const ciReady = forgeFeatureReady(gh.data, "ci");
  const onRemote = useRemoteBranchGate(
    repoPath,
    branch,
    head?.upstream,
    ciReady || gh.isPending,
  );
  const notifyEnabled = useRunNotifyEnabled(repoPath);
  // Polled for any provider whose CI read is built — GitHub Actions and GitLab
  // pipelines both map onto the same neutral run shape the diff reads. Delivery
  // stays correct regardless — emit re-reads the override itself.
  const enabled =
    repoPath !== "" && ciReady && onRemote && notifyEnabled === true;

  const poll = useQuery({
    ...runNotifyOptions(repoPath, branch),
    enabled,
    refetchInterval:
      pollMs !== undefined
        ? pollMs
        : (query) => notifyPollInterval(query.state.data),
    refetchIntervalInBackground: true,
  });

  // The prime resets when the repo or branch changes, so a switch never fires a
  // backlog of "finished" runs, and survives a disable, so a witnessed edge still
  // announces after a mute. `enabledAt` is captured when the notifier enables
  // with no prime: only a poll fetched after it may prime (`acceptsAsPrime`).
  const key = `${repoPath}:${branch}`;
  const prime = useRef<RunNotifyPrime<WorkflowRun> | null>(null);
  const armed = useRef<{ key: string; enabledAt: number | null }>({
    key,
    enabledAt: null,
  });
  // Declared before the data effect, so a cached snapshot arriving in the same
  // commit is already judged against this enable.
  useEffect(() => {
    if (armed.current.key !== key) {
      armed.current = { key, enabledAt: null };
      prime.current = null;
    }
    if (prime.current !== null) return;
    armed.current.enabledAt = enabled ? Date.now() : null;
  }, [enabled, key]);

  const diff = useEffectEvent((runs: WorkflowRun[], fetchedAt: number) => {
    if (armed.current.key !== key) return;
    const before = prime.current;
    if (before === null && !acceptsAsPrime(armed.current.enabledAt, fetchedAt))
      return;
    prime.current = primeFrom(runs, fetchedAt);
    for (const run of runsToNotify(before, runs, fetchedAt)) {
      const ok = run.conclusion === "success";
      const title = `${run.workflowName} ${statusLabel(run.status, run.conclusion).toLowerCase()} on ${run.headBranch}`;
      emitNotification({
        source: "actionRuns",
        outcome: ok ? "success" : "failure",
        row: {
          kind: "ci-run",
          tone: ok ? "success" : "danger",
          title,
          subtitle: run.displayTitle,
          repoPath,
          repoName: repoNameFromPath(repoPath),
          target: { type: "run", runId: run.id },
          dedupeKey: `run:${run.id}:${run.conclusion}`,
        },
        os: { title, body: run.displayTitle, focus: "unfocused" },
      });
    }
  });

  // Keyed on the result time too: structural sharing keeps an unchanged list's
  // reference, and the prime must still advance on every poll.
  useEffect(() => {
    if (poll.data) diff(poll.data, poll.dataUpdatedAt);
  }, [poll.data, poll.dataUpdatedAt]);
}
