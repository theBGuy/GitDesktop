// What the composer shows and what each key does, for every state a session can be in.
import type {
  Agent,
  Capabilities,
  Request,
  SessionRecord,
  SessionSummary,
  Snapshot,
  Turn,
} from "@/features/agent/contract";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import { isGoalActive } from "@/features/agent/words/goal";
import { formatBinding } from "@/lib/hotkeys/binding";
import type { Aim } from "./pending";
import type { ComposerSession } from "./session";

export type ComposerStateName =
  | "heldElsewhere"
  | "kept"
  | "cutOff"
  | "new"
  | "opening"
  | "editingQueued"
  | "approval"
  | "question"
  | "runningSteer"
  | "runningQueue"
  | "stopping"
  | "pausedQueue"
  | "interrupted"
  | "idle";

/** What sending does. "editAndSend" gives the session a folder to edit in first, "side"
 *  leaves the session alone and asks its side chat, "goal" sets what it works toward. */
export type SendAction =
  | "start"
  | "save"
  | "decline"
  | "answer"
  | "steer"
  | "queue"
  | "send"
  | "editAndSend"
  | "side"
  | "goal";

/** What Escape does, once no menu takes it. */
export type EscapeAction = "leaveRecall" | "leaveEditing" | null;

export interface ComposerInput {
  /** Null = the new-session composer. */
  sessionId: string | null;
  /** Absent while the session is still opening. */
  session: ComposerSession | undefined;
  summary: SessionSummary | undefined;
  /** Whether the box holds anything to send, and whether it holds text. */
  hasContent: boolean;
  hasText: boolean;
  /** A queued message is in the box. */
  editing: boolean;
  /** The user moved a session that only reads to Edit, and it has no folder yet. */
  wantsFolder: boolean;
  /** Only a part of its folder may be there, until the user chose what becomes of it. */
  cutOff?: boolean;
  recalling: boolean;
  /** The text is one of GitDesktop's own commands, which is no message and no reply. */
  command?: "side" | "goal";
  /** It is a side chat's, beside the session it was started from. */
  aside?: boolean;
  /** The request the box's text was begun for; absent or null = it is a message. */
  meant?: string | null;
  aim?: Aim | null;
  /** The requests that were answered here already. They stay in the session until the
   *  agent closes them, and take nothing more. */
  answered?: string[];
}

export interface ComposerView {
  name: ComposerStateName;
  placeholder: string;
  /** Nothing can be typed. */
  locked: boolean;
  /** What the button does; null = no button. */
  primary: { label: string; action: SendAction } | null;
  /** The other way to deliver a message, in the button's menu. */
  second: { label: string; action: SendAction } | null;
  enter: SendAction | null;
  modEnter: SendAction | null;
  escape: EscapeAction;
  /** Whether Up on the first line walks through earlier prompts. */
  recalls: boolean;
  /** The request the box's text answers, or would if it was typed now. */
  answers: string | null;
  /** The text was begun for a request that can't be answered any more: a press only puts
   *  it above the box. */
  orphaned: boolean;
  /** What the first character typed into the empty box is meant for. */
  begins: string | null;
  /** What the line above the text says it is for: a request, or "gone" for one that can't
   *  be answered any more. Null = a message, or nothing was begun or picked yet. */
  about: Request | "gone" | null;
  /** The last turn broke off and can be picked up. */
  interrupted: boolean;
  stop: "none" | "ready" | "held";
}

const LABEL: Record<SendAction, string> = {
  start: "Start",
  save: "Save",
  decline: "Decline",
  answer: "Send answer",
  steer: "Steer",
  queue: "Queue",
  send: "Send",
  editAndSend: "Start editing and send",
  side: "Ask",
  goal: "Set goal",
};

/** In place of all of them when a press can only put the text above the box. */
const SET_ASIDE = "Set aside";

const PLACEHOLDER: Partial<Record<ComposerStateName, string>> = {
  heldElsewhere: "Close it in the other window to write here.",
  kept: "Resume the session to write here.",
  cutOff: "Resume the session to write here.",
  new: "Describe the work. Type @ for files, # for issues and pull requests, / for commands.",
  opening: "Send a message…",
  editingQueued: "Edit the queued message…",
  runningSteer: "Steer it now, or queue this for the next turn…",
  runningQueue: "Queue this for the next turn…",
};
const IDLE_PLACEHOLDER = "Send a message…";
const ASIDE_PLACEHOLDER = "Ask another question…";
/** The request's card stands above the box. */
const TO_CARD = formatBinding("shift+tab");
const ASKED_PLACEHOLDER = {
  approval: (toCard: string) => `Reply to decline with a reason, or ${toCard}…`,
  question: (toCard: string) => `Type your own answer, or ${toCard}…`,
  other: (toCard: string) => `${toCard}, or type a message…`,
};
const PLAN_PLACEHOLDER = "Ask for a change to the plan…";

interface TextReply {
  id: string;
  action: "decline" | "answer";
}

/** The reply that text makes to a request; null when it takes none. */
function replyTo(
  request: Request,
  capabilities: Pick<Capabilities, "declineFeedback">,
): TextReply | null {
  const { id } = request;
  if (request.type === "approval")
    return request.takesFeedback && capabilities.declineFeedback
      ? { id, action: "decline" }
      : null;
  const [part, ...others] = request.questions;
  return part?.allowText && others.length === 0
    ? { id, action: "answer" }
    : null;
}

type Asking = Pick<ComposerSession, "requests"> & {
  capabilities: Pick<Capabilities, "declineFeedback">;
};
type Typed = Pick<ComposerInput, "hasText" | "meant" | "aim">;

/** The reply text makes when it is begun now. With several requests open only a pick says
 *  which one it is for. */
function replyNow(
  { requests, capabilities }: Asking,
  aim: ComposerInput["aim"],
): TextReply | null {
  const request = aim
    ? requests.find(({ id }) => id === aim.request)
    : requests.length === 1
      ? requests[0]
      : undefined;
  return request ? replyTo(request, capabilities) : null;
}

/** Text keeps the meaning it was begun with: a request that opens later never turns it
 *  into an answer, and one that closes never into an answer to another. */
function replyOf(
  session: Asking,
  { hasText, meant, aim }: Typed,
): TextReply | null {
  if (!hasText) return replyNow(session, aim);
  const request = session.requests.find(({ id }) => id === meant);
  return request ? replyTo(request, session.capabilities) : null;
}

/** The newest turn that wasn't rewound past. */
const lastTurn = ({ turns }: Pick<ComposerSession, "turns">) =>
  turns.findLast((one) => !one.hidden);

type Agents = Pick<ComposerSession, "turns" | "record">;

/** Who had the last turn, while the next message is for another agent; else null. */
export function agentBefore(session: Agents): Agent | null {
  const last = lastTurn(session);
  return last && last.agent !== session.record.agent ? last.agent : null;
}

/** Who asked. The record's agent is the next turn's. */
export const agentOf = (
  { turns, record }: Agents,
  { turnId }: Pick<Request, "turnId">,
): Agent => turns.find(({ id }) => id === turnId)?.agent ?? record.agent;

/** Nobody listens for the answer any more, so it goes out as a message (`reply` in the
 *  engine's commands.rs). */
export const isTurnOver = (
  { turns }: Pick<ComposerSession, "turns">,
  request: Request,
): boolean =>
  request.type === "question" &&
  !request.blocking &&
  turns.find(({ id }) => id === request.turnId)?.outcome !== undefined;

type Used = Pick<Turn, "model" | "effort">;

/** What a session's agents were set to when another one was picked over them, by session. */
const setBefore = new Map<string, Map<Agent, Used>>();

export const forgetUsedForTests = () => setBefore.clear();

/** Before another agent is picked: its own model and effort may never have had a turn. */
export function noteUsed({ id, agent, model, effort }: SessionRecord) {
  const agents = setBefore.get(id) ?? new Map<Agent, Used>();
  setBefore.set(id, agents.set(agent, { model, effort }));
}

/** The model and effort an agent was last set to here, or else last worked with; undefined
 *  when it never did. */
export function lastUsed(
  { record, turns }: Agents,
  agent: Agent,
): Used | undefined {
  const set = setBefore.get(record.id)?.get(agent);
  if (set) return set;
  const last = turns.findLast((one) => !one.hidden && one.agent === agent);
  return last && { model: last.model, effort: last.effort };
}

export const isPlanReady = ({ items }: Turn): boolean =>
  items.some((item) => item.type === "plan" && item.state === "ready");

/** Whether the newest turn's plan is ready and nothing asks or runs. */
export function hasReadyPlan(session: ComposerSession): boolean {
  const last = lastTurn(session);
  return (
    session.record.access === "plan" &&
    session.phase === "idle" &&
    session.requests.length === 0 &&
    last !== undefined &&
    isPlanReady(last)
  );
}

const isInterrupted = (session: ComposerSession) =>
  session.phase === "idle" && lastTurn(session)?.outcome === "interrupted";

/** Whether a message can go into the turn that runs. As long as the question about a flagged
 *  one is open, answered here or not, the engine queues every other: a new message would end
 *  the question. And once the user takes that message back, until the turn is over. */
export const takesSteer = ({
  capabilities,
  requests,
  takingBack,
}: Pick<Snapshot, "capabilities" | "requests" | "takingBack">): boolean =>
  capabilities.steer &&
  takingBack === undefined &&
  !requests.some((one) => one.type === "question" && one.flagged);

/** The state without the request, the kept or the held strips: how a message would be
 *  delivered. One for another agent never goes into the turn that runs. */
function runState(
  session: ComposerSession,
  canSteer: boolean,
): ComposerStateName {
  switch (session.phase) {
    case "starting":
    case "running":
    case "waiting":
      return canSteer && agentBefore(session) === null
        ? "runningSteer"
        : "runningQueue";
    case "committing":
      return "runningQueue";
    case "stopping":
      return "stopping";
    case "idle":
      if (session.queue.length > 0 && session.paused) return "pausedQueue";
      return isInterrupted(session) ? "interrupted" : "idle";
  }
}

/** Tested in this order: the first that applies wins. */
function nameOf(input: ComposerInput, canSteer: boolean): ComposerStateName {
  const { sessionId, session, summary } = input;
  if (session?.heldElsewhere ?? summary?.heldElsewhere) return "heldElsewhere";
  if (session?.record.kept ?? summary?.kept) return "kept";
  if (input.cutOff) return "cutOff";
  if (sessionId === null) return "new";
  if (!session) return "opening";
  if (input.editing) return "editingQueued";
  if (input.command) return runState(session, canSteer);
  const reply = replyOf(session, input);
  if (!reply) return runState(session, canSteer);
  return reply.action === "decline" ? "approval" : "question";
}

function placeholderOf(name: ComposerStateName, input: ComposerInput): string {
  const { session } = input;
  if (session?.requests.length && name !== "editingQueued") {
    const { requests } = session;
    const reply = replyOf(session, input);
    const request = requests.find(({ id }) => id === reply?.id) ?? requests[0];
    const key = name === "approval" || name === "question" ? name : "other";
    const goal = isTurnOver(session, request)
      ? "go to the question"
      : `answer ${AGENT_LABEL[agentOf(session, request)]}`;
    return ASKED_PLACEHOLDER[key](`${TO_CARD} to ${goal}`);
  }
  const before = session ? agentBefore(session) : null;
  return session && before && name === "runningQueue"
    ? `Goes to ${AGENT_LABEL[session.record.agent]} when ${AGENT_LABEL[before]} has finished…`
    : (PLACEHOLDER[name] ??
        (input.aside ? ASIDE_PLACEHOLDER : IDLE_PLACEHOLDER));
}

/** The way into a turn that runs, once the next message is for another agent. A turn that
 *  still starts takes none: the message would wait and go to the other one. */
function steerBefore(
  session: ComposerSession,
  canSteer: boolean,
): ComposerView["second"] {
  const before = agentBefore(session);
  const takesOne = session.phase === "running" || session.phase === "waiting";
  return before && canSteer && takesOne
    ? { label: `Steer ${AGENT_LABEL[before]} now`, action: "steer" }
    : null;
}

function stopOf(input: ComposerInput): ComposerView["stop"] {
  const { session, summary } = input;
  if (!session) return "none";
  switch (session.phase) {
    case "starting":
    case "running":
    case "waiting":
      return "ready";
    case "stopping":
      return "held";
    case "committing":
      // A goal's next turn starts right after.
      if (isGoalActive(session.record)) return "ready";
  }
  return summary?.background ? "ready" : "none";
}

const withoutAnswered = <T extends Asking>(
  session: T,
  answered: string[] = [],
): T =>
  session.requests.some(({ id }) => answered.includes(id))
    ? {
        ...session,
        requests: session.requests.filter(({ id }) => !answered.includes(id)),
      }
    : session;

/** A pick is over once its request was answered here, or, for a message, once the requests
 *  it passed by are closed. */
function openAim(
  { requests }: Pick<Asking, "requests">,
  { aim, answered = [] }: Pick<ComposerInput, "aim" | "answered">,
): Aim | null {
  if (!aim) return null;
  const isOver =
    aim.request === null
      ? !requests.some(({ id }) => aim.whileOpen.includes(id))
      : answered.includes(aim.request);
  return isOver ? null : aim;
}

/** Which request the box's text answers, or would if it was begun now, and which ones the
 *  user can pick it for: every other one that takes text. */
export function textAnswers(
  asking: Asking,
  typed: Typed &
    Pick<ComposerInput, "answered"> & {
      /** Something else than the session's own text is in the box. */
      isTaken: boolean;
    },
): { now: string | null; offers: string[] } {
  const open = withoutAnswered(asking, typed.answered);
  const reply = typed.isTaken
    ? null
    : replyOf(open, { ...typed, aim: openAim(open, typed) });
  const now = reply?.id ?? null;
  return {
    now,
    offers: open.requests
      .filter(
        (one) => now !== one.id && replyTo(one, open.capabilities) !== null,
      )
      .map(({ id }) => id),
  };
}

/** The states in which the box writes to no open session. */
const NO_COMMANDS = new Set<ComposerStateName>([
  "heldElsewhere",
  "kept",
  "cutOff",
  "new",
  "opening",
  "editingQueued",
]);

export function composerState(all: ComposerInput): ComposerView {
  const session = all.session && withoutAnswered(all.session, all.answered);
  const input = { ...all, session, aim: session && openAim(session, all) };
  const { hasContent, hasText, wantsFolder } = input;
  const canSteer = all.session !== undefined && takesSteer(all.session);
  const name = nameOf(input, canSteer);
  const command = NO_COMMANDS.has(name) ? undefined : input.command;
  const view: ComposerView = {
    name,
    placeholder: placeholderOf(name, input),
    locked: false,
    primary: null,
    second: null,
    enter: null,
    modEnter: null,
    escape: input.recalling ? "leaveRecall" : null,
    recalls: true,
    answers: null,
    orphaned: false,
    begins: null,
    about: null,
    interrupted: session !== undefined && isInterrupted(session),
    stop: stopOf(input),
  };
  const reply =
    session && !command && name !== "editingQueued"
      ? replyOf(session, input)
      : null;
  view.answers = reply?.id ?? null;
  view.orphaned = hasText && !command && !!input.meant && reply === null;
  view.begins = input.aim ? input.aim.request : view.answers;
  const isBegun = hasText ? !!input.meant : !!input.aim?.request;
  if (session && isBegun && !command && name !== "editingQueued")
    view.about = session.requests.find(({ id }) => id === reply?.id) ?? "gone";
  const sends = (action: SendAction, mod: SendAction = action) => {
    view.primary = {
      label: view.orphaned ? SET_ASIDE : LABEL[action],
      action,
    };
    if (view.orphaned) view.second = null;
    if (!hasContent) return view;
    view.enter = action;
    view.modEnter = mod;
    return view;
  };
  if (command) return sends(command);
  switch (name) {
    case "heldElsewhere":
    case "kept":
    case "cutOff":
      return {
        ...view,
        locked: true,
        stop: "none",
        recalls: false,
        escape: null,
        interrupted: false,
        about: null,
        placeholder: PLACEHOLDER[name] ?? "",
      };
    case "new":
      view.recalls = false;
      view.escape = null;
      return sends("start");
    case "opening":
      return { ...view, recalls: false, escape: null };
    case "editingQueued":
      view.recalls = false;
      view.escape = "leaveEditing";
      return sends("save");
    case "approval":
    case "question":
      // The card above has its own buttons, so an empty box offers none.
      return hasContent && reply ? sends(reply.action) : view;
    case "runningSteer":
      view.second = { label: "Queue for the next turn", action: "queue" };
      return sends("steer", "queue");
    case "runningQueue":
      view.second = session ? steerBefore(session, canSteer) : null;
      return sends("queue");
    case "stopping":
      return sends("send");
    default:
      if (session && hasReadyPlan(session) && !wantsFolder)
        view.placeholder = PLAN_PLACEHOLDER;
      return sends(wantsFolder ? "editAndSend" : "send");
  }
}
