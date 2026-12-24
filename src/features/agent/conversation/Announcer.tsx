import { useEffect, useState } from "react";
import { agentOf } from "@/features/agent/composer/state";
import type {
  GoalSummary,
  SessionSummary,
  Snapshot,
} from "@/features/agent/contract";
import { requestTitle } from "@/features/agent/requests/card";
import { useAgentStore } from "@/features/agent/store";
import { askedBy, besideOf } from "@/features/agent/store/side";
import type { AgentState } from "@/features/agent/store/types";
import { agentShown } from "@/features/agent/words/copy";
import { goalSaid, goalWords } from "@/features/agent/words/goal";
import {
  PAUSED_REASON,
  turnSaid,
  warningsOf,
} from "@/features/agent/words/timeline";

/** Whether a turn's footer says its last word: the checkpoint comes after the outcome. */
function hasSettled({ turns, phase }: Snapshot, turnId: string): boolean {
  const turn = turns.find(({ id }) => id === turnId);
  if (!turn?.outcome) return false;
  return (
    turn.checkpoint !== undefined ||
    phase === "idle" ||
    turns.at(-1)?.id !== turnId
  );
}

/** What changed that has to be heard, or null. `unsaid` are the turns that ran while the
 *  session was on screen, `warned` those whose end was said, with how many warnings. */
function news(
  before: Snapshot,
  now: Snapshot,
  unsaid: Set<string>,
  warned: Map<string, number>,
): string | null {
  const opened =
    now.requests === before.requests
      ? []
      : now.requests.filter(
          ({ id }) => !before.requests.some((one) => one.id === id),
        );
  if (opened.length > 0) {
    const title = requestTitle(opened[0], agentOf(now, opened[0]));
    if (opened.length > 1)
      return `${opened.length} requests need your answer. The first: ${title}`;
    const open = now.requests.length;
    return `${asSentence(title)} Needs your answer.${open > 1 ? ` ${open} requests are open.` : ""}`;
  }
  if (now.turns !== before.turns || now.phase !== before.phase) {
    for (const turn of now.turns)
      if (turn.outcome === undefined) unsaid.add(turn.id);
    for (const id of unsaid)
      if (hasSettled(now, id)) {
        unsaid.delete(id);
        const turn = now.turns.find((one) => one.id === id);
        if (!turn) continue;
        warned.set(id, warningsOf(turn).length);
        return turnSaid(turn);
      }
    // A warning follows the turn's end as an event of its own, often before anything
    // could be read out, so it says the end again.
    for (const turn of now.turns) {
      const said = warned.get(turn.id);
      if (said === undefined) continue;
      const count = warningsOf(turn).length;
      if (count <= said) continue;
      warned.set(turn.id, count);
      return turnSaid(turn);
    }
  }
  if (now.paused && now.paused !== before.paused && now.queue.length > 0)
    return PAUSED_REASON[now.paused];
  return null;
}

const openRequests = ({ approvals, questions }: SessionSummary) =>
  approvals + questions;

const asSentence = (text: string) => (/[.?!]$/.test(text) ? text : `${text}.`);

/** What became of the goal, or null. `row` as in `goalWords`. A turn alone is no news. */
function goalNews(
  before: Snapshot,
  now: Snapshot,
  row: GoalSummary | undefined,
  unsaid: Set<string>,
): string | null {
  const { goal } = now.record;
  const was = before.record.goal;
  if (!goal || (goal.state === was?.state && goal.why === was.why)) return null;
  const words = goalWords(goal, now, row);
  if (!words) return null;
  // Its last turn's end was said a moment ago, and hardly read out yet.
  const last = now.turns.findLast((one) => !one.hidden);
  const isByItself = goal.state !== "active" && goal.why !== "user";
  const end =
    isByItself && last?.outcome && !unsaid.has(last.id) ? turnSaid(last) : "";
  return [end && asSentence(end), goalSaid(words)].filter(Boolean).join(" ");
}

/** An agent that the session's own one asked, with a new request for the user, or null. What
 *  is on screen beside the session has a voice of its own. */
function askedNews(
  id: string,
  now: AgentState,
  before: AgentState,
): string | null {
  if (now.summaries === before.summaries || before.listState !== "ready")
    return null;
  for (const one of besideOf(now.summaries, id)) {
    if (askedBy(one) === null || one.id === now.sideId) continue;
    const was = before.summaries[one.id];
    if (openRequests(one) > (was ? openRequests(was) : 0))
      return `${agentShown(one)}, which this session asked, needs your answer. It stands under Subagents.`;
  }
  return null;
}

/** Unheard, and another text: the same words twice are read out only when they changed. */
const AGAIN = String.fromCharCode(0xa0);

/** A conversation's one voice: what needs an answer, and how a turn ended. What was there when
 *  the session opened is never read out, and neither is anything the agent writes. */
export function Announcer({
  sessionId,
  prefix = "",
}: {
  sessionId: string | null;
  /** Said first, where the screen has another conversation. */
  prefix?: string;
}) {
  const [text, setText] = useState("");
  useEffect(() => {
    if (sessionId === null) return;
    setText("");
    let last = useAgentStore.getState().open[sessionId];
    const unsaid = new Set(
      last?.turns.filter((one) => !one.outcome).map(({ id }) => id),
    );
    const warned = new Map<string, number>();
    const say = (said: string) =>
      setText((heard) => (heard === said ? said + AGAIN : said));
    return useAgentStore.subscribe((state, previous) => {
      const asked = askedNews(sessionId, state, previous);
      if (asked !== null) say(asked);
      const { open, summaries } = state;
      const now = open[sessionId];
      const before = last;
      if (now === before) return;
      last = now;
      if (!now) return;
      if (!before) {
        for (const turn of now.turns) if (!turn.outcome) unsaid.add(turn.id);
        return;
      }
      const event = news(before, now, unsaid, warned);
      const row = summaries[sessionId]?.goal;
      const said = goalNews(before, now, row, unsaid) ?? event;
      if (said !== null) say(said);
      // What the turn before came to is no news beside the next one.
      else if (now.turns.length > before.turns.length) setText("");
    });
  }, [sessionId]);
  return (
    <div role="status" className="sr-only">
      {text && prefix + text}
    </div>
  );
}
