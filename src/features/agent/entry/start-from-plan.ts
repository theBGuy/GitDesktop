import type { StartSource } from "@/features/agent/composer/start-choices";
import type { SessionSummary } from "@/features/agent/contract";
import { planIssue } from "@/features/agent/conversation/artifact";
import { useAgentStore } from "@/features/agent/store";
import { pressHere } from "@/features/agent/store/actions";
import { openOnPlan } from "@/features/agent/store/entry";
import { newestCommitOf, sessionLabel } from "@/features/agent/words/copy";
import { foldersKnown } from "@/lib/ai/own-folders";
import { presentError } from "@/lib/error-summary";
import { gitBranchTips, tipOf } from "@/lib/git/api";
import { toastComposedError } from "@/lib/toast";

/** A session's newest commit. Rejects when it can't be read, also because the session went. */
export async function newestCommit(
  repoPath: string,
  { branch }: Pick<StartSource, "branch">,
): Promise<string> {
  const tip = tipOf(await gitBranchTips(repoPath, [branch]), branch);
  if (tip === undefined) throw new Error("Its branch isn't there any more.");
  return tip;
}

/** Opens the new-session box on a session's plan, at Edit and in a container: a session's
 *  own place never changes. `from` = what the new worktree starts from: a branch, or the
 *  session whose files were read. The new one has no link to that, so it takes its commit. */
export async function planIntoContainer(
  id: string,
  from: string | SessionSummary,
): Promise<void> {
  const at = () => useAgentStore.getState().open[id];
  const repoPath = at()?.record.repoPath;
  if (repoPath === undefined) return;
  const stillHere = pressHere();
  // A plan names no folder of the user's outside its own session.
  await foldersKnown(repoPath);
  const workspace = await (async () => {
    if (typeof from === "string") return { mode: "worktree" as const, from };
    const source = { branch: from.workspace.branch, title: sessionLabel(from) };
    try {
      const commit = await newestCommit(repoPath, source);
      return { mode: "worktree" as const, from: commit, source };
    } catch (error) {
      const which = newestCommitOf(from);
      toastComposedError({
        title: `${which[0].toUpperCase()}${which.slice(1)} couldn't be read, so no new session was opened. ${presentError(error).summary}`,
        errors: [error],
      });
      return null;
    }
  })();
  if (!workspace) return;
  const session = at();
  const plan = session && planIssue(session);
  if (!plan || !stillHere()) return;
  const { agent, model, effort } = session.record;
  openOnPlan(repoPath, plan, {
    agent,
    model,
    effort,
    isolation: "container",
    workspace,
  });
}
