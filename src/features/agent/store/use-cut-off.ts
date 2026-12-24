import type { SessionSummary } from "@/features/agent/contract";
import { type CutOff, cutOffOf } from "./groups";
import { useAgentStore } from "./index";

/** What is under way or stopped half way in the session's folder, or null. */
export function useCutOff(id: string): CutOff | null {
  const busy = useAgentStore((s) => s.busy[id]);
  const summary = useAgentStore(
    (s): SessionSummary | undefined => s.summaries[id],
  );
  return summary ? cutOffOf(summary, busy) : null;
}
