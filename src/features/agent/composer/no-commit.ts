import type { Isolation, NewWorkspace } from "@/features/agent/contract";
import type { StartChoices } from "@/features/agent/store";
import { useBranches, useRepoStatus } from "@/lib/git/queries";
import { checkoutHold } from "./isolation";
import { startChoices } from "./start-choices";

export const NO_COMMIT =
  "Make a first commit before an agent works in its own worktree.";

/** What a new worktree starts from when nothing is picked. A detached HEAD, and one
 *  without a commit, has no branch to name. */
export const useCurrentBranch = (repoPath: string): string =>
  useBranches(repoPath).data?.find((one) => one.isCurrent)?.name ?? "HEAD";

/** Whether the repository has no commit yet. Only a read that answered so says it. */
export const useIsUnborn = (repoPath: string): boolean =>
  useRepoStatus(repoPath).data?.branch.oid === null;

/** Why a session with this isolation can't edit in a place; null when it can. */
export function usePlaceHold(
  repoPath: string,
  isolation?: Isolation,
): (workspace: NewWorkspace) => string | null {
  const branch = useCurrentBranch(repoPath);
  const isUnborn = useIsUnborn(repoPath);
  // Another branch that is there has one.
  return (workspace) =>
    isUnborn && workspace.mode === "worktree" && workspace.from === branch
      ? NO_COMMIT
      : checkoutHold(isolation, workspace.mode);
}

/** Whether these picks need a commit the repository doesn't have yet. */
export function useNoCommit(
  repoPath: string,
  picked: Partial<StartChoices>,
): boolean {
  const branch = useCurrentBranch(repoPath);
  const holdOf = usePlaceHold(repoPath);
  // Which agent it is changes nothing about the place.
  const { workspace } = startChoices(picked, {
    agent: "claude",
    isolation: "host",
    branch,
  });
  return holdOf(workspace) !== null;
}
