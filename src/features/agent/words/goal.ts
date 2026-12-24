// What a session's goal says, by contract value. KEEP IN SYNC with the bounds and the
// refusals of `live/goal.rs`.
import type {
  Access,
  Agent,
  Goal,
  GoalSummary,
  GoalWhy,
  Prompt,
  SessionSummary,
  Snapshot,
  Turn,
} from "@/features/agent/contract";
import { plainFirstLine } from "@/features/projects/status-summary";
import { isAgentKind } from "@/lib/ai/agent";
import { REPORTS_COST } from "@/lib/ai/agent-capabilities";

const MAX_CHARS = 4000;
const GOES_ON =
  "The agent goes on by itself until this is met. No new turn starts after ";
/** How long it goes on by itself, said once it is set. The engine looks at the bounds between
 *  turns only, so the last turn can pass them. An agent that names no price never
 *  reaches the bound in dollars. */
export const goalGoesOn = (agent: Agent): string =>
  GOES_ON +
  (isAgentKind(agent) && REPORTS_COST[agent]
    ? "10 turns, 2 hours or $10."
    : "10 turns or 2 hours.");
/** Whether a line under the box says that. */
export const saysGoesOn = (line: string | null | undefined): boolean =>
  line?.includes(GOES_ON) ?? false;
export const GOAL_ONLY_WORDS =
  "A goal takes only words. What you attached stays here for your next message.";
export const GOAL_NEEDS_EDIT =
  "A goal needs Edit. Switch the session to Edit first.";
/** For a side chat, and for a message that waits in the queue. */
export const NO_GOAL_HERE =
  "A goal can't be set here. Set it in the session's own box.";

/** Why these words can't be a goal, or null. */
export function goalHold(words: string, access: Access): string | null {
  switch (true) {
    case access !== "edit":
      return GOAL_NEEDS_EDIT;
    case !words.trim():
      return "Say what has to be true, for example /goal all tests pass.";
    case [...words.trim()].length > MAX_CHARS:
      return "A goal can have at most 4,000 characters.";
    default:
      return null;
  }
}

/** The same for a goal a new session begins with. */
export function newGoalHold(
  words: string,
  start: { access: Access; compareWith?: unknown[] },
  draft: { attachments: unknown[]; comments: unknown[]; context: unknown[] },
): string | null {
  const { attachments, comments, context } = draft;
  switch (true) {
    case start.compareWith !== undefined:
      return "A goal works with one agent.";
    case attachments.length + comments.length + context.length > 0:
      return GOAL_ONLY_WORDS;
    default:
      return goalHold(words, start.access);
  }
}

// ---------------------------------------------------------------- how it goes

const turnsOf = (count: number) => `${count} turn${count === 1 ? "" : "s"}`;

/** What a blocked agent needs, or "". It writes Markdown, and this is one line of plain
 *  words. */
export const goalReason = ({ said = "" }: Pick<Goal, "said">): string =>
  plainFirstLine(said, true);

const withReason = (text: string, goal: Goal): string => {
  const reason = goalReason(goal);
  return reason ? `${text}: “${reason}”` : `${text}.`;
};

const STOPPED: Record<GoalWhy, (goal: Goal) => string> = {
  user: () => "Goal stopped.",
  // The user's next message is no answer to it any more.
  blocked: (goal) => withReason("Goal stopped with a question", goal),
  turns: ({ maxTurns }) =>
    `The goal stopped after ${turnsOf(maxTurns)}. It isn't met yet.`,
  time: () => "The goal stopped after 2 hours. It isn't met yet.",
  cost: () =>
    "The goal stopped because its turns cost $10 or more, as the agent counts it.",
  noProgress: () =>
    "The goal stopped because two turns in a row changed no file.",
  unclear: () =>
    "The goal stopped because the agent didn't say whether it is met.",
  failed: () => "The goal stopped because a turn failed.",
  limit: () => "The goal stopped because the agent hit a usage limit.",
  declined: () => "The goal stopped after you said no.",
  notCommitted: () =>
    "The goal stopped because its changes couldn't be committed.",
  restart: () => "The goal stopped because GitDesktop closed.",
  hidden: () => "The goal stopped because AI features were hidden.",
  folder: () => "The goal stopped because this session's folder is gone.",
  unknown: () => "Goal stopped.",
};

/** What a press can't help with. */
const IS_FINAL = new Set<GoalWhy>(["hidden", "folder"]);

/** What the engine writes on a turn that ended before its agent heard of it. */
const NEVER_ASKED = "neverAsked";
const wasAsked = ({ checkpoint }: Pick<Turn, "checkpoint">) =>
  !(checkpoint?.type === "none" && checkpoint.detail === NEVER_ASKED);

/** The turn the goal ended with: the last of those that counted then. */
const endOf = (
  { from, turns: count = 0 }: Goal,
  turns: Snapshot["turns"],
): Turn | undefined =>
  turns.filter((one) => one.index >= from && wasAsked(one))[count - 1];

/** Whether the user's next message is the answer a blocked agent waits for. KEEP IN SYNC
 *  with `asks` in the engine, which says it of a session's row. */
function asks(
  goal: Goal,
  { turns, record }: Pick<Snapshot, "turns" | "record">,
): boolean {
  const last = turns.findLast((one) => !one.hidden);
  return (
    goal.why === "blocked" &&
    record.access === "edit" &&
    last !== undefined &&
    endOf(goal, turns)?.id === last.id
  );
}

/** Whether something else has its turn before the goal's first one. */
const isBehind = (
  { from }: Goal,
  {
    turns,
    phase,
    queue,
    paused,
    requests,
  }: Pick<Snapshot, "turns" | "phase" | "queue" | "paused" | "requests">,
): boolean =>
  phase === "committing" ||
  phase === "stopping" ||
  requests.length > 0 ||
  (queue.length > 0 && !paused) ||
  turns.some((one) => !one.hidden && !one.outcome && one.index < from);

export interface GoalWords {
  text: string;
  /** The user's own words, behind `text`. */
  goal?: string;
  more?: string;
  /** Whether it can be taken up again. */
  canGoOn: boolean;
}

/** Null = nothing to say: a state that this build doesn't know. `row` = what the session's
 *  row says of it, which counts the turns that have begun. It comes on another channel, so
 *  it can still be about the goal's last end. */
export function goalWords(
  goal: Goal,
  session: Pick<
    Snapshot,
    "record" | "turns" | "phase" | "queue" | "paused" | "requests"
  >,
  row: GoalSummary | undefined,
): GoalWords | null {
  const { state, why = "unknown", maxTurns } = goal;
  const begun = row?.state === state ? row.turn : 0;
  // The conversation doesn't show how it ended any more.
  const isUndone = endOf(goal, session.turns)?.hidden === true;
  switch (state) {
    case "active":
      if (begun === 0 && isBehind(goal, session))
        return {
          text: "The goal starts after what is running now.",
          canGoOn: false,
        };
      return {
        text: `Goal, turn ${Math.max(begun, 1)} of ${maxTurns}:`,
        goal: goal.text,
        ...(session.paused &&
          session.queue.length > 0 && {
            more: "Your queued messages wait. The goal goes on without them.",
          }),
        canGoOn: false,
      };
    case "met":
      if (isUndone) return { text: STOPPED.user(goal), canGoOn: true };
      return {
        text: `Goal met after ${turnsOf(goal.turns ?? begun)}.`,
        canGoOn: false,
      };
    case "stopped":
      return {
        text: asks(goal, session)
          ? withReason("The agent needs you for this goal", goal)
          : STOPPED[why === "blocked" && isUndone ? "user" : why](goal),
        canGoOn: !IS_FINAL.has(why),
      };
    default:
      return null;
  }
}

/** The line a goal is known by: all of it can be as long as a page. */
export function goalLine(goal: string): string {
  const [line, ...rest] = goal.trim().split("\n");
  return rest.length > 0 ? `${line.trimEnd()} …` : line;
}

/** The same in one breath. */
export const goalSaid = ({ text, goal, more }: GoalWords): string =>
  [text, goal && goalLine(goal), more].filter(Boolean).join(" ");

/** A message as the user typed it: one that set a goal went out without its command. Any
 *  other message under a goal carries it too, beside words of its own. */
export const typedText = ({
  text,
  context,
}: Pick<Prompt, "text" | "context">): string =>
  context.some((one) => one.type === "goal" && one.body === text)
    ? `/goal ${text}`
    : text;

export const isGoalActive = ({
  goal,
}: Pick<SessionSummary, "goal"> | { goal?: Pick<Goal, "state"> }): boolean =>
  goal?.state === "active";

/** Whether a session shows as unread. The turns of a goal are no news one by one: what it asks
 *  for is, and its end. */
export const isNews = (
  summary: Pick<SessionSummary, "unread" | "goal" | "approvals" | "questions">,
): boolean =>
  summary.unread &&
  (!isGoalActive(summary) || summary.approvals + summary.questions > 0);

/** In a session's row, "" unless a turn of its goal has begun. */
export const goalNote = ({ goal }: Pick<SessionSummary, "goal">): string =>
  goal?.state === "active" && goal.turn > 0
    ? `Goal ${goal.turn} of ${goal.maxTurns}`
    : "";
