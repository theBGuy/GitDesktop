import {
  type QueryClient,
  queryOptions,
  useQuery,
} from "@tanstack/react-query";
import { peekRepoIdentity } from "@/lib/git/repo-identity";
import { rereadWhileUnread } from "@/lib/unread-store";
import { deleteReviewNote, getReviewNote } from "./store";

export const reviewNoteKey = (repo: string, branch: string) =>
  ["review-notes", repo, branch] as const;

/** The stored "Notes for reviewers" deposit for a branch, or null when none
 *  exists. Shared by the field's observer and a generation's input read. The
 *  store reads behind its queued writes, so a read never sees a deposit a
 *  delete queued before it removes. */
export function reviewNoteOptions(repo: string, branch: string) {
  return queryOptions({
    queryKey: reviewNoteKey(repo, branch),
    queryFn: () => getReviewNote(repo, branch),
    // A local store read: react-query's default "online" mode would park it offline.
    networkMode: "always",
  });
}

/** `reviewNoteOptions`, disabled until a non-empty branch is known. */
export function useReviewNote(repo: string, branch: string | null) {
  return useQuery({
    ...reviewNoteOptions(repo, branch ?? ""),
    enabled: Boolean(branch),
    ...rereadWhileUnread,
  });
}

/** Empties a branch's cached deposit as its store copy is deleted: a cached
 *  deposit seeds a reopened field and pins a run at any age. A read in flight
 *  is cancelled first (synchronously, reverting to the state before it), or
 *  its answer would put the deposit back. */
export function emptyCachedReviewNote(
  queryClient: QueryClient,
  repo: string,
  branch: string,
): void {
  const { queryKey } = reviewNoteOptions(repo, branch);
  void queryClient.cancelQueries({ queryKey, exact: true });
  queryClient.setQueryData(queryKey, null);
}

/** Consumes a branch's deposit, best-effort: a failed store delete is silent
 *  (the note is app-data, not the PR). The delete is queued before any read
 *  issued after this call, and the branch's cached copy empties at once under
 *  this path and every cached checkout path known to share its identity; a path
 *  whose identity this session never resolved keeps its entry. */
export function consumeReviewNote(
  queryClient: QueryClient,
  repo: string,
  branch: string,
): void {
  void deleteReviewNote(repo, branch).catch(() => undefined);
  emptyCachedReviewNote(queryClient, repo, branch);
  const identity = peekRepoIdentity(repo);
  if (identity === undefined) return;
  const cached = queryClient
    .getQueryCache()
    .findAll({ queryKey: ["review-notes"] });
  for (const { queryKey } of cached) {
    const [, path, key] = queryKey;
    if (
      typeof path === "string" &&
      path !== repo &&
      key === branch &&
      peekRepoIdentity(path) === identity
    )
      emptyCachedReviewNote(queryClient, path, branch);
  }
}

/** Whether the branch's note query holds a note, possibly stale and possibly
 *  under a refetch in flight. A create consumes the deposit only on yes: an
 *  unanswered read or a cached "no note" gives it nothing to consume, and a note
 *  deposited after that answer was never in the dialog. */
export function hasCachedReviewNote(
  queryClient: QueryClient,
  repo: string,
  branch: string,
): boolean {
  const { queryKey } = reviewNoteOptions(repo, branch);
  return queryClient.getQueryData(queryKey) != null;
}
