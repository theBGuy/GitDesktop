// The commits on a session's branch, as the engine counts them: an agent can make several in
// one turn, and so can the user by hand.
import { type QueryClient, useQuery } from "@tanstack/react-query";
import * as api from "@/features/agent/api";
import type { SessionCommits, SessionSummary } from "@/features/agent/contract";
import { branchesOptions, keepPreviousDataForKeyAxes } from "@/lib/git/queries";
import { useAgentStore } from "./index";

const COMMITS = "agent-commits";

/** After every write of ours to a session's branch, a failed one too: it can have joined the
 *  commits before it failed. */
export const rereadCommits = (queryClient: QueryClient) =>
  queryClient.invalidateQueries({ queryKey: [COMMITS] });

export interface CommitsRead {
  /** Undefined = nothing to go by: not asked, not answered yet, or the read failed. */
  commits: SessionCommits | undefined;
  /** Asked, and the answer isn't in. `commits` can hold the one before it. */
  isReading: boolean;
  isFailed: boolean;
  /** What the turns say they made, for as long as git hasn't answered. */
  inTurns: number;
}

/** Read again when a turn ends, when the changes or the branch's date in the branch list move,
 *  and after `rereadCommits`. It finds the branch first, and may note it: never on an
 *  interval. */
export function useCommits(
  summary: SessionSummary,
  {
    anew = false,
    isAsked = true,
  }: {
    /** For a dialog: an answer from before it opened doesn't count, since commits typed in a
     *  terminal can leave every part of the key as it was. Neither does one that could no
     *  longer be read again. */
    anew?: boolean;
    /** False where a dialog says nothing of commits. */
    isAsked?: boolean;
  } = {},
): CommitsRead {
  const { id, repoPath, workspace, phase, last, changes } = summary;
  const { mode, base, branch } = workspace;
  const inTurns = useAgentStore(
    (s) =>
      s.open[id]?.turns.filter(
        (turn) => !turn.hidden && turn.checkpoint?.type === "commit",
      ).length ?? 0,
  );
  const hasBranch = isAsked && mode === "worktree" && base !== "";
  const { data: listedAt } = useQuery({
    ...branchesOptions(repoPath),
    enabled: hasBranch,
    select: (rows) => rows.find(({ name }) => name === branch)?.lastCommitDate,
  });
  // Not `isAtRest`: the commits are wanted while something the agent started still runs.
  const enabled = hasBranch && phase === "idle";
  const read = useQuery({
    queryKey: [
      COMMITS,
      repoPath,
      id,
      branch,
      {
        ended: last?.endedAt,
        files: changes?.files ?? 0,
        inTurns,
        listedAt,
      },
    ] as const,
    queryFn: () => api.sessionCommits(id),
    enabled,
    retry: false,
    networkMode: "always",
    // The header keeps its buttons while the same branch is read again.
    placeholderData: keepPreviousDataForKeyAxes(repoPath, [
      [2, id],
      [3, branch],
    ]),
    // 0, or a change to a key that is cached would read nothing, and the dialog wait for good.
    ...(anew && { refetchOnMount: "always" as const, staleTime: 0 }),
  });
  const isOld = anew && (!read.isFetchedAfterMount || read.isError);
  return {
    commits: isOld ? undefined : read.data,
    isReading:
      enabled &&
      (read.isPending ||
        read.isPlaceholderData ||
        (anew && !read.isFetchedAfterMount)),
    isFailed: enabled && read.isError,
    inTurns,
  };
}
