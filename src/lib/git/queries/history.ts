import {
  queryOptions,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useHideWhitespace } from "@/lib/settings/hide-whitespace";
import * as api from "../api";
import type { DiffStatEntry } from "../types";
import { readViewDiff } from "../whitespace-diff";
import { keepPreviousDataForRepo, repoKeys } from "./core";
import { commitOnRemoteOptions } from "./prs";

export const HISTORY_PAGE_SIZE = 200;

/** Paged commit log; `data.pages.flat()` is the loaded history. */
export function useLog(repo: string) {
  return useInfiniteQuery({
    queryKey: repoKeys.log(repo),
    queryFn: ({ pageParam }) => api.gitLog(repo, HISTORY_PAGE_SIZE, pageParam),
    // Local reads must not park on react-query's default "online" mode offline;
    // the same holds for every `networkMode` in this file.
    networkMode: "always",
    initialPageParam: 0,
    // The next page skips everything loaded so far; a short page means
    // history is exhausted.
    getNextPageParam: (lastPage, allPages) =>
      lastPage.length < HISTORY_PAGE_SIZE
        ? undefined
        : allPages.reduce((n, p) => n + p.length, 0),
  });
}

/** Whole-history search by commit message, paged. Idle until `query` is set. */
export function useCommitSearch(repo: string, query: string) {
  const q = query.trim();
  return useInfiniteQuery({
    queryKey: ["repo", repo, "log-search", q] as const,
    queryFn: ({ pageParam }) =>
      api.gitLog(repo, HISTORY_PAGE_SIZE, pageParam, q),
    enabled: q.length > 0,
    networkMode: "always",
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) =>
      lastPage.length < HISTORY_PAGE_SIZE
        ? undefined
        : allPages.reduce((n, p) => n + p.length, 0),
  });
}

/** True when `q` can be a commit-id prefix: 4-64 hex after trim, any case —
 *  the same gate as the Rust command's validation, so the query never sends
 *  an input the backend would refuse. */
export const isShaPrefixQuery = (q: string) =>
  /^[0-9a-f]{4,64}$/.test(q.trim().toLowerCase());

/** 1-3 hex chars after trim: too short for the SHA arm (git's minimum prefix
 *  is 4), so search-all's checked line claims messages only. */
export const isShortHexQuery = (q: string) =>
  /^[0-9a-f]{1,3}$/.test(q.trim().toLowerCase());

/** Search-all's SHA arm: every commit whose id starts with the prefix,
 *  on-branch first. Idle until `query` is a hex prefix. */
export function useCommitPrefixLookup(repo: string, query: string) {
  const q = query.trim().toLowerCase();
  return useQuery({
    // Under the ["repo", repo, "log-search"] prefix so HEAD-move invalidation
    // covers it; the {sha} leaf keeps the grep's string-q keys from prefixing
    // this non-infinite shape. No placeholderData: a q-keyed lookup must never
    // serve another query's answer.
    queryKey: ["repo", repo, "log-search", { sha: q }] as const,
    queryFn: () => api.gitFindCommitsByPrefix(repo, q),
    enabled: isShaPrefixQuery(q),
    networkMode: "always",
  });
}

// Shared query definitions so the hook and the prefetch path can't drift.
// Commits are immutable, so once fetched their data never goes stale.
const commitDetailsOptions = (repo: string, hash: string) =>
  queryOptions({
    queryKey: repoKeys.commitDetails(repo, hash),
    queryFn: () => api.gitCommitDetails(repo, hash),
    staleTime: Number.POSITIVE_INFINITY,
    networkMode: "always",
  });

const commitFilesOptions = (repo: string, hash: string) =>
  queryOptions({
    queryKey: repoKeys.commitFiles(repo, hash),
    queryFn: () => api.gitCommitFiles(repo, hash),
    staleTime: Number.POSITIVE_INFINITY,
    networkMode: "always",
  });

const commitFileDiffOptions = (
  repo: string,
  hash: string,
  file: string,
  hide: boolean,
) =>
  queryOptions({
    queryKey: [...repoKeys.commitFileDiff(repo, hash, file), hide] as const,
    queryFn: () =>
      readViewDiff(hide, (iw) => api.gitCommitFileDiff(repo, hash, file, iw)),
    staleTime: Number.POSITIVE_INFINITY,
    networkMode: "always",
  });

/** Keeps the prior commit's content on screen while the next loads, so arrowing
 *  through history doesn't flash a skeleton on every step. The exception is a
 *  view its host had hidden: the host changes `round` as it brings the view back,
 *  and what a read showed before that takes no part until the read has answered
 *  since. */
function usePriorCommit(repo: string, round: number) {
  const [answeredIn, setAnsweredIn] = useState(round);
  const answered = answeredIn === round;
  return {
    placeholderData: answered ? keepPreviousDataForRepo(repo) : undefined,
    /** Call in render with the read's data: while unanswered it is its own. */
    note: (data: unknown) => {
      if (!answered && data !== undefined) setAnsweredIn(round);
    },
  };
}

/** `round`: see {@link usePriorCommit}; left out by a host that never hides the
 *  view under another. */
export function useCommitDetails(repo: string, hash: string | null, round = 0) {
  const prior = usePriorCommit(repo, round);
  const query = useQuery({
    ...commitDetailsOptions(repo, hash ?? ""),
    enabled: hash !== null,
    placeholderData: prior.placeholderData,
  });
  prior.note(query.data);
  return query;
}

/** `round` as {@link useCommitDetails} takes it. */
export function useCommitFiles(repo: string, hash: string | null, round = 0) {
  const prior = usePriorCommit(repo, round);
  const query = useQuery({
    ...commitFilesOptions(repo, hash ?? ""),
    enabled: hash !== null,
    placeholderData: prior.placeholderData,
  });
  prior.note(query.data);
  return query;
}

/** `enabled` lets a caller hold the fetch off while its `file` argument is still
 *  derived from placeholder data — see the call sites for why an eager fetch there
 *  succeeds with a misleading empty diff. */
export function useCommitFileDiff(
  repo: string,
  hash: string | null,
  file: string | null,
  enabled = true,
) {
  const hide = useHideWhitespace();
  return useQuery({
    ...commitFileDiffOptions(repo, hash ?? "", file ?? "", hide),
    enabled: enabled && hash !== null && file !== null,
    placeholderData: keepPreviousDataForRepo(repo),
  });
}

/** One commit file's diff with whitespace SHOWN, whatever the setting: for a reader that
 *  compares the two modes. No placeholder, so `data` is always this key's own answer. */
export function useCommitFilePlainDiff(
  repo: string,
  hash: string | null,
  file: string | null,
  enabled: boolean,
) {
  return useQuery({
    ...commitFileDiffOptions(repo, hash ?? "", file ?? "", false),
    enabled: enabled && hash !== null && file !== null,
  });
}

/** Warms a commit's detail view (header + files + the first file's diff) on row
 *  hover; prefetchQuery skips any read still fresh in the cache. `withOnRemote`
 *  also warms the local on-remote verdict; callers pass the comment surface's own
 *  gate, since each verdict read walks history per remote ref. The comments, a
 *  forge read, wait for the commit to be selected. */
export function usePrefetchCommit(repo: string, withOnRemote: boolean) {
  const queryClient = useQueryClient();
  const hide = useHideWhitespace();
  return useCallback(
    async (hash: string) => {
      queryClient.prefetchQuery(commitDetailsOptions(repo, hash));
      if (withOnRemote)
        void queryClient.prefetchQuery(commitOnRemoteOptions(repo, hash));
      await queryClient.prefetchQuery(commitFilesOptions(repo, hash));
      const files = queryClient.getQueryData<DiffStatEntry[]>(
        repoKeys.commitFiles(repo, hash),
      );
      const first = files?.[0]?.path;
      if (first) {
        queryClient.prefetchQuery(
          commitFileDiffOptions(repo, hash, first, hide),
        );
      }
    },
    [queryClient, repo, withOnRemote, hide],
  );
}

/** Warms a single file's diff within a commit (row hover / adjacent file). */
export function usePrefetchCommitFileDiff(repo: string) {
  const queryClient = useQueryClient();
  const hide = useHideWhitespace();
  return useCallback(
    (hash: string, file: string) =>
      queryClient.prefetchQuery(commitFileDiffOptions(repo, hash, file, hide)),
    [queryClient, repo, hide],
  );
}

/** Debounces hover prefetches so sweeping the pointer down a long list doesn't spawn a
 *  prefetch (and its git subprocess) for every row it crosses. Keyboard-neighbor
 *  prefetch stays immediate. */
export function useHoverPrefetch(delay = 100) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return useCallback(
    (run: () => void) => {
      clearTimeout(timer.current);
      timer.current = setTimeout(run, delay);
    },
    [delay],
  );
}

/** Commit history for a single file (follows renames), paged. */
export function useFileLog(repo: string, path: string | null) {
  return useInfiniteQuery({
    queryKey: ["repo", repo, "file-log", path ?? ""] as const,
    queryFn: ({ pageParam }) =>
      api.gitFileLog(repo, path ?? "", HISTORY_PAGE_SIZE, pageParam),
    enabled: path !== null && path !== "",
    networkMode: "always",
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) =>
      lastPage.length < HISTORY_PAGE_SIZE
        ? undefined
        : allPages.reduce((n, p) => n + p.length, 0),
  });
}

/** `git blame` for a file — at the working tree, or as of `rev` when given. */
export function useBlame(
  repo: string,
  path: string | null,
  rev?: string | null,
) {
  return useQuery({
    queryKey: ["repo", repo, "blame", path ?? "", rev ?? ""] as const,
    queryFn: () => api.gitBlame(repo, path ?? "", rev),
    enabled: path !== null && path !== "",
    staleTime: 60_000,
    networkMode: "always",
  });
}

/** Raw working-tree text of a repo-relative file — the Code TODOs excerpt fallback for a
 *  blame with nothing loaded (untracked, or an unreadable history). `enabled` holds the
 *  read until blame has errored with nothing loaded. A failed refresh with cached blame
 *  does not trigger it. */
export function useFileText(repo: string, path: string, enabled: boolean) {
  return useQuery({
    queryKey: ["repo", repo, "file-text", path] as const,
    // readTextFile takes an ABSOLUTE path; join like readReadme does.
    queryFn: () => api.readTextFile(`${repo}/${path}`),
    enabled: Boolean(repo) && path !== "" && enabled,
    staleTime: 30_000,
    networkMode: "always",
  });
}

export function useCommitAuthors(repo: string) {
  return useQuery({
    queryKey: ["repo", repo, "commit-authors"] as const,
    queryFn: () => api.gitCommitAuthors(repo),
    staleTime: 60_000,
    networkMode: "always",
  });
}

/** Working-tree TODO/FIXME/HACK scan. A heavy `git grep`, so gated on the tab being
 *  active, a backstop: a hidden <Activity> panel already fetches nothing. Keyed on the
 *  marker set (the chips drive the scan, not a client filter) and on `maxHits`, which is
 *  passed explicitly so the panel's truncated count and the backend cap can't drift. */
export function useTodoScan(
  repo: string,
  markers: string[],
  maxHits: number,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ["repo", repo, "todo-scan", markers, maxHits] as const,
    queryFn: () => api.gitTodoScan(repo, markers, maxHits),
    enabled: Boolean(repo) && enabled,
    staleTime: 30_000,
    networkMode: "always",
  });
}

/** Invalidates the repo's TODO-scan queries (the detail pane's Rescan), keeping the
 *  query key owned here instead of leaking the literal into the feature. */
export function useTodoScanInvalidate(repo: string) {
  const queryClient = useQueryClient();
  return () =>
    queryClient.invalidateQueries({ queryKey: ["repo", repo, "todo-scan"] });
}
