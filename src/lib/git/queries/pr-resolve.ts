import {
  type MutationCache,
  type Query,
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import {
  approvalIsSet,
  approvalState,
  clearApproval,
  headTipOf,
} from "@/lib/pulls/approval";
import {
  type LocalPr,
  localPrActHold,
  localPrActRefusal,
  openPendingUpdate,
  type PendingMerge,
  type PendingUpdate,
  pendingMergeJournalRepo,
  readLocalPrFromDisk,
  updateLocalPr,
} from "@/lib/pulls/local";
import { errorMessage } from "@/lib/tauri/invoke";
import * as api from "../api";
import { normPath } from "../path";
import { commitRev } from "../ref-name";
import type { BranchComparison, RemoteLens } from "../types";
import { repoKeys } from "./core";
import { useMutationCacheSnapshot, useRepoMutation } from "./internal";
import { prChecksRecheck } from "./pr-actions";
import {
  type AbortResolveVars,
  type FinishResolveVars,
  LOCAL_PR_WRITES_KEY,
  localPrWriteKey,
  prWriteKey,
} from "./pr-writes";
import { recheckRunsAfterPush } from "./push-writes";
import { oplogCheckOptions } from "./stashes";
import { clearMissingWorktrees } from "./worktrees";

/** Why the fresh record refuses a paused merge, in the order it is checked. */
export type MergeRefusal = "not-open" | "merging" | "updating";

/** The refusal of the paused merge whose worktree is `worktreeId`, or null when the
 *  fresh record takes it: an open PR with no other paused merge and no unfinished
 *  update. Its own merge recorded already (a retried write) is no collision. */
function mergeRefusal(cur: LocalPr, worktreeId: string): MergeRefusal | null {
  switch (true) {
    case cur.status !== "open":
      return "not-open";
    case !!cur.pendingMerge?.worktreePath &&
      cur.pendingMerge.worktreeId !== worktreeId:
      return "merging";
    case openPendingUpdate(cur) !== undefined:
      return "updating";
    default:
      return null;
  }
}

/** `cur` carrying `merge`, or `cur` itself when {@link mergeRefusal} refuses it.
 *  Named in the networkMode guard's local `set` family, so the merge's mutationFn
 *  may call it bare. */
function setPendingMerge(cur: LocalPr, merge: PendingMerge): LocalPr {
  return mergeRefusal(cur, merge.worktreeId) === null
    ? { ...cur, pendingMerge: merge }
    : cur;
}

const MERGE_NOT_APPROVED =
  "This pull request's approval changed meanwhile, so nothing was merged. Check it, then merge.";

/** Why the record on disk no longer takes this merge, in words, or null. A conflict
 *  resolution another window holds refuses it before git runs: a clean merge would mark the
 *  record merged, and the cleanup after that discards the resolution. */
async function localMergeRefusal(
  repo: string,
  merge: LocalPrMergeVars,
): Promise<string | null> {
  const record = await readLocalPrFromDisk(repo, merge.id);
  const hold = localPrActHold(record, merge);
  if (hold !== null) return localPrActRefusal(hold, "merge");
  const approved =
    record !== undefined &&
    approvalState(record, { kind: "at", commit: merge.approvedCommit }).kind ===
      "current";
  return approved ? null : MERGE_NOT_APPROVED;
}

const HEAD_TIP_KEY = "head-tip";
const TIP_AHEAD_KEY = "tip-ahead";

/** The head's tip read, under the pair's comparison key: an invalidation of that key takes
 *  the tip with it, while an exact-key refetch has to name both. */
export const localPrHeadTipKey = (repo: string, base: string, head: string) =>
  [...repoKeys.compare(repo, base, head), HEAD_TIP_KEY] as const;

/** {@link useLocalPrTipAhead}'s read, under the comparison key like the tip's. It carries
 *  the tip, so an answer for one tip is never read as another's. */
const localPrTipAheadKey = (
  repo: string,
  base: string,
  head: string,
  tip: string,
) => [...repoKeys.compare(repo, base, head), TIP_AHEAD_KEY, tip] as const;

const TIP_READ_FAILED: ReturnType<typeof headTipOf> = { kind: "failed" };

/** The commit a local PR's head branch is on. A failed read is an answer of its own
 *  (`failed`), never an error, so an older tip can't stand in for it. */
export function useLocalPrHeadTip(
  repo: string,
  base: string | null,
  head: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: localPrHeadTipKey(repo, base ?? "", head ?? ""),
    queryFn: () =>
      api
        .gitLocalPrHeadTip(repo, head ?? "")
        .then(headTipOf, () => TIP_READ_FAILED),
    enabled: enabled && base !== null && head !== null,
    networkMode: "always",
  });
}

/** Asks git how many commits `tip`, a full id, holds that the branch `base` lacks. A base
 *  that names no commit fails the read.
 *  A press that needs the answer as of now calls this itself: through the cache, a run its
 *  last reader leaves is reverted, and react-query then hands out the older answer. */
export async function readLocalPrTipAhead(
  repo: string,
  base: string,
  tip: string,
  signal?: AbortSignal,
): Promise<number> {
  // Between two commits, never by a name: git reads even `refs/heads/x` as another branch
  // when `x` is missing and a branch has that whole name. The tip command reads the exact
  // branch, as the merge does.
  const baseTip = headTipOf(await api.gitLocalPrHeadTip(repo, base));
  if (baseTip.kind !== "at")
    throw new Error(`Couldn't read ${base}'s latest commit.`);
  signal?.throwIfAborted();
  return api.gitBranchAheadCount(
    repo,
    commitRev(baseTip.commit),
    commitRev(tip),
  );
}

/** {@link readLocalPrTipAhead} for the page: what an empty commits list can't say about a
 *  tip read apart from it. Null reads nothing. An answer, or a read still running, is dropped
 *  with its last reader, since the base can move before the branch is back on that tip. */
export function useLocalPrTipAhead(
  repo: string,
  base: string | null,
  head: string | null,
  tip: string | null,
) {
  return useQuery({
    queryKey: localPrTipAheadKey(repo, base ?? "", head ?? "", tip ?? ""),
    queryFn: async ({ signal }) => {
      const count = await readLocalPrTipAhead(
        repo,
        base ?? "",
        tip ?? "",
        signal,
      );
      // Reading the signal is what makes react-query cancel this run with its last reader;
      // otherwise a later visit to the tip joins it and takes its old answer.
      signal.throwIfAborted();
      return count;
    },
    enabled: base !== null && head !== null && base !== head && tip !== null,
    networkMode: "always",
    gcTime: 0,
  });
}

/** The commits the page knows a head by: its tip, and the newest one listed ("" for an empty
 *  list). Null is one that no read has answered. */
type ShownHead = { tip: string | null; newest: string | null };

/** Whether the diffs between the two looks have to be read again: the head is on another
 *  commit, or the list went from empty to filled or back, which the base alone can cause and
 *  which changes the diff just the same. A read with no answer in `was` is compared with the
 *  other one's; with neither, the first answer counts as a move, and so does a first list
 *  answer that is empty over a known tip, since the files can be from before it. */
function headMoved(was: ShownHead, now: ShownHead): boolean {
  if (was.tip === null && was.newest === null)
    return now.tip !== null || now.newest !== null;
  const differs = (a: string | null, b: string | null) =>
    a !== null && b !== null && a !== b;
  return (
    differs(was.tip ?? (was.newest || null), now.tip) ||
    differs(was.newest ?? was.tip, now.newest)
  );
}

/** Marks the queries stale and reads the shown ones again, dropping any run under way:
 *  react-query cancels only a re-read by itself and joins a first read, which can have begun
 *  before the branch moved. Silent, so whoever waits for a dropped run gets the new answer,
 *  where somebody shows the query: one that nobody shows isn't read again. */
function readAfresh(
  queryClient: QueryClient,
  filters: { queryKey: readonly unknown[]; exact?: boolean },
): Promise<void> {
  void queryClient.cancelQueries(filters, { silent: true });
  return queryClient.invalidateQueries(filters);
}

/** Re-reads what approving rests on: the commits list, the head's tip and an empty list's
 *  check of `tip`. When {@link headMoved} says so, the files, their diffs, the open file's
 *  text, the merge base and the conflict prediction are read again right after: Approve can
 *  open before they land.
 *  Of a pair nobody shows any more, its own reads are only marked stale. */
export async function rereadLocalPrPair(
  queryClient: QueryClient,
  { repo, base, head }: { repo: string; base: string; head: string },
  tip: string | null,
  options: { cancelRefetch: boolean },
): Promise<void> {
  const listKey = repoKeys.compare(repo, base, head);
  const tipKey = localPrHeadTipKey(repo, base, head);
  const shownHead = (): ShownHead => {
    const at = queryClient.getQueryData<ReturnType<typeof headTipOf>>(tipKey);
    const listed = queryClient.getQueryData<BranchComparison>(listKey);
    return {
      tip: at?.kind === "at" ? at.commit : null,
      newest: listed === undefined ? null : (listed.ahead[0]?.hash ?? ""),
    };
  };
  const before = shownHead();
  const isShown =
    queryClient.getQueryCache().find({ queryKey: listKey })?.isActive() ??
    false;
  await Promise.all(
    [listKey, tipKey, localPrTipAheadKey(repo, base, head, tip ?? "")].map(
      (queryKey) =>
        options.cancelRefetch
          ? readAfresh(queryClient, { queryKey, exact: true })
          : queryClient.invalidateQueries({ queryKey, exact: true }, options),
    ),
  );
  // With nobody reading the pair, no answer can show a move.
  if (isShown && !headMoved(before, shownHead())) return;
  await Promise.all(
    [
      repoKeys.branchDiffFiles(repo, base, head),
      // Without its last part the key covers every file's diff.
      repoKeys.branchFileDiff(repo, base, head, "").slice(0, -1),
      repoKeys.compareFileText(repo),
      repoKeys.mergeBase(repo, base, head),
      conflictPreviewQueryKey(repo, base, head),
    ].map((queryKey) => readAfresh(queryClient, { queryKey })),
  );
}

const LOCAL_PR_REREAD_MS = 5000;

/** Runs {@link rereadLocalPrPair} while `waiting`: only a window focus, coming back to the tab
 *  or a repository write would re-read otherwise. An effect, not a `refetchInterval`: the
 *  condition needs every answer. It rests while the window is hidden. */
export function useRereadLocalPrPair(
  repo: string,
  base: string | null,
  head: string | null,
  tip: string | null,
  waiting: boolean,
) {
  const queryClient = useQueryClient();
  // The pairs with a run under way. Runs that overlap compare with the same first look, so
  // each would start the diff reads over. Kept across the effect's restarts, since a run's
  // own answer changes `tip`.
  const running = useRef(new Set<string>());
  useEffect(() => {
    if (!waiting || base === null || head === null) return;
    const pairs = running.current;
    const pair = JSON.stringify([repo, base, head]);
    const timer = setInterval(() => {
      if (document.hidden || pairs.has(pair)) return;
      pairs.add(pair);
      void rereadLocalPrPair(queryClient, { repo, base, head }, tip, {
        cancelRefetch: false,
      }).finally(() => pairs.delete(pair));
    }, LOCAL_PR_REREAD_MS);
    return () => clearInterval(timer);
  }, [queryClient, repo, base, head, tip, waiting]);
}

export type LocalPrMergeVars = {
  id: string;
  base: string;
  head: string;
  message: string;
  strategy: api.MergeStrategy;
  /** The approved commit the page showed: the only one this merge may land. */
  approvedCommit: string;
  /** The page said that this merge writes no commit, so one that would is refused. */
  alreadyMergedOnly: boolean;
};
/** A record write that failed after git had already acted, with its error. Git's
 *  outcome stands, so the mutation resolves with it, never rejecting as if git
 *  had failed. */
export type RecordFailure = { error: unknown } | null;

export const MERGE_LANDED_UNRECORDED_NOTE =
  "The merge landed, but this pull request's record couldn't be updated.";
/** {@link MERGE_LANDED_UNRECORDED_NOTE}'s twin for an `already-merged` start,
 *  which wrote nothing to land. */
export const alreadyMergedUnrecordedNote = (head: string, base: string) =>
  `${head} is already part of ${base}, but this pull request's record couldn't be updated.`;
export const MERGE_DISCARDED_UNRECORDED_NOTE =
  "The merge was discarded, but this pull request's record couldn't be updated.";

/** What the abort of a refused merge's worktree answered, or its error. */
export type RefusedMergeDiscard =
  { aborted: api.LocalPrMergeAbortOutcome } | { error: unknown };

/** A merge's outcome; `refused` names why the fresh record kept a conflicted
 *  merge out, and `discard` what the abort of its worktree did. */
export type LocalPrMergeResult =
  | (api.LocalPrMergeOutcome & { refused: null; recordFailure: RecordFailure })
  | (api.LocalPrMergeOutcome & {
      refused: MergeRefusal;
      worktreePath: string;
      discard: RefusedMergeDiscard;
    });

/** Merge a local PR in an isolated worktree. Keyed so the view's hold reads the
 *  cache, which outlives the view's own mount. The command waits out any
 *  resolve-worktree sweep in flight ({@link resolveSweeps}): a conflicted merge
 *  mints a worktree a pass's older keep-list would remove. A conflicted merge is
 *  recorded as the PR's `pendingMerge` before the mutation settles, so the sweep's
 *  next keep-list (read once no start is pending) already names its worktree.
 *  A landed merge marks the record merged here, in the repository the merge ran
 *  in, so the merge stays pending (and holds the view) until the record says so.
 *  A refused merge's worktree is aborted here too, for the same repository.
 *  A record that no longer takes the merge refuses it before the command, and that
 *  refusal and the command's own both wait for the page's reads, so Merge doesn't
 *  open again over the state that was refused.
 *  With `recordKey` (the list a caller shows), the mutation then awaits its
 *  re-read, like the update start; without one there is no list to wait for. */
export function useMergeLocalPr(repo: string, recordKey?: readonly unknown[]) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    async (args: LocalPrMergeVars): Promise<LocalPrMergeResult> => {
      await resolveSweeps.settled();
      await clearMissingWorktrees(queryClient, repo);
      const reread = async () => {
        if (recordKey)
          await queryClient
            .invalidateQueries({ queryKey: recordKey })
            .catch(() => undefined);
      };
      // The keys are spelled inline: the networkMode guard classifies no key helper here. A
      // running re-read may have begun before the branch moved, so it is cancelled; react-query
      // cancels only a re-read of something already loaded, and joins a first read.
      const rereadShown = async () => {
        const pair = repoKeys.compare(repo, args.base, args.head);
        await Promise.all([
          reread(),
          ...[
            pair,
            [...pair, HEAD_TIP_KEY],
            [...pair, TIP_AHEAD_KEY, args.approvedCommit],
          ].map((queryKey) =>
            queryClient.refetchQueries(
              { queryKey, exact: true, type: "all" },
              { cancelRefetch: true },
            ),
          ),
        ]);
      };
      const refusal = await localMergeRefusal(repo, args).catch(
        async (e: unknown) => {
          // The look can have taken back the approval on screen.
          await rereadShown();
          throw e;
        },
      );
      if (refusal !== null) {
        await rereadShown();
        throw new Error(refusal);
      }
      let outcome: api.LocalPrMergeOutcome;
      try {
        outcome = await api.gitMergeLocalPr(
          repo,
          args.base,
          args.head,
          args.message,
          args.strategy,
          args.approvedCommit,
          args.alreadyMergedOnly,
        );
      } catch (e) {
        await rereadShown();
        throw e;
      }
      // A head already part of the base wrote nothing, so it lands like a merge:
      // there is no worktree to record or abort.
      if (outcome.status === "merged" || outcome.status === "already-merged") {
        try {
          const recordFailure: RecordFailure = await updateLocalPr(
            repo,
            args.id,
            (cur) => setMergeFinished(cur, null),
          ).then(
            () => null,
            (error: unknown) => ({ error }),
          );
          return { ...outcome, refused: null, recordFailure };
        } finally {
          await reread();
        }
      }
      const { worktreePath, worktreeId, opId, journalRepo } = outcome;
      if (!worktreePath || !worktreeId)
        throw new Error("Merge paused on conflicts but returned no worktree");
      const merge: PendingMerge = {
        base: args.base,
        head: args.head,
        strategy: args.strategy as PendingMerge["strategy"],
        message: args.message,
        worktreePath,
        worktreeId,
        opId,
        journalRepo,
        startedAt: new Date().toISOString(),
      };
      let written: LocalPr;
      try {
        written = await updateLocalPr(repo, args.id, (cur) =>
          setPendingMerge(cur, merge),
        );
      } catch (e) {
        // No record names the new worktree, so nothing else would ever remove it.
        await api
          .gitAbortLocalPrMerge(repo, worktreePath, opId, journalRepo)
          .catch(() => undefined);
        await reread();
        throw e;
      }
      await reread();
      // `mergeRefusal`'s order over the record the write left, spelled inline
      // because the networkMode guard classifies no other bare callee here.
      const refused = ((): MergeRefusal | null => {
        switch (true) {
          case written.pendingMerge?.worktreeId === worktreeId:
            return null;
          case written.status !== "open":
            return "not-open";
          case !!written.pendingMerge?.worktreePath &&
            written.pendingMerge.worktreeId !== worktreeId:
            return "merging";
          default:
            return "updating";
        }
      })();
      if (refused === null)
        return { ...outcome, worktreePath, refused, recordFailure: null };
      // Nothing records the refused merge's worktree, so it is removed here.
      const discard: RefusedMergeDiscard = await api
        .gitAbortLocalPrMerge(repo, worktreePath, opId, journalRepo)
        .then(
          (aborted) => ({ aborted }),
          (error: unknown) => ({ error }),
        );
      return { ...outcome, worktreePath, refused, discard };
    },
    {
      // Local merge write — never park it offline.
      networkMode: "always",
      identity: localPrWriteKey("merge", repo),
    },
  );
}

/** `cur` marked merged. Its paused merge is cleared only while it is still
 *  `worktreeId`'s (null: a merge that paused nowhere clears none), since a later
 *  merge paused on the PR meanwhile is not this one's to clear. */
function setMergeFinished(cur: LocalPr, worktreeId: string | null): LocalPr {
  return {
    ...cur,
    status: "merged",
    mergedAt: new Date().toISOString(),
    pendingMerge:
      cur.pendingMerge?.worktreeId === worktreeId
        ? undefined
        : cur.pendingMerge,
  };
}

/** `cur` with the journal checkout a re-paused finish recovered, saved only on the
 *  same worktree's paused merge and only where it named none (an older record). */
function setRecoveredJournal(
  cur: LocalPr,
  worktreeId: string,
  journalRepo: string,
): LocalPr {
  const merge = cur.pendingMerge;
  if (
    merge?.worktreeId !== worktreeId ||
    pendingMergeJournalRepo(merge) !== null
  )
    return cur;
  return { ...cur, pendingMerge: { ...merge, journalRepo } };
}

/** `cur` without its paused merge, when that is still `worktreeId`'s: a later merge
 *  paused on the PR meanwhile is not this abort's to clear. */
function setMergeAborted(cur: LocalPr, worktreeId: string): LocalPr {
  return cur.pendingMerge?.worktreeId === worktreeId
    ? { ...cur, pendingMerge: undefined }
    : cur;
}

/** Commits a paused local-PR merge once its conflicts are resolved in the worktree.
 *  Keyed so the resolve view holds by the write's own `worktreePath`. With `id`, the
 *  record is written here, in the repository the finish started in: a landed merge
 *  marks it merged (a failed write rides the outcome as `recordFailure`), and a
 *  re-pause saves a journal checkout an older record lacked (best effort: the
 *  re-pause itself succeeded). `recordKey` is then re-read before the mutation
 *  settles. */
export function useFinishLocalPrMerge(
  repo: string,
  recordKey?: readonly unknown[],
) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    async (args: {
      id?: string;
      base: string;
      strategy: api.MergeStrategy;
      message: string;
      worktreePath: string;
      worktreeId: string;
      opId: string | null;
      journalRepo: string | null;
    }): Promise<api.LocalPrMergeOutcome & { recordFailure: RecordFailure }> => {
      await clearMissingWorktrees(queryClient, repo);
      const outcome = await api.gitFinishLocalPrMerge(
        repo,
        args.base,
        args.strategy,
        args.message,
        args.worktreePath,
        args.worktreeId,
        args.opId,
        args.journalRepo,
      );
      const id = args.id;
      if (id === undefined) return { ...outcome, recordFailure: null };
      try {
        if (outcome.status === "merged") {
          const recordFailure: RecordFailure = await updateLocalPr(
            repo,
            id,
            (cur) => setMergeFinished(cur, args.worktreeId),
          ).then(
            () => null,
            (error: unknown) => ({ error }),
          );
          return { ...outcome, recordFailure };
        }
        if (args.journalRepo === null && outcome.journalRepo)
          await updateLocalPr(repo, id, (cur) =>
            setRecoveredJournal(cur, args.worktreeId, outcome.journalRepo),
          ).catch(() => undefined);
        return { ...outcome, recordFailure: null };
      } finally {
        if (recordKey)
          await queryClient
            .invalidateQueries({ queryKey: recordKey })
            .catch(() => undefined);
      }
    },
    {
      // Local merge write — never park it offline.
      networkMode: "always",
      identity: localPrWriteKey("finish-merge", repo),
    },
  );
}

/** Rolls a paused local-PR merge back by deleting its isolated worktree. Keyed like
 *  {@link useFinishLocalPrMerge}. With `record`, an abort that removed the worktree
 *  clears the record's paused merge here, in the repository the abort started in,
 *  when it still names that worktree; a failed write rides the outcome as
 *  `recordFailure`. Status stays as the record has it: a finish elsewhere wrote
 *  merged itself. */
export function useAbortLocalPrMerge(
  repo: string,
  recordKey?: readonly unknown[],
) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    async (args: {
      record?: { id: string; worktreeId: string };
      worktreePath: string;
      opId: string | null;
      journalRepo: string | null;
    }): Promise<
      api.LocalPrMergeAbortOutcome & { recordFailure: RecordFailure }
    > => {
      const aborted = await api.gitAbortLocalPrMerge(
        repo,
        args.worktreePath,
        args.opId,
        args.journalRepo,
      );
      const record = args.record;
      if (record === undefined || !aborted.removed)
        return { ...aborted, recordFailure: null };
      try {
        const recordFailure: RecordFailure = await updateLocalPr(
          repo,
          record.id,
          (cur) => setMergeAborted(cur, record.worktreeId),
        ).then(
          () => null,
          (error: unknown) => ({ error }),
        );
        return { ...aborted, recordFailure };
      } finally {
        if (recordKey)
          await queryClient
            .invalidateQueries({ queryKey: recordKey })
            .catch(() => undefined);
      }
    },
    {
      // Local merge write — never park it offline.
      networkMode: "always",
      identity: localPrWriteKey("abort-merge", repo),
    },
  );
}

/** Merges the base into a remote PR's head branch in an isolated worktree, pushing the
 *  head when it comes out clean. Repo-wide invalidation is deliberate: a clean run moves
 *  the remote branch, so mergeability, the PR view and branch state all go stale.
 *  The variables name the PR, so the view holds each PR's resolve on its own. Only a
 *  `pushed` outcome sent anything, so only it arms the run recheck. */
export function useMergeRemotePr(repo: string, lens: RemoteLens) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    (args: { number: number; base: string; head: string; message?: string }) =>
      api.gitMergeRemotePr(
        repo,
        args.number,
        args.base,
        args.head,
        args.message ?? null,
        lens,
      ),
    {
      identity: prWriteKey("resolve-merge", repo),
      onSuccess: (data, args) => {
        if (data.status === "pushed")
          recheckRunsAfterPush(
            queryClient,
            repo,
            prChecksRecheck(repo, lens, args.number),
          );
      },
    },
  );
}

const resolveWorktreeKey = (repo: string, lens: RemoteLens, number: number) =>
  ["repo", repo, "pr", lens, number, "resolve-worktree"] as const;

/** Records that a pushed finish or a discard deleted `worktreePath`: the banner would
 *  offer the cached one until the settle's re-read answers. Matched by path, in either
 *  spelling, since a discard names no PR. */
function forgetResolveWorktree(
  queryClient: QueryClient,
  repo: string,
  worktreePath: string,
) {
  const path = normPath(worktreePath);
  const filters = {
    queryKey: ["repo", repo, "pr"],
    predicate: ({ queryKey, state }: Query) => {
      if (queryKey.at(-1) !== "resolve-worktree") return false;
      const found = state.data as api.RemotePrResolveHandle | null | undefined;
      return !!found && normPath(found.worktreePath) === path;
    },
  };
  void queryClient.cancelQueries(filters);
  queryClient.setQueriesData(filters, null);
}

/** Commits a paused remote-PR resolution and pushes the head branch; the run
 *  recheck gates on the outcome like {@link useMergeRemotePr}'s. The commit waits for
 *  the user's hooks, and the takeover that started it can go meanwhile, so the
 *  variables name the PR and the worktree for the holds that read the cache. */
export function useFinishRemotePrResolve(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    (args: FinishResolveVars) =>
      api.gitFinishRemotePrResolve(
        repo,
        args.head,
        args.worktreePath,
        args.worktreeId,
        args.message ?? null,
        args.lens,
      ),
    {
      identity: prWriteKey("finish-resolve", repo),
      onSuccess: (data, args) => {
        if (data.status === "pushed") {
          recheckRunsAfterPush(
            queryClient,
            repo,
            prChecksRecheck(repo, args.lens, args.number),
          );
          forgetResolveWorktree(queryClient, repo, args.worktreePath);
        }
      },
    },
  );
}

/** Which of a remote resolution's two ending writes runs in `repo` among those whose
 *  variables `match`, read live: a press's render, or one from before a question, can
 *  predate the write. */
export function remoteResolveRunNow(
  queryClient: QueryClient,
  repo: string,
  match: (vars: AbortResolveVars & Partial<FinishResolveVars>) => boolean,
): "finish-resolve" | "abort-resolve" | null {
  for (const kind of ["finish-resolve", "abort-resolve"] as const) {
    const runs = queryClient
      .getMutationCache()
      .findAll({ mutationKey: prWriteKey(kind, repo), status: "pending" });
    if (runs.some((m) => match(m.state.variables as AbortResolveVars)))
      return kind;
  }
  return null;
}

/** Discards a paused remote-PR resolution by deleting its worktree. The variables
 *  name no PR, so the view holds this repo-wide. */
export function useAbortRemotePrResolve(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    (args: AbortResolveVars) =>
      api.gitAbortRemotePrResolve(repo, args.worktreePath),
    {
      // Local merge write — never park it offline.
      networkMode: "always",
      identity: prWriteKey("abort-resolve", repo),
      onSuccess: (_data, args) =>
        forgetResolveWorktree(queryClient, repo, args.worktreePath),
    },
  );
}

/** An unfinished resolve worktree for this PR (e.g. left by an earlier session), or
 *  null — feeds the banner's resume offer. Keyed by lens like every sibling PR key:
 *  the fork's #7 and the parent's #7 are different pull requests. */
export function useFindRemotePrResolve(
  repo: string,
  number: number | null,
  lens: RemoteLens,
  enabled: boolean,
) {
  return useQuery({
    queryKey: resolveWorktreeKey(repo, lens, number ?? 0),
    queryFn: () => api.gitFindRemotePrResolve(repo, number ?? 0, lens),
    enabled: enabled && number !== null,
    staleTime: 5_000,
    // Local reads must not park on react-query's default "online" mode offline;
    // the same holds for every `networkMode` in this file.
    networkMode: "always",
  });
}

/** Every conflict prediction of `repo`, whatever its branches: the prefix
 *  {@link useConflictPreview} keys under, which merge writes invalidate. */
export const conflictPreviewKey = (repo: string) =>
  ["repo", repo, "conflict-preview"] as const;

/** One `base`/`head` prediction's exact key under {@link conflictPreviewKey}. */
export const conflictPreviewQueryKey = (
  repo: string,
  base: string,
  head: string,
) => [...conflictPreviewKey(repo), base, head] as const;

/** Pre-merge conflict prediction for a local PR's `base`/`head`, keyed under the
 *  repo so merge mutations invalidate it. Gate with `enabled`: its caller runs it
 *  for every open PR. */
export function useConflictPreview(
  repo: string,
  base: string,
  head: string,
  enabled: boolean,
) {
  return useQuery({
    queryKey: conflictPreviewQueryKey(repo, base, head),
    queryFn: () => api.gitConflictPreview(repo, base, head),
    enabled: enabled && base !== "" && head !== "",
    staleTime: 15_000,
    networkMode: "always",
  });
}

export type LocalPrUpdateStartVars = { id: string; base: string; head: string };
export type LocalPrUpdateFinishVars = {
  id: string;
  base: string;
  head: string;
  worktreePath: string;
  worktreeId: string;
  opId: string;
  journalRepo: string;
};
/** `id: null` when no record is left to clear (its pull request was deleted). */
export type LocalPrUpdateDiscardVars = {
  id: string | null;
  head: string;
  worktreePath: string;
  worktreeId: string;
  opId: string;
  journalRepo: string;
};
/** A start's result. `recordError`: the head moved but clearing the approval on the
 *  record failed, with that failure's message. */
export type LocalPrUpdateResult =
  | { status: "updated"; approvalCleared: boolean; recordError: string | null }
  | { status: "conflicts"; worktreeId: string };
export type LocalPrUpdateFinishResult = {
  status: "updated";
  approvalCleared: boolean;
};
export type LocalPrDiscardResult =
  { status: "discarded" } | { status: "updated"; approvalCleared: boolean };

export const UPDATE_NOT_OPEN_MESSAGE =
  "This pull request is no longer open, so the update was discarded.";
export const UPDATE_ALREADY_UNFINISHED_MESSAGE =
  "This pull request already has an unfinished conflict resolution, so the new one was discarded.";
export const UPDATE_MERGE_PAUSED_MESSAGE =
  "This pull request has a paused merge to finish or abort first, so the new conflict resolution was discarded.";

/** Why a start's fresh record refused its new update. */
type UpdateRefusal = "not-open" | "merge-paused" | "already-unfinished";
/** What the refused update's discard answered; `kept` = it rejected. */
type RefusedDiscard = api.LocalPrDiscardOutcome["status"] | "kept";

/** Each refusal's words, by what the discard of the refused worktree did. */
export const UPDATE_REFUSED: Record<
  UpdateRefusal,
  Record<RefusedDiscard, string>
> = {
  "not-open": {
    discarded: UPDATE_NOT_OPEN_MESSAGE,
    updated:
      "This pull request is no longer open, and the update had already landed.",
    kept: "This pull request is no longer open, and the update couldn't be discarded, so it is still there.",
  },
  "merge-paused": {
    discarded: UPDATE_MERGE_PAUSED_MESSAGE,
    updated:
      "This pull request has a paused merge to finish or abort first, and the new conflict resolution had already landed.",
    kept: "This pull request has a paused merge to finish or abort first, and the new conflict resolution couldn't be discarded, so it is still there.",
  },
  "already-unfinished": {
    discarded: UPDATE_ALREADY_UNFINISHED_MESSAGE,
    updated:
      "This pull request already has an unfinished conflict resolution, and the new one had already landed.",
    kept: "This pull request already has an unfinished conflict resolution, and the new one couldn't be discarded, so it is still there.",
  },
};

export const MERGE_UPDATE_UNFINISHED_MESSAGE =
  "This pull request has an unfinished conflict resolution, so the paused merge was discarded.";
export const MERGE_UPDATE_ABORT_FAILED_NOTE =
  "This pull request has an unfinished conflict resolution, and the paused merge couldn't be discarded, so it is still there.";

/** `cur` carrying `update`, or `cur` itself when the fresh record is no longer open,
 *  already has an unfinished update, or has a paused merge (the two resolutions
 *  exclude each other). A malformed stored field is inert, so a real start overwrites
 *  it. Named in the networkMode guard's local `set` family, so the start's mutationFn
 *  may call it bare. */
function setPendingUpdate(cur: LocalPr, update: PendingUpdate): LocalPr {
  return cur.status === "open" &&
    openPendingUpdate(cur) === undefined &&
    !cur.pendingMerge?.worktreePath
    ? { ...cur, pendingUpdate: update }
    : cur;
}

/** The resolve-worktree sweeps in flight in this window, by checkout: each tracked
 *  pass covers its fresh list read, the worktree cleanup IPC and the journal-closer
 *  IPC. The stale-update discards run in a separate effect and are not tracked. An
 *  update start waits out every pass in this window, whatever checkout key it ran
 *  under, since every checkout of a repository shares those worktrees and records. */
const sweepsInFlight = new Map<string, Set<Promise<void>>>();

export const resolveSweeps = {
  /** Records `sweep` for `repo` until it settles. It must never reject. A newer pass
   *  never hides an older one still running. */
  track(repo: string, sweep: Promise<void>) {
    const running = sweepsInFlight.get(repo) ?? new Set<Promise<void>>();
    running.add(sweep);
    sweepsInFlight.set(repo, running);
    void sweep.then(() => {
      running.delete(sweep);
      if (running.size === 0 && sweepsInFlight.get(repo) === running)
        sweepsInFlight.delete(repo);
    });
  },
  /** Resolves once every sweep in flight now has settled. */
  settled: () =>
    Promise.all(
      [...sweepsInFlight.values()].flatMap((running) => [...running]),
    ).then(() => undefined),
};

/** Clears the approval on the fresh record after a clean update moved `head`. The
 *  branch already moved, so a failed write is reported by its message beside it,
 *  never thrown. Named in the networkMode guard's local `set` family, so the
 *  start's mutationFn may call it bare. */
async function setApprovalClearedAfterUpdate(
  repo: string,
  id: string,
): Promise<{ approvalCleared: boolean; recordError: string | null }> {
  let approvalCleared = false as boolean;
  try {
    await updateLocalPr(repo, id, (cur) => {
      approvalCleared = approvalIsSet(cur);
      return clearApproval(cur);
    });
    return { approvalCleared, recordError: null };
  } catch (e) {
    return { approvalCleared: false, recordError: errorMessage(e) };
  }
}

// Each update mutationFn below writes the record ITSELF and then awaits the re-read of
// `recordKey` (the caller's `localPrKey(repo)`) before it returns or rethrows: the
// mutation stays pending, and every hold that reads it stays up, until the list on
// screen shows the write. Callers add no invalidation of their own. Inside a
// mutationFn the only bare callees are `api.*`, `updateLocalPr`,
// `clearMissingWorktrees`, this module's `set*` helpers (`setPendingUpdate`,
// `setApprovalClearedAfterUpdate`), the approval helpers `approvalIsSet` and
// `clearApproval`, the start's check of the stored record (`readLocalPrFromDisk`,
// `localPrActHold`, `localPrActRefusal`), and its local closures
// (`rejournal`, `relist`, `reread`): the networkMode guard classifies all but the
// closures, which it passes.

/** Starts resolving a local PR's predicted conflicts: merges `base` INTO `head` in an
 *  isolated worktree. A clean merge moves `head` at once and clears the approval; a
 *  conflicted one is recorded as the PR's `pendingUpdate`, unless the fresh record is
 *  no longer open, already has one or has a paused merge, in which case the new
 *  worktree is discarded and the start rejects. The command waits out any
 *  resolve-worktree sweep in flight ({@link resolveSweeps}). The stored record is checked
 *  right before it: one that no longer takes the update rejects the start. */
export function useStartLocalPrUpdate(
  repo: string,
  recordKey: readonly unknown[],
) {
  const queryClient = useQueryClient();
  const previewKey = conflictPreviewKey(repo);
  const journalKey = oplogCheckOptions(repo).queryKey;
  return useRepoMutation(
    repo,
    async ({
      id,
      base,
      head,
    }: LocalPrUpdateStartVars): Promise<LocalPrUpdateResult> => {
      // Every path the command ran on re-reads the journal check before settling:
      // the recovery banner holds this op's entry back only while a start runs, so
      // a check read mid-start must not outlive it.
      const rejournal = () =>
        queryClient
          .invalidateQueries({ queryKey: journalKey })
          .catch(() => undefined);
      // A sweep mid-run holds a keep-list read before this start: it would remove
      // the new worktree or close its entry.
      await resolveSweeps.settled();
      await clearMissingWorktrees(queryClient, repo);
      const relist = () =>
        queryClient
          .invalidateQueries({ queryKey: recordKey })
          .catch(() => undefined);
      const record = await readLocalPrFromDisk(repo, id).catch(
        async (e: unknown) => {
          // The look can have taken back the approval on screen.
          await relist();
          throw e;
        },
      );
      const hold = localPrActHold(record, { base, head });
      if (hold !== null) {
        await relist();
        throw new Error(localPrActRefusal(hold, "update"));
      }
      const outcome = await api
        .gitUpdateLocalPrHead(repo, base, head)
        .catch(async (e: unknown) => {
          await rejournal();
          throw e;
        });
      const reread = (preview: boolean) =>
        Promise.all([
          relist(),
          preview
            ? queryClient
                .invalidateQueries({ queryKey: previewKey })
                .catch(() => undefined)
            : undefined,
          rejournal(),
        ]);
      if (outcome.status === "updated") {
        const cleared = await setApprovalClearedAfterUpdate(repo, id);
        await reread(true);
        return { status: "updated", ...cleared };
      }
      const { worktreePath, worktreeId, opId, journalRepo } = outcome;
      if (!worktreePath || !worktreeId) {
        await rejournal();
        throw new Error("Update paused on conflicts but returned no worktree");
      }
      const update: PendingUpdate = {
        base,
        head,
        worktreePath,
        worktreeId,
        opId,
        journalRepo,
        startedAt: new Date().toISOString(),
      };
      let refused = null as UpdateRefusal | null;
      let failure = null as unknown;
      try {
        const written = await updateLocalPr(repo, id, (cur) =>
          setPendingUpdate(cur, update),
        );
        if (written.pendingUpdate !== update)
          refused = (() => {
            switch (true) {
              case written.status !== "open":
                return "not-open";
              case !!written.pendingMerge?.worktreePath:
                return "merge-paused";
              default:
                return "already-unfinished";
            }
          })();
      } catch (e) {
        failure = e;
      }
      if (refused !== null || failure !== null) {
        const discard: RefusedDiscard = await api
          .gitDiscardLocalPrUpdate(
            repo,
            head,
            worktreePath,
            worktreeId,
            opId,
            journalRepo,
          )
          .then(
            (o) => o.status,
            () => "kept" as const,
          );
        await reread(false);
        throw refused !== null
          ? new Error(UPDATE_REFUSED[refused][discard])
          : failure;
      }
      await reread(false);
      return { status: "conflicts", worktreeId };
    },
    {
      // Local git and app-data write — never park it offline.
      networkMode: "always",
      identity: localPrWriteKey("update-resolve", repo),
    },
  );
}

/** Finishes a paused update: commits the resolution and moves `head` to it, then
 *  clears the record's field (only when it still names this worktree) and its
 *  approval. Never touches `status` or `mergedAt`: the PR stays open. A record write
 *  that fails rejects the mutation, since the record would still name a consumed
 *  worktree. */
export function useFinishLocalPrUpdate(
  repo: string,
  recordKey: readonly unknown[],
) {
  const queryClient = useQueryClient();
  const previewKey = conflictPreviewKey(repo);
  return useRepoMutation(
    repo,
    async (
      vars: LocalPrUpdateFinishVars,
    ): Promise<LocalPrUpdateFinishResult> => {
      await clearMissingWorktrees(queryClient, repo);
      const outcome = await api.gitFinishLocalPrUpdate(
        repo,
        vars.base,
        vars.head,
        vars.worktreePath,
        vars.worktreeId,
        vars.opId,
        vars.journalRepo,
      );
      if (outcome.status !== "updated")
        throw new Error(
          `Couldn't finish this update; ${vars.head} was not updated.`,
        );
      try {
        let approvalCleared = false as boolean;
        await updateLocalPr(repo, vars.id, (cur) => {
          approvalCleared = approvalIsSet(cur);
          return {
            ...clearApproval(cur),
            pendingUpdate:
              cur.pendingUpdate?.worktreeId === vars.worktreeId
                ? undefined
                : cur.pendingUpdate,
          };
        });
        return { status: "updated", approvalCleared };
      } finally {
        await Promise.all([
          queryClient
            .invalidateQueries({ queryKey: recordKey })
            .catch(() => undefined),
          queryClient
            .invalidateQueries({ queryKey: previewKey })
            .catch(() => undefined),
        ]);
      }
    },
    {
      // Local git and app-data write — never park it offline.
      networkMode: "always",
      identity: localPrWriteKey("finish-update", repo),
    },
  );
}

/** Discards a paused update: removes its worktree and clears the record's field when
 *  it still names that worktree (`id: null` writes no record). The command answers
 *  `updated` when the update had in fact landed; the approval is then cleared as a
 *  finish would. Moves no branch, so only local queries are invalidated. */
export function useDiscardLocalPrUpdate(
  repo: string,
  recordKey: readonly unknown[],
) {
  const queryClient = useQueryClient();
  const previewKey = conflictPreviewKey(repo);
  return useRepoMutation(
    repo,
    async (vars: LocalPrUpdateDiscardVars): Promise<LocalPrDiscardResult> => {
      const outcome = await api.gitDiscardLocalPrUpdate(
        repo,
        vars.head,
        vars.worktreePath,
        vars.worktreeId,
        vars.opId,
        vars.journalRepo,
      );
      const landed = outcome.status === "updated";
      try {
        let approvalCleared = false as boolean;
        if (vars.id !== null)
          await updateLocalPr(repo, vars.id, (cur) => {
            if (cur.pendingUpdate?.worktreeId !== vars.worktreeId) return cur;
            approvalCleared = landed && approvalIsSet(cur);
            return {
              ...(landed ? clearApproval(cur) : cur),
              pendingUpdate: undefined,
            };
          });
        return landed
          ? { status: "updated", approvalCleared }
          : { status: "discarded" };
      } finally {
        await Promise.all([
          queryClient
            .invalidateQueries({ queryKey: recordKey })
            .catch(() => undefined),
          // A landed update moved the head, which the strip's prediction reads.
          landed
            ? queryClient
                .invalidateQueries({ queryKey: previewKey })
                .catch(() => undefined)
            : undefined,
        ]);
      }
    },
    {
      // Local git and app-data write — never park it offline.
      networkMode: "always",
      localOnly: true,
      identity: localPrWriteKey("discard-update", repo),
    },
  );
}

/** Filter prefix for every local-PR update start, under any checkout key. */
export const LOCAL_PR_UPDATE_START_KEY = [
  ...LOCAL_PR_WRITES_KEY,
  "update-resolve",
] as const;

/** Filter prefix for every into-base local-PR merge start, under any checkout key. */
export const LOCAL_PR_MERGE_START_KEY = [
  ...LOCAL_PR_WRITES_KEY,
  "merge",
] as const;

/** The starts that mint a `gd-resolve-*` worktree, which the sweep's keep-list must
 *  postdate. */
export const RESOLVE_WORKTREE_START_KEYS = [
  LOCAL_PR_UPDATE_START_KEY,
  LOCAL_PR_MERGE_START_KEY,
] as const;

const anyUpdateStarting = (cache: MutationCache) =>
  cache.findAll({
    mutationKey: LOCAL_PR_UPDATE_START_KEY,
    status: "pending",
  }).length > 0;

/** Whether any start in {@link RESOLVE_WORKTREE_START_KEYS} is pending in `cache`. */
export const anyResolveWorktreeStarting = (cache: MutationCache) =>
  RESOLVE_WORKTREE_START_KEYS.some(
    (mutationKey) =>
      cache.findAll({ mutationKey, status: "pending" }).length > 0,
  );

/** {@link anyResolveWorktreeStarting} outside a render: a start is pending in the cache before
 *  any render shows it, and can settle before one does. Spelled out again, since the
 *  `mutation-cache-access` guard lets nobody hand the client's cache on. */
export const isResolveWorktreeStarting = (queryClient: QueryClient) =>
  RESOLVE_WORKTREE_START_KEYS.some(
    (mutationKey) =>
      queryClient.getMutationCache().findAll({
        mutationKey,
        status: "pending",
      }).length > 0,
  );

/** Whether ANY local-PR update start is in flight in this window, under any checkout
 *  key: the recovery banner reads it. */
export function useAnyLocalPrUpdateStarting(): boolean {
  return useMutationCacheSnapshot(anyUpdateStarting, false);
}

/** Whether any update or merge start is in flight in this window, under any checkout
 *  key: the sweep's freshness gate reads it. */
export function useAnyResolveWorktreeStarting(): boolean {
  return useMutationCacheSnapshot(anyResolveWorktreeStarting, false);
}
