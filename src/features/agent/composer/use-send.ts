// Carries out what the composer's button and keys ask for.
import type {
  Agent,
  Delivery,
  NewWorkspace,
  Permission,
} from "@/features/agent/contract";
import { trackReply } from "@/features/agent/requests/answers";
import { useAgentStore } from "@/features/agent/store";
import {
  configure,
  queue,
  replyWithDraft,
  send,
  sendWords,
  setGoal,
  startEditing,
  steer,
  steerBefore,
} from "@/features/agent/store/actions";
import { hasContent } from "@/features/agent/store/drafts";
import { patchBox } from "./pending";
import type { ComposerSession } from "./session";
import { agentBefore, lastUsed, noteUsed, type SendAction } from "./state";
import { mergePicks } from "./use-start";

const DELIVER = { send, queue } as const;

/** How each of them asks the backend to deliver. */
export const DELIVERY: Partial<Record<SendAction, Delivery>> = {
  send: "auto",
  steer: "steer",
  queue: "queue",
};

/** What "Start editing" says for the user when the box is empty. */
const GO_AHEAD = "Go ahead with the plan.";

/** Until the session says that it edits. */
export const MOVING_HOLD = {
  going: "The session is moving to Edit. Your message goes out next.",
  landing: "The session is moving to Edit.",
} as const;

export type SessionAction = Exclude<
  SendAction,
  "start" | "save" | "side" | "goal"
>;

export interface MoveTo {
  workspace: NewWorkspace;
  agent?: Agent;
  /** In place of the session's own, which the agent doesn't offer at Edit. */
  permission?: Permission;
}

/** Takes back what was picked for a move to Edit. */
export const NO_PICKS = {
  access: undefined,
  workspace: undefined,
  permission: undefined,
};

/** Gives the session a folder to edit in. What was picked for it is used up then. */
async function moveToEdit(
  sessionId: string,
  { workspace, agent, permission }: MoveTo,
): Promise<boolean> {
  const session = useAgentStore.getState().open[sessionId];
  const isSwitch = agent && session && agent !== session.record.agent;
  const used = isSwitch ? lastUsed(session, agent) : undefined;
  // The first change of the settings can name the new agent already.
  if (isSwitch) noteUsed(session.record);
  // The backend refuses the move at a permission that the agent doesn't offer.
  if (
    permission &&
    !(await configure(sessionId, { ...(agent && { agent }), permission }))
  )
    return false;
  if (!(await startEditing(sessionId, workspace, agent))) return false;
  useAgentStore.getState().setDraft(sessionId, ({ start }) => ({
    start: mergePicks(start, NO_PICKS),
  }));
  // The move itself puts another agent at its defaults.
  if (used) await configure(sessionId, used);
  return true;
}

/** Resolves once the session says that it edits, or isn't open any more. */
function landed(sessionId: string): Promise<void> {
  const isThere = () => {
    const session = useAgentStore.getState().open[sessionId];
    return !session || session.record.access === "edit";
  };
  if (isThere()) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = useAgentStore.subscribe(() => {
      if (!isThere()) return;
      stop();
      resolve();
    });
  });
}

/** The same, with the box held until the session has landed there. */
async function move(sessionId: string, to: MoveTo): Promise<boolean> {
  patchBox(sessionId, { moving: "going" });
  if (!(await moveToEdit(sessionId, to))) {
    patchBox(sessionId, { moving: null });
    return false;
  }
  patchBox(sessionId, { moving: "landing" });
  void landed(sessionId).then(() => patchBox(sessionId, { moving: null }));
  return true;
}

/** Gives the session a goal. `to` = the folder it gets first, when it has none to edit
 *  in. */
export async function carryOutGoal(
  sessionId: string,
  words: string,
  to: MoveTo | null,
): Promise<void> {
  if (to === null || (await move(sessionId, to)))
    await setGoal(sessionId, words);
}

/** `left` is called once the message left the box, before its answer. */
export async function carryOut(
  action: SessionAction,
  session: ComposerSession,
  {
    written,
    to,
    requestId,
    left,
  }: {
    /** In place of what was typed. */
    written: string | undefined;
    to: MoveTo;
    /** The request a reply is for. */
    requestId: string | null;
    left: () => void;
  },
): Promise<void> {
  const { id } = session.record;
  let going: Promise<boolean> | undefined;
  switch (action) {
    case "decline":
    case "answer": {
      const request = session.requests.find((one) => one.id === requestId);
      if (request)
        going = trackReply(
          id,
          request.id,
          replyWithDraft(id, request.id, (said) =>
            request.type === "approval"
              ? { type: "decline", feedback: said }
              : {
                  type: "answer",
                  answers: [
                    {
                      questionId: request.questions[0].id,
                      labels: [],
                      text: said,
                    },
                  ],
                },
          ),
          () => useAgentStore.getState().open[id]?.requests ?? [],
        );
      break;
    }
    case "editAndSend": {
      const draft = useAgentStore.getState().drafts[id];
      const says = draft !== undefined && hasContent(draft);
      if (!(await move(id, to))) return;
      going = says ? send(id, written) : sendWords(id, GO_AHEAD);
      break;
    }
    case "steer":
      going =
        agentBefore(session) === null
          ? steer(id, written)
          : steerBefore(id, written);
      break;
    default:
      going = DELIVER[action](id, written);
  }
  if (going) left();
  await going;
}
