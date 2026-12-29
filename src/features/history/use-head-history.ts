import { useQuery } from "@tanstack/react-query";
import { commitInHistoryOptions, repoStatusOptions } from "@/lib/git/queries";
import type { RepoStatus } from "@/lib/git/types";

/** Module-level so the selector's identity is stable; structural sharing keeps
 *  an equal result stable too, so working-tree edits in the polled status don't
 *  re-render the view. */
const selectHead = (s: RepoStatus) => ({
  oid: s.branch?.oid ?? null,
  name: s.branch?.name ?? null,
});

/** HEAD's oid and branch name alone, on the shared status entry other observers
 *  poll. */
export function useRepoHead(repoPath: string) {
  return useQuery({ ...repoStatusOptions(repoPath), select: selectHead }).data;
}

/** Whether `hash` is in HEAD's history, which is what makes today's file at a
 *  path its diff lists this branch's file. Callers enable it once that diff's
 *  own files are listed, so the answer is usually there by the first
 *  right-click, and a commit passed over before then costs nothing. */
export function useInHeadHistory(
  repoPath: string,
  hash: string,
  headOid: string | null,
  enabled: boolean,
): boolean {
  return (
    useQuery({
      ...commitInHistoryOptions(repoPath, hash, headOid ?? ""),
      enabled: enabled && headOid !== null,
    }).data === true
  );
}
