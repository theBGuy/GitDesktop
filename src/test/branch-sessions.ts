import { act } from "@testing-library/react";
import { onTestFinished } from "vitest";
import type { SessionSummary } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import type { AgentState } from "@/features/agent/store/types";

/** Gives the Agent page's list these sessions, until the test's end. */
export function listSessions(
  sessions: SessionSummary[],
  listState: AgentState["listState"] = "ready",
) {
  const summaries = Object.fromEntries(sessions.map((s) => [s.id, s]));
  act(() => useAgentStore.setState({ summaries, listState }));
  const { summaries: none, listState: unread } =
    useAgentStore.getInitialState();
  onTestFinished(() =>
    act(() => useAgentStore.setState({ summaries: none, listState: unread })),
  );
}

/** What every surface says of a branch that an open session has in its folder. */
export const openSentence = (branch: string, title: string) =>
  `${branch} is open in the agent session “${title}”. Keep that session first, or go on working in it there.`;
