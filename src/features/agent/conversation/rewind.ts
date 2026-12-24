// "Edit from here" and "Fork": what they ask, do, and leave behind.
import { toast } from "sonner";
import { landFocus } from "@/components/confirm-swap-focus";
import type {
  ForkInput,
  NoCheckpoint,
  Snapshot,
  Trigger,
  Turn,
  WorkspaceMode,
} from "@/features/agent/contract";
import {
  type AgentState,
  endHold,
  isReaderHold,
  useAgentStore,
} from "@/features/agent/store";
import { fork, pressHere, rewind } from "@/features/agent/store/actions";
import { cutOffOf } from "@/features/agent/store/groups";
import {
  promptAhead,
  promptClosed,
} from "@/features/agent/store/prompt-closed";
import { typedText } from "@/features/agent/words/goal";
import { cutOffText } from "@/features/agent/words/status";
import { END_HOLD_REASON } from "@/features/agent/words/timeline";
import { focusIsLost } from "@/lib/focus-lost";
import { gitStatus } from "@/lib/git/api";
import { useConfirm } from "@/lib/stores/confirm";
import { toastError } from "@/lib/toast";
import { sessionBox } from "./boxes";

export const visibleTurns = ({ turns }: Pick<Snapshot, "turns">): Turn[] =>
  turns.filter((turn) => !turn.hidden);

type HoldState = Pick<AgentState, "summaries" | "open" | "busy">;

const BUSY = "GitDesktop is still finishing your last action here.";

/** Why the conversation can't go back now, or null. A side chat that reads the folder is no
 *  reason: only ending the session takes it away. */
export function rewindHold(state: HoldState, id: string): string | null {
  const summary = state.summaries[id];
  if (summary?.kept) return "This session is kept. Resume it to go back.";
  const cutOff = summary && cutOffOf(summary, state.busy[id]);
  if (cutOff && !summary.heldElsewhere) return cutOffText(cutOff, summary);
  const hold = endHold(state, id);
  if (hold && !isReaderHold(hold)) return END_HOLD_REASON[hold].long;
  return state.busy[id] ? BUSY : null;
}

/** The same for a fork, which a running turn doesn't stop. */
export function forkHold(state: HoldState, id: string): string | null {
  if (state.summaries[id]?.heldElsewhere) return END_HOLD_REASON.elsewhere.long;
  return state.busy[id] ? BUSY : null;
}

/** The same for a question on the side: it is answered in the session's folder. */
export function sideHold(state: HoldState, id: string): string | null {
  const summary = state.summaries[id];
  if (!summary) return "The session is still opening.";
  if (summary.heldElsewhere) return END_HOLD_REASON.elsewhere.long;
  if (summary.kept) return "This session is kept. Resume it to ask here.";
  const cutOff = cutOffOf(summary, state.busy[id]);
  return cutOff ? cutOffText(cutOff, summary) : forkHold(state, id);
}

/** Whether its prompt is the user's own words, which they may want back. */
const IS_TYPED: Record<Trigger, boolean> = {
  user: true,
  queue: true,
  continue: false,
  goal: false,
  schedule: false,
  agent: false,
  asked: false,
  unknown: false,
};

const FILES_NOTE: Record<WorkspaceMode, string> = {
  worktree:
    "Later changes and commits in its folder stay, unless you put the files back below. That also replaces what you changed there yourself.",
  checkout:
    "Files stay as they are now: this session works in your own checkout.",
  none: "Files stay as they are now: this session only reads.",
  unknown: "Files stay as they are now.",
};

/** What leaves with a message. */
function leaving(after: number, isTyped: boolean): string {
  const what = (() => {
    switch (true) {
      case after === 0:
        return isTyped
          ? "This message and its answer leave"
          : "What the agent did here leaves";
      case after === 1:
        return "This message and the one after it leave";
      default:
        return `This message and the ${after} after it leave`;
    }
  })();
  return `${what} the conversation. Anything queued waits until you resume it.`;
}

/** What of a message the box can't take back, or "". */
function lostWith({ prompt, trigger }: Turn): string {
  if (!IS_TYPED[trigger]) return "";
  const parts = [
    prompt.attachments.length > 0 && "files",
    prompt.comments.length > 0 && "comments",
    prompt.context.some(({ type }) => type !== "goal") && "context",
  ].filter(Boolean);
  if (parts.length === 0) return "";
  return `What went along with it (${parts.join(", ")}) doesn't come back.`;
}

const WENT_ON =
  "The conversation went on while you decided, so nothing was changed.";

/** A turn with what stands around it, or null once it is gone. */
function placeOf(id: string, turnId: string) {
  const session = useAgentStore.getState().open[id];
  if (!session) return null;
  const turns = visibleTurns(session);
  const at = turns.findIndex((turn) => turn.id === turnId);
  if (at < 0) return null;
  return {
    session,
    turn: turns[at],
    before: turns[at - 1]?.id ?? null,
    after: turns.length - at - 1,
  };
}

const isShown = (id: string) => useAgentStore.getState().activeId === id;

/** The sessions that are being asked about: a second press is part of the first. */
const asking = new Set<string>();

/** Null = no going back. `closed` resolves once the prompt has given the focus back. */
async function askToGoBack(id: string, turnId: string) {
  for (let ahead = promptAhead(); ahead; ahead = promptAhead()) await ahead;
  // What was asked before can have opened another session.
  const place = isShown(id) ? placeOf(id, turnId) : null;
  if (!place) return null;
  const { turn, after } = place;
  const { mode } = place.session.record.workspace;
  const isTyped = IS_TYPED[turn.trigger];
  const { ask, askChecked, closesCompleted } = useConfirm.getState();
  const question = {
    title: "Go back to before this message?",
    body: [leaving(after, isTyped), FILES_NOTE[mode], lostWith(turn)]
      .filter(Boolean)
      .join(" "),
    confirmLabel: "Go back",
  };
  const { ok, checked } =
    mode === "worktree"
      ? await askChecked({
          ...question,
          checkboxLabel: "Also put the files back as they were then",
        })
      : { ok: await ask(question), checked: false };
  if (!ok) return null;
  return { turn, after, checked, closed: promptClosed(closesCompleted) };
}

/** Goes back to before a turn; a message the user typed returns to the box.
 *  `opener` is the control that was pressed; it leaves with the turn. */
export async function editFromHere(
  id: string,
  turnId: string,
  opener: Element | null,
): Promise<void> {
  if (asking.has(id)) return;
  asking.add(id);
  const agreed = await askToGoBack(id, turnId).finally(() => asking.delete(id));
  if (!agreed) return;
  const { turn, after, checked, closed } = agreed;
  // The agent can start a turn while the prompt is open.
  const hold = rewindHold(useAgentStore.getState(), id);
  const now = placeOf(id, turnId);
  if (hold || !now || now.after !== after) {
    toast.info(hold ?? WENT_ON);
    return;
  }
  if (!(await rewind(id, now.before, checked)) || !isShown(id)) return;
  if (IS_TYPED[turn.trigger]) giveBack(id, typedText(turn.prompt));
  await closed;
  if (!isShown(id)) return;
  if (focusIsLost() || document.activeElement === opener)
    landFocus(sessionBox());
}

/** Puts a message into the box when that is empty. */
function giveBack(id: string, text: string) {
  const draft = useAgentStore.getState().drafts[id];
  const isEmpty =
    !draft?.text && !draft?.attachments.length && !draft?.comments.length;
  if (isEmpty) useAgentStore.getState().setDraft(id, { text });
  else if (text)
    toast.info(
      "Your draft is still in the box. Press Up to bring the earlier message back.",
    );
}

/** The turn whose own commit holds the files a worktree had after `turnId`: that turn, or
 *  the last one before it. Undefined = none of them has one. */
function filesTurn({ turns }: Pick<Snapshot, "turns">, turnId: string) {
  const visible = visibleTurns({ turns });
  const at = visible.findIndex(({ id }) => id === turnId);
  return visible
    .slice(0, at + 1)
    .findLast(({ checkpoint }) => checkpoint?.type === "commit");
}

/** Enough of a message to know its turn by. */
const NAME_CHARS = 48;

function turnName({ prompt, trigger }: Turn): string {
  const [line] = prompt.text.trim().split("\n");
  // One that nobody wrote shows no prompt.
  if (!line || trigger === "agent" || trigger === "goal")
    return "an earlier turn";
  const cut = line.length > NAME_CHARS;
  return `“${cut ? `${line.slice(0, NAME_CHARS).trimEnd()}…` : line}”`;
}

const NO_COMMIT: Record<NoCheckpoint, string> = {
  noChanges: "This turn changed no files.",
  refused: "This turn's changes couldn't be committed.",
  unknown: "This turn has no commit of its own.",
};

const FROM_CHECKOUT =
  "Starts at your checkout's last commit. Edits that aren't committed stay behind.";

/** What "Fork into a new worktree" starts with, said beside it. */
export function forkNote(session: Snapshot, turnId: string): string {
  const { mode } = session.record.workspace;
  if (mode === "unknown") return "";
  if (mode !== "worktree") return FROM_CHECKOUT;
  const turn = session.turns.find(({ id }) => id === turnId);
  const source = filesTurn(session, turnId);
  if (source && source === turn)
    return "Starts with the files as they were after this turn.";
  const why =
    turn?.checkpoint?.type === "none" ? turn.checkpoint.reason : "unknown";
  return `${NO_COMMIT[why]} Starts with the files as they were ${
    source ? `after ${turnName(source)}` : "when this session began"
  }.`;
}

/** A copy that edits: a worktree of its own, with the files its conversation speaks of. */
export async function forkIntoWorktree(
  id: string,
  turnId: string,
): Promise<void> {
  const session = useAgentStore.getState().open[id];
  if (!session) return;
  const { repoPath, workspace } = session.record;
  const checkpoint = filesTurn(session, turnId)?.checkpoint;
  const commit =
    checkpoint?.type === "commit" ? checkpoint.hash : workspace.base;
  const stillHere = pressHere();
  try {
    const from =
      (workspace.mode === "worktree" && commit) ||
      (await currentBranch(repoPath));
    await fork(
      { id, turnId, as: "fork", workspace: { mode: "worktree", from } },
      stillHere,
    );
  } catch (error) {
    toastError(error);
  }
}

/** Detached = the commit it stands on. */
async function currentBranch(repoPath: string): Promise<string> {
  const { branch } = await gitStatus(repoPath);
  return branch.name ?? branch.oid ?? "HEAD";
}

/** A copy that only reads, in this session's own folder. */
export const forkReadOnly = (id: string, turnId: string) =>
  fork({
    id,
    turnId,
    as: "fork",
    access: "plan",
    workspace: { mode: "share" },
  } satisfies ForkInput);
