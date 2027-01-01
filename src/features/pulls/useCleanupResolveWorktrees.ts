import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { gitCleanupOrphanedResolveWorktrees } from "@/lib/git/api";
import {
  isResolveWorktreeStarting,
  type LocalPrUpdateDiscardVars,
  RESOLVE_WORKTREE_START_KEYS,
  resolveSweeps,
  useAnyResolveWorktreeStarting,
  useDiscardLocalPrUpdate,
} from "@/lib/git/queries";
import {
  closeAbandonedResolves,
  keptResolvesKey,
} from "@/lib/pulls/kept-resolves";
import {
  type LocalPr,
  listEveryLocalPr,
  openPendingUpdate,
  type PendingUpdate,
  reloadLocalPrs,
  takeUpdateDeletedHere,
  updateLocalPr,
} from "@/lib/pulls/local";
import { isOver, keepListsOf, namedIn } from "@/lib/pulls/named-resolves";
import { localPrKey, useLocalPrs } from "@/lib/pulls/queries";
import { useResolvePass } from "@/lib/stores/resolve-pass";

/** The open PRs' unfinished updates as one pass of the sweep saw them. */
export interface SeenUpdates {
  repo: string;
  updates: Map<string, PendingUpdate>;
}

const discardOf = (
  id: string | null,
  update: PendingUpdate,
  head: string,
): LocalPrUpdateDiscardVars => ({
  id,
  head,
  worktreePath: update.worktreePath,
  worktreeId: update.worktreeId,
  opId: update.opId,
  journalRepo: update.journalRepo,
});

/**
 * The unfinished updates a loaded list shows to be abandoned, and the open ones to
 * compare the next list against:
 * - a closed or merged PR that still carries the field: a well-formed field is
 *   discarded under its record id and the record's own head (a branch rename rewrites
 *   an OPEN record's head, never the field, and leaves closed records as they are);
 *   one too malformed to name a worktree is listed in
 *   `clears`, to be dropped from the record with nothing to remove;
 * - an open update in `seen` whose PR is gone from this list: with a null id and the
 *   head it was stored with, since no record is left. The list can't tell a deleted PR
 *   from a lost file.
 * The caller asks the other records before it discards either.
 * `seen` from another repository discards nothing, an open PR whose field simply cleared
 * was finished or discarded by its own flow, and a record whose status is missing or no
 * known word says nothing about its update.
 */
export function staleUpdateDiscards(
  seen: SeenUpdates | null,
  repoPath: string,
  prs: LocalPr[],
): {
  discards: LocalPrUpdateDiscardVars[];
  clears: string[];
  seen: SeenUpdates;
} {
  const discards: LocalPrUpdateDiscardVars[] = [];
  const clears: string[] = [];
  const updates = new Map<string, PendingUpdate>();
  for (const pr of prs) {
    if (pr.status === "open") {
      const update = openPendingUpdate(pr);
      if (update) updates.set(pr.id, update);
      continue;
    }
    if (!isOver(pr)) continue;
    if (pr.pendingUpdate === undefined) continue;
    // The field's shape is judged as the open read would judge it.
    const stale = openPendingUpdate({ ...pr, status: "open" });
    if (stale) discards.push(discardOf(pr.id, stale, pr.head));
    else clears.push(pr.id);
  }
  if (seen?.repo === repoPath) {
    const listed = new Set(prs.map((pr) => pr.id));
    for (const [id, update] of seen.updates)
      if (!listed.has(id)) discards.push(discardOf(null, update, update.head));
  }
  return { discards, clears, seen: { repo: repoPath, updates } };
}

/** Keeps what any record's paused merge and the update of any that isn't closed or merged
 *  name, whichever repository it is stored under: a relocate whose move was refused leaves
 *  the open one's records under its old location, and what other repositories' records name
 *  isn't registered here. What no record names, the commands judge by the worktree itself.
 *  False when `current` turned false before an IPC: a start began, or the repository
 *  switched, during the reads, so the keep-lists are stale and the rest of the pass is
 *  left undone. Rejects when the records can't be read. */
async function sweepResolveWorktrees(
  queryClient: QueryClient,
  repoPath: string,
  current: () => boolean,
): Promise<boolean> {
  const { keepPaths, keepOpIds } = keepListsOf(await listEveryLocalPr());
  if (!current()) return false;
  await gitCleanupOrphanedResolveWorktrees(repoPath, keepPaths).catch(
    () => undefined,
  );
  if (!current()) return false;
  await closeAbandonedResolves(queryClient, repoPath, keepOpIds);
  return true;
}

interface SweepWindow {
  repo: string;
  since: number;
  requested: boolean;
}

const isPassRunning = (passes: Set<{ repo: string }>, repo: string) =>
  [...passes].some((pass) => pass.repo === repo);

/**
 * Reclaims what a local PR's conflict resolution leaves behind. Three behaviours, all
 * idle while no repository is open (`repoPath` is "") or the PR list hasn't loaded:
 *
 * - ONCE per repo open, the worktree sweep. The command removes every hidden
 *   `gd-resolve-*` worktree outside the keep-list (each paused merge's worktree plus
 *   the unfinished update's of each PR that isn't closed or merged, whichever repository
 *   the record is stored under) that has nothing unfinished in it, since a damaged or lost
 *   list names none, and, keep-list free, every remote `gd-pr-resolve-*` worktree holding nothing;
 *   then the journal closer ends this checkout's unfinished update entries whose op id no
 *   such record keeps, and its paused merge entries whose op id no record keeps, of any
 *   repository, unless a worktree that is still there can be theirs. The keep-list comes
 *   ONLY from the read of every record that follows a store reload and a list read this
 *   hook requested, once the repo opened and after the last moment a local-PR update or
 *   into-base merge start was in flight in this window, under any checkout key: a cached
 *   list, a read from before a start wrote its record, or the store's copy from before
 *   the reload would leave out a live worktree.
 *   A start in this window waits out a pass in flight, and a pass that sees a start
 *   begin abandons before its next IPC and asks again. A failed reload or read skips
 *   the sweep for this open (an empty keep-list spares only what shows unfinished work).
 *   Residual: a second window's in-flight start is invisible here. Its worktree goes only
 *   if the merge had written nothing there by the command's second look, the one it takes
 *   once it holds the worktree lock; the cost is a failed start, never resolved work.
 * - On EVERY loaded list, a PR that stopped being open with its update still on
 *   record (closed or merged by a route outside the view) has that update discarded
 *   ({@link staleUpdateDiscards}), unless a record under any key that isn't closed or
 *   merged names it too. An open update whose PR left the list is discarded,
 *   with no record to clear, only when this window deleted the record that named the
 *   update and no record under any key still names it: a lost or older file, a relocate,
 *   or a git that can't tell the repository takes records off this list too. Every
 *   window discards for its own deletes. One delete allows one discard, and none once a
 *   list read after it shows the update again. Each worktree is handed to a discard once,
 *   until an open record names it again.
 * - A closed PR's field too malformed to name a worktree is dropped from the record,
 *   once per PR.
 *
 * It also says when the sweep is over for this visit (`useResolvePass`), done or skipped,
 * since the list of kept checkouts must not show what a pass may still take, an earlier
 * visit's included. Only for the repository that is open, and not once the hook is gone.
 *
 * Best-effort: errors are swallowed and nothing toasts. Mount once per repo.
 */
export function useCleanupResolveWorktrees(repoPath: string) {
  const queryClient = useQueryClient();
  const prs = useLocalPrs(repoPath);
  const starting = useAnyResolveWorktreeStarting();
  const { mutateAsync: discardUpdate } = useDiscardLocalPrUpdate(
    repoPath,
    localPrKey(repoPath),
  );
  // The window whose pass is this open's. Set ahead of its commands, so they can still run.
  const swept = useRef<SweepWindow | null>(null);
  // The read the sweep may use must be requested after `since`: a new object per
  // window, so a continuation whose window moved on recognises itself as stale.
  const fresh = useRef<SweepWindow | null>(null);
  const passes = useRef(new Set<{ repo: string }>());
  const request = useRef<(() => void) | null>(null);
  const seen = useRef<SeenUpdates | null>(null);
  const handed = useRef(new Set<string>());
  const openRepo = useRef(repoPath);
  const cleared = useRef(new Set<string>());
  /** The repository whose pass may say that it ended; null once the hook is gone. */
  const endsFor = useRef<string | null>(null);
  const { isSuccess, data, refetch } = prs;

  // First, so that no effect below can end the pass before this clears it.
  useEffect(() => {
    const { clear, end } = useResolvePass.getState();
    clear();
    // What an earlier visit read must not show before this one's read.
    queryClient.removeQueries({ queryKey: keptResolvesKey(repoPath) });
    // Back before another repository's pass began: this one's may be over already. One that
    // still runs says so itself, or the one that follows it does.
    if (
      repoPath &&
      swept.current?.repo === repoPath &&
      !isPassRunning(passes.current, repoPath)
    )
      end(repoPath);
    endsFor.current = repoPath;
    return () => {
      endsFor.current = null;
      clear();
    };
  }, [repoPath, queryClient]);

  useEffect(() => {
    const startsInFlight = () =>
      starting || isResolveWorktreeStarting(queryClient);
    const sweepWhenFresh = () => {
      if (!repoPath) return;
      if (fresh.current?.repo !== repoPath)
        fresh.current = { repo: repoPath, since: Date.now(), requested: false };
      if (
        startsInFlight() ||
        !isSuccess ||
        swept.current?.repo === repoPath ||
        fresh.current.requested
      )
        return;
      const token = fresh.current;
      token.requested = true;
      const current = () => fresh.current === token && !startsInFlight();
      const sweep = async () => {
        // The store serves its in-memory copy, so another instance's records reach
        // the read only through a reload; a failed one skips this open's sweep.
        try {
          await reloadLocalPrs();
        } catch {
          if (current()) swept.current = token;
          return;
        }
        if (!current() || swept.current?.repo === repoPath) return;
        // Cancels a read in flight from before the reload.
        const result = await refetch();
        if (!current() || swept.current?.repo === repoPath) return;
        // A read cancelled back to its earlier answer resolves with data from before
        // `since`, which this window never requested: ask again.
        if (result.isSuccess && result.dataUpdatedAt <= token.since) {
          token.requested = false;
          request.current?.();
          return;
        }
        swept.current = token;
        // A failed list read skips this open's sweep rather than guess a keep-list.
        if (!result.isSuccess) return;
        const done = await sweepResolveWorktrees(
          queryClient,
          repoPath,
          current,
        ).catch(() => true);
        if (done) return;
        // A start began or the repository switched mid-pass: this open is still
        // unswept, so ask again (the request waits until no start is in flight). A later
        // pass's mark stays: taken back, nothing would say that pass's end.
        if (swept.current === token) swept.current = null;
        request.current?.();
      };
      const running = { repo: repoPath };
      passes.current.add(running);
      const pass = sweep().then(() => {
        passes.current.delete(running);
        // A pass that gave way took its mark back, and a later one follows it. An earlier visit's
        // can run beside this one's: the last to end says it. One whose hook is gone would write
        // over what another hook's pass says.
        if (
          swept.current?.repo === repoPath &&
          endsFor.current === repoPath &&
          !isPassRunning(passes.current, repoPath)
        )
          useResolvePass.getState().end(repoPath);
      });
      // Starts wait this out before their command runs (`resolveSweeps`).
      resolveSweeps.track(repoPath, pass);
    };
    request.current = sweepWhenFresh;
    sweepWhenFresh();
  }, [repoPath, starting, isSuccess, refetch, queryClient]);

  // A start's `added` and `updated` events (begun, and every state change up to its
  // settle) each open a new window: no read requested before it may supply the
  // keep-list. Observer and removal events change nothing a list read could miss.
  useEffect(
    () =>
      queryClient.getMutationCache().subscribe((event) => {
        if (event.type !== "added" && event.type !== "updated") return;
        const key = event.mutation?.options.mutationKey;
        const isStart = RESOLVE_WORKTREE_START_KEYS.some(
          (start) => key?.[0] === start[0] && key[1] === start[1],
        );
        if (!isStart || !fresh.current) return;
        fresh.current = {
          repo: fresh.current.repo,
          since: Date.now(),
          requested: false,
        };
        request.current?.();
      }),
    [queryClient],
  );

  useEffect(() => {
    openRepo.current = repoPath;
    if (!repoPath || !isSuccess || data === undefined) return;
    // One read for the whole pass: the file can hold every repository's records.
    let read: Promise<LocalPr[]> | undefined;
    const everyRecord = () => {
      read ??= listEveryLocalPr();
      return read;
    };
    /** Whether no record names the update of a record that was deleted here, and of an ended
     *  one, whether none does that isn't ended itself. The discard goes to the repository that
     *  is open when it starts, so a switch meanwhile is a no. */
    const isNobodys = async (vars: LocalPrUpdateDiscardVars) => {
      const every = await everyRecord();
      const isNamed = (pr: LocalPr) =>
        (vars.id === null || !isOver(pr)) &&
        (namedIn(pr.pendingUpdate, "opId").includes(vars.opId) ||
          namedIn(pr.pendingUpdate, "worktreePath").includes(
            vars.worktreePath,
          ));
      return openRepo.current === repoPath && !every.some(isNamed);
    };
    const discard = async (vars: LocalPrUpdateDiscardVars) => {
      if (!(await isNobodys(vars).catch(() => false)))
        // The next list that differs asks again: for an ended PR that is still on it, and for
        // a deleted one that came back, whose second delete leaves a new mark.
        handed.current.delete(vars.worktreeId);
      else await discardUpdate(vars);
    };
    const pass = staleUpdateDiscards(seen.current, repoPath, data);
    seen.current = pass.seen;
    // An open record that names an update proves that it is back after an earlier discard of it.
    for (const { worktreeId } of pass.seen.updates.values())
      handed.current.delete(worktreeId);
    for (const vars of pass.discards) {
      if (vars.id === null && !takeUpdateDeletedHere(vars.worktreeId)) continue;
      if (handed.current.has(vars.worktreeId)) continue;
      handed.current.add(vars.worktreeId);
      discard(vars).catch(() => undefined);
    }
    for (const id of pass.clears) {
      const key = `${repoPath}\n${id}`;
      if (cleared.current.has(key)) continue;
      cleared.current.add(key);
      void updateLocalPr(repoPath, id, (cur) =>
        cur.status === "open" ? cur : { ...cur, pendingUpdate: undefined },
      )
        .catch(() => undefined)
        .then(() =>
          queryClient.invalidateQueries({ queryKey: localPrKey(repoPath) }),
        );
    }
  }, [repoPath, isSuccess, data, discardUpdate, queryClient]);
}
