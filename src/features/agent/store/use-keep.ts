// The ways to keep a session: the same ones in its header, its row's menu and the palette.
import { useQuery } from "@tanstack/react-query";
import type { SessionSummary } from "@/features/agent/contract";
import { gitBranchAheadCount, gitRangeFiles } from "@/lib/git/api";
import { keep } from "./actions";
import { useIsFolderGone } from "./folders";
import { canKeep, isAtRest, restingArms } from "./groups";
import { useAgentStore } from "./index";
import { useCutOff } from "./use-cut-off";

export type KeepWay = "plain" | "one" | "all" | "over";

export interface KeepChoice {
  way: KeepWay;
  label: string;
  run: () => void;
}

interface OwnCommits {
  count: number;
  /** One commit can stand for them. Turns that undo each other leave nothing to put in it. */
  canBeOne: boolean;
}

/** The commits on the session's branch, as git counts them: an agent can make several in one
 *  turn. The turns say it until git has, and when it can't. */
function useOwnCommits(summary: SessionSummary) {
  const { id, repoPath, workspace, kept, last } = summary;
  const { mode, base, branch } = workspace;
  const files = summary.changes?.files ?? 0;
  const inTurns = useAgentStore(
    (s) =>
      s.open[id]?.turns.filter(
        (turn) => !turn.hidden && turn.checkpoint?.type === "commit",
      ).length ?? 0,
  );
  const isAsked =
    mode === "worktree" && !kept && base !== "" && isAtRest(summary);
  const { data, isPending } = useQuery({
    queryKey: [
      "agent-commits",
      repoPath,
      base,
      branch,
      // What a turn that ended changes.
      { ended: last?.endedAt, files, inTurns },
    ] as const,
    queryFn: async (): Promise<OwnCommits> => {
      const tip = `refs/heads/${branch}`;
      const count = await gitBranchAheadCount(repoPath, base, tip);
      if (count < 2 || files > 0) return { count, canBeOne: count > 1 };
      const changed = await gitRangeFiles(repoPath, base, tip);
      return { count, canBeOne: changed.length > 0 };
    },
    enabled: isAsked,
    retry: false,
    networkMode: "always",
  });
  const own: OwnCommits = data ?? {
    count: inTurns,
    canBeOne: inTurns > 1 && files > 0,
  };
  return { ...own, isCounting: isAsked && isPending };
}

export interface Keeping {
  /** At least one. */
  choices: KeepChoice[];
  /** There is something to keep. `endReason` says whether it can be done now. */
  isWorthIt: boolean;
  /** Git still counts the commits, so `choices` can change. */
  isCounting: boolean;
}

export function useKeep(summary: SessionSummary): Keeping {
  const { id } = summary;
  const { count, canBeOne, isCounting } = useOwnCommits(summary);
  const others = useAgentStore((s) => restingArms(s, summary).length);
  const cutOff = useCutOff(id);
  const isGone = useIsFolderGone(id);
  // A folder that is gone, or what is left of one, is no place to make one commit of several in.
  const isStopped = cutOff !== null && !cutOff.isRunning;
  const squash = canBeOne && !isStopped && !isGone;
  const choices: KeepChoice[] = squash
    ? [
        {
          way: "one",
          label: "Keep as one commit",
          run: () => void keep(id, { squash: true }),
        },
        {
          way: "all",
          label: `Keep all ${count} commits`,
          run: () => void keep(id, { squash: false }),
        },
      ]
    : [
        {
          way: "plain",
          label: "Keep",
          run: () => void keep(id, { squash: false }),
        },
      ];
  if (others > 0 && !isStopped)
    choices.push({
      way: "over",
      label: `Keep and discard ${others} other${others === 1 ? "" : "s"}`,
      run: () =>
        void keep(id, {
          squash,
          discardOthers: true,
          commits: squash ? count : undefined,
        }),
    });
  return {
    choices,
    isWorthIt: cutOff !== null || canKeep(summary, isCounting ? 0 : count),
    isCounting,
  };
}
