// Whether there is something to keep: the same answer in the session's header and its row's menu.
import type { SessionSummary } from "@/features/agent/contract";
import { canKeep } from "./groups";
import { useCommits } from "./use-commits";
import { useCutOff } from "./use-cut-off";

export interface Keeping {
  /** There is something to keep. `endReason` says whether it can be done now. */
  isWorthIt: boolean;
  /** Git still counts the commits, so one that isn't worth it can turn out to be. */
  isCounting: boolean;
}

export function useKeep(summary: SessionSummary): Keeping {
  const cutOff = useCutOff(summary.id);
  const { commits, isReading, inTurns } = useCommits(summary, {
    isAsked: !summary.kept,
  });
  // The turns say it until git has, and when it can't.
  const count = commits?.all ?? (isReading ? 0 : inTurns);
  return {
    isWorthIt: cutOff !== null || canKeep(summary, count),
    isCounting: isReading,
  };
}
