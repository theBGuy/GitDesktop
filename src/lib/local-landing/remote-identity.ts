/**
 * A checkout's remote identity (host, path, web authority) as a cached local
 * read, for what a fork clone's row or card may promise ahead of the open.
 */
import {
  type QueryClient,
  queryOptions,
  useQueries,
} from "@tanstack/react-query";
import { useCallback } from "react";
import { repoOriginPath } from "@/lib/git/api";
import type { RemoteLens, RepoOrigin } from "@/lib/git/types";
import { REPO_SHELL_WARM_STALE_MS } from "@/lib/query-cache-times";
import type { RecentRepo } from "@/lib/settings/api";
import { asForgeProvider } from "./match";

/** The recents a parent's item can match on the upstream side and whose
 *  `upstream` read can matter: the probe recorded each as a fork and named its
 *  parent, and its stored provider is GitHub or unknown, since a fork clone
 *  lands only on GitHub (`openKind` answers any other provider unread). */
export function forkClonePaths(recents: readonly RecentRepo[]): string[] {
  return recents
    .filter((r) => {
      const stored = asForgeProvider(r.provider);
      return (
        r.isFork === true &&
        !!r.forkParent &&
        (stored === null || stored === "github")
      );
    })
    .map((r) => r.path);
}

/** Under the repo subtree, so a remote edit's invalidation re-reads it. A
 *  local git read: it must not park offline. */
export function remoteIdentityOptions(path: string, remote: RemoteLens) {
  return queryOptions({
    queryKey: ["repo", path, "remote-identity", remote] as const,
    queryFn: () => repoOriginPath(path, remote),
    networkMode: "always",
    staleTime: REPO_SHELL_WARM_STALE_MS,
  });
}

/** A path's remote identity, undefined while no read has answered. */
export type RemoteIdentityOf = (path: string) => RepoOrigin | undefined;

/** The click-time twin of {@link useRemoteIdentities}: the cached answer, read
 *  without subscribing. */
export function cachedRemoteIdentity(
  queryClient: QueryClient,
  remote: RemoteLens,
): RemoteIdentityOf {
  return (path) =>
    queryClient.getQueryData(remoteIdentityOptions(path, remote).queryKey);
}

/**
 * Each path's `remote` identity, as a reader: undefined until a read has data
 * (pending and failed alike). The reader keeps its identity until an answer
 * changes, so it can sit in a memo's deps; `paths` must be stable for that too.
 */
export function useRemoteIdentities(
  paths: readonly string[],
  remote: RemoteLens,
  enabled: boolean,
): (path: string) => RepoOrigin | undefined {
  // Explicit: `useQueries` re-runs `combine` whenever its identity changes, and
  // the reader's identity is part of this hook's contract.
  const combine = useCallback(
    (results: { data?: RepoOrigin }[]) => {
      const answers = new Map<string, RepoOrigin>();
      results.forEach((r, i) => {
        if (r.data !== undefined) answers.set(paths[i], r.data);
      });
      return (path: string) => answers.get(path);
    },
    [paths],
  );
  return useQueries({
    queries: paths.map((path) => ({
      ...remoteIdentityOptions(path, remote),
      enabled,
    })),
    combine,
  });
}
