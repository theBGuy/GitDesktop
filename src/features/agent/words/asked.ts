// What a session's agent asked another one, in words.
import type { SessionSummary, SubagentStatus } from "@/features/agent/contract";
import { SUBAGENT_STATUS_WORD } from "./timeline";

/** What stands in place of an answer that a stopped one never gave. */
const STOPPED_WITHOUT_WORDS = "It was stopped with this turn.";
export const askedSaid = (
  status: SubagentStatus,
  summary: string | undefined,
): string | undefined =>
  summary || (status === "stopped" ? STOPPED_WITHOUT_WORDS : undefined);

/** Where the asked one stands. Its own session knows more than the step that asked: the user
 *  can go on with it. */
export function askedState(
  status: SubagentStatus,
  child: SessionSummary | undefined,
): { state: SubagentStatus | "needsYou"; word: string } {
  if (child && child.approvals + child.questions > 0)
    return { state: "needsYou", word: "needs you" };
  if (child && child.phase !== "idle" && status !== "running")
    return { state: "running", word: "working" };
  return { state: status, word: SUBAGENT_STATUS_WORD[status].toLowerCase() };
}
