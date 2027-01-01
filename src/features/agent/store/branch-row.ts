import { useQuery } from "@tanstack/react-query";
import type { SessionSummary, Workspace } from "@/features/agent/contract";
import { branchesOptions } from "@/lib/git/queries";
import type { Branch } from "@/lib/git/types";

/** The session's branch in the branch list. While its folder is there, that is the one with the
 *  name on record, which an agent can have begun anew without the mark; only the engine, which
 *  reads the folder, can tell that from a rename. Once it is kept the mark says more than the
 *  name. A copy has the mark too, so of several only the one on record is known to be it. */
export function branchRowOf(
  rows: readonly Branch[],
  {
    id,
    kept,
    workspace,
  }: Pick<SessionSummary, "id" | "kept"> & {
    workspace: Pick<Workspace, "branch">;
  },
): Branch | undefined {
  const named = rows.find(({ name }) => name === workspace.branch);
  const own = named?.session && named.session !== id ? undefined : named;
  if (own && !kept) return own;
  const marked = rows.filter(({ session }) => session === id);
  if (marked.length === 0) return own;
  return marked.length === 1 ? marked[0] : marked.find((row) => row === own);
}

/** The same, live. `isGone` = a kept session has no branch any more: only a list that was read
 *  says so, never one that failed since. */
export function useBranchRow(
  repoPath: string,
  session: Pick<SessionSummary, "id" | "workspace" | "kept"> | undefined,
  enabled: boolean,
): { row: Branch | undefined; isGone: boolean } {
  const { data: row, isSuccess } = useQuery({
    ...branchesOptions(repoPath),
    enabled,
    select: (rows) => session && branchRowOf(rows, session),
  });
  return {
    row,
    isGone:
      session?.kept === true &&
      session.workspace.mode === "worktree" &&
      isSuccess &&
      row === undefined,
  };
}
