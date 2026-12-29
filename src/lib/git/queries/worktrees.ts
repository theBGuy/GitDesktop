import {
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { releaseFolder } from "@/features/terminal/session-shells";
import { REPO_SHELL_GC_TIME } from "@/lib/query-cache-times";
import {
  addUserWorktree,
  listUserWorktrees,
  lockWorktree,
  moveUserWorktree,
  repairWorktrees,
  unlockWorktree,
} from "../worktree";
import { repoKeys } from "./core";
import { useRepoMutation } from "./internal";

export const worktreeKey = (repo: string) =>
  ["repo", repo, "user-worktrees"] as const;

/** Shared so an imperative `fetchQuery` on this key can't run under different
 *  options than the hook: a local `git worktree list` read, and react-query's
 *  default "online" mode parks the fetch whenever the OS reports no connection —
 *  a parked query is neither loading nor errored, so a consumer awaiting one
 *  waits forever. It asks for no cleanup, since opening a repository runs it and
 *  a prune would forget a worktree on an unplugged drive for good. */
export function userWorktreesOptions(repo: string) {
  return {
    queryKey: worktreeKey(repo),
    queryFn: () => listUserWorktrees(repo, { prune: false }),
    networkMode: "always" as const,
    gcTime: REPO_SHELL_GC_TIME,
  };
}

/** The cleaning queries whose last answer a write overtook. Beside the cache, since a
 *  read that succeeds clears the stale mark that the write left on it. */
const overtakenCleanups = new WeakSet<object>();

/** The same list read with the backend's cleanup of missing worktrees first: git
 *  counts a missing worktree's branch as in use. Only imperative fetches take it,
 *  from a surface's opening or a press: an observer would prune on any refetch,
 *  on a timer or a refocus. Filed under {@link worktreeKey} so every invalidation
 *  of the list marks it stale. Its answer becomes the visible list, unless that
 *  list changed meanwhile. An opening and a branch row's checkout may reuse one
 *  under 30 s old; a write never does: see {@link clearMissingWorktrees}. */
export function cleanedUserWorktreesOptions(repo: string) {
  return {
    queryKey: [...worktreeKey(repo), "cleaned"] as const,
    queryFn: async ({ client }: { client: QueryClient }) => {
      const queryKey = worktreeKey(repo);
      const cleanup = findCleanup(client, repo);
      // This read answers for every write so far, so only a later one marks it.
      cleanup?.setState({ isInvalidated: false });
      const landed = () => client.getQueryState(queryKey)?.dataUpdateCount ?? 0;
      const before = landed();
      const rows = await listUserWorktrees(repo, { prune: true });
      if (cleanup?.state.isInvalidated) overtakenCleanups.add(cleanup);
      else if (cleanup) overtakenCleanups.delete(cleanup);
      const list = client.getQueryState(queryKey);
      const isReading = list !== undefined && list.fetchStatus !== "idle";
      // A look that landed, or a write that marked the list stale, can know more than
      // these rows, so the list reads again instead.
      const isOvertaken = landed() !== before || list?.isInvalidated === true;
      if (!isOvertaken || list?.data === undefined)
        client.setQueryData(queryKey, rows);
      // A look still running can have begun before the prune: only a new one may land
      // last. react-query replaces it only over data, and unobserved only on "all".
      // `exact`, or this cleanup could cancel and restart itself, pruning each time.
      if (isOvertaken || isReading)
        void client.invalidateQueries({
          queryKey,
          exact: true,
          refetchType: isReading ? "all" : "active",
        });
      return rows;
    },
    networkMode: "always" as const,
    // A retry waits while the window is hidden and would prune on its return.
    retry: false,
    gcTime: REPO_SHELL_GC_TIME,
  };
}

const findCleanup = (client: QueryClient, repo: string) =>
  client
    .getQueryCache()
    .find({ queryKey: cleanedUserWorktreesOptions(repo).queryKey });

/** How old a worktree list the hooks (and the shell warm-up) may serve. Never in
 *  {@link userWorktreesOptions} or {@link cleanedUserWorktreesOptions}: the reopen
 *  redirect and the branch menu's switch spread those into an imperative
 *  fetchQuery that must always fetch. */
export const USER_WORKTREES_STALE_TIME = 30_000;

/** The repo's user-facing worktrees (session worktrees filtered out by the
 *  backend). `enabled` gates the fetch to the surface asking for it — the
 *  manager, the branch switcher and its cleanup dialog, the branch pickers;
 *  the repo header reads it ungated for the worktree subtitle. It never cleans
 *  up; {@link useWorktreeCleanup} does, as a surface opens. */
export function useUserWorktrees(repo: string, enabled = true) {
  return useQuery({
    ...userWorktreesOptions(repo),
    enabled: enabled && Boolean(repo),
    // The header observes this key on every open repo, so without a staleTime
    // the window-focus refetch re-spawns `git worktree list` on each Alt-Tab
    // back (mutations invalidate the key regardless). Every hook consumer shares
    // the bound and opens on data up to 30s old, so only external git changes
    // ride the window.
    staleTime: USER_WORKTREES_STALE_TIME,
  });
}

/** Runs {@link cleanedUserWorktreesOptions} once as a surface that acts on
 *  branches or worktrees opens (`enabled`), when {@link isWorktreeCleanupDue}. It
 *  only keeps the surface's first press quick: a write cleans
 *  up itself. A repository that a switch landed under the open surface was opened
 *  by nobody, so nothing runs for it until the surface closes. */
export function useWorktreeCleanup(repo: string, enabled = true): void {
  const queryClient = useQueryClient();
  // A ref, since an `<Activity>` show replays the effect over an open surface.
  const openingHandled = useRef(false);
  useEffect(() => {
    if (!enabled) openingHandled.current = false;
    // An empty path is no opening: the first repository to arrive is.
    else if (repo && !openingHandled.current) {
      openingHandled.current = true;
      if (isWorktreeCleanupDue(queryClient, repo))
        void queryClient.prefetchQuery({
          ...cleanedUserWorktreesOptions(repo),
          staleTime: 0,
        });
    }
  }, [queryClient, repo, enabled]);
}

/** Whether an opening sends a cleanup and a row click waits for one: none has
 *  succeeded within 30 s with no write since it was sent, or one is running. */
export function isWorktreeCleanupDue(
  queryClient: QueryClient,
  repo: string,
): boolean {
  const query = findCleanup(queryClient, repo);
  return (
    query === undefined ||
    query.state.fetchStatus !== "idle" ||
    query.state.status !== "success" ||
    query.isStaleByTime(USER_WORKTREES_STALE_TIME) ||
    overtakenCleanups.has(query)
  );
}

/** The cleanup right before a write that needs a missing worktree's branch or
 *  folder free, however fresh the last one is: one that began after this call, which
 *  writes started together share. Never rejects: git's own refusal of the write
 *  still names what is in the way. */
export async function clearMissingWorktrees(
  queryClient: QueryClient,
  repo: string,
): Promise<void> {
  await worktreeCleanupSettled(queryClient, repo);
  try {
    await queryClient.fetchQuery({
      ...cleanedUserWorktreesOptions(repo),
      staleTime: 0,
    });
  } catch {
    // The write that follows answers for itself.
  }
}

/** Joins a cleanup this window is running, and starts none: the backend skips a
 *  prune while another holds its lock. Never rejects. For a caller that checks
 *  between this and its own pruning read, as the branch delete does. */
export async function worktreeCleanupSettled(
  queryClient: QueryClient,
  repo: string,
): Promise<void> {
  const options = cleanedUserWorktreesOptions(repo);
  const state = queryClient.getQueryState(options.queryKey);
  if (state?.fetchStatus !== "fetching") return;
  try {
    // Always stale, so it joins the running read over a cached answer.
    await queryClient.fetchQuery({ ...options, staleTime: 0 });
  } catch {
    // The write that follows answers for itself.
  }
}

/** How many peek reads may run at once: a recents list paints a hint per
 *  remembered row and each read spawns `git worktree list`, so many such rows
 *  must not burst. */
const PEEK_READ_CONCURRENCY = 3;
let peekReadsRunning = 0;
const peekReadQueue: (() => void)[] = [];

/** Runs `read` in a free peek slot, first come first served. A finished read
 *  hands its slot straight to the oldest waiter, so the count never dips. Only a
 *  read that WAITED calls `signal`, once its slot arrives, and passes the slot on
 *  unrun if it aborted; a read started at once never touches it. */
async function withPeekReadSlot<T>(
  read: () => Promise<T>,
  signal?: () => AbortSignal | undefined,
): Promise<T> {
  let waited = false;
  if (peekReadsRunning < PEEK_READ_CONCURRENCY) peekReadsRunning++;
  else {
    waited = true;
    await new Promise<void>((resolve) => peekReadQueue.push(resolve));
  }
  try {
    const aborted = waited ? signal?.() : undefined;
    if (aborted?.aborted) {
      throw aborted.reason ?? new DOMException("Aborted", "AbortError");
    }
    return await read();
  } finally {
    const next = peekReadQueue.shift();
    if (next) next();
    else peekReadsRunning--;
  }
}

/** The same read as {@link userWorktreesOptions} behind the limiter above, for a
 *  surface that paints many repositories at once (a recents row hint). Keyed
 *  under {@link worktreeKey} so every invalidation of the list reaches it too.
 *  While a read is queued for a slot: an explicit `cancelQueries`, or an
 *  invalidate's `cancelRefetch` over a query that already has data (a data-less
 *  fetch is deduped instead), skips its spawn when the slot arrives, while its
 *  observers merely unmounting fires no abort, so that alone never skips it. A
 *  read that waited reads the signal at slot arrival, so if its observers leave
 *  while it runs, react-query reverts the fetch and discards the result. A read
 *  started at once never reads the signal, so an unmount never discards its
 *  spawn. */
export function userWorktreesPeekOptions(repo: string) {
  return {
    queryKey: [...worktreeKey(repo), "no-prune"] as const,
    queryFn: (context?: { signal?: AbortSignal }) =>
      withPeekReadSlot(
        () => listUserWorktrees(repo, { prune: false }),
        () => context?.signal,
      ),
    networkMode: "always" as const,
    gcTime: REPO_SHELL_GC_TIME,
  };
}

/** {@link userWorktreesPeekOptions} as a hook, under the same staleTime as
 *  {@link useUserWorktrees}. */
export function useUserWorktreesPeek(repo: string, enabled = true) {
  return useQuery({
    ...userWorktreesPeekOptions(repo),
    enabled: enabled && Boolean(repo),
    staleTime: USER_WORKTREES_STALE_TIME,
  });
}

/** Creates a user worktree. Invalidates the worktree list, branches and their
 *  divergence (a new branch may have been created). */
export function useAddUserWorktree(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    async (args: {
      path: string;
      branch: string;
      newBranch: boolean;
      baseRef?: string;
    }) => {
      await clearMissingWorktrees(queryClient, repo);
      return addUserWorktree(
        repo,
        args.path,
        args.branch,
        args.newBranch,
        args.baseRef,
      );
    },
    {
      invalidate: [
        worktreeKey(repo),
        repoKeys.branches(repo),
        ["repo", repo, "divergence"],
      ],
      // Local worktree write — never park it offline.
      networkMode: "always",
    },
  );
}

/** Renames (moves) a user worktree to a new path. Whatever runs inside stops
 *  first, since a live process holds the folder; a refused move still leaves it
 *  stopped. The forget keys on the OLD path, where those runs were recorded. */
export function useMoveUserWorktree(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    async (args: { from: string; to: string }) => {
      // Ahead of the release, so nothing is stopped while this waits.
      await clearMissingWorktrees(queryClient, repo);
      const release = await releaseFolder(args.from);
      try {
        await moveUserWorktree(repo, args.from, args.to);
        await release.forget();
      } finally {
        release.done();
      }
    },
    {
      invalidate: [worktreeKey(repo)],
      // Local worktree write — never park it offline.
      networkMode: "always",
    },
  );
}

/** Locks a user worktree (optionally with a reason). */
export function useLockUserWorktree(repo: string) {
  return useRepoMutation(
    repo,
    (args: { path: string; reason?: string }) =>
      lockWorktree(repo, args.path, args.reason),
    {
      invalidate: [worktreeKey(repo)],
      // Local worktree write — never park it offline.
      networkMode: "always",
    },
  );
}

/** Unlocks a user worktree. */
export function useUnlockUserWorktree(repo: string) {
  return useRepoMutation(repo, (path: string) => unlockWorktree(repo, path), {
    invalidate: [worktreeKey(repo)],
    // Local worktree write — never park it offline.
    networkMode: "always",
  });
}

/** Repairs worktree links after the repo folder was moved or renamed. */
export function useRepairWorktrees(repo: string) {
  return useRepoMutation(repo, (_: void) => repairWorktrees(repo), {
    invalidate: [worktreeKey(repo)],
    // Local worktree write — never park it offline.
    networkMode: "always",
  });
}
