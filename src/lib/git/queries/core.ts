import {
  partialMatchKey,
  type Query,
  type QueryClient,
  type QueryKey,
  useQuery,
} from "@tanstack/react-query";
import type { FindingsLimits } from "@/lib/stores/ui";
import { COLD_START_NO_GIT } from "@/lib/test-mode";
import * as api from "../api";
import { repoIdentityQueryOptions } from "../repo-identity-query";
import type { RemoteLens, RepoOp } from "../types";
import { projectItemsRepoKey } from "./board-writes";
import {
  STAR_HISTORY_SEGMENTS,
  settlesOnRepoWrite,
} from "./repo-mutation-options";
import { createStraddleHealer, readStraddlesSettle } from "./write-settle";

// Defined in the import-free repo-mutation-options.ts, which its Node test loads
// bare; exported here beside the keys every whole-repo settle passes it with.
export { settlesOnRepoWrite };

/** A repo's worktree-stable identity key (its common git dir), for keying
 *  per-repo app-data the same across the main checkout and every worktree. Null or
 *  `""` means no repo, which disables the query. On an IPC failure `data` stays
 *  undefined with `isError` set, so consumers read `identity ?? repoPath` and
 *  treat the error as settled rather than waiting on a value that needs a remount —
 *  except surfaces that WRITE under the identity key, which hold their editable
 *  body on `isError` (a Retry arm) rather than composing edits over the raw path. */
export function useRepoIdentity(repo: string | null) {
  return useQuery(repoIdentityQueryOptions(repo || null));
}

/**
 * `keepPreviousData` scoped to ONE repo: panels stay mounted across repo switches, so
 * plain keepPreviousData would keep the previous repo's rows on screen (and, for
 * number-keyed maps, briefly-wrong data). Keeps previous data only when the previous
 * query's repo segment matches, so Load-more and Open/Closed switches still skip the
 * skeleton. `repoKeyIndex` is where the repo sits in the key (index 1 for every key
 * passed to it).
 * A key that also varies on an identity axis beyond repo (lens, state) needs
 * `keepPreviousDataForKeyAxes` instead (e.g. the PR and issue list hooks in
 * prs.ts and issues.ts): matching repo alone would serve another axis's data.
 */
export function keepPreviousDataForRepo(repo: string, repoKeyIndex = 1) {
  return <T>(
    previousData: T | undefined,
    previousQuery: { queryKey: QueryKey } | undefined,
  ): T | undefined =>
    previousQuery?.queryKey?.[repoKeyIndex] === repo ? previousData : undefined;
}

/**
 * `keepPreviousData` scoped to a repo PLUS extra key segments: previous data is reused
 * only when every listed `[index, value]` axis matches as well. The indices are
 * positional, so each call site's axes list must stay in sync with its key literal —
 * this helper dedupes that coupling, it does not remove it.
 */
export function keepPreviousDataForKeyAxes(
  repo: string,
  axes: ReadonlyArray<readonly [index: number, value: unknown]>,
  repoKeyIndex = 1,
) {
  return <T>(
    previousData: T | undefined,
    previousQuery: { queryKey: QueryKey } | undefined,
  ): T | undefined => {
    const key = previousQuery?.queryKey;
    if (!key || key[repoKeyIndex] !== repo) return undefined;
    return axes.every(([i, v]) => key[i] === v) ? previousData : undefined;
  };
}

export const repoKeys = {
  all: (repo: string) => ["repo", repo] as const,
  status: (repo: string) => ["repo", repo, "status"] as const,
  opState: (repo: string) => ["repo", repo, "op-state"] as const,
  opAbortLosses: (repo: string, op: RepoOp) =>
    ["repo", repo, "op-abort-losses", op] as const,
  branches: (repo: string) => ["repo", repo, "branches"] as const,
  diff: (repo: string, file: string, staged: boolean) =>
    ["repo", repo, "diff", file, staged] as const,
  commits: (repo: string) => ["repo", repo, "commits"] as const,
  log: (repo: string) => ["repo", repo, "log"] as const,
  unpushedCount: (repo: string) => ["repo", repo, "unpushed-count"] as const,
  refsStamp: (repo: string) => ["repo", repo, "refs-stamp"] as const,
  unpushedMessages: (repo: string) =>
    ["repo", repo, "unpushed-messages"] as const,
  rewriteStatus: (repo: string) => ["repo", repo, "rewrite-status"] as const,
  recordsParent: (repo: string, hash: string) =>
    ["repo", repo, "records-parent", hash] as const,
  commitDetails: (repo: string, hash: string) =>
    ["repo", repo, "commit", hash] as const,
  commitFiles: (repo: string, hash: string) =>
    ["repo", repo, "commit", hash, "files"] as const,
  commitFileDiff: (repo: string, hash: string, file: string) =>
    ["repo", repo, "commit", hash, "diff", file] as const,
  compare: (repo: string, base: string, compare: string) =>
    ["repo", repo, "compare", base, compare] as const,
  branchAhead: (repo: string, base: string, compare: string) =>
    ["repo", repo, "compare", base, compare, "ahead"] as const,
  branchAheadCount: (repo: string, base: string, compare: string) =>
    ["repo", repo, "compare", base, compare, "ahead-count"] as const,
  branchDiffFiles: (repo: string, base: string, compare: string) =>
    ["repo", repo, "compare", base, compare, "files"] as const,
  branchFileDiff: (repo: string, base: string, compare: string, file: string) =>
    ["repo", repo, "compare", base, compare, "diff", file] as const,
  mergeBase: (repo: string, base: string, compare: string) =>
    ["repo", repo, "compare", base, compare, "merge-base"] as const,
  // Prefix of each file's bytes at a name that can move, then the name and the file: under
  // "compare", so what refreshes a comparison refreshes its open file's text, with a colon,
  // which git refuses in a branch name, where the others hold the base branch.
  compareFileText: (repo: string) =>
    ["repo", repo, "compare", "file:text"] as const,
  objectsPresent: (repo: string, oidsKey: string) =>
    ["repo", repo, "objects-present", oidsKey] as const,
  // Family PREFIXES for the forge list queries: hooks append their axes onto these
  // and invalidations pass them bare, so a declaration and its invalidations cannot
  // drift. `scripts/query-key-families.test.mjs` refuses new spellings outside this
  // file, literal or repoKeys.all-composed.
  prList: (repo: string) => ["repo", repo, "pr-list"] as const,
  prCi: (repo: string) => ["repo", repo, "pr-ci"] as const,
  prMergeability: (repo: string) => ["repo", repo, "pr-mergeability"] as const,
  prReviewState: (repo: string) => ["repo", repo, "pr-review-state"] as const,
  issueList: (repo: string) => ["repo", repo, "issue-list"] as const,
  discussionList: (repo: string) => ["repo", repo, "discussion-list"] as const,
  // The findings family: one key per category, sections named by the store's
  // limits so a category and its limit share one spelling. The limit sits at
  // index 4, which the detail view reads positionally off cached pages.
  findings: (repo: string) => ["repo", repo, "findings"] as const,
  findingsSection: (repo: string, section: keyof FindingsLimits) =>
    ["repo", repo, "findings", section] as const,
  findingsPage: (repo: string, section: keyof FindingsLimits, limit: number) =>
    ["repo", repo, "findings", section, limit] as const,
  // An entity's reactions read, a child of its detail key so the entity's prefix
  // invalidation reaches it. Discussions are GitHub-only and carry no lens segment.
  reactions: (
    repo: string,
    entity:
      | readonly ["issue" | "pr", RemoteLens, number]
      | readonly ["discussion", number],
  ) => ["repo", repo, ...entity, "reactions"] as const,
  // The two Insights reads a star toggle moves (`useSetRepoStar`).
  communityInsights: (repo: string) =>
    ["repo", repo, "insights", "community"] as const,
  // Ends in the series it reads, host and slug (`starHistorySeries`), so one
  // series never holds two repositories' pages.
  starHistory: (repo: string, series: string | null) =>
    ["repo", repo, ...STAR_HISTORY_SEGMENTS, series] as const,
};

/** The one healer every whole-repo settle shares, so its already-watched set spans
 *  them all. */
const straddleHealer = createStraddleHealer<Query>();

/**
 * A write's whole-repo settle: invalidate every query of `repo`, and for each read
 * that would land AFTER that invalidation with pre-write data and stamp it fresh
 * ({@link readStraddlesSettle}), invalidate that key again once the read lands.
 *
 * The straddling read itself is never touched. Cancelling it, even silently with
 * a restart, rejects whoever awaits it (an imperative `fetchQuery`) as soon as a
 * second cancel arrives inside the same round trip, and a restarted Load more
 * becomes a refetch of every loaded page. Chaining after it costs one extra round
 * trip for a read that is still on screen, and only a stale mark for one that is
 * not.
 *
 * Board reads are left alone: that family settles through its own cancel
 * discipline (`invalidateProjectBoards`) and owed-read bookkeeping.
 *
 * Star history is skipped outright, healer included, since a refetch re-walks
 * every loaded page. Its key ends in the series it reads, so a write that re-points
 * origin (fork, an origin set-url) moves it to a fresh series through the forge
 * status this settle refreshes; Star/Unstar, delete and visibility settle every
 * cached series of it themselves (insights.ts). An out-of-band origin edit
 * (terminal, MCP), or a sibling checkout of the writing one, moves once its own
 * forge status next refreshes; until then it reads the old series, whole.
 */
export function invalidateRepoAfterWrite(
  queryClient: QueryClient,
  repo: string,
): Promise<void> {
  const queryKey = repoKeys.all(repo);
  const boards = projectItemsRepoKey(repo);
  const straddling = queryClient.getQueryCache().findAll({
    queryKey,
    predicate: (query) =>
      readStraddlesSettle(query) &&
      settlesOnRepoWrite(query) &&
      !partialMatchKey(query.queryKey, boards),
  });
  healStraddlers(queryClient, straddling);
  return queryClient.invalidateQueries({
    queryKey,
    predicate: settlesOnRepoWrite,
  });
}

/** One key's settle with the whole-repo settle's straddle heal: a read of
 *  `queryKey` in flight that would land after this invalidation with pre-write
 *  data is invalidated again once it lands, never cancelled (see
 *  {@link invalidateRepoAfterWrite}). A static read in flight straddles too,
 *  active or not: this invalidation only marks it, so the fetch it is already
 *  running lands as the answer, and the heal's invalidation refetches it once the
 *  landing has made it non-static. */
export function invalidateKeyHealingStraddles(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
): Promise<void> {
  healStraddlers(
    queryClient,
    queryClient.getQueryCache().findAll({
      queryKey,
      exact: true,
      predicate: (query) =>
        readStraddlesSettle(query) ||
        (query.state.fetchStatus === "fetching" && query.isStatic()),
    }),
  );
  return queryClient.invalidateQueries({ queryKey, exact: true });
}

function healStraddlers(queryClient: QueryClient, reads: readonly Query[]) {
  straddleHealer.watch(
    {
      subscribe: (listener) => queryClient.getQueryCache().subscribe(listener),
      invalidate: (query) =>
        void queryClient.invalidateQueries({
          queryKey: query.queryKey,
          exact: true,
        }),
    },
    reads,
  );
}

export function useGitInstalled() {
  return useQuery({
    queryKey: ["git-installed"],
    // Cold-start test mode can pretend git is absent to exercise GitMissingScreen.
    queryFn: COLD_START_NO_GIT
      ? () => Promise.reject(new Error("Git not found (cold-start test mode)"))
      : api.checkGitInstalled,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    // A local probe: react-query's default "online" mode would park it offline.
    networkMode: "always",
  });
}
