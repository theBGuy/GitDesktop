// A session's branch can get another name in the branch menu or in a terminal. The branch list
// shows that first: the session's mark goes along with its branch.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import * as api from "@/features/agent/api";
import { branchesOptions } from "@/lib/git/queries";
import type { Branch } from "@/lib/git/types";
import { useAgentDialogs } from "./dialogs";
import { useAgentStore } from "./index";
import type { AgentState } from "./types";
import { rereadCommits } from "./use-commits";

const asking = new Map<string, Promise<void>>();

/** Has the engine look where the session's branch is now, and note it. */
export function findBranch(id: string): Promise<void> {
  const running = asking.get(id);
  if (running) return running;
  const run = api
    .findSessionBranch(id)
    .then(() => undefined)
    .finally(() => asking.delete(id));
  asking.set(id, run);
  return run;
}

type Marked = { name: string; session: string };

const marksOf = (rows: Branch[]): Marked[] =>
  rows.flatMap(({ name, session }) => (session ? [{ name, session }] : []));

/** What was found under a name that its session doesn't know. Not while a write of ours to the
 *  branch is on its way, which tells the session itself. */
function movedOf(
  marked: Marked[],
  { summaries, busy }: Pick<AgentState, "summaries" | "busy">,
  renaming: string | null,
): Marked[] {
  return marked.filter(({ name, session }) => {
    const workspace = summaries[session]?.workspace;
    return (
      workspace?.mode === "worktree" &&
      workspace.branch !== name &&
      !busy[session] &&
      session !== renaming &&
      // A copy of the branch has the mark too.
      !marked.some(
        (one) => one.session === session && one.name === workspace.branch,
      )
    );
  });
}

/** The names that the engine was last asked about, by session, for every view that follows. It can
 *  answer the name it knew, as it does between two of them, and the list goes on showing the
 *  others. Once those are other names it is asked again. */
const asked = new Map<string, string[]>();

/** When the page began: what ended before is in the first branch list. */
const BEGAN = Date.now();
/** The end of the newest turn that a repository's branch list was read after. */
const readAfter = new Map<string, number>();

/** Follows the branches of the repository's sessions, those not on screen too. */
export function useBranchFollow(repoPath: string) {
  const queryClient = useQueryClient();
  const { data: marked } = useQuery({
    ...branchesOptions(repoPath),
    select: marksOf,
  });
  const renaming = useAgentDialogs(({ dialog }) =>
    dialog?.kind === "rename" ? dialog.id : null,
  );
  // As text, so that a view draws again only when it is something else.
  const moved = useAgentStore((s) =>
    JSON.stringify(movedOf(marked ?? [], s, renaming)),
  );
  useEffect(() => {
    const { summaries } = useAgentStore.getState();
    for (const [session, names] of asked) {
      const branch = summaries[session]?.workspace.branch;
      if (branch && names.includes(branch)) asked.delete(session);
    }
    const found = new Map<string, string[]>();
    for (const { name, session } of JSON.parse(moved) as Marked[])
      found.set(session, [...(found.get(session) ?? []), name]);
    for (const [session, names] of found) {
      names.sort();
      const before = asked.get(session);
      if (JSON.stringify(before) === JSON.stringify(names)) continue;
      asked.set(session, names);
      const ask = async () => {
        // Where the question about the earlier names still runs, its answer isn't about these.
        if (before) await asking.get(session)?.catch(() => undefined);
        await findBranch(session);
      };
      void ask().then(
        () => rereadCommits(queryClient),
        () => {
          if (asked.get(session) === names) asked.delete(session);
        },
      );
    }
  }, [moved, queryClient]);

  // The branch list says how far a branch is ahead, and a turn can have made commits.
  const endedAt = useAgentStore((s) => {
    let newest = 0;
    for (const one of Object.values(s.summaries))
      if (
        one.repoPath === repoPath &&
        one.workspace.mode === "worktree" &&
        one.phase === "idle"
      )
        newest = Math.max(newest, one.last?.endedAt ?? 0);
    return newest;
  });
  useEffect(() => {
    if (endedAt <= (readAfter.get(repoPath) ?? BEGAN)) return;
    readAfter.set(repoPath, endedAt);
    void queryClient.invalidateQueries({
      queryKey: branchesOptions(repoPath).queryKey,
    });
  }, [endedAt, repoPath, queryClient]);
}
