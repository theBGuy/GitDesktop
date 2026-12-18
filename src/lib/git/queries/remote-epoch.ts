import type { QueryClient } from "@tanstack/react-query";

/** Per QueryClient, keyed on the raw checkout path, as the read overlays that
 *  consult it are: a sibling worktree of the same repository counts its own. */
const epochs = new WeakMap<QueryClient, Map<string, number>>();

/** Per QueryClient and checkout, the in-app remote writes running now. */
const running = new WeakMap<QueryClient, Map<string, number>>();

function byRepo(
  store: WeakMap<QueryClient, Map<string, number>>,
  queryClient: QueryClient,
): Map<string, number> {
  let map = store.get(queryClient);
  if (!map) {
    map = new Map();
    store.set(queryClient, map);
  }
  return map;
}

/** How many times an in-app remote write (set-url, add, remove, fork) has
 *  started or settled for this checkout; zero until the first starts. A record
 *  minted under another value describes a remote the checkout may no longer
 *  point at. */
export function remoteEpochOf(queryClient: QueryClient, repo: string): number {
  return epochs.get(queryClient)?.get(repo) ?? 0;
}

/** Whether the checkout's remote is the one an `epoch` read described: the
 *  epoch is unchanged AND no in-app remote write runs now. A continuation that
 *  captured the epoch tests it here, never by its own compare: a write that
 *  starts before the capture and settles after the check leaves one epoch on
 *  both sides while it may already have changed the remote. */
export function remoteUnchangedSince(
  queryClient: QueryClient,
  repo: string,
  epoch: number,
): boolean {
  return (
    remoteEpochOf(queryClient, repo) === epoch &&
    (running.get(queryClient)?.get(repo) ?? 0) === 0
  );
}

/** Starts an in-app remote write: bumps the checkout's remote epoch and counts
 *  the write as running. Returns its settle, the only way to end it, which
 *  bumps the epoch again and stops counting it; a second call does nothing, so
 *  the running count can't go unbalanced. Both edges bump because the command
 *  changes the remote before its call returns, and a failed write can still
 *  have changed it. A bump is never free: it ends the read overlays, refuses
 *  a label create or edit drafted before it and not yet sent (each carries its
 *  epoch), keeps a label create settling after it out of the list, and makes
 *  an open detail label picker apply nothing at close. */
export function beginRemoteWrite(
  queryClient: QueryClient,
  repo: string,
): () => void {
  const counts = byRepo(epochs, queryClient);
  const inFlight = byRepo(running, queryClient);
  counts.set(repo, (counts.get(repo) ?? 0) + 1);
  inFlight.set(repo, (inFlight.get(repo) ?? 0) + 1);
  let settled = false;
  return () => {
    if (settled) return;
    settled = true;
    counts.set(repo, (counts.get(repo) ?? 0) + 1);
    const left = (inFlight.get(repo) ?? 0) - 1;
    if (left > 0) inFlight.set(repo, left);
    else inFlight.delete(repo);
  };
}

/** `write` between {@link beginRemoteWrite} and its settle, which runs on
 *  every outcome, a synchronous throw included. */
export async function trackRemoteWrite<T>(
  queryClient: QueryClient,
  repo: string,
  write: () => Promise<T>,
): Promise<T> {
  const settle = beginRemoteWrite(queryClient, repo);
  try {
    return await write();
  } finally {
    settle();
  }
}
