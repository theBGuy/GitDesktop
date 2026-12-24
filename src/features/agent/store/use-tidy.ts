import { useCallback } from "react";
import type { SessionSummary } from "@/features/agent/contract";
import { useSettings } from "@/lib/settings/queries";
import { isAgeHeld } from "./groups";
import { useAgentStore } from "./index";

/** After how many days a finished session stands in "Earlier", for every reader of
 *  `groupOf`; 0 = never. Until the settings are read none moves: they can say so. */
export function useTidyDays(): (summary: SessionSummary) => number {
  const days = useSettings().data?.agentTidyAfterDays ?? 0;
  const opened = useAgentStore((s) => s.opened);
  return useCallback(
    (summary) => (isAgeHeld(summary, opened, days) ? 0 : days),
    [opened, days],
  );
}
