import {
  type QueryClient,
  queryOptions,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useMutation } from "@/lib/started-mutation";
import { deleteReviewNote, getReviewNote } from "./store";

export const reviewNoteKey = (repo: string, branch: string) =>
  ["review-notes", repo, branch] as const;

/** The stored "Notes for reviewers" deposit for a branch, or null when none
 *  exists. Shared by the field's observer and a generation's input read. */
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
 *  (the note is app-data, not the PR), and the cached copy empties at once. */
export function consumeReviewNote(
  queryClient: QueryClient,
  repo: string,
  branch: string,
): void {
  void deleteReviewNote(repo, branch).catch(() => undefined);
  emptyCachedReviewNote(queryClient, repo, branch);
}

/** Deletes a branch's reviewer note, invalidating every review-note query for
 *  the repo on settle (mirrors `useLocalPrMutation`'s invalidate-on-settle). */
export function useDeleteReviewNote(repo: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (branch: string) => deleteReviewNote(repo, branch),
    onMutate: (branch: string) =>
      emptyCachedReviewNote(queryClient, repo, branch),
    // Local review-notes write — never park it offline.
    networkMode: "always",
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: ["review-notes", repo] }),
  });
}
