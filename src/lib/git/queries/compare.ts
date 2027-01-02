import { useQuery } from "@tanstack/react-query";
import {
  REPO_SHELL_GC_TIME,
  REPO_SHELL_WARM_STALE_MS,
} from "@/lib/query-cache-times";
import { useHideWhitespace } from "@/lib/settings/hide-whitespace";
import * as api from "../api";
import { FULL_OID_RE } from "../oid";
import { readViewDiff } from "../whitespace-diff";
import { keepPreviousDataForRepo, repoKeys } from "./core";

export function useCompareBranches(
  repo: string,
  base: string | null,
  compare: string | null,
) {
  return useQuery({
    queryKey: repoKeys.compare(repo, base ?? "", compare ?? ""),
    queryFn: () => api.gitCompareBranches(repo, base ?? "", compare ?? ""),
    enabled: base !== null && compare !== null && base !== compare,
    networkMode: "always",
  });
}

/** Shared by {@link useBranchAhead} and imperative reads, so both name one entry. */
export function branchAheadOptions(
  repo: string,
  base: string,
  compare: string,
) {
  return {
    queryKey: repoKeys.branchAhead(repo, base, compare),
    queryFn: () => api.gitBranchAhead(repo, base, compare),
    networkMode: "always" as const,
  };
}

/** `base..compare` only, for the callers that never read `behind` — one log
 *  walk instead of two. Same enabled gate as {@link useCompareBranches}. */
export function useBranchAhead(
  repo: string,
  base: string | null,
  compare: string | null,
) {
  return useQuery({
    ...branchAheadOptions(repo, base ?? "", compare ?? ""),
    enabled: base !== null && compare !== null && base !== compare,
  });
}

export function branchAheadCountOptions(
  repo: string,
  base: string,
  compare: string,
) {
  return {
    queryKey: repoKeys.branchAheadCount(repo, base, compare),
    queryFn: () => api.gitBranchAheadCount(repo, base, compare),
    networkMode: "always" as const,
    staleTime: REPO_SHELL_WARM_STALE_MS,
    gcTime: REPO_SHELL_GC_TIME,
  };
}

/** Just how many commits `base..compare` holds, for callers that render only
 *  the number. Same enabled gate as {@link useCompareBranches}. */
export function useBranchAheadCount(
  repo: string,
  base: string | null,
  compare: string | null,
) {
  return useQuery({
    ...branchAheadCountOptions(repo, base ?? "", compare ?? ""),
    enabled: base !== null && compare !== null && base !== compare,
  });
}

export function useBranchDiffFiles(
  repo: string,
  base: string | null,
  compare: string | null,
) {
  return useQuery({
    queryKey: repoKeys.branchDiffFiles(repo, base ?? "", compare ?? ""),
    queryFn: () => api.gitBranchDiffFiles(repo, base ?? "", compare ?? ""),
    enabled: base !== null && compare !== null && base !== compare,
    placeholderData: keepPreviousDataForRepo(repo),
    networkMode: "always",
  });
}

/** `enabled`: same caller gate as `useCommitFileDiff` — hold the fetch off while
 *  `file` still comes from a placeholder file list. */
export function useBranchFileDiff(
  repo: string,
  base: string | null,
  compare: string | null,
  file: string | null,
  enabled = true,
) {
  const hide = useHideWhitespace();
  return useQuery({
    queryKey: [
      ...repoKeys.branchFileDiff(repo, base ?? "", compare ?? "", file ?? ""),
      hide,
    ] as const,
    queryFn: () =>
      readViewDiff(hide, (iw) =>
        api.gitBranchFileDiff(repo, base ?? "", compare ?? "", file ?? "", iw),
      ),
    enabled:
      enabled &&
      base !== null &&
      compare !== null &&
      base !== compare &&
      file !== null,
    placeholderData: keepPreviousDataForRepo(repo),
    networkMode: "always",
  });
}

// Never stale: for fixed ids only a change to the history itself, such as deepening
// a shallow clone, can change the answer.
export function commitRangeOptions(repo: string, commits: readonly string[]) {
  return {
    queryKey: ["repo", repo, "commit-range", ...commits] as const,
    queryFn: () => api.gitCommitRange(repo, commits),
    staleTime: Number.POSITIVE_INFINITY,
    networkMode: "always" as const,
  };
}

/** What several selected commits come to as one diff, `commits` as
 *  `gitCommitRange` takes them. Null or fewer than two holds the read. No
 *  placeholder: another selection's answer would name the wrong commits. */
export function useCommitRange(
  repo: string,
  commits: readonly string[] | null,
) {
  return useQuery({
    ...commitRangeOptions(repo, commits ?? []),
    enabled: commits !== null && commits.length > 1,
  });
}

/** When a range read runs, and how often it re-reads while it does. */
interface RangeReadOptions {
  enabled: boolean;
  poll: number | false;
}

/** A range between two fixed commits never goes stale; a ref name moves, and the
 *  working tree (`to` null) changes under the same key. */
function rangeStaleTime(from: string | null, to: string | null) {
  const fixed =
    (from === "" || FULL_OID_RE.test(from ?? "")) && FULL_OID_RE.test(to ?? "");
  return fixed ? Number.POSITIVE_INFINITY : 0;
}

/** The files that differ between two trees in `dir`, the ends as `gitRangeFiles`
 *  takes them. `from` null holds the read; "" is the empty tree. */
export function useRangeFiles(
  dir: string,
  from: string | null,
  to: string | null,
  { enabled, poll }: RangeReadOptions,
) {
  return useQuery({
    queryKey: ["repo", dir, "range", from, to, "files"] as const,
    queryFn: () => api.gitRangeFiles(dir, from ?? "", to),
    enabled: enabled && from !== null,
    staleTime: rangeStaleTime(from, to),
    placeholderData: keepPreviousDataForRepo(dir),
    refetchInterval: poll,
    refetchIntervalInBackground: false,
    networkMode: "always",
  });
}

/** One file's diff between the same ends as {@link useRangeFiles}. */
export function useRangeFileDiff(
  dir: string,
  from: string | null,
  to: string | null,
  file: string,
  { enabled, poll }: RangeReadOptions,
) {
  const hide = useHideWhitespace();
  return useQuery({
    queryKey: [
      "repo",
      dir,
      "range",
      from,
      to,
      "range-diff",
      file,
      hide,
    ] as const,
    queryFn: () =>
      readViewDiff(hide, (iw) =>
        api.gitRangeFileDiff(dir, from ?? "", to, file, iw),
      ),
    enabled: enabled && from !== null && file !== "",
    staleTime: rangeStaleTime(from, to),
    placeholderData: keepPreviousDataForRepo(dir),
    // An errored read stops polling, so its failure notice and Retry stay put; a
    // success re-arms it.
    refetchInterval: (query) => (query.state.status === "error" ? false : poll),
    refetchIntervalInBackground: false,
    networkMode: "always",
  });
}

/** The fork point the three-dot compare diffs against (the old side whole-file
 *  reads must use) and the rev the compared side is read at (the new side). Same
 *  enabled gate and placeholder policy as {@link useBranchDiffFiles}, so callers can
 *  pair the two on one `isPlaceholderData` check. */
export function useMergeBase(
  repo: string,
  base: string | null,
  compare: string | null,
) {
  return useQuery({
    queryKey: repoKeys.mergeBase(repo, base ?? "", compare ?? ""),
    queryFn: () => api.gitMergeBase(repo, base ?? "", compare ?? ""),
    enabled: base !== null && compare !== null && base !== compare,
    placeholderData: keepPreviousDataForRepo(repo),
    networkMode: "always",
  });
}

/** Whether every SHA is a local commit object. Deliberately no
 *  `keepPreviousData`: a verdict belongs to the exact set it was measured on, and
 *  one PR's "present" must never stand in for the next one's. The key sits under
 *  the repo subtree so checkout/fetch's local-only invalidation (this read is
 *  local) re-measures it, and `refetchOnMount: "always"` covers any narrower
 *  writer — the probe is a millisecond-class `git rev-parse`. */
export function useObjectsPresent(repo: string | null, oids: string[]) {
  const joined = oids.join(",");
  return useQuery({
    queryKey: repoKeys.objectsPresent(repo ?? "", joined),
    queryFn: () => api.gitObjectsPresent(repo ?? "", oids),
    enabled: repo !== null && oids.length > 0,
    refetchOnMount: "always",
    networkMode: "always",
  });
}

/** Whether the open repo's folder still exists — the probe empty states check
 *  before blaming anything else, since a deleted checkout fails every repo-scoped
 *  read the same way a missing or signed-out CLI does. Short `staleTime` so a
 *  restored folder recovers on the next focus refetch; `retry: false` because an
 *  fs check has nothing to retry. */
export function usePathPresent(repo: string) {
  return useQuery({
    queryKey: ["repo", repo, "path-present"] as const,
    queryFn: () => api.pathIsDir(repo),
    staleTime: 5_000,
    retry: false,
    // Polled, not focus-only: the probe mounts only inside ForgeNotReady, so a deletion
    // while that state is already on screen has no focus change to ride in on.
    refetchInterval: 5_000,
    // Local IPC read: the default "online" mode parks it while the OS reports no
    // connection, which would hold the probe undefined for the whole session.
    networkMode: "always",
  });
}
