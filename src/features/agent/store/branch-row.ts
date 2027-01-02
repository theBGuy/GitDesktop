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

/** The branch name that a session's pull request is looked up by: its row's, else the one on
 *  record. Null = that one is another session's by now, and it has no row of its own. A branch
 *  that was only deleted isn't that. */
function pullNameOf(rows: readonly Branch[], session: Session): string | null {
  const row = branchRowOf(rows, session);
  if (row) return row.name;
  const { branch } = session.workspace;
  const isTaken = rows.some(
    ({ name, session: mark }) =>
      name === branch && !!mark && mark !== session.id,
  );
  return isTaken ? null : branch;
}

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
      isTaken: session !== undefined && pullNameOf(rows, session) === null,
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

/** The rows that can be a session's, by its name on record or its mark: for a long list of
 *  sessions, none of which then walks the whole branch list. */
function rowsNear(rows: readonly Branch[]): (session: Session) => Branch[] {
  const named = new Map(rows.map((row) => [row.name, row]));
  const marked = new Map<string, Branch[]>();
  for (const row of rows) {
    if (!row.session) continue;
    const same = marked.get(row.session);
    if (same) same.push(row);
    else marked.set(row.session, [row]);
  }
  return ({ id, workspace }) => {
    const own = marked.get(id) ?? [];
    const row = named.get(workspace.branch);
    return row && row.session !== id ? [row, ...own] : own;
  };
}

type PullNames = Readonly<Record<string, string | null>>;

const namesBy = (
  sessions: readonly Session[],
  nameOf: (session: Session) => string | null,
): PullNames =>
  Object.fromEntries(sessions.map((one) => [one.id, nameOf(one)]));

/** `pullNameOf` each of `sessions`, by id. While the list isn't read, and when it failed since,
 *  the names on record. */
export function usePullNames(
  repoPath: string,
  sessions: readonly Session[],
  enabled: boolean,
): PullNames {
  const { data, isSuccess } = useQuery({
    ...branchesOptions(repoPath),
    enabled,
    select: (rows) => {
      const near = rowsNear(rows);
      return namesBy(sessions, (one) => pullNameOf(near(one), one));
    },
  });
  return isSuccess ? data : namesBy(sessions, (one) => one.workspace.branch);
}
