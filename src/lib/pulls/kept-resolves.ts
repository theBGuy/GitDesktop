import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import {
  gitBranchMergeStates,
  gitCloseAbandonedLocalPrUpdates,
  gitKeptResolves,
  gitRemoveKeptResolve,
  type KeptRemovalStatus,
  type KeptResolve,
  type KeptResume,
} from "@/lib/git/api";
import { normPath } from "@/lib/git/path";
import {
  isResolveWorktreeStarting,
  LOCAL_PR_WRITES_KEY,
  type LocalPrUpdateDiscardVars,
  oplogCheckOptions,
  resolveSweeps,
  useAnyResolveWorktreeStarting,
} from "@/lib/git/queries";
import { useMutation } from "@/lib/started-mutation";
import { useResolvePass } from "@/lib/stores/resolve-pass";
import { rereadWhileUnread } from "@/lib/unread-store";
import {
  createResumedLocalPr,
  type LocalPr,
  listEveryLocalPr,
  reloadLocalPrs,
} from "./local";
import { keepListsOf } from "./named-resolves";
import { localPrKey, useLocalPrs } from "./queries";
import { reconcileVerdict } from "./reconcile";

/** A family of its own, never under `["local-prs"]`: a reload of the records that rejects
 *  invalidates that whole family, which would start this read, and its reload, again. */
export const keptResolvesKey = (repo: string) =>
  ["kept-resolves", repo] as const;

/** Filter prefix for the two writes here, `[family, op, repo]`. */
export const KEPT_RESOLVE_WRITES_FAMILY = "kept-resolve-write";

const START_RUNNING =
  "A merge or update of a local pull request is starting, so GitDesktop can't read the unfinished conflict resolutions right now. Try again in a moment.";

/** A start's checkout has no record until it settles, so it would read as a kept one. */
function refuseWhileStarting(queryClient: QueryClient) {
  if (isResolveWorktreeStarting(queryClient)) throw new Error(START_RUNNING);
}

/** Filter prefix for the discards of an unfinished update, under any checkout key. */
const DISCARDS_KEY = [...LOCAL_PR_WRITES_KEY, "discard-update"] as const;

/** The worktree ids that a pending discard is about to delete. */
const beingDiscarded = (queryClient: QueryClient) =>
  new Set(
    queryClient
      .getMutationCache()
      .findAll({
        mutationKey: DISCARDS_KEY,
        status: "pending",
      })
      .map(
        ({ state }) =>
          (state.variables as LocalPrUpdateDiscardVars | undefined)?.worktreeId,
      ),
  );

/** The conflict checkouts of `repo` that no record names and the clean-up keeps. Rejects when
 *  any step fails, and while a start runs: an empty answer always means that there is none. */
export async function readKeptResolves(
  queryClient: QueryClient,
  repo: string,
): Promise<KeptResolve[]> {
  refuseWhileStarting(queryClient);
  await reloadLocalPrs();
  const { keepPaths, keepOpIds } = keepListsOf(await listEveryLocalPr());
  const rows = await gitKeptResolves(repo, keepPaths, keepOpIds);
  refuseWhileStarting(queryClient);
  // What a record names by now, and what the delete of an open update is about to discard.
  const named = new Set(
    keepListsOf(await listEveryLocalPr()).keepPaths.map(normPath),
  );
  const discarded = beingDiscarded(queryClient);
  return rows.filter(
    (row) =>
      !named.has(normPath(row.worktreePath)) && !discarded.has(row.worktreeId),
  );
}

/** Reads the list again after a change, when it is on screen. Settles with the read that is the
 *  last one by then: react-query hands a wait for a replaced read on to its successor.
 *  `hasLanded` is for a write that took a row away: no read from before it may answer any more,
 *  not even while the list is switched off, when the invalidation would leave one running. */
async function restartRead(
  queryClient: QueryClient,
  repo: string,
  hasLanded = false,
) {
  const queryKey = keptResolvesKey(repo);
  const state = queryClient.getQueryState(queryKey);
  // Never read and not being read: no answer is older than the change.
  if (!state || (state.status === "pending" && state.fetchStatus === "idle"))
    return;
  // A first read under way can be older than the change, and an invalidation only joins one
  // that has no earlier answer.
  if (hasLanded || state.data === undefined)
    await queryClient.cancelQueries({ queryKey });
  await queryClient.invalidateQueries({ queryKey });
}

/**
 * The kept checkouts of `repo`, read once its clean-up pass has ended and again whenever the
 * list of its local pull requests was read again: every write of a record, a discard, a focus
 * refresh and the Refresh button all end in that. `isShown` is the one answer to whether there
 * is something to show: also what was read before a re-read that failed, and nothing while a
 * start runs or the pass hasn't ended, though `data` can hold an earlier answer then.
 */
export function useKeptResolves(repo: string) {
  const queryClient = useQueryClient();
  const endedFor = useResolvePass((s) => s.endedFor);
  const isStarting = useAnyResolveWorktreeStarting();
  const enabled = repo !== "" && endedFor === repo && !isStarting;
  const query = useQuery({
    queryKey: keptResolvesKey(repo),
    queryFn: () => readKeptResolves(queryClient, repo),
    networkMode: "always",
    staleTime: 0,
    // A read on its way to a retry doesn't say that it failed, and the effect below goes by
    // that.
    retry: false,
    ...rereadWhileUnread,
    enabled,
  });

  // A discard re-reads the records before it settles, so the read that this starts can still
  // leave out the checkout of one that fails.
  useEffect(
    () =>
      queryClient.getMutationCache().subscribe((event) => {
        if (event.type !== "updated" || event.action.type !== "error") return;
        const key = event.mutation.options.mutationKey;
        if (key?.[0] === DISCARDS_KEY[0] && key[1] === DISCARDS_KEY[1])
          void restartRead(queryClient, repo);
      }),
    [queryClient, repo],
  );

  const { dataUpdatedAt } = useLocalPrs(repo);
  const seen = useRef({ repo, dataUpdatedAt });
  useEffect(() => {
    const { current } = seen;
    if (current.repo === repo && current.dataUpdatedAt === dataUpdatedAt)
      return;
    seen.current = { repo, dataUpdatedAt };
    if (current.repo !== repo) return;
    // A reload that rejects has the lists read again, so a failed read that started over here
    // would do so without a pause. `rereadWhileUnread` tries it again.
    if (queryClient.getQueryState(keptResolvesKey(repo))?.status === "error")
      return;
    void restartRead(queryClient, repo);
  }, [queryClient, repo, dataUpdatedAt]);

  return {
    ...query,
    isShown: enabled && query.data !== undefined && query.data.length > 0,
  };
}

/** Ends the journal entries of starts that no record keeps and no checkout is left for. Best
 *  effort: a failure leaves them for the next clean-up. */
export async function closeAbandonedResolves(
  queryClient: QueryClient,
  repo: string,
  keepOpIds: string[],
): Promise<void> {
  const closed = await gitCloseAbandonedLocalPrUpdates(repo, keepOpIds).catch(
    () => 0,
  );
  if (closed === 0) return;
  void queryClient.invalidateQueries({
    queryKey: oplogCheckOptions(repo).queryKey,
  });
  void queryClient.invalidateQueries({ queryKey: ["repo", repo, "oplog"] });
}

export type RemoveKeptResolveVars = Pick<KeptResolve, "worktreePath" | "token">;

async function removeKeptResolve(
  queryClient: QueryClient,
  repo: string,
  { worktreePath, token }: RemoveKeptResolveVars,
): Promise<KeptRemovalStatus> {
  await resolveSweeps.settled();
  const remove = async () => {
    await reloadLocalPrs();
    const { keepPaths, keepOpIds } = keepListsOf(await listEveryLocalPr());
    // A record carries it on by now, so it is nothing for the user to remove here.
    if (keepPaths.map(normPath).includes(normPath(worktreePath)))
      return "changed";
    const { status } = await gitRemoveKeptResolve(
      repo,
      keepPaths,
      worktreePath,
      token,
    );
    // A start has its journal entry before its record, so the closer would end it.
    if (status === "removed" && !isResolveWorktreeStarting(queryClient))
      await closeAbandonedResolves(queryClient, repo, keepOpIds);
    return status;
  };
  const removal = remove();
  // A start that comes now waits until the closer is done with the entries it read.
  resolveSweeps.track(
    repo,
    removal.then(
      () => undefined,
      () => undefined,
    ),
  );
  let isRemoved = false;
  try {
    const status = await removal;
    isRemoved = status === "removed";
    return status;
  } finally {
    const reread = restartRead(queryClient, repo, isRemoved);
    if (!isRemoved) await reread;
  }
}

/** Deletes a kept checkout with the work in it, if it still is what the row showed. Unless it
 *  did, it settles once the list was read again. That read can take seconds, so after a removal
 *  the row can still be in the list. */
export function useRemoveKeptResolve(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: [KEPT_RESOLVE_WRITES_FAMILY, "remove", repo],
    mutationFn: (row: RemoveKeptResolveVars) =>
      removeKeptResolve(queryClient, repo, row),
    networkMode: "always",
  });
}

export interface ContinueKeptResolveVars {
  worktreePath: string;
  opId: string;
  title: string;
  body: string;
}

export type ContinueKeptResolveResult =
  | { status: "continued"; pr: LocalPr }
  /** The row is gone, or is another merge or update by now. */
  | { status: "changed" }
  /** A record names it by now, or still does and isn't open. */
  | { status: "taken"; by: Pick<LocalPr, "title" | "status"> }
  | {
      status: "settled";
      verdict: "merged" | "closed";
      base: string;
      head: string;
    };

/** The part of a record that carries `row` on, or null for a merge of no known kind. */
function pendingOf(
  { worktreePath, worktreeId }: KeptResolve,
  { kind, strategy, base, head, opId, journalRepo, startedAt }: KeptResume,
  message: string,
) {
  const work = {
    base,
    head,
    worktreePath,
    worktreeId,
    opId,
    journalRepo,
    startedAt,
  };
  if (kind === "update") return { pendingUpdate: work };
  return strategy && { pendingMerge: { ...work, strategy, message } };
}

async function createPrFromKeptResolve(
  queryClient: QueryClient,
  repo: string,
  { worktreePath, opId, title, body }: ContinueKeptResolveVars,
): Promise<ContinueKeptResolveResult> {
  await resolveSweeps.settled();
  let isContinued = false;
  try {
    const row = (await readKeptResolves(queryClient, repo)).find(
      (r) => r.worktreePath === worktreePath,
    );
    if (!row?.resume || row.resume.opId !== opId || row.isFolderGone)
      return { status: "changed" };
    // The message a local merge commits with, as LocalPrView writes it.
    const message = body.trim() ? `${title}\n\n${body}` : title;
    const pending = pendingOf(row, row.resume, message);
    if (!pending) return { status: "changed" };
    const { base, head } = row.resume;
    // `useReconcileLocalPrs` ends an open record of such a pair at once, and the clean-up then
    // discards the checkout of an ended update.
    const [state] = await gitBranchMergeStates(repo, [{ base, head }]);
    const verdict = reconcileVerdict(state);
    if (verdict) return { status: "settled", verdict, base, head };
    const written = await createResumedLocalPr(repo, {
      title,
      body,
      base,
      head,
      ...pending,
    });
    isContinued = "pr" in written;
    return "pr" in written
      ? { status: "continued", pr: written.pr }
      : { status: "taken", by: written.namedBy };
  } finally {
    await queryClient.invalidateQueries({ queryKey: localPrKey(repo) });
    const reread = restartRead(queryClient, repo, isContinued);
    if (!isContinued) await reread;
  }
}

/** Writes a new local pull request that carries a kept checkout on. Starts no automation: the
 *  branches are as they were. Settles once the pull requests were read again and, unless it wrote
 *  one, this list too: see {@link useRemoveKeptResolve}. */
export function useContinueKeptResolve(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: [KEPT_RESOLVE_WRITES_FAMILY, "continue", repo],
    mutationFn: (vars: ContinueKeptResolveVars) =>
      createPrFromKeptResolve(queryClient, repo, vars),
    networkMode: "always",
  });
}
