import {
  type MutationCache,
  type QueryClient,
  type QueryKey,
  QueryObserver,
  queryOptions,
  skipToken,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { dropDraftsByReviewIds } from "@/lib/pulls/pending-review-threads";
import { REPO_SHELL_WARM_STALE_MS } from "@/lib/query-cache-times";
import { cascadedStackNumbers, patchRowState } from "@/lib/remote-state-filter";
import { useMutation } from "@/lib/started-mutation";
import * as api from "../api";
import {
  type CheckoutPlanRead,
  type CheckoutRoute,
  checkoutPlanRead,
  checkoutRoute,
  planIsFor,
} from "../checkout-route";
import type {
  BranchHead,
  ForgeProvider,
  ForgeUserRef,
  GitLabMrMergeState,
  IssueDetails,
  MergeMessage,
  PrCheckoutPlan,
  PrDetails,
  PrInfo,
  PrListPage,
  PrPlanHead,
  PrThreadOut,
  RemoteLens,
  RepoStatus,
  ReviewThreadsOut,
} from "../types";
import { ghAccountsOptions } from "./accounts";
import {
  invalidateRepoAfterWrite,
  keepPreviousDataForKeyAxes,
  repoKeys,
} from "./core";
import {
  invalidateProjectBoards,
  useMutationCacheSnapshot,
  useOptimisticCacheMutation,
  useRepoMutation,
} from "./internal";
import { type IssueWriteVars, issueWriteKey } from "./issues";
import {
  LOCAL_PR_WRITES_KEY,
  type PendingLocalPrWrite,
  type PendingPrWrite,
  PR_WRITES_KEY,
  pendingMutationEntries,
  pendingWritesFor,
  prWriteKey,
  readPendingLocalPrWrite,
  readPendingPrWrite,
} from "./pr-writes";
import {
  markMergeLanded,
  prBaseDivergenceKey,
  prDetailsOptions,
  prReviewThreadsKey,
} from "./prs";
import {
  type RecheckFilter,
  recheckListsLater,
  recheckRunsAfterPush,
} from "./push-writes";
import { remoteEpochOf, remoteUnchangedSince } from "./remote-epoch";
import {
  type ApproveRunVars,
  NO_PENDING_RUN_WRITES,
  type PendingRunWrites,
  pendingRunWritesFor,
  RUN_WRITES_KEY,
  runWriteKey,
} from "./run-writes";
import { clearMissingWorktrees } from "./worktrees";

// The run-write lookups the CI surfaces read beside `usePendingRunWrites`,
// published through the barrel with it.
export {
  type PendingRunWrites,
  pendingJobState,
  pendingRunState,
  rerunFamilyState,
} from "./run-writes";

/**
 * Every write filed under `prefix` against `repo` that is in flight, one entry per
 * INVOCATION — an observer tracks only its latest call, so a second write from the
 * same hook would hide the first. Read through {@link useMutationCacheSnapshot}.
 * `prefix` and `read` must be module-stable.
 */
function usePendingWritesUnder<W>(
  prefix: readonly string[],
  repo: string,
  read: (kind: string, vars: unknown, paused: boolean) => W,
): W[] {
  const select = useCallback(
    (cache: MutationCache) =>
      pendingWritesFor(
        pendingMutationEntries(
          cache.findAll({ mutationKey: prefix, status: "pending" }),
        ),
        repo,
        read,
      ),
    [prefix, repo, read],
  );
  return useMutationCacheSnapshot(select, []);
}

/** Every PR write against `repo` that is in flight ({@link usePendingWritesUnder}). */
export function usePendingPrWrites(repo: string): PendingPrWrite[] {
  return usePendingWritesUnder(PR_WRITES_KEY, repo, readPendingPrWrite);
}

/** Every local-PR write against `repo` that is in flight — read from the cache, so a
 *  remounted local PR view still sees a write an earlier mount started. */
export function usePendingLocalPrWrites(repo: string): PendingLocalPrWrite[] {
  return usePendingWritesUnder(
    LOCAL_PR_WRITES_KEY,
    repo,
    readPendingLocalPrWrite,
  );
}

/**
 * Every CI run write against `repo` that is in flight, folded per run and per job
 * from the writes' own variables — never an observer's, which track only their
 * latest call and die with a remount, so a run's cancel or re-run fired from one
 * surface holds that run on every surface showing it.
 */
export function usePendingRunWrites(repo: string): PendingRunWrites {
  const select = useCallback(
    (cache: MutationCache) =>
      pendingRunWritesFor(
        pendingMutationEntries(
          cache.findAll({ mutationKey: RUN_WRITES_KEY, status: "pending" }),
        ),
        repo,
      ),
    [repo],
  );
  return useMutationCacheSnapshot(select, NO_PENDING_RUN_WRITES);
}

/** A merge/pull request's approval state — the approve/unapprove toggle's driver
 *  (GitLab + Bitbucket; GitHub approves via its Review menu, so `implemented.mrApprove`
 *  is false there). Pass `null` when the toggle isn't shown so the read doesn't fire;
 *  keyed under the "origin" lens segment (the lens switcher is GitHub-only). */
export function usePrApprovals(repo: string, number: number | null) {
  return useQuery({
    ...prApprovalsOptions(repo, number ?? 0),
    enabled: number !== null,
  });
}

/** Shared by {@link usePrApprovals} and the PR view's switch prefetch. */
export const prApprovalsOptions = (repo: string, number: number) =>
  queryOptions({
    queryKey: ["repo", repo, "pr", "origin", number, "approvals"] as const,
    queryFn: () => api.forgePrApprovals(repo, number),
    staleTime: 30_000,
    retry: false,
  });

export function useApprovePr(repo: string, lens: RemoteLens) {
  return useRepoMutation(
    repo,
    (number: number) => api.forgePrApprove(repo, number, lens),
    { identity: prWriteKey("approve", repo) },
  );
}

/** A PR's task checklist (Bitbucket-only, gated on `implemented.prTasks`). Pass
 *  `null` when the panel isn't shown so the read doesn't fire (mirrors
 *  `usePrApprovals`). `retryOnMount: false` is the Tasks section's: it mounts
 *  its observer once the feed opens on a failed read, and a mount retry would
 *  re-send that read at once. Other observers keep the default, so reopening the
 *  pull request retries a failed read. */
export function usePrTasks(
  repo: string,
  number: number | null,
  { retryOnMount = true }: { retryOnMount?: boolean } = {},
) {
  return useQuery({
    ...prTasksOptions(repo, number ?? 0),
    enabled: number !== null,
    retryOnMount,
  });
}

/** {@link usePrTasks}'s query options. */
export const prTasksOptions = (repo: string, number: number) =>
  queryOptions({
    queryKey: prTasksKey(repo, number),
    queryFn: () => api.forgeBbPrTasks(repo, number),
    staleTime: 30_000,
    retry: false,
  });

// PR-task mutations invalidate the exact tasks key onSettled; the component patches its
// own local state optimistically (like toggleApproval), so no optimistic logic lives in
// the hooks. Bitbucket-only, so the key sits under the "origin" lens segment.
export const prTasksKey = (repo: string, number: number) =>
  ["repo", repo, "pr", "origin", number, "tasks"] as const;

export function useCreatePrTask(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    // Pinned: the call and the tasks-key invalidation close over `repo`, and the
    // PR panel survives a repo switch — without the key the newly-live repo's
    // controls would read the pending create as busy.
    mutationKey: ["create-pr-task", repo],
    mutationFn: (args: { number: number; text: string }) =>
      api.forgeBbPrTaskCreate(repo, args.number, args.text),
    onSettled: (_d, _e, args) =>
      queryClient.invalidateQueries({
        queryKey: prTasksKey(repo, args.number),
      }),
  });
}

export function useEditPrTask(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { number: number; taskId: string; text: string }) =>
      api.forgeBbPrTaskEdit(repo, args.number, args.taskId, args.text),
    onSettled: (_d, _e, args) =>
      queryClient.invalidateQueries({
        queryKey: prTasksKey(repo, args.number),
      }),
  });
}

export function useSetPrTaskState(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { number: number; taskId: string; resolved: boolean }) =>
      api.forgeBbPrTaskSetState(repo, args.number, args.taskId, args.resolved),
    onSettled: (_d, _e, args) =>
      queryClient.invalidateQueries({
        queryKey: prTasksKey(repo, args.number),
      }),
  });
}

export function useDeletePrTask(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { number: number; taskId: string }) =>
      api.forgeBbPrTaskDelete(repo, args.number, args.taskId),
    onSettled: (_d, _e, args) =>
      queryClient.invalidateQueries({
        queryKey: prTasksKey(repo, args.number),
      }),
  });
}

export function useUnapprovePr(repo: string) {
  return useRepoMutation(
    repo,
    (number: number) => api.forgePrUnapprove(repo, number),
    { identity: prWriteKey("unapprove", repo) },
  );
}

/** Request changes on an MR with an optional comment (GitLab + Bitbucket, gated
 *  on `implemented.mrRequestChanges`). The caller patches the approvals cache
 *  optimistically, like the approve toggle. */
export function useRequestChangesPr(repo: string, lens: RemoteLens) {
  return useRepoMutation(
    repo,
    (args: { number: number; body: string }) =>
      api.forgePrRequestChanges(repo, args.number, args.body, lens),
    { identity: prWriteKey("request-changes", repo) },
  );
}

/** Revoke the viewer's requested-changes state (Bitbucket-only — its revoke works
 *  on every plan, so the request-changes control toggles there). Same
 *  caller-patches-optimistically contract as `useRequestChangesPr`. */
export function useUnrequestChangesPr(repo: string) {
  return useRepoMutation(
    repo,
    (number: number) => api.forgePrUnrequestChanges(repo, number),
    { identity: prWriteKey("unrequest-changes", repo) },
  );
}

/** Delete the viewer's unfinished (PENDING) review, dropping it from the cached PR
 *  details optimistically so the notice strip goes at once. The review-threads cache
 *  is patched in the same breath: the feed hides that review's drafts by matching them
 *  against the PENDING review, so dropping only the review would flash the drafts in as
 *  ordinary comments until the settle refetch lands. Rollback is field-scoped on the
 *  details key (only `reviews`, so a concurrent assignee-set survives); the threads key
 *  holds nothing else, so it restores whole. GitHub-only — no other provider models a
 *  pending review. */
export function useDiscardPendingReview(repo: string, lens: RemoteLens) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: prWriteKey("discard-review", repo),
    mutationFn: (args: { number: number; reviewId: string }) =>
      api.ghPrDiscardPendingReview(repo, args.reviewId),
    onMutate: async (args) => {
      // An "" id would hand dropDraftsByReviewIds a set member its contract bans;
      // skipping the patch keeps the caches whole while the backend rejects the call.
      if (!args.reviewId) return;
      const key = ["repo", repo, "pr", lens, args.number] as const;
      const threadsKey = prReviewThreadsKey(repo, args.number, lens);
      await Promise.all([
        queryClient.cancelQueries({ queryKey: key }),
        queryClient.cancelQueries({ queryKey: threadsKey }),
      ]);
      const prev = queryClient.getQueryData<PrDetails>(key);
      const prevThreads =
        queryClient.getQueryData<ReviewThreadsOut>(threadsKey);
      queryClient.setQueryData<PrDetails>(key, (d) =>
        d
          ? { ...d, reviews: d.reviews.filter((r) => r.id !== args.reviewId) }
          : d,
      );
      queryClient.setQueryData<ReviewThreadsOut>(threadsKey, (out) =>
        out
          ? {
              ...out,
              threads: dropDraftsByReviewIds(
                out.threads,
                new Set([args.reviewId]),
              ),
            }
          : out,
      );
      return { key, threadsKey, prevReviews: prev?.reviews, prevThreads };
    },
    onError: (_e, _args, ctx) => {
      if (ctx === undefined) return;
      // Locals, not `ctx.x`: a property read doesn't stay narrowed inside the
      // updater closure below.
      const { key, threadsKey, prevReviews, prevThreads } = ctx;
      if (prevReviews !== undefined) {
        queryClient.setQueryData<PrDetails>(key, (cur) =>
          cur ? { ...cur, reviews: prevReviews } : cur,
        );
      }
      if (prevThreads !== undefined) {
        queryClient.setQueryData(threadsKey, prevThreads);
      }
    },
    // Prefix-matches the threads key too, so one invalidate reconciles both.
    onSettled: (_d, _e, args) =>
      queryClient.invalidateQueries({
        queryKey: ["repo", repo, "pr", lens, args.number],
      }),
  });
}

/** Toggle a PR/MR's draft state both ways on all three providers. `args.lens` threads
 *  the fork identity through to the GitHub arm and, with `number`, names the PR the
 *  write targets — the view scopes its busy hold on that pair. Optimistically patches
 *  `isDraft` with field-scoped rollback so the badge flips instantly; the repo-wide
 *  invalidate on settle reconciles server truth and refreshes the merge gate. */
export function useSetPrDraft(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: prWriteKey("set-draft", repo),
    mutationFn: (args: { number: number; lens: RemoteLens; draft: boolean }) =>
      api.forgePrSetDraft(repo, args.number, args.draft, args.lens),
    onMutate: async (args) => {
      const key = ["repo", repo, "pr", args.lens, args.number] as const;
      await queryClient.cancelQueries({ queryKey: key });
      const prev = queryClient.getQueryData<PrDetails>(key);
      queryClient.setQueryData<PrDetails>(key, (d) =>
        d ? { ...d, isDraft: args.draft } : d,
      );
      // Field-scoped rollback: capture only the isDraft we flipped, not the whole
      // PrDetails, so a failed draft-set doesn't revert a concurrent
      // assignee/reviewer-set sharing this PR key.
      return { key, prevIsDraft: prev?.isDraft };
    },
    onError: (_e, _args, ctx) => {
      const prevIsDraft = ctx?.prevIsDraft;
      const key = ctx?.key;
      if (prevIsDraft === undefined || key === undefined) return;
      queryClient.setQueryData<PrDetails>(key, (cur) =>
        cur ? { ...cur, isDraft: prevIsDraft } : cur,
      );
    },
    onSettled: () => invalidateRepoAfterWrite(queryClient, repo),
  });
}

/** The reviewer picker's candidates (Bitbucket: workspace members minus the user the
 *  server would reject). For an existing PR pass its number (excludes the PR author);
 *  at create time pass `null` (no PR yet — excludes the viewer), keyed on "create".
 *  Fetched only while the picker is enabled — the popover is the sole consumer. */
export function useReviewerCandidates(
  repo: string,
  number: number | null,
  enabled: boolean,
  lens: RemoteLens,
) {
  return useQuery({
    queryKey: [
      "repo",
      repo,
      "pr",
      lens,
      number ?? "create",
      "reviewer-candidates",
    ] as const,
    queryFn: () => api.forgePrReviewerCandidates(repo, number, lens),
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** Replace an MR's reviewer list (all three providers, `implemented.mrReviewers`) with
 *  an optimistic PR-details patch + field-scoped rollback. The list is the picker's
 *  HUMAN set; bot/team requests never travel through it (preserved provider-side). */
export function useSetPrReviewers(repo: string, lens: RemoteLens) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { number: number; reviewers: ForgeUserRef[] }) =>
      api.forgePrSetReviewers(
        repo,
        args.number,
        args.reviewers.map((r) => r.id),
        lens,
      ),
    onMutate: async (args) => {
      const key = ["repo", repo, "pr", lens, args.number] as const;
      await queryClient.cancelQueries({ queryKey: key });
      const prev = queryClient.getQueryData<PrDetails>(key);
      queryClient.setQueryData<PrDetails>(key, (d) =>
        d ? { ...d, reviewers: args.reviewers } : d,
      );
      // Field-scoped rollback: capture only the reviewers we replaced, not the
      // whole PrDetails, so a failed reviewer-set doesn't revert a concurrent
      // assignee-set sharing this PR key.
      return { key, prevReviewers: prev?.reviewers };
    },
    onError: (_e, _args, ctx) => {
      const prevReviewers = ctx?.prevReviewers;
      const key = ctx?.key;
      if (prevReviewers === undefined || key === undefined) return;
      queryClient.setQueryData<PrDetails>(key, (cur) =>
        cur ? { ...cur, reviewers: prevReviewers } : cur,
      );
    },
    // The list pair rides along because a mine-axis filter (assigned/review
    // requested/teams) is evaluated SERVER-side and `updatedAt` feeds the review
    // buckets, so a detail-only reconcile leaves both surfaces describing a PR the
    // next fetch would sort or drop differently. Same reasoning at every mutation
    // below that touches those fields.
    onSettled: (_d, _e, args) =>
      Promise.all(
        [
          ["repo", repo, "pr", lens, args.number],
          [...repoKeys.prList(repo), lens],
          [...repoKeys.prReviewState(repo), lens],
        ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      ),
  });
}

/** Set a PR/MR's assignees (GitHub + GitLab, gated on `implemented.mrAssignees`) with an
 *  optimistic PR-details patch + field-scoped rollback — the CLI spawns a process per
 *  call, so waiting on the round trip is visible. */
export function useSetPrAssignees(repo: string, lens: RemoteLens) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { number: number; assignees: ForgeUserRef[] }) =>
      api.forgeMrSetAssignees(
        repo,
        args.number,
        args.assignees.map((a) => a.id),
        lens,
      ),
    onMutate: async (args) => {
      const key = ["repo", repo, "pr", lens, args.number] as const;
      await queryClient.cancelQueries({ queryKey: key });
      const prev = queryClient.getQueryData<PrDetails>(key);
      queryClient.setQueryData<PrDetails>(key, (d) =>
        d ? { ...d, assignees: args.assignees } : d,
      );
      // Field-scoped rollback: capture only the assignees we replaced, not the
      // whole PrDetails, so a failed assignee-set doesn't revert a concurrent
      // reviewer-set sharing this PR key.
      return { key, prevAssignees: prev?.assignees };
    },
    onError: (_e, _args, ctx) => {
      const prevAssignees = ctx?.prevAssignees;
      const key = ctx?.key;
      if (prevAssignees === undefined || key === undefined) return;
      queryClient.setQueryData<PrDetails>(key, (cur) =>
        cur ? { ...cur, assignees: prevAssignees } : cur,
      );
    },
    // Assignees are a filter axis; see useSetPrReviewers's settle note. This
    // settle is SCOPED (three keys, not the repo subtree), so the board needs
    // naming explicitly — assignee avatars ride every card.
    onSettled: (_d, _e, args) => {
      invalidateProjectBoards(queryClient, repo);
      return Promise.all(
        [
          ["repo", repo, "pr", lens, args.number],
          [...repoKeys.prList(repo), lens],
          [...repoKeys.prReviewState(repo), lens],
        ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
    },
  });
}

/** The lens's PR rows a merge, close or reopen re-reads once more after a delay:
 *  the forge's open-list membership can lag the state change the row itself
 *  already reports. The review-state map rides with the list (its co-invalidation
 *  contract), and `prs` is the head-branch PR lookups, which carry each row's
 *  state too; the CI and mergeability maps re-key on the new rows. */
const prStateRecheckKeys = (repo: string, lens: RemoteLens) => [
  [...repoKeys.prList(repo), lens],
  [...repoKeys.prReviewState(repo), lens],
  ["repo", repo, "prs", lens],
];

/** Re-files PR `number`'s row under `state` in every cached list page of the
 *  repo's `lens` (a fork numbers PRs independently). Untouched pages return
 *  undefined so setQueriesData bails: no write, no notify. Twin of the issue
 *  side's `patchIssueListState` (issues.ts). */
function patchPrListState(
  queryClient: QueryClient,
  repo: string,
  lens: RemoteLens,
  number: number,
  state: string,
) {
  queryClient.setQueriesData<PrInfo[]>(
    {
      queryKey: repoKeys.prList(repo),
      predicate: (q) => q.queryKey[3] === lens,
    },
    (page) => {
      const next = patchRowState(page, number, state);
      return next === page ? undefined : next;
    },
  );
  // `usePrListPage` caches `PrListPage` structs under the same prefix, which the
  // write above passes over whole; this one re-files their rows, same bail.
  queryClient.setQueriesData<PrListPage>(
    {
      queryKey: repoKeys.prList(repo),
      predicate: (q) => q.queryKey[3] === lens && q.queryKey[7] === "page",
    },
    (page) => {
      if (!page) return undefined;
      const rows = patchRowState(page.rows, number, state);
      return !rows || rows === page.rows ? undefined : { ...page, rows };
    },
  );
}

/** The merge dialog's default commit messages for one strategy. Under the PR
 *  subtree so every PR settle refreshes it; no staleTime (each open re-reads, the
 *  head may have moved) and no placeholder (another PR's default must never show). */
export function mergeMessageDefaultsOptions(
  repo: string,
  number: number,
  strategy: api.MergeStrategy,
  lens: RemoteLens,
) {
  return queryOptions({
    queryKey: [
      "repo",
      repo,
      "pr",
      lens,
      number,
      "merge-message-defaults",
      strategy,
    ] as const,
    queryFn: () =>
      api.forgePrMergeMessageDefaults(repo, number, strategy, lens),
    retry: false,
  });
}

/** Runs only while the merge dialog is open (`enabled`). */
export function useMergeMessageDefaults(
  repo: string,
  number: number,
  strategy: api.MergeStrategy,
  lens: RemoteLens,
  enabled: boolean,
) {
  return useQuery({
    ...mergeMessageDefaultsOptions(repo, number, strategy, lens),
    enabled,
  });
}

/** The open stack layers below the PR a merge targets, from its cached details:
 *  the set the merge dialog disclosed. Empty for an unstacked merge, a missing
 *  entry, or an entry naming another stack. Runs before the merge is sent. */
function stackLayersMergedWith(
  queryClient: QueryClient,
  repo: string,
  args: { number: number; lens: RemoteLens; stack: number | null },
): number[] {
  if (args.stack === null) return [];
  const details = queryClient.getQueryData<PrDetails>(
    prDetailsOptions(repo, args.number, args.lens).queryKey,
  );
  if (details?.stack?.id !== String(args.stack)) return [];
  return cascadedStackNumbers(details.stackMembers, details.stack?.position);
}

/** The checkout's remote epoch each merge was started under, keyed on the
 *  outcome object its onSuccess receives, so the resolved value keeps the
 *  forge outcome's own shape. */
const mergeRemoteEpochs = new WeakMap<object, number>();

/** Merge a PR on the forge. The variables name the PR they target (`number` +
 *  `lens`), so the view can scope its busy hold to that PR. `stack` names the
 *  native stack the merge cascades through: every member's view holds while it
 *  lands, and a landed (not queued) merge re-files the open layers below it as
 *  merged (`stackLayersMergedWith`), only when the forge reports the stack path
 *  (`stacked`). The forge call ignores it. */
export function useMergePr(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    async (args: {
      number: number;
      lens: RemoteLens;
      stack: number | null;
      strategy: api.MergeStrategy;
      deleteBranch: boolean;
      /** The head the merge is bound to. GitLab checks it whenever one is sent;
       *  GitHub only beside a custom message (a full commit id); Bitbucket ignores it. */
      sha?: string;
      /** Absent = the forge writes its own default for that commit. */
      squashMessage?: MergeMessage;
      mergeMessage?: MergeMessage;
    }) => {
      // The stack layers this merge takes with it, read before it is sent: a
      // details refetch mid-merge can already report them merged, which the
      // open-only filter would then drop. The cache is untrusted, so no read throws.
      const cascaded = stackLayersMergedWith(queryClient, repo, args);
      // The remote the backend resolves for the merge is the one at this read.
      const remoteEpoch = remoteEpochOf(queryClient, repo);
      const outcome = await api.forgePrMerge(
        repo,
        args.number,
        args.strategy,
        args.deleteBranch,
        args.sha,
        args.lens,
        args.squashMessage,
        args.mergeMessage,
      );
      // The remote advanced but the local repo is now stale (ahead/behind, history,
      // tracking refs). Kick off a background pruning fetch so they catch up —
      // NOT awaited, so the merge toast fires the moment the call resolves, and
      // silent: the forge already accepted the merge (landed or queued), so a fetch
      // failure toast would misreport it (header Fetch stays the manual fallback).
      // The mutation's own invalidation refreshes the forge-side PR state.
      void api
        .gitFetch(repo)
        .then(() => invalidateRepoAfterWrite(queryClient, repo))
        .catch(() => undefined);
      const result = { ...outcome, cascaded: outcome.stacked ? cascaded : [] };
      mergeRemoteEpochs.set(result, remoteEpoch);
      return result;
    },
    {
      identity: prWriteKey("merge", repo),
      // A landed merge pushes the base branch, whose runs can start after the
      // settle-time read. A fast-forward merge puts the PR's head sha on the
      // base, and Bitbucket's checks read that sha's statuses, so the PR's checks
      // are re-read too. This hook can't tell the provider, so for any other
      // merge that is a precaution of up to two reads. The run lists read
      // origin, so an upstream-lens merge arms no run recheck. A queued outcome
      // is not confirmed landed (a queue holds it, or GitHub hadn't reported it
      // merged yet), so nothing is patched as merged and no run recheck is
      // armed, but every outcome owes the one delayed re-read, the queued one
      // with the PR's own details, so a late-reported merge corrects itself. The
      // re-read also owes the lens's issue lists and issue details: the forge
      // closes the issues a merge resolves after it answers. A landed merge that
      // settles after an in-app remote write of the checkout started, or while
      // one runs, still arms that delayed re-read, but marks no details landed,
      // re-files no list row and arms no run recheck: those keys may name
      // another remote now, and the whole-repo settle re-reads them.
      onSuccess: (data, args) => {
        recheckListsLater(queryClient, repo, [
          ...prStateRecheckKeys(repo, args.lens),
          [...repoKeys.issueList(repo), args.lens],
          ["repo", repo, "issue", args.lens],
          // A landed merge's details are left out: markMergeLanded holds them, or
          // after an in-app remote write the whole-repo settle re-reads them.
          ...(data.queued
            ? [prDetailsOptions(repo, args.number, args.lens).queryKey]
            : []),
        ]);
        if (!data.queued) {
          const remoteEpoch = mergeRemoteEpochs.get(data);
          if (
            remoteEpoch === undefined ||
            !remoteUnchangedSince(queryClient, repo, remoteEpoch)
          )
            return;
          // The details twin of the re-file below, for the merged request only:
          // the cascaded layers come from cached stack membership, so they keep
          // just the row re-file and its delayed re-read.
          markMergeLanded(queryClient, repo, args.lens, args.number);
          patchPrListState(queryClient, repo, args.lens, args.number, "MERGED");
          for (const n of data.cascaded)
            patchPrListState(queryClient, repo, args.lens, n, "MERGED");
        }
        if (args.lens === "origin" && !data.queued)
          recheckRunsAfterPush(
            queryClient,
            repo,
            prChecksRecheck(repo, args.lens, args.number),
          );
      },
    },
  );
}

/** What an update-branch makes stale on the PR side: the PR subtree (details and its
 *  commits/files/checks rollup, mergeability, diff, review threads), the rows that
 *  carry PR state, the list's CI badges and merge-status chips (their own `pr-ci` and
 *  mergeability maps: siblings of `pr` that neither the PR-subtree nor the PR-list
 *  prefix reaches, so each is listed by name), and the review-state map those rows
 *  group by (the new commit moves this PR's `updatedAt`).
 *  Exported because the set has to run TWICE: once when the forge accepts the job,
 *  and again once the poll sees the head actually move, since the first pass reads a
 *  head that has not shifted yet. */
export const prUpdateBranchKeys = (
  repo: string,
  number: number,
  lens: RemoteLens,
) =>
  [
    ["repo", repo, "pr", lens, number],
    [...repoKeys.prList(repo), lens],
    [...repoKeys.prCi(repo), lens],
    [...repoKeys.prMergeability(repo), lens],
    [...repoKeys.prReviewState(repo), lens],
    ["repo", repo, "prs", lens],
  ] as const;

/** The PR reads a write's new runs change when they run on a PR's head, handed to
 *  `recheckRunsAfterPush` so they are re-read with the run lists: the PR's details
 *  (its checks rollup rides them, and nothing polls them) matched exactly, so the
 *  diff and threads under it are not re-read, and the list's CI-badge map, whose
 *  row digest doesn't move with a run. No `number` re-reads every PR's details in
 *  the lens, for an arm that can't name its PR; only those on screen refetch. */
export const prChecksRecheck = (
  repo: string,
  lens: RemoteLens,
  number?: number,
): RecheckFilter[] => [
  number === undefined
    ? { queryKey: ["repo", repo, "pr", lens], numberedChild: true }
    : { queryKey: ["repo", repo, "pr", lens, number], exact: true },
  { queryKey: [...repoKeys.prCi(repo), lens] },
];

/** Merge (or rebase) the base branch into a PR's head — GitHub's "Update branch".
 *  GitHub QUEUES the work and answers 202, so resolving means accepted, not done —
 *  `usePrBaseDivergence.awaitUpdate` is what waits for the head to move, and the caller
 *  re-runs `prUpdateBranchKeys` once it has. Only the remote moved, so this pass is
 *  narrow: those keys plus the divergence key by name (it is a sibling of the PR
 *  subtree, not a child). Keyed off the args like the label mutation, which
 *  `useRepoMutation`'s static option can't do. The variables name the PR, so the
 *  view holds each PR's update on its own. The update is a server-side push to the
 *  head, so acceptance arms the run recheck; the caller arms it again on the head
 *  move, for a job that lands later than the recheck. */
export function usePrUpdateBranch(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: prWriteKey("update-branch", repo),
    mutationFn: (args: { number: number; rebase: boolean; lens: RemoteLens }) =>
      api.ghPrUpdateBranch(repo, args.number, args.rebase, args.lens),
    onSuccess: (_d, args) =>
      recheckRunsAfterPush(
        queryClient,
        repo,
        prChecksRecheck(repo, args.lens, args.number),
      ),
    onSettled: (_d, _e, args) => {
      const keys: QueryKey[] = [
        ...prUpdateBranchKeys(repo, args.number, args.lens),
        prBaseDivergenceKey(repo, args.number, args.lens),
      ];
      return void Promise.all(
        keys.map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
    },
  });
}

/** Approve a workflow run GitHub is holding for maintainer approval (a first-time
 *  contributor's fork PR). Invalidates the Actions subtree like re-run/cancel, plus
 *  the PR subtree — the PR checks list renders these runs off PR details. GitHub can
 *  flip the approved run's status after the settle-time read, so success arms the
 *  run recheck. The variables name no PR, and the run view's approval sends no
 *  lens, so it hands both lenses' PR checks reads. */
export function useApproveWorkflowRun(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: runWriteKey("approve-run", repo),
    mutationFn: (args: ApproveRunVars) =>
      api.forgeCiRunApprove(repo, args.runId, args.lens),
    onSuccess: () =>
      recheckRunsAfterPush(queryClient, repo, [
        ...prChecksRecheck(repo, "origin"),
        ...prChecksRecheck(repo, "upstream"),
      ]),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["repo", repo, "actions"] });
      queryClient.invalidateQueries({ queryKey: ["repo", repo, "pr"] });
      // `pr-ci` is a SIBLING key, not a child of `pr` — prefix matching compares
      // segments whole, so the line above never reaches the PR list's CI badges.
      queryClient.invalidateQueries({ queryKey: repoKeys.prCi(repo) });
    },
  });
}

/** GitLab's `Ci::HasStatus::ACTIVE_STATUSES` plus `created`: pipelines still moving
 *  on their own, gating the auto-merge offer and the fast merge-state poll. Out:
 *  `canceling` (ending) and GitLab's blocked `manual` / `scheduled` (a person or timer). */
export const PIPELINE_IN_FLIGHT = [
  "created",
  "waiting_for_resource",
  "preparing",
  "waiting_for_callback",
  "pending",
  "running",
] as const;

/** A GitLab MR's merge/auto-merge state — the auto-merge dropdown + "auto-merge
 *  enabled" footer. Pass `null` when auto-merge isn't shown so the read doesn't fire.
 *  Polls because the merge fires SERVER-side once the pipeline passes and neither the
 *  pipeline completing nor the auto-merge emits a client event: fast while armed or a
 *  pipeline is in flight, slow otherwise. GitLab-only, so the key sits under the
 *  "origin" lens segment. */
export function useGlMrMergeState(repo: string, number: number | null) {
  return useQuery({
    ...glMrMergeStateOptions(repo, number ?? 0),
    enabled: number !== null,
    refetchInterval: (query) => {
      const d = query.state.data;
      if (!d) return false;
      return d.autoMergeEnabled ||
        (PIPELINE_IN_FLIGHT as readonly string[]).includes(d.pipelineStatus)
        ? 8_000
        : 30_000;
    },
    refetchIntervalInBackground: false,
  });
}

/** The slim read's answer plus the checkout's remote epoch when its read started;
 *  absent on an entry no read wrote, which describes no known remote. */
export type GlMrMergeStateRead = GitLabMrMergeState & {
  readonly remoteEpoch?: number;
};

/** Shared by {@link useGlMrMergeState} and the PR view's switch prefetch, which
 *  reads it once: the poll stays the hook's. The epoch is read before the await,
 *  since an observer mounted later can join this read already in flight. */
export const glMrMergeStateOptions = (repo: string, number: number) =>
  queryOptions({
    queryKey: ["repo", repo, "pr", "origin", number, "gl-merge-state"] as const,
    queryFn: async (context): Promise<GlMrMergeStateRead> => {
      const remoteEpoch = remoteEpochOf(context.client, repo);
      return { ...(await api.forgeGlMrMergeState(repo, number)), remoteEpoch };
    },
    staleTime: 5_000,
    retry: false,
  });

/** The list align's mid-merge probe: the same read under its own entry per arm,
 *  so no read requested before the arm (the view's poll, a prefetch) answers it.
 *  `gcTime: 0` drops a retired arm's entry once it is idle and unobserved. */
export const glMrMergeStateAlignOptions = (
  repo: string,
  number: number,
  arm: number,
) =>
  queryOptions({
    queryKey: [
      ...glMrMergeStateOptions(repo, number).queryKey,
      "align",
      arm,
    ] as const,
    queryFn: () => api.forgeGlMrMergeState(repo, number),
    retry: false,
    gcTime: 0,
  });

/** The MERGING watch's cadence and per-episode budget: the align's lock ladder
 *  cadence, with twice its reads since the view stays on screen longer. */
export const WATCH_POLL_MS = 2_000;
export const WATCH_POLLS = 10;

/** While a GitLab MR's shown details read MERGING (pass `null` otherwise), polls the
 *  view's own slim merge-state key until the lock ends. Only answers completed after
 *  the episode started count, failures included. Every unlocked answer invalidates
 *  the details, again per answer while they still read MERGING, joining a details
 *  read already in flight; an unlocked MERGED also marks the merge landed (the
 *  `/changes` details read can lag it), unless the checkout's remote epoch moved
 *  since that answer's read started or an in-app remote write still runs. Never
 *  on a timer of its own, and by exact key only: the align's arm keys share the
 *  prefix. */
export function useGlMergingWatch(repo: string, number: number | null): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (number === null) return;
    const options = glMrMergeStateOptions(repo, number);
    const detailsKey = prDetailsOptions(repo, number, "origin").queryKey;
    const before = queryClient.getQueryCache().find({
      queryKey: options.queryKey,
      exact: true,
    })?.state;
    let seenData = before?.dataUpdateCount ?? 0;
    let seenErrors = before?.errorUpdateCount ?? 0;
    let reads = 0;
    const observer = new QueryObserver(queryClient, {
      ...options,
      refetchInterval: WATCH_POLL_MS,
      refetchIntervalInBackground: false,
    });
    const unsubscribe = observer.subscribe(() => {
      const state = observer.getCurrentQuery().state;
      // A reset (`resetQueries`) restarts the counts at zero, so every answer
      // after it is new to the episode.
      if (state.dataUpdateCount < seenData) seenData = 0;
      if (state.errorUpdateCount < seenErrors) seenErrors = 0;
      const newData = state.dataUpdateCount - seenData;
      const newErrors = state.errorUpdateCount - seenErrors;
      if (newData <= 0 && newErrors <= 0) return;
      seenData = state.dataUpdateCount;
      seenErrors = state.errorUpdateCount;
      reads += Math.max(newData, 0) + Math.max(newErrors, 0);
      const answered =
        newData > 0 &&
        (newErrors <= 0 || state.dataUpdatedAt >= state.errorUpdatedAt);
      const answer = answered ? state.data : undefined;
      if (answer && answer.locked !== true) {
        // An answer whose read started before an in-app remote write began, or
        // that arrives while one runs, may describe the old remote's request,
        // so it marks nothing.
        const sameRemote =
          answer.remoteEpoch !== undefined &&
          remoteUnchangedSince(queryClient, repo, answer.remoteEpoch);
        if (answer.state === "MERGED" && sameRemote)
          markMergeLanded(queryClient, repo, "origin", number);
        // Never cancels a slower details read in flight, which would keep the
        // view MERGING until the budget runs out.
        void queryClient.invalidateQueries(
          { queryKey: detailsKey, exact: true },
          { cancelRefetch: false },
        );
      }
      if (reads >= WATCH_POLLS) unsubscribe();
    });
    return unsubscribe;
  }, [queryClient, repo, number]);
}

/** Arm auto-merge (merge-when-pipeline-succeeds) on a GitLab MR. Default repo-wide
 *  invalidation is deliberate: an arm can race into an immediate merge when the
 *  pipeline just passed, so the whole MR view must refresh, and that merge's
 *  pipeline can start after the settle-time read, so the arm also schedules the
 *  run recheck. `lens` rides the variables only to name the target PR (GitLab has
 *  no upstream lens). */
export function useGlArmAutoMerge(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    (args: {
      number: number;
      lens: RemoteLens;
      strategy: api.MergeStrategy;
      deleteBranch: boolean;
      /** Stale-view guard (the MR head sha) — GitLab 409s if the head moved. */
      sha?: string;
      squashMessage?: MergeMessage;
      mergeMessage?: MergeMessage;
    }) =>
      api.forgeGlMrAutoMerge(
        repo,
        args.number,
        args.strategy,
        args.deleteBranch,
        args.sha,
        args.squashMessage,
        args.mergeMessage,
      ),
    {
      identity: prWriteKey("gl-arm-auto-merge", repo),
      onSuccess: () => recheckRunsAfterPush(queryClient, repo),
    },
  );
}

/** Same identity-only `lens` as {@link useGlArmAutoMerge}. */
export function useGlCancelAutoMerge(repo: string) {
  return useRepoMutation(
    repo,
    (args: { number: number; lens: RemoteLens }) =>
      api.forgeGlMrCancelAutoMerge(repo, args.number),
    { identity: prWriteKey("gl-cancel-auto-merge", repo) },
  );
}

/** Remove a GitLab project's fork relationship (detach from the fork network) —
 *  GitLab-only. Deliberately does NO cache patching or invalidation: `isFork` is
 *  forge truth that only flips via a re-probe, so the Danger-zone call site owns
 *  the post-success `probeAndPersistVisibility` + settings invalidation. */
export function useGlRemoveForkRelationship(repo: string) {
  return useMutation({
    mutationFn: () => api.forgeGlRemoveForkRelationship(repo),
  });
}

/** Close/reopen carry their target (`number` + `lens`) in the variables, like
 *  {@link useMergePr}, so a view's busy hold can be scoped to that PR. Both arm
 *  the lens's delayed list re-read and re-file the PR's cached list rows, as a
 *  landed merge does. */
export function useClosePr(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    (args: { number: number; lens: RemoteLens }) =>
      api.forgePrClose(repo, args.number, args.lens),
    {
      identity: prWriteKey("close", repo),
      onSuccess: (_d, args) => {
        recheckListsLater(
          queryClient,
          repo,
          prStateRecheckKeys(repo, args.lens),
        );
        patchPrListState(queryClient, repo, args.lens, args.number, "CLOSED");
      },
    },
  );
}

/** Reopening fires the forge's PR-reopened event (one of GitHub's default
 *  `pull_request` activity types), whose runs on the PR's head can start after the
 *  settle-time read, so it arms the recheck with that PR's checks reads. */
export function useReopenPr(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    (args: { number: number; lens: RemoteLens }) =>
      api.forgePrReopen(repo, args.number, args.lens),
    {
      identity: prWriteKey("reopen", repo),
      onSuccess: (_d, args) => {
        recheckListsLater(
          queryClient,
          repo,
          prStateRecheckKeys(repo, args.lens),
        );
        patchPrListState(queryClient, repo, args.lens, args.number, "OPEN");
        recheckRunsAfterPush(
          queryClient,
          repo,
          prChecksRecheck(repo, args.lens, args.number),
        );
      },
    },
  );
}

/**
 * Optimistic edit/delete of a flat conversation comment on a PR/issue detail cache, with
 * exact-key rollback (a glab round trip is ~2-4s). Only the flat `comments` array is
 * touched; inline review threads live in a separate query and aren't editable here.
 * `kind` selects the detail subtree ("pr" | "issue").
 */
function useOptimisticCommentMutation<
  TArgs extends { number: number; commentId: string },
  TData,
>(
  repo: string,
  kind: "pr" | "issue",
  lens: RemoteLens,
  mutationFn: (args: TArgs) => Promise<TData>,
  patchComment: (comment: PrThreadOut, args: TArgs) => PrThreadOut | null,
  mutationKey?: QueryKey,
) {
  return useOptimisticCacheMutation<TArgs, TData, PrDetails | IssueDetails>(
    mutationFn,
    (args) => ["repo", repo, kind, lens, args.number] as const,
    (d, args) =>
      d
        ? {
            ...d,
            comments: d.comments.flatMap((c) => {
              if (c.id !== args.commentId) return [c];
              const patched = patchComment(c, args);
              return patched ? [patched] : [];
            }),
          }
        : d,
    (queryClient) => void invalidateRepoAfterWrite(queryClient, repo),
    mutationKey,
  );
}

export function useEditPrComment(repo: string, lens: RemoteLens) {
  return useOptimisticCommentMutation(
    repo,
    "pr",
    lens,
    (args: { number: number; commentId: string; body: string }) =>
      api.forgePrEditComment(repo, args.number, args.commentId, args.body),
    (comment, args) => ({ ...comment, body: args.body }),
  );
}

export function useDeletePrComment(repo: string, lens: RemoteLens) {
  return useOptimisticCommentMutation(
    repo,
    "pr",
    lens,
    (args: { number: number; commentId: string }) =>
      api.forgePrDeleteComment(repo, args.number, args.commentId),
    () => null,
    prWriteKey("delete-comment", repo),
  );
}

export function useEditIssueComment(repo: string, lens: RemoteLens) {
  return useOptimisticCommentMutation(
    repo,
    "issue",
    lens,
    (args: { number: number; commentId: string; body: string }) =>
      api.forgeIssueEditComment(repo, args.number, args.commentId, args.body),
    (comment, args) => ({ ...comment, body: args.body }),
  );
}

export function useDeleteIssueComment(repo: string, lens: RemoteLens) {
  return useOptimisticCommentMutation(
    repo,
    "issue",
    lens,
    (args: IssueWriteVars["delete-comment"]) =>
      api.forgeIssueDeleteComment(repo, args.number, args.commentId),
    () => null,
    issueWriteKey("delete-comment", repo),
  );
}

/**
 * Optimistic edit/delete one level down (thread → comments) in the review-threads cache,
 * with exact-key rollback; a delete that empties a thread drops the thread. `commentId`
 * is unique across threads (provider comment ids), so no threadId is needed.
 */
function useOptimisticReviewCommentMutation<
  TArgs extends { number: number; commentId: string },
  TData,
>(
  repo: string,
  lens: RemoteLens,
  mutationFn: (args: TArgs) => Promise<TData>,
  patchComment: (comment: PrThreadOut, args: TArgs) => PrThreadOut | null,
  mutationKey?: QueryKey,
) {
  return useOptimisticCacheMutation<TArgs, TData, ReviewThreadsOut>(
    mutationFn,
    (args) => prReviewThreadsKey(repo, args.number, lens),
    (out, args) =>
      out && {
        ...out,
        threads: out.threads.flatMap((t) => {
          if (!t.comments.some((c) => c.id === args.commentId)) return [t];
          const comments = t.comments.flatMap((c) => {
            if (c.id !== args.commentId) return [c];
            const patched = patchComment(c, args);
            return patched ? [patched] : [];
          });
          // A delete that empties the thread drops the whole card (server does too).
          return comments.length === 0 ? [] : [{ ...t, comments }];
        }),
      },
    (queryClient) => void invalidateRepoAfterWrite(queryClient, repo),
    mutationKey,
  );
}

export function useEditReviewComment(repo: string, lens: RemoteLens) {
  return useOptimisticReviewCommentMutation(
    repo,
    lens,
    (args: { number: number; commentId: string; body: string }) =>
      api.forgePrEditReviewComment(
        repo,
        args.number,
        args.commentId,
        args.body,
      ),
    (comment, args) => ({ ...comment, body: args.body }),
  );
}

export function useDeleteReviewComment(repo: string, lens: RemoteLens) {
  return useOptimisticReviewCommentMutation(
    repo,
    lens,
    (args: { number: number; commentId: string }) =>
      api.forgePrDeleteReviewComment(repo, args.number, args.commentId),
    () => null,
    prWriteKey("delete-review-comment", repo),
  );
}

export function useMinimizeComment(repo: string) {
  return useRepoMutation(
    repo,
    (args: { commentId: string; classifier: api.MinimizeReason }) =>
      api.ghPrMinimizeComment(repo, args.commentId, args.classifier),
  );
}

export function useUnminimizeComment(repo: string) {
  return useRepoMutation(repo, (commentId: string) =>
    api.ghPrUnminimizeComment(repo, commentId),
  );
}

/** Check out a PR's head locally. A working-tree write, so the view holds every PR's
 *  checkout while any one runs; the variables still name the PR (`number` + `lens`)
 *  it is for, so only that PR's view claims it as its own. Resolves to the local
 *  branch it landed on. */
export function useCheckoutPr(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    async (args: { number: number; lens: RemoteLens }) => {
      await clearMissingWorktrees(queryClient, repo);
      const landed = await api.nativePrCheckout(repo, args.number, args.lens);
      // Part of the write: until the status names the new branch, the plan for the old
      // one still agrees with it and would offer this checkout again. A failed read
      // doesn't reject here.
      await queryClient.invalidateQueries({ queryKey: repoKeys.status(repo) });
      return landed;
    },
    { identity: prWriteKey("checkout", repo) },
  );
}

/** Check out a PR's head into its own worktree, or re-sync the PR's existing one.
 *  Shares the plain checkout's pending kind, so a view holds both flavors while
 *  either runs; the variables name the PR (`number` + `lens`) as that one's do.
 *  A run that retries passes the `route` its first attempt took, so a forced
 *  retry reaches the engine that measured `expectedHead`. */
export function useCheckoutPrWorktree(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    (args: {
      number: number;
      lens: RemoteLens;
      provider: ForgeProvider | null | undefined;
      route?: CheckoutRoute;
      path: string;
      force: boolean;
      expectedHead?: string;
    }) => {
      const route =
        args.route ?? resolveCheckoutRoute(queryClient, args.provider);
      return route === "gh"
        ? api.ghPrCheckoutWorktree(
            repo,
            args.number,
            args.lens,
            args.path,
            args.force,
            args.expectedHead,
          )
        : api.nativePrCheckoutWorktree(
            repo,
            args.number,
            args.lens,
            args.path,
            args.force,
            args.expectedHead,
          );
    },
    { identity: prWriteKey("checkout", repo) },
  );
}

/** The pull request a checkout plan is asked for. */
export interface PrPlanTarget extends PrPlanHead {
  number: number;
  lens: RemoteLens;
}

/** How often a plan that names another branch than the status is asked for again. */
const MAX_PLAN_REASKS = 5;

const prCheckoutPlanKey = (repo: string) =>
  [...repoKeys.status(repo), "pr-checkout-plan"] as const;

/** Where Checkout of a PR would land. The key MUST stay a child of the status key: a
 *  commit, a checkout or a push refreshes that key as a prefix, and each can change
 *  this answer. `branch` is in the key only, so that a switch asks again. */
export function prCheckoutPlanOptions(
  repo: string,
  pr: PrPlanTarget,
  branch: Pick<BranchHead, "name" | "upstream"> | undefined,
) {
  const { number, lens, ...head } = pr;
  return {
    queryKey: [
      ...prCheckoutPlanKey(repo),
      number,
      lens,
      head.headRefName,
      head.crossRepository,
      head.headRepositoryOwner,
      head.headRepository,
      head.originRepository,
      branch?.name ?? null,
      branch?.upstream ?? null,
    ] as const,
    queryFn: () => api.gitPrCheckoutPlan(repo, number, lens, head),
    networkMode: "always" as const,
    staleTime: REPO_SHELL_WARM_STALE_MS,
  };
}

interface CountedPlan {
  plan: PrCheckoutPlan;
  /** How many answers in a row, this one included, named another branch. */
  apart: number;
}

/** The plan for `pr` on the branch the status names; null asks nothing yet. The last
 *  answer stays through a refetch and an upstream change, and `checkoutPlanRead` drops
 *  one that names another branch. That one is asked for again up to
 *  {@link MAX_PLAN_REASKS} times and then counts as failed, as it does at once while
 *  the status can't be read. */
export function usePrCheckoutPlan(
  repo: string,
  pr: PrPlanTarget | null,
  status: {
    data: RepoStatus | undefined;
    isError: boolean;
    errorUpdatedAt: number;
  },
): CheckoutPlanRead {
  const branch = status.data?.branch;
  const options =
    pr !== null && branch !== undefined
      ? prCheckoutPlanOptions(repo, pr, branch)
      : undefined;
  const queryKey: QueryKey = options?.queryKey ?? prCheckoutPlanKey(repo);
  const read = useQuery({
    queryKey,
    // Counted in the cache entry, so each set of inputs has its own count and an
    // answer that agrees clears it.
    queryFn:
      options !== undefined && branch !== undefined
        ? async ({ client }): Promise<CountedPlan> => {
            const plan = await options.queryFn();
            const last = client.getQueryData<CountedPlan>(queryKey);
            return {
              plan,
              apart: planIsFor(plan, branch) ? 0 : (last?.apart ?? 0) + 1,
            };
          }
        : skipToken,
    networkMode: "always",
    staleTime: options?.staleTime,
    placeholderData: keepPreviousDataForKeyAxes(repo, [
      [3, "pr-checkout-plan"],
      [4, pr?.number],
      [5, pr?.lens],
      [6, pr?.headRefName],
      [7, pr?.crossRepository],
      [8, pr?.headRepositoryOwner],
      [9, pr?.headRepository],
      [10, pr?.originRepository],
    ]),
    refetchInterval: ({ state }) =>
      state.data !== undefined &&
      state.data.apart > 0 &&
      state.data.apart <= MAX_PLAN_REASKS &&
      state.status !== "error" &&
      !status.isError
        ? 1000
        : false,
  });
  // Never over a placeholder: these inputs' own answer is still on its way.
  const gaveUp =
    read.data !== undefined &&
    !read.isPlaceholderData &&
    (status.isError || read.data.apart > MAX_PLAN_REASKS);
  // By `errorUpdatedAt` too: a retry with nothing loaded turns `isError` off again,
  // and Checkout would be held for as long as it runs.
  const failed =
    status.data === undefined
      ? status.errorUpdatedAt > 0
      : gaveUp ||
        read.isError ||
        (read.data === undefined && read.errorUpdatedAt > 0);
  return checkoutPlanRead(read.data?.plan, failed, branch);
}

/** The engine a worktree checkout takes, decided from the cache alone: a fetch here
 *  could park offline and wedge the press. It reads the gh version the popover's
 *  opening prefetched; nothing cached routes native. */
export function resolveCheckoutRoute(
  queryClient: QueryClient,
  provider: ForgeProvider | null | undefined,
): CheckoutRoute {
  const version =
    provider === "github"
      ? queryClient.getQueryData(ghAccountsOptions().queryKey)?.version
      : undefined;
  return checkoutRoute(provider, version);
}
