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

type Session = Pick<SessionSummary, "id" | "workspace" | "kept">;

/** Whether the branch name that a session has on record is another session's by now, and it has
 *  no branch of its own. A branch that was only deleted isn't that. */
const isNameTaken = (rows: readonly Branch[], session: Session): boolean =>
  rows.some(
    ({ name, session: mark }) =>
      name === session.workspace.branch && !!mark && mark !== session.id,
  ) && branchRowOf(rows, session) === undefined;

/** `branchRowOf`, live. `isGone` = the session has no branch any more: only a list that was read
 *  says so, never one that failed since. That can be behind an open session's folder, so there
 *  only the mark of another session on the name counts, never a name that isn't listed. */
export function useBranchRow(
  repoPath: string,
  session: Session | undefined,
  enabled: boolean,
): { row: Branch | undefined; isGone: boolean } {
  const { data, isSuccess } = useQuery({
    ...branchesOptions(repoPath),
    enabled,
    select: (rows) => ({
      row: session && branchRowOf(rows, session),
      isTaken: session !== undefined && isNameTaken(rows, session),
    }),
  });
  return {
    row: data?.row,
    isGone:
      session?.workspace.mode === "worktree" &&
      isSuccess &&
      data.row === undefined &&
      (session.kept || data.isTaken),
  };
}

const NONE: readonly string[] = [];

/** The ids of those of `sessions` whose name is another session's: what is known by that name, a
 *  pull request for one, isn't about them. Only a list that was read says so, never one that
 *  failed since. */
export function useNamesTaken(
  repoPath: string,
  sessions: readonly Session[],
  enabled: boolean,
): readonly string[] {
  const { data, isSuccess } = useQuery({
    ...branchesOptions(repoPath),
    enabled,
    select: (rows) =>
      sessions.filter((one) => isNameTaken(rows, one)).map(({ id }) => id),
  });
  return isSuccess ? data : NONE;
}
