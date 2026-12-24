import { queryOptions, useQuery } from "@tanstack/react-query";
import * as api from "../api";
import { commitRev } from "../ref-name";

/** Every configured remote with the provider its URL names. Local reads only.
 *  Stale at once, as {@link commitRemotesOptions} is: a remote added in a terminal
 *  must be listed by the time a commit is found on it. */
export const webRemotesOptions = (repo: string) =>
  queryOptions({
    queryKey: ["repo", repo, "web-remotes"] as const,
    queryFn: () => api.forgeWebRemotes(repo),
    staleTime: 0,
    networkMode: "always",
  });

/** {@link webRemotesOptions}, off until `enabled`: pass true only while a surface
 *  that shows a link is open, never because a repository is. */
export function useWebRemotes(repo: string, enabled: boolean) {
  return useQuery({ ...webRemotesOptions(repo), enabled });
}

/** The configured remotes whose tracking refs reach `sha`. Stale at once: a push
 *  from a terminal flips the answer, and a menu can open before the refs stamp has
 *  polled and re-read it. */
export const commitRemotesOptions = (repo: string, sha: string) =>
  queryOptions({
    queryKey: ["repo", repo, "commit", sha, "remotes"] as const,
    queryFn: () => api.commitRemotes(repo, sha),
    staleTime: 0,
    networkMode: "always",
  });

/** {@link commitRemotesOptions} for a menu that is open. No placeholder data: an
 *  answer belongs to the commit in its key. */
export function useCommitRemotes(repo: string, sha: string, enabled: boolean) {
  return useQuery({ ...commitRemotesOptions(repo, sha), enabled });
}

/** Whether `sha` is in the history of the commit HEAD names. Both are full
 *  commit ids, so the answer holds until a shallow clone is deepened, which can
 *  turn a no into a yes. */
export const commitInHistoryOptions = (
  repo: string,
  sha: string,
  headOid: string,
) =>
  queryOptions({
    queryKey: ["repo", repo, "commit", sha, "in-history", headOid] as const,
    queryFn: async () => {
      if (sha.toLowerCase() === headOid.toLowerCase()) return true;
      const { mergeBase } = await api.gitMergeBase(
        repo,
        commitRev(sha),
        commitRev(headOid),
      );
      return mergeBase.toLowerCase() === sha.toLowerCase();
    },
    staleTime: Number.POSITIVE_INFINITY,
    networkMode: "always",
  });

/** What sits now at a path from a commit's or pull request's file list. Nothing is
 *  cached past the reader, so each menu that opens reads the disk again. */
export const workingPathKindOptions = (repo: string, relPath: string) =>
  queryOptions({
    queryKey: ["repo", repo, "path-kind", relPath] as const,
    queryFn: () => api.committedPathKind(repo, relPath),
    staleTime: 0,
    gcTime: 0,
    retry: false,
    networkMode: "always",
  });
