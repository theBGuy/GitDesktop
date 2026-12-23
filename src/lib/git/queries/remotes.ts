import {
  type MutationCache,
  type Query,
  type QueryClient,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback } from "react";
import {
  REPO_SHELL_GC_TIME,
  REPO_SHELL_WARM_STALE_MS,
} from "@/lib/query-cache-times";
import { COLD_START_NO_GH } from "@/lib/test-mode";
import * as api from "../api";
import { peekRepoIdentity } from "../repo-identity";
import { repoKeys, useRepoIdentity } from "./core";
import { useMutationCacheSnapshot, useRepoMutation } from "./internal";
import {
  type PendingPublish,
  PUBLISH_REPO_KEY,
  pendingMutationEntries,
  pendingPublishesFor,
  publishHoldsBranch,
  publishRepoKey,
} from "./pr-writes";
import { repoLabelsKeyPrefix } from "./prs";
import { recheckRunsAfterPush } from "./push-writes";
import { trackRemoteWrite } from "./remote-epoch";

export function remotesOptions(repo: string) {
  return {
    queryKey: ["repo", repo, "remotes"] as const,
    queryFn: () => api.gitRemotes(repo),
    // Local reads must not park on react-query's default "online" mode offline;
    // the same holds for every `networkMode` in this file.
    networkMode: "always" as const,
    staleTime: REPO_SHELL_WARM_STALE_MS,
    gcTime: REPO_SHELL_GC_TIME,
  };
}

/** How often a remotes read that failed with nothing loaded retries: it is
 *  otherwise re-read only by a repo write or a window focus, and the sync bar
 *  and the forge panel hold until it answers. */
const REMOTES_FAILED_RETRY_MS = 10_000;

/** The error-only poll rides the hook, never `remotesOptions`: the repo-shell
 *  warm-up spreads those, and a repo nobody observes must not keep polling. */
export function useRemotes(repo: string) {
  return useQuery({
    ...remotesOptions(repo),
    refetchInterval: (query) =>
      query.state.data === undefined && query.state.errorUpdateCount > 0
        ? REMOTES_FAILED_RETRY_MS
        : false,
    refetchIntervalInBackground: false,
  });
}

/** Matches the cached remotes of `repo`'s sibling worktrees: another checkout
 *  whose repository identity is `repo`'s. Identities are peeked when it runs
 *  (never resolved), and one this session never learned, on either side, counts
 *  as a sibling, as does the raw-path fallback (repo-identity.ts: an identity
 *  equal to its path is none): a missed one keeps a stale no-origin answer, an
 *  extra one costs a local re-read. */
function siblingRemotesOf(repo: string, identity: string | undefined) {
  return (q: Query): boolean => {
    const [root, path, kind] = q.queryKey;
    if (root !== "repo" || path === repo || kind !== "remotes") return false;
    const own = identity ?? peekRepoIdentity(repo);
    if (own === undefined || own === repo || typeof path !== "string")
      return true;
    const theirs = peekRepoIdentity(path);
    return theirs === undefined || theirs === path || theirs === own;
  };
}

interface PublishArgs {
  provider: "github" | "gitlab" | "bitbucket";
  name: string;
  isPrivate: boolean;
  description: string;
  homepage: string;
  topics: string[];
  /** Bitbucket only — the workspace the repo is created under. */
  workspace?: string;
}

/** The branch a publish of `repo` pushes, from this checkout's cached status at
 *  the press; null while that is unread or HEAD is detached. */
function publishingBranch(queryClient: QueryClient, repo: string) {
  const head = queryClient.getQueryData<
    Awaited<ReturnType<typeof api.gitStatus>>
  >(repoKeys.status(repo))?.branch;
  return head && !head.detached && typeof head.name === "string"
    ? head.name
    : null;
}

/** Publishing pushes the repo's commits to the new remote, so it arms the delayed
 *  run recheck like a push. */
export function usePublishRepo(repo: string) {
  const queryClient = useQueryClient();
  const identity = useRepoIdentity(repo).data;
  const siblingRemotes = siblingRemotesOf(repo, identity);
  const publish = useRepoMutation(
    repo,
    // `branch` only rides the variables, for the holds that read them.
    async (args: PublishArgs & { branch: string | null }) => {
      try {
        return await api.forgePublishRepo(
          args.provider,
          repo,
          args.name,
          args.isPrivate,
          args.description,
          args.homepage,
          args.topics,
          args.workspace,
        );
      } finally {
        // Every worktree of the repository shares origin, and a publish can fail
        // after the remote is already added (before its push), so on either
        // outcome a sibling worktree's cached remotes (and its Publish arm) drop
        // their no-origin answer. This repo's own remotes ride useRepoMutation's
        // settle-time subtree pass.
        void queryClient.invalidateQueries({ predicate: siblingRemotes });
      }
    },
    {
      // Pinned: the publish and its repo-subtree invalidation close over `repo`, and
      // the dialog survives a repo switch — without the key the newly-live repo's
      // controls would read the pending publish as busy. The identity element lets
      // every worktree of the repository see the publish.
      identity: publishRepoKey(repo, identity),
      onSuccess: () => recheckRunsAfterPush(queryClient, repo),
    },
  );
  // The publishing checkout's branch is recorded at the press, so every
  // worktree's rename, delete and archive holds follow it, not their own HEAD.
  const mutateAsync = (args: PublishArgs) =>
    publish.mutateAsync({
      ...args,
      branch: publishingBranch(queryClient, repo),
    });
  return { ...publish, mutateAsync };
}

const NO_PENDING_PUBLISHES: PendingPublish[] = [];

/** The publishes of the repository in flight, matched by checkout path or repo
 *  identity, read from the mutation cache rather than the publish's observer: the
 *  identity pin idles the observer at a repo switch, and every Publish host
 *  (hidden tabs and sibling worktrees included) must read the same answer. */
export function usePendingPublishes(repo: string): PendingPublish[] {
  const identity = useRepoIdentity(repo).data;
  const select = useCallback(
    (cache: MutationCache) =>
      pendingPublishesFor(
        pendingMutationEntries(
          cache.findAll({ mutationKey: PUBLISH_REPO_KEY, status: "pending" }),
        ),
        repo,
        identity,
      ),
    [repo, identity],
  );
  return useMutationCacheSnapshot(select, NO_PENDING_PUBLISHES);
}

/** Fire-time twin of {@link usePendingPublishes}: the repository's first publish
 *  in flight right now, for a press a stale render could otherwise let through.
 *  `identity` defaults to the one this session already resolved for `repo`;
 *  unresolved, it matches by checkout path alone. */
export function activePublishOf(
  queryClient: QueryClient,
  repo: string,
  identity?: string,
): PendingPublish | null {
  return activePublishesOf(queryClient, repo, identity)[0] ?? null;
}

/** Every publish of the repository in flight right now; see
 *  {@link activePublishOf}. */
function activePublishesOf(
  queryClient: QueryClient,
  repo: string,
  identity?: string,
): PendingPublish[] {
  return pendingPublishesFor(
    pendingMutationEntries(
      queryClient
        .getMutationCache()
        .findAll({ mutationKey: PUBLISH_REPO_KEY, status: "pending" }),
    ),
    repo,
    identity ?? peekRepoIdentity(repo),
  );
}

/** Fire-time twin of {@link publishHoldsBranch}: whether a publish in flight
 *  right now holds a rename, delete or archive of `branch`. */
export function publishHoldsBranchNow(
  queryClient: QueryClient,
  repo: string,
  branch: string | null,
  currentName: string | null,
): boolean {
  return publishHoldsBranch(
    activePublishesOf(queryClient, repo),
    branch,
    currentName,
  );
}

/** Whether the repository has a publish in flight; see {@link activePublishOf}. */
export function isPublishActive(
  queryClient: QueryClient,
  repo: string,
  identity?: string,
): boolean {
  return activePublishOf(queryClient, repo, identity) !== null;
}

/** Which providers this machine can publish to — drives the publish buttons for
 *  a repo with no hosted remote yet. Honors the cold-start test mode like
 *  `useForgeStatus` (the probe hits the real CLIs otherwise). */
export function publishTargetsOptions(repo: string) {
  return {
    queryKey: ["repo", repo, "publish-targets"] as const,
    queryFn: COLD_START_NO_GH
      ? () =>
          Promise.resolve({ github: false, gitlab: false, bitbucket: false })
      : () => api.forgePublishTargets(repo),
    staleTime: 60_000,
    retry: false,
    gcTime: REPO_SHELL_GC_TIME,
  };
}

/** The publish-button providers; the read is {@link publishTargetsOptions}. */
export function usePublishTargets(repo: string, enabled: boolean) {
  return useQuery({ ...publishTargetsOptions(repo), enabled });
}

export function useRemoteUrl(repo: string, name: string, enabled: boolean) {
  return useQuery({
    queryKey: ["repo", repo, "remote-url", name] as const,
    queryFn: () => api.gitRemoteUrl(repo, name),
    enabled,
    // Always-visible consumers (RepoLensSwitcher + CreatePrDialog via useRemoteSlug), so
    // it needs a staleTime at all — without one every window focus re-spawned
    // `git remote get-url` twice. Not Infinity: the Rust cache's 5s TTL exists so an
    // external `git remote set-url` is picked up promptly, and in-app edits invalidate
    // this key eagerly (useSetRemoteUrl).
    staleTime: 30_000,
    networkMode: "always",
  });
}

/** Runs an in-app remote write (set-url, add, remove, fork) inside its
 *  mutationFn under {@link trackRemoteWrite}, then, once it settles on any
 *  outcome, drops every lens's labels list of the checkout and every checkout's
 *  by-branch pull request lookups: linked worktrees share the remotes, and a
 *  sibling mounted within the lookup's staleTime would show the old rows. A cached
 *  answer may be the old remote's: an inactive entry is only marked invalidated, a
 *  cancelled or failed replacement read keeps it, and a label create's write would
 *  mark its list fresh. An entry nothing observes is removed, which cancels its
 *  read in flight, since a reset would clear an idle one's gc timer and leave it
 *  empty for good. An observed entry is reset instead, which cancels its read and
 *  refetches it while enabled, where a removal would leave its observer on the old
 *  answer. This runs ahead of the mutation's settle invalidation, whose refetch
 *  then joins the reset's read, since a refetch cancels only an entry holding
 *  data. */
export async function runRemoteWrite<T>(
  queryClient: QueryClient,
  repo: string,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await trackRemoteWrite(queryClient, repo, write);
  } finally {
    const isPrLookup = ({ queryKey }: Query) =>
      queryKey[0] === "repo" && queryKey[2] === "prs";
    for (const family of [
      { queryKey: repoLabelsKeyPrefix(repo), predicate: () => true },
      { predicate: isPrLookup },
    ]) {
      queryClient.removeQueries({
        ...family,
        predicate: (q) => family.predicate(q) && q.getObserversCount() === 0,
      });
      void queryClient.resetQueries(family);
    }
  }
}

export function useSetRemoteUrl(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    (args: { name: string; url: string }) =>
      runRemoteWrite(queryClient, repo, () =>
        api.gitRemoteSetUrl(repo, args.name, args.url),
      ),
    {
      // Local git-config write — never park it offline. Its whole-repo settle
      // refreshes the forge status, which moves star history to a new origin's
      // series.
      networkMode: "always",
    },
  );
}

/** Adds a remote (e.g. `upstream` on a fork cloned without one). The default broad
 *  invalidation prefix-covers `remotes`/`remote-url`, so `useLensGate` re-reads and the
 *  fork/upstream UI lights up live. */
export function useAddRemote(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    (args: { name: string; url: string }) =>
      runRemoteWrite(queryClient, repo, () =>
        api.gitRemoteAdd(repo, args.name, args.url),
      ),
    {
      // Local git-config write — never park it offline.
      networkMode: "always",
    },
  );
}

/** Removes a remote. The default broad invalidation prefix-covers
 *  `remotes`/`remote-url`, so `useLensGate` re-reads and every fork-identity surface
 *  collapses live. */
export function useRemoveRemote(repo: string) {
  const queryClient = useQueryClient();
  return useRepoMutation(
    repo,
    (args: { name: string }) =>
      runRemoteWrite(queryClient, repo, () =>
        api.gitRemoteRemove(repo, args.name),
      ),
    {
      // Local git-config write — never park it offline.
      networkMode: "always",
    },
  );
}
