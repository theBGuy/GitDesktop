import {
  type MutationCache,
  type QueryClient,
  queryOptions,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  applyMyWorkReviews,
  type MyWorkOverlay,
  type MyWorkShownReviews,
  shownMyWorkReviews,
} from "@/features/mywork/mywork-utils";
import {
  myWorkGeneration,
  subscribeMyWorkGeneration,
} from "@/lib/account-change";
import { useMutation } from "@/lib/started-mutation";
import { COLD_START_NO_GH } from "@/lib/test-mode";
import * as api from "../api";
import type {
  ForgeProvider,
  ForgeSearchList,
  MyWorkPage,
  MyWorkReviews,
  MyWorkSources,
} from "../types";
import { keepPreviousDataForKeyAxes } from "./core";
import { invalidateStarHistoryForSlug } from "./insights";
import { useMutationCacheSnapshot } from "./internal";
import {
  type ForkByNameVars,
  forkByNameKey,
  pendingForkFor,
  pendingMutationEntries,
} from "./pr-writes";

/** Every repo the signed-in user can access (clone dialog). */
export function useGhRepos(enabled: boolean) {
  return useQuery({
    queryKey: ["gh-repos"] as const,
    queryFn: api.ghListRepos,
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** Stable fallback for an unresolved {@link useForgeRepos} or
 *  {@link useForgeOwnedNamespaces} read, so a pending query doesn't hand its
 *  consumers a fresh array identity every render. */
export const EMPTY_NAMESPACES: readonly string[] = [];

/** The signed-in user's repositories on a provider (GitHub via gh, GitLab via
 *  glab), for the clone browser — and its `ownedNamespaces` feeds Explore's
 *  yours-first grouping and its detail pane's Fork gate. (The repo menu's Fork
 *  gate reads {@link useForgeOwnedNamespaces} instead.) The provider-neutral
 *  successor to {@link useGhRepos} on that surface. */
export function useForgeRepos(provider: ForgeProvider, enabled: boolean) {
  return useQuery({
    queryKey: ["forge-repos", provider] as const,
    queryFn: () => api.forgeListRepos(provider),
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** The namespaces the signed-in user owns on a provider, feeding the repo menu's
 *  Fork gate. Not {@link useForgeRepos}: its Bitbucket arm lists repositories
 *  from every workspace to reach the same set, and the gate needs no repository.
 *  The key carries no host/account axis, same as `["forge-repos", provider]` —
 *  one ambient account per provider today, and the self-managed-forge work owns
 *  adding it. */
export function useForgeOwnedNamespaces(
  provider: ForgeProvider,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ["forge-owned-namespaces", provider] as const,
    queryFn: () => api.forgeOwnedNamespaces(provider),
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** The inbox's sources-probe key, exported so anything that changes a forge
 *  sign-in invalidates the probe without restating the literal. Its 5-minute
 *  window is otherwise how long a just-connected account stays invisible. */
export const MY_WORK_SOURCES_KEY = ["my-work-sources"] as const;

/** Every inbox page and review read, as a key prefix: the provider follows it,
 *  then the account generation. */
export const MY_WORK_PAGES_KEY = ["forge-my-work"] as const;

/** One provider's inbox prefix, across every account generation: what a
 *  provider-wide invalidation targets. */
export const myWorkPageKey = (provider: ForgeProvider) =>
  [...MY_WORK_PAGES_KEY, provider] as const;

// The builders below are the only spelling of the inbox key layout. Every page
// and review key carries the account generation (`myWorkGeneration`), so a
// read answered for the previous account lands under a key no observer shows.

/** One provider's inbox under one account generation. */
export const myWorkGenerationKey = (
  provider: ForgeProvider,
  generation: number,
) => [...myWorkPageKey(provider), generation] as const;

/** One page entry: the sorted repo-paths axis (null when unscoped). */
export const myWorkPageEntryKey = (
  provider: ForgeProvider,
  generation: number,
  paths: string[] | null,
) => [...myWorkGenerationKey(provider, generation), paths] as const;

/** Every review read of one provider under one account generation. */
export const myWorkReviewsPrefix = (
  provider: ForgeProvider,
  generation: number,
) => [...myWorkGenerationKey(provider, generation), "reviews"] as const;

/** The "no forge connected" answer cold-start test mode forces. */
const NO_MY_WORK_SOURCES: MyWorkSources = {
  github: false,
  gitlab: false,
  bitbucket: false,
};

// Shared definition so the hook and the app-open prefetch can't drift. Honors
// the cold-start test mode like `useForgeStatus`: the real probe reads gh's and
// glab's own configs, which in a cold-start run are still the developer's, so it
// would report connected accounts the test is meant to be without.
const myWorkSourcesOptions = () =>
  queryOptions({
    queryKey: MY_WORK_SOURCES_KEY,
    queryFn: COLD_START_NO_GH
      ? (): Promise<MyWorkSources> => Promise.resolve(NO_MY_WORK_SOURCES)
      : () => api.forgeMyWorkSources(),
    staleTime: 5 * 60_000,
    retry: false,
    // Local reads (CLI config files, keychain) must not park on react-query's
    // default "online" mode offline; the same holds for every `networkMode` here.
    networkMode: "always",
  });

/** Which providers the work inbox can fetch from, probed once when it opens so
 *  each provider's leg is asked for only when there is a sign-in behind it. */
export function useMyWorkSources(enabled: boolean) {
  return useQuery({ ...myWorkSourcesOptions(), enabled });
}

/** Warms that probe at app open. Local reads, but still two CLI configs plus a
 *  keyring lookup behind an IPC round trip, and on a cold open every leg waits on
 *  its answer — welcome → My work is a common enough path to pay for it once, up
 *  front. prefetchQuery honors the staleTime, so an already-warm entry costs
 *  nothing. */
export function usePrefetchMyWorkSources() {
  const queryClient = useQueryClient();
  useEffect(() => {
    void queryClient.prefetchQuery(myWorkSourcesOptions());
  }, [queryClient]);
}

/** One provider's review read for one page load, under its page's generation. */
export const myWorkReviewsKey = (
  provider: ForgeProvider,
  generation: number,
  loadId: number | null,
) => [...myWorkReviewsPrefix(provider, generation), loadId] as const;

/** Where a leg's review read stands: `none` while it isn't running and has no
 *  outcome for the current page (the page is refetching, or the provider has
 *  no review read). */
export type MyWorkReviewsPhase =
  | "none"
  | "checking"
  | "offline"
  | "landed"
  | "failed";

/** Which providers have a review read after their page read. */
const HAS_REVIEWS_READ: Record<ForgeProvider, boolean> = {
  github: true,
  gitlab: true,
  bitbucket: false,
};

/** A page as cached: the wire page plus the id of the read that produced it,
 *  and `held`, what the load it replaced displayed when it landed (null when
 *  there was none, or the provider has no review read). The hold lives in the
 *  page entry, so a remount or anything that drops the entry treats it as the
 *  page. */
type LoadedMyWorkPage = MyWorkPage & {
  loadId: number;
  held: MyWorkShownReviews | null;
};

/** A review read's outcome, always data: a failure resolves rather than
 *  erroring, so the next load always holds what this load displayed. */
type MyWorkReviewsOutcome = {
  failed: boolean;
  facts: MyWorkReviews | null;
};

/** Page-load ids, one per successful page read in this process. */
let myWorkLoadSeq = 0;

const nextMyWorkLoadId = () => {
  myWorkLoadSeq += 1;
  return myWorkLoadSeq;
};

/** First match: no review read or no own page → none; the load's own settled
 *  outcome; the hold its page carries; else pending. */
function myWorkOverlayOf(
  hasReviews: boolean,
  ownPage: LoadedMyWorkPage | undefined,
  outcome: MyWorkReviewsOutcome | undefined,
): MyWorkOverlay {
  if (!hasReviews || ownPage === undefined) return { kind: "none" };
  if (outcome !== undefined) {
    if (outcome.failed) return { kind: "failed" };
    return outcome.facts === null
      ? { kind: "none" }
      : { kind: "landed", facts: outcome.facts };
  }
  const held = ownPage.held ?? null;
  return held === null ? { kind: "pending" } : { kind: "held", shown: held };
}

/** What the load cached under the page entry displays right now, for the load
 *  replacing it to hold. Read when the new page read has answered, so an
 *  outcome that landed while it ran is part of it. Both keys come from the one
 *  `generation`, so the outcome read is always the page's own. */
function outgoingMyWorkDisplay(
  client: QueryClient,
  provider: ForgeProvider,
  generation: number,
  paths: string[] | null,
): MyWorkShownReviews | null {
  if (!HAS_REVIEWS_READ[provider]) return null;
  const outgoing = client.getQueryData<LoadedMyWorkPage>(
    myWorkPageEntryKey(provider, generation, paths),
  );
  if (outgoing === undefined) return null;
  const outcome = client.getQueryData<MyWorkReviewsOutcome>(
    myWorkReviewsKey(provider, generation, outgoing.loadId),
  );
  return shownMyWorkReviews(
    provider,
    outgoing,
    myWorkOverlayOf(true, outgoing, outcome),
  );
}

/** The viewer's work items across every repository on a provider, for the
 *  cross-repo inbox. Resolves the whole `MyWorkPage` envelope, not a bare array,
 *  so consumers can read its `truncated` flag. The key carries no host/account
 *  axis, one ambient account per provider; it carries the account generation
 *  instead, which a route that changes the signed-in account bumps once that
 *  change has succeeded (see `myWorkGeneration`). `repoPaths` scopes providers that can't search account-wide; it is
 *  sorted into the key so caller order can't fork the cache.
 *
 *  Two reads: the page read paints the rows, and the provider's optional review
 *  read follows it (`myWorkReviewsKey`), its answer applied over the page as an
 *  overlay (`data` is the overlay-applied page). The reviews query can run only
 *  under a load id a successful page read returned (its key holds null while
 *  there is none), and never for a provider with no review read (Bitbucket),
 *  and one id is read once. Its `enabled` is a function that also reads the
 *  page's cache state live, so a refetch that names the
 *  page (an invalidation) never runs the review read while that page
 *  is invalidated or fetching. Until a load's own read settles, its page shows
 *  the `held` display its entry carries. */
export function useForgeMyWork(
  provider: ForgeProvider,
  enabled: boolean,
  repoPaths?: string[],
) {
  const queryClient = useQueryClient();
  const generation = useSyncExternalStore(
    subscribeMyWorkGeneration,
    myWorkGeneration,
  );
  const paths = repoPaths ? [...repoPaths].sort() : null;
  const pageKey = myWorkPageEntryKey(provider, generation, paths);
  const page = useQuery({
    queryKey: pageKey,
    queryFn: async (): Promise<LoadedMyWorkPage> => {
      const read = await api.forgeMyWork(provider, paths ?? undefined);
      const held = outgoingMyWorkDisplay(
        queryClient,
        provider,
        generation,
        paths,
      );
      return { ...read, loadId: nextMyWorkLoadId(), held };
    },
    enabled,
    staleTime: 60_000,
    retry: false,
    // The repo-paths axis re-keys the Bitbucket leg whenever a recent is added or
    // removed (only `path` is in the key, and the owner probe never rewrites it),
    // so keep the outgoing page instead of dropping its rows out of the merge
    // until the new key lands.
    // Pinned on the provider (index 1) and the generation (index 2) and no
    // further: another forge's page is a different inbox, and rows are reused
    // only under the same generation (each bump advances it for every
    // provider), while another path set is the same forge's.
    // CALLER CONTRACT: gate on `!isPlaceholderData` before counting a leg as
    // ANSWERED — placeholder rows belong to the previous key.
    // Built from the render's generation: the observer reuses a placeholder it
    // already placed for as long as the function's identity holds.
    placeholderData: keepPreviousDataForKeyAxes(provider, [[2, generation]]),
  });

  const ownPage = page.isPlaceholderData ? undefined : page.data;
  const loadId = ownPage?.loadId ?? null;
  const hasReviews = HAS_REVIEWS_READ[provider];
  // The render-time half re-arms the read once its page settles; the live half
  // sees an invalidation that happened since this render.
  const snapshot =
    enabled && loadId !== null && hasReviews && page.fetchStatus === "idle";
  const live = () => {
    const state = queryClient.getQueryState<LoadedMyWorkPage>(pageKey);
    return (
      state !== undefined &&
      state.data?.loadId === loadId &&
      state.fetchStatus === "idle" &&
      // A failed fetch also marks the query invalidated; only an invalidation
      // still waiting on its refetch holds the read.
      !(state.isInvalidated && state.status !== "error")
    );
  };
  const reviews = useQuery({
    queryKey: myWorkReviewsKey(provider, generation, loadId),
    queryFn: async (): Promise<MyWorkReviewsOutcome> => {
      try {
        const facts = await api.forgeMyWorkReviews(provider);
        return { failed: false, facts };
      } catch {
        return { failed: true, facts: null };
      }
    },
    enabled: () => snapshot && live(),
    // Settled outcomes are static: an invalidation never re-reads them, and a
    // new page load reads under a new key.
    staleTime: "static",
    retry: false,
  });

  const ownOutcome = reviews.data;
  const overlay = myWorkOverlayOf(hasReviews, ownPage, ownOutcome);
  const data =
    page.data === undefined
      ? undefined
      : applyMyWorkReviews(provider, page.data, overlay);
  const reviewsPhase: MyWorkReviewsPhase = ((): MyWorkReviewsPhase => {
    switch (true) {
      case ownOutcome !== undefined:
        return ownOutcome.failed ? "failed" : "landed";
      case reviews.fetchStatus === "paused":
        return "offline";
      case reviews.fetchStatus === "fetching":
        return "checking";
      default:
        return "none";
    }
  })();
  return {
    ...page,
    data,
    reviewsPhase,
    // A held answer only: holding a page that was itself still waiting on its
    // first check claims nothing about rows that may join.
    reviewsHeld: overlay.kind === "held" && overlay.shown.answered,
  };
}

// ── Explore: search / browse / fork / star / README ──────────────────────────

/** What a provider supports and has built — the Explore surface's gate for the
 *  Fork/Star/README controls. Capabilities rarely change, so cache forever. */
export function useForgeProviderFeatures(provider: ForgeProvider) {
  return useQuery({
    queryKey: ["forge-provider-features", provider] as const,
    queryFn: () => api.forgeProviderFeatures(provider),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    networkMode: "always",
  });
}

/** Paged repository search on a provider (empty `query` = the Popular feed on
 *  GitHub/GitLab). Pages are 1-based; `getNextPageParam` walks `hasMore`. */
export function useForgeSearchRepos(
  provider: ForgeProvider,
  query: string,
  sort: "best" | "stars" | "updated",
  enabled: boolean,
) {
  return useInfiniteQuery({
    queryKey: ["forge-search", provider, query, sort] as const,
    queryFn: ({ pageParam }) =>
      api.forgeSearchRepos(provider, query, sort, pageParam),
    initialPageParam: 1,
    getNextPageParam: (lastPage: ForgeSearchList, allPages) =>
      lastPage.hasMore ? allPages.length + 1 : undefined,
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

/** A repository's rendered README, lazily fetched when a repo is selected in the
 *  Explore detail pane. Null = no README (rendered as a quiet note, not an error). */
export function useRepoReadme(
  provider: ForgeProvider,
  owner: string,
  name: string,
  defaultBranch: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ["forge-readme", provider, owner, name, defaultBranch] as const,
    queryFn: () => api.forgeRepoReadme(provider, owner, name, defaultBranch),
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

const starredKey = (provider: ForgeProvider, owner: string, name: string) =>
  ["forge-starred", provider, owner, name] as const;

/** Whether the viewer has starred the selected Explore repo — drives the
 *  Star/Unstar toggle's pressed state; only fetched when a repo is selected. */
export function useRepoStarred(
  provider: ForgeProvider,
  owner: string,
  name: string,
  enabled: boolean,
) {
  return useQuery({
    queryKey: starredKey(provider, owner, name),
    queryFn: () => api.forgeStarred(provider, owner, name),
    enabled,
    staleTime: 60_000,
    retry: false,
  });
}

/** Star / unstar a repo, optimistically flipping the starred-query cache with exact-key
 *  snapshot/rollback. The key is derived from the args at mutate time so a mid-flight
 *  repo switch never corrupts another repo's cache. A landed GitHub star also
 *  refreshes any open checkout's star history, Community and star status. */
export function useStarRepo() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: {
      provider: ForgeProvider;
      owner: string;
      name: string;
      star: boolean;
    }) => api.forgeStarRepo(args.provider, args.owner, args.name, args.star),
    onMutate: async (args) => {
      const key = starredKey(args.provider, args.owner, args.name);
      await queryClient.cancelQueries({ queryKey: key });
      const prev = queryClient.getQueryData<boolean>(key);
      queryClient.setQueryData<boolean>(key, args.star);
      const slug =
        args.provider === "github" ? `${args.owner}/${args.name}` : null;
      return { prev, key, slug };
    },
    onError: (_e, _args, ctx) => {
      if (ctx?.prev !== undefined) queryClient.setQueryData(ctx.key, ctx.prev);
    },
    onSuccess: (_d, _args, ctx) => {
      if (ctx.slug !== null)
        void invalidateStarHistoryForSlug(queryClient, ctx.slug);
    },
    onSettled: (_d, _e, args) =>
      void queryClient.invalidateQueries({
        queryKey: starredKey(args.provider, args.owner, args.name),
      }),
  });
}

/** Fork a repo by owner/name. Returns the `ForgeForkResult` (types/forge-repos.ts)
 *  so the caller can offer "Clone the fork" (and warn when it's not yet clonable).
 *  The new fork belongs in the provider's own-repos list; invalidating at the
 *  mutation level keeps that refresh alive after the calling pane unmounts. */
export function useForkRepoByName(provider: ForgeProvider) {
  const queryClient = useQueryClient();
  return useMutation({
    // The repo rides the variables, so a detail pane remounted on it still finds
    // the fork ({@link usePendingFork}).
    mutationKey: forkByNameKey(provider),
    mutationFn: (args: ForkByNameVars) =>
      api.forgeForkRepo(args.provider, args.owner, args.name),
    onSettled: (_d, _e, args) =>
      void queryClient.invalidateQueries({
        queryKey: ["forge-repos", args.provider],
      }),
  });
}

const NO_PENDING_FORK = { pending: false, paused: false };

/** Whether a fork of `owner/name` on `provider` is in flight, and whether it is
 *  parked offline. Read from the mutation cache: the detail pane is keyed per repo,
 *  and a remounted one's own observer would re-enable Fork mid-write. */
export function usePendingFork(
  provider: ForgeProvider,
  owner: string,
  name: string,
): { pending: boolean; paused: boolean } {
  const select = useCallback(
    (cache: MutationCache) =>
      pendingForkFor(
        pendingMutationEntries(
          cache.findAll({
            mutationKey: forkByNameKey(provider),
            status: "pending",
          }),
        ),
        provider,
        owner,
        name,
      ),
    [provider, owner, name],
  );
  return useMutationCacheSnapshot(select, NO_PENDING_FORK);
}
