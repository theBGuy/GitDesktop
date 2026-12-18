import type { QueryClient } from "@tanstack/react-query";

/** Per QueryClient, keyed on the raw checkout path, as the read overlays that
 *  consult it are: a sibling worktree of the same repository counts its own. */
const epochs = new WeakMap<QueryClient, Map<string, number>>();

/** How many times an in-app remote write (set-url, add, remove, fork) has
 *  started or settled for this checkout; zero until the first starts. A record
 *  minted under another value describes a remote the checkout may no longer
 *  point at. */
export function remoteEpochOf(queryClient: QueryClient, repo: string): number {
  return epochs.get(queryClient)?.get(repo) ?? 0;
}

/** Called when a remote write starts and again on every settle, success or
 *  failure: the command changes the remote before its call returns, and a
 *  failed write can still have changed it. A bump is never free: it ends the
 *  read overlays, keeps a label create settling after it out of the list, and
 *  makes an open detail label picker apply nothing at close. Only ever
 *  increments. */
export function noteRemoteChanged(
  queryClient: QueryClient,
  repo: string,
): void {
  let byRepo = epochs.get(queryClient);
  if (!byRepo) {
    byRepo = new Map();
    epochs.set(queryClient, byRepo);
  }
  byRepo.set(repo, (byRepo.get(repo) ?? 0) + 1);
}
