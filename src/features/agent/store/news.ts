// Tells the user about sessions they aren't looking at.
import type {
  GoalSummary,
  LastTurn,
  Outcome,
  SessionSummary,
} from "@/features/agent/contract";
import { goalReason, isGoalActive } from "@/features/agent/words/goal";
import { emitNotification } from "@/lib/notifications/emit";
import type { NotificationTone } from "@/lib/stores/notifications";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { isSnoozed, sessionLabel, useAgentStore } from "./index";
import { askedBy, isSideChat, waitingAsked } from "./side";
import { isWatchingSession } from "./watching";

interface Ending {
  title: string;
  /** The title for a side chat, and for an agent that another one asked. */
  side: string;
  asked: string;
  tone: NotificationTone;
  /** The second line, in place of the session's name, which the title has then. */
  said?: string;
}

const ANSWERED = {
  side: "Side chat answered",
  asked: "Another agent answered",
};
const FAILED = { side: "Side chat failed", asked: "Another agent failed" };

/** Null = nothing to tell: the user stopped it, or it broke off and can go on. */
const ENDING: Record<Outcome, Ending | null> = {
  done: {
    title: "Agent finished",
    ...ANSWERED,
    tone: "success",
  },
  declined: {
    title: "Agent finished",
    ...ANSWERED,
    tone: "neutral",
  },
  failed: { title: "Agent failed", ...FAILED, tone: "danger" },
  stopped: null,
  interrupted: null,
  unknown: {
    title: "Agent finished",
    ...ANSWERED,
    tone: "neutral",
  },
};

/** The end of a goal, in place of the end of its last turn, which can have nothing to tell
 *  by itself. */
function goalEnding(
  { state, why }: GoalSummary,
  { tone, ...turn }: Ending = { title: "", ...FAILED, tone: "danger" },
): Ending {
  if (state === "met") return { ...turn, title: "Goal met", tone: "success" };
  const title = "Goal stopped";
  if (why === "failed") return { ...turn, title, tone: "danger" };
  return { ...turn, title, tone: tone === "success" ? "neutral" : tone };
}

const ASKS: Ending = {
  title: "Agent needs you",
  side: "Side chat needs you",
  asked: "Another agent needs you",
  tone: "warning",
};

const openRequests = ({ approvals, questions }: SessionSummary) =>
  approvals + questions;

function tell(
  { id, repoPath, ...summary }: SessionSummary,
  kind: "agent-done" | "agent-needs-you",
  { tone, said, ...titles }: Ending,
  dedupeKey: string,
) {
  const name = sessionLabel(summary);
  const what = (() => {
    if (askedBy(summary) !== null) return titles.asked;
    return isSideChat(summary) ? titles.side : titles.title;
  })();
  const [title, line] = said ? [`${what}: ${name}`, said] : [what, name];
  emitNotification({
    source: "agents",
    row: {
      kind,
      tone,
      title,
      subtitle: line,
      repoPath,
      repoName: repoNameFromPath(repoPath),
      target: { type: "agent", sessionId: id },
      dedupeKey,
    },
    // Also with the window focused: the one session on screen is left out already.
    os: { title, body: line, focus: "always" },
  });
}

const isInTurn = ({ phase }: SessionSummary) =>
  phase !== "idle" && phase !== "committing";

/** Whether its next turn can still start by itself: a message the agent holds starts one
 *  after the commit, and a goal one after the other. A paused queue waits for the user. */
const mayGoOn = (summary: SessionSummary) =>
  summary.phase === "committing" ||
  isGoalActive(summary) ||
  (summary.queued > 0 && summary.paused === undefined);

/** A queue the user stopped earlier stays paused while later messages run. */
const isStoppedNow = (before: SessionSummary, now: SessionSummary) =>
  (now.paused === "stopped" && before.paused !== "stopped") ||
  goalEndedNow(before, now)?.why === "user";

/** The goal that was active until this report. */
const goalEndedNow = (before: SessionSummary, { goal }: SessionSummary) =>
  isGoalActive(before) && goal && goal.state !== "active" ? goal : undefined;

/** The ended turns that wait for what comes next, by session, each with the goal that ended
 *  with it. */
type Untold = Map<string, { last: LastTurn; goal?: GoalSummary }>;

function compare(
  untold: Untold,
  before: SessionSummary | undefined,
  now: SessionSummary,
) {
  const { id, last } = now;
  // The window that drives a session tells of it. What a session brings along when it
  // first shows (the import, a copy, another window's) happened before.
  if (!before || before.heldElsewhere || now.heldElsewhere) {
    untold.delete(id);
    return;
  }
  if (last && (last.endedAt ?? 0) > (before.last?.endedAt ?? 0))
    untold.set(id, { last });
  const waiting = untold.get(id);
  const goal = goalEndedNow(before, now);
  if (waiting && goal) waiting.goal = goal;
  let ended = waiting?.last;
  // The engine can report the end of a turn and the start of the next one together. Only
  // that next one's end tells then: it can be cut off, and leaves no newer end.
  const isOver = isInTurn(now) || isStoppedNow(before, now);
  // A failed turn of a goal ends it too, which is reported a moment later.
  const isTold =
    (ended?.outcome === "failed" || waiting?.goal?.why === "failed") &&
    !isGoalActive(now);
  if (!isTold && (isOver || mayGoOn(now))) ended = undefined;
  if (ended || isOver) untold.delete(id);
  const turn = ended ? ENDING[ended.outcome] : null;
  const isBlocked = ended !== undefined && now.goal?.asks === true;
  const ending = (() => {
    if (!ended || isBlocked) return null;
    return waiting?.goal ? goalEnding(waiting.goal, turn ?? undefined) : turn;
  })();
  const asks =
    isBlocked || (openRequests(now) > 0 && openRequests(before) === 0);
  if (!ending && !asks) return;
  const state = useAgentStore.getState();
  if (isWatchingSession(state, now)) return;
  if (isSnoozed(now, Date.now())) return;
  const parent = state.summaries[askedBy(now) ?? ""];
  if (parent) {
    // Its row stands for this one, so its snooze does too.
    if (isSnoozed(parent, Date.now(), waitingAsked([now]) !== undefined))
      return;
    // The agent that asked gets the answer, not the user.
    if (!asks && parent.phase !== "idle") return;
  }
  if (ending) tell(now, "agent-done", ending, `agent:${id}:${ended?.endedAt}`);
  if (asks)
    tell(
      now,
      "agent-needs-you",
      isBlocked ? { ...ASKS, said: goalReason(now.goal ?? {}) } : ASKS,
      `agent-needs:${id}:${isBlocked ? ended?.endedAt : now.since}`,
    );
}

/** Answers how to end it. */
export function startNotifying(): () => void {
  const untold: Untold = new Map();
  return useAgentStore.subscribe((now, before) => {
    if (now.summaries === before.summaries) return;
    // A list that has just come in, the first one or a new watch's, holds no news.
    if (before.listState !== "ready") {
      untold.clear();
      return;
    }
    for (const summary of Object.values(now.summaries))
      if (summary !== before.summaries[summary.id])
        compare(untold, before.summaries[summary.id], summary);
  });
}
