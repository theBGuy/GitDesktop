// What the session's message runs at: the level, the permission, and what the agent says
// it can do there.
import type {
  Access,
  Agent,
  Attachment,
  Capabilities,
  NewWorkspace,
  Permission,
} from "@/features/agent/contract";
import type { Draft } from "@/features/agent/store";
import { ACCESS_LABEL, AGENT_LABEL } from "@/features/agent/words/copy";
import { presentError } from "@/lib/error-summary";
import { attachedHold } from "./attachments";
import { useCapabilities } from "./capabilities";
import type { ComposerSession } from "./session";
import {
  answerNotes,
  fittingFor,
  forModel,
  type Looser,
  looserText,
  moveLossOf,
  notesFor,
} from "./start-choices";
import { hasReadyPlan } from "./state";

const failureOf = (error: unknown) =>
  `The agent couldn't be checked. ${presentError(error).summary}`;

/** The first one's answer, with the files that either takes. */
function eitherTakes(
  one: Capabilities | undefined,
  other: Capabilities | undefined,
): Capabilities | undefined {
  if (!one || !other) return one ?? other;
  const attachments = {
    images: one.attachments.images || other.attachments.images,
    files: one.attachments.files || other.attachments.files,
  };
  return { ...one, attachments };
}

export interface Level {
  /** Edit is picked for a session that has no folder yet: its next message moves it. */
  wantsFolder: boolean;
  /** Its plan can be edited from, and Edit isn't picked yet. */
  planIsReady: boolean;
  /** It has a folder to edit in already: a move to Edit goes on there. */
  hasFolder: boolean;
  /** What the box shows. */
  access: Access;
  workspace: NewWorkspace;
  /** Null = the user has to pick one for the move. */
  permission: Permission | null;
  capabilities: Capabilities | undefined;
  /** What the box takes files for: the agent that runs the next message, and the one that
   *  can be steered now. */
  attachesFor: Capabilities | undefined;
  /** The permission a move runs at, with what the agent says about its asking there, and
   *  whether it can ask at all; null while the agent hasn't said, or when the user has to pick
   *  one. */
  move: { permission: Permission; notes: string[]; approvals: boolean } | null;
  /** What a move to Edit does to the session's permission, and what the agent says about that. */
  loss: string | null;
  /** At Edit the agent offers nothing as strict as the session's permission. */
  looser: Looser | null;
  /** The permission a move has to bring along; absent = the session's own fits. */
  movesAt: Permission | undefined;
  /** Why the agent's answer at the level shown is missing. */
  asking: string | null;
  failed: { text: string; retry: () => void } | null;
  /** Why a message with these files can't go to the session as it is. One that steers
   *  goes to the agent of the running turn, any other to the session's own. */
  messageHold: (attachments: Attachment[], steers?: boolean) => string | null;
  /** The same for one that moves the session to Edit. */
  moveHold: (attachments: Attachment[]) => string | null;
  /** Why anything else than the box's message has to wait, and why that one does while a
   *  turn runs. */
  pickedHold: string | null;
  runningHold: string | null;
}

export function useLevel(
  session: ComposerSession | undefined,
  picked: Draft["start"],
  branch: string | null,
): Level {
  const record = session?.record;
  const mode = record?.workspace.mode;
  const canMove = mode === "none" && record?.access !== "edit";
  const wantsFolder = canMove && picked?.access === "edit";
  const hasFolder = mode === "worktree" || mode === "checkout";
  const planIsReady =
    (canMove || hasFolder) &&
    session !== undefined &&
    hasReadyPlan(session) &&
    !wantsFolder;

  // What the connection said is about the turn it was opened for. A message for another
  // agent, or at another level, waits for that one's own answer.
  const last = session?.turns.findLast((one) => !one.hidden);
  const isOutdated =
    last !== undefined &&
    (last.agent !== record?.agent || last.access !== record.access);
  const ask = (access: Access) =>
    record && { agent: record.agent, isolation: record.isolation, access };
  const here = useCapabilities(
    (isOutdated && record && ask(record.access)) || null,
  );
  const atEdit = useCapabilities(
    ((wantsFolder || planIsReady) && ask("edit")) || null,
  );
  const withModel = (said: Capabilities | undefined) =>
    said && forModel(said, record?.model ?? "");
  const capabilities = withModel(
    isOutdated ? here.data : session?.capabilities,
  );
  const editing = withModel(atEdit.data);
  const steered =
    session?.capabilities.steer &&
    ["starting", "running", "waiting"].includes(session.phase)
      ? session.capabilities
      : undefined;

  const agent = record?.agent ?? "unknown";
  const checking = `Checking what ${AGENT_LABEL[agent]} can do here.`;
  const holdOf =
    (
      asked: typeof here | null,
      known: Capabilities | undefined,
      who: Agent = agent,
    ) =>
    (attachments: Attachment[]) => {
      if (asked?.isPending) return checking;
      if (asked?.isError) return failureOf(asked.error);
      return attachedHold(attachments, known, who);
    };

  // The move goes at a permission the agent offers at Edit, and that one is shown before.
  const own = record?.permission ?? "unknown";
  const wanted = picked?.permission ?? own;
  const offered = editing?.permissions;
  const fits = fittingFor(wanted, offered);
  const looser: Looser | null =
    offered && fits === undefined ? { agent, wanted, offered } : null;

  const shown = wantsFolder ? atEdit : isOutdated ? here : null;
  const unclear = [shown, planIsReady ? atEdit : null].find(
    (one) => one?.isError,
  );
  const now = ACCESS_LABEL[record?.access ?? "unknown"];
  return {
    wantsFolder,
    planIsReady,
    hasFolder,
    access: wantsFolder ? "edit" : (record?.access ?? "unknown"),
    workspace: picked?.workspace ?? {
      mode: "worktree",
      from: branch ?? "HEAD",
    },
    permission: wantsFolder ? (fits ?? null) : own,
    capabilities: wantsFolder ? editing : capabilities,
    attachesFor: wantsFolder
      ? editing
      : isOutdated
        ? eitherTakes(capabilities, steered)
        : capabilities,
    move:
      editing && fits
        ? {
            permission: fits,
            notes: answerNotes(editing, fits),
            approvals: editing.approvals,
          }
        : null,
    loss:
      fits && fits !== wanted
        ? [moveLossOf(agent, wanted, fits), ...notesFor(editing, wanted)].join(
            " ",
          )
        : null,
    looser,
    movesAt: fits === own ? undefined : fits,
    asking: shown?.isPending ? checking : null,
    failed: unclear
      ? {
          text: failureOf(unclear.error),
          retry: () => void unclear.refetch(),
        }
      : null,
    messageHold: (attachments, steers = false) =>
      (steers
        ? holdOf(null, session?.capabilities, last?.agent)
        : holdOf(isOutdated ? here : null, capabilities))(attachments),
    moveHold: (attachments) =>
      holdOf(atEdit, editing)(attachments) ?? (looser && looserText(looser)),
    pickedHold: wantsFolder
      ? `Edit is picked for your next message. Send that first, or pick ${now} again.`
      : null,
    runningHold: wantsFolder
      ? `Edit can only start when the agent has finished. Pick ${now} again to send this now.`
      : null,
  };
}
