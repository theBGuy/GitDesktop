import type { SessionSummary } from "@/features/agent/contract";
import { agentShown } from "@/features/agent/words/copy";
import { useAgentStore } from "./index";
import { besideOf, waitingAsked } from "./side";

/** Who of a session's beside ones waits for the user, by name, among the agents that its own
 *  agent asked; null when none does. */
export function askedName(beside: readonly SessionSummary[] = []) {
  const found = waitingAsked(beside);
  return found ? agentShown(found) : null;
}

export const useAskedName = (id: string): string | null =>
  useAgentStore((s) => askedName(besideOf(s.summaries, id)));
