import { useQuery } from "@tanstack/react-query";
import type { SessionSummary } from "@/features/agent/contract";
import { branchesOptions } from "@/lib/git/queries";
import type { Branch } from "@/lib/git/types";

/** The session's branch in the branch list. A rename reaches the list and the session at
 *  different moments; in between, the session's mark on the branch finds it. */
export const branchRowOf = (
  rows: readonly Branch[],
  { id, workspace }: Pick<SessionSummary, "id" | "workspace">,
): Branch | undefined =>
  rows.find(({ name }) => name === workspace.branch) ??
  rows.find(({ session }) => session === id);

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
