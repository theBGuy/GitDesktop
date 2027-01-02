// What the user does to a session. Every action shows its own error and resolves to
// whether it worked.
import { toast } from "sonner";
import { create as createStore } from "zustand";
import * as api from "@/features/agent/api";
import { say } from "@/features/agent/composer/pending";
import type {
  Agent,
  Attachment,
  BranchDone,
  BranchWish,
  ConfigureResult,
  Delivery,
  ForkInput,
  NewWorkspace,
  QueueOp,
  Reply,
  SessionSummary,
} from "@/features/agent/contract";
import {
  DISCARD_NAMED,
  HAS_NAME,
  JOIN_CHANGED,
  KEEP_THIS,
} from "@/features/agent/words/branch";
import {
  type Beside,
  COMMIT_REFUSED,
  changedDiscard,
  DISCARD_CHANGED,
  DISCARD_SIDE_CHAT,
  discardAskedPrompt,
  discardNote,
  discardPrompt,
  type EndPrompt,
  type Ignored,
  KEEP_REFUSED,
  namedDiscard,
  othersStayed,
  quotedTitle,
  removePrompt,
  SESSION_GONE,
  type SetAside,
  sessionLabel,
  setAsideNote,
  wouldBeLost,
} from "@/features/agent/words/copy";
import { GOAL_ONLY_WORDS, goalGoesOn } from "@/features/agent/words/goal";
import type { BusyKind } from "@/features/agent/words/status";
import { ANSWERED_ALREADY, endHoldText } from "@/features/agent/words/timeline";
import {
  endSessionShell,
  releaseFolder,
} from "@/features/terminal/session-shells";
import { presentError } from "@/lib/error-summary";
import { gitOpState, gitStatus } from "@/lib/git/api";
import { branchesOptions, followLocalRename } from "@/lib/git/queries";
import { isSessionBranchName } from "@/lib/git/ref-name";
import type { FileEntry, RepoOp, RepoOpState } from "@/lib/git/types";
import { isUncommittedRefusal } from "@/lib/git/worktree";
import { isWindows } from "@/lib/hotkeys/binding";
import { queryClient } from "@/lib/query-client";
import { useConfirm } from "@/lib/stores/confirm";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { useUiStore } from "@/lib/stores/ui";
import { certainRemoveRefusal } from "@/lib/stores/worktree-removal";
import {
  type AgentSessionRefusal,
  type AppError,
  isAppError,
} from "@/lib/tauri/invoke";
import { toastComposedError, toastError } from "@/lib/toast";
import { type KeepAsk, useAgentDialogs } from "./dialogs";
import {
  hasContent,
  linksOf,
  newDraftKey,
  promptOf,
  sideDraftKey,
  type TakenDraft,
} from "./drafts";
import { folderIsBack, isFolderGone } from "./folders";
import { bringForward } from "./front";
import {
  canResume,
  cutOffBy,
  discardReason,
  type EndReason,
  endReason,
  heldFor,
  isAtRest,
  restingArms,
} from "./groups";
import {
  allowSeen,
  captureSelection,
  draftIdOf,
  followDraft,
  holdUnread,
  isDraftGone,
  noteAnswered,
  returnDraft,
  startChange,
  takeDraft,
  takeText,
  takeUnsent,
  useAgentStore,
} from "./index";
import { openAgentDialog, promptAhead, promptClosed } from "./prompt-closed";
import {
  askedBy,
  askedOf,
  besideOf,
  NEW_SIDE_CHAT,
  sideChatsOf,
  sideParentOf,
  useSideChats,
} from "./side";
import type {
  ConfigurePatch,
  DraftContent,
  DraftKey,
  StartChoices,
  UnsentWhy,
} from "./types";
import { trackSend } from "./unread";
import { rereadCommits } from "./use-commits";

const { getState: get, setState: set } = useAgentStore;

const sessionAt = (id: string): SessionSummary | undefined =>
  get().summaries[id];

async function attempt(write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (error) {
    toastError(error);
    return false;
  }
}

/** For the owner of a press whose second half is called something else. */
export const setBusy = (id: string, kind: BusyKind) =>
  set((s) => ({ busy: { ...s.busy, [id]: kind } }));

const clearBusy = (id: string) =>
  set((s) => {
    const { [id]: _, ...busy } = s.busy;
    return { busy };
  });

/** Runs one write that holds the session's other actions; a second one is refused. */
async function whileBusy(
  id: string,
  kind: BusyKind,
  write: () => Promise<boolean>,
): Promise<boolean> {
  if (get().busy[id]) return false;
  setBusy(id, kind);
  try {
    return await write();
  } catch (error) {
    toastError(error);
    return false;
  } finally {
    clearBusy(id);
  }
}

/** The same for a press whose caller shows its outcome: an error is thrown on, not toasted.
 *  Undefined = something else held the session, so nothing ran. What `run` calls takes no
 *  busy mark of its own: it would find this one and do nothing. */
export async function ownBusy<T>(
  id: string,
  kind: BusyKind,
  run: () => Promise<T>,
): Promise<T | undefined> {
  if (get().busy[id]) return undefined;
  setBusy(id, kind);
  try {
    return await run();
  } finally {
    clearBusy(id);
  }
}

/** Whether the user can see the Agent tab of a repository now. */
export function isAgentShown(repoPath: string): boolean {
  const ui = useUiStore.getState();
  return (
    ui.repoPath === repoPath && ui.repoTab === "agent" && ui.view === "repo"
  );
}

/** Whether the user sees which session a prompt about `id` is of. */
function isInSight(id: string): boolean {
  const { activeId, sideId, summaries } = get();
  return (
    (activeId === id || sideId === id) && isAgentShown(summaries[id].repoPath)
  );
}

/** " in shop", for what waits in a repository that isn't open. */
export const inRepo = (repoPath: string): string =>
  useUiStore.getState().repoPath === repoPath
    ? ""
    : ` in ${repoNameFromPath(repoPath)}`;

/** Called at a press that opens a session once it is made: a landing asked for before it
 *  is over, and the answer says whether the user is still where they pressed. */
export function pressHere(): () => boolean {
  useUiStore.getState().noteUserInteraction();
  return captureSelection();
}

/** Shows a session the user just made: its conversation, whatever panel covers it. */
function showNew(id: string) {
  get().setActive(id);
  bringForward(id);
}

// ---------------------------------------------------------------- messages

/** What waits above a box, the way it left it. */
function takeAgain(key: DraftKey, rowId: string) {
  const row = takeUnsent(key, rowId);
  if (!row) return null;
  const { draftId, written, goal, ...content } = row;
  return { draft: { ...content, id: draftId }, written, goal };
}

/** Starts a session from the repository's draft, or one per agent when the choices
 *  compare several. `text` is sent in place of what was typed (a slash command written
 *  out), which is what a failure gives back. `stillHere` is `pressHere`'s answer, from a
 *  caller that waited since the press. */
export async function start(
  repoPath: string,
  choices: StartChoices,
  text?: string,
  stillHere?: () => boolean,
): Promise<boolean> {
  if (get().starting[repoPath]) return false;
  const draft = takeDraft(newDraftKey(repoPath));
  return draft !== null && create(repoPath, choices, draft, text, stillHere);
}

/** The same from a text above the box. */
export async function startAgain(
  repoPath: string,
  choices: StartChoices,
  rowId: string,
  stillHere?: () => boolean,
): Promise<boolean> {
  if (get().starting[repoPath]) return false;
  const again = takeAgain(newDraftKey(repoPath), rowId);
  if (again === null) return false;
  const { draft, written, goal } = again;
  return create(repoPath, { ...choices, goal }, draft, written, stillHere);
}

/** What a session made without the user watching is called: its row, when that came
 *  first, else the line its title is made from. */
const nameOf = (id: string, text: string): string => {
  const summary = sessionAt(id);
  return summary ? sessionLabel(summary) : titleOf(text);
};
const titleOf = (text: string): string =>
  text.trim().split("\n", 1)[0].slice(0, NAME_CHARS) || "New session";
const NAME_CHARS = 80;

async function create(
  repoPath: string,
  choices: StartChoices,
  draft: TakenDraft,
  text: string | undefined,
  stillHere = pressHere(),
): Promise<boolean> {
  const key = newDraftKey(repoPath);
  const home = followDraft(key);
  const { compareWith = [], ...main } = choices;
  const arms = [main, ...compareWith];
  const groupId = compareWith.length > 0 ? crypto.randomUUID() : undefined;
  const here = useUiStore.getState().repoPath === repoPath;
  const errors: unknown[] = [];
  let first: string | null = null;
  set((s) => ({ starting: { ...s.starting, [repoPath]: true } }));
  try {
    for (const { agent, model, effort, permission } of arms) {
      try {
        const id = await api.createSession({
          ...main,
          repoPath,
          prompt: promptOf({ ...draft, text: text ?? draft.text }),
          agent,
          model,
          effort,
          permission: permission ?? main.permission,
          links: linksOf(draft.context),
          groupId,
          draftId: draft.id,
        });
        if (first !== null) continue;
        first = id;
        if (main.goal) say(id, goalGoesOn(agent));
        if (here && stillHere()) showNew(id);
        else
          toast.info(
            `Started “${nameOf(id, text ?? draft.text)}” in the background.`,
          );
      } catch (error) {
        errors.push(error);
      }
    }
  } finally {
    set((s) => {
      const { [repoPath]: _, ...starting } = s.starting;
      return { starting };
    });
  }
  if (first === null) {
    const { goal } = main;
    returnDraft(home(), draft, { why: "failed", written: text, goal });
    if (here && stillHere() && isAgentShown(repoPath)) toastError(errors[0]);
    else
      toastComposedError({
        title: `“${titleOf(text ?? draft.text)}” couldn't be started. Its message waits above the box for a new session${inRepo(repoPath)}. ${presentError(errors[0]).summary}`,
        errors,
      });
    return false;
  }
  if (errors.length > 0)
    toastComposedError({
      title: `Started ${arms.length - errors.length} of ${arms.length} sessions for “${nameOf(first, text ?? draft.text)}”. ${presentError(errors[0]).summary}`,
      errors,
    });
  return true;
}

/** Adds a file to a draft. Staged again when the draft took another id meanwhile: a start
 *  or a send looks only under the draft's own. One that `isWanted` no longer once it
 *  arrives is left out. */
export async function attach(
  key: DraftKey,
  name: string,
  source: api.AttachmentSource,
  isWanted: (arrived: Attachment) => boolean = () => true,
): Promise<boolean> {
  const home = followDraft(key);
  return attempt(async () => {
    let id: string;
    let attachment: Attachment;
    do {
      id = draftIdOf(home());
      attachment = await api.addAttachment(id, name, source);
      if (isDraftGone(home()) || !isWanted(attachment)) return;
    } while (draftIdOf(home()) !== id);
    get().setDraft(home(), ({ attachments }) => ({
      attachments: [...attachments, attachment],
    }));
  });
}

async function deliver(
  id: string,
  delivery: Delivery,
  text?: string,
): Promise<boolean> {
  const draft = takeDraft(id);
  return draft !== null && post(id, delivery, draft, text);
}

/** Sends a text from above the box again, under the same words. */
export async function sendAgain(
  id: string,
  delivery: Delivery,
  rowId: string,
): Promise<boolean> {
  const again = takeAgain(id, rowId);
  return again !== null && post(id, delivery, again.draft, again.written);
}

/** Sends words that nobody typed, past the box. */
export const sendWords = (id: string, text: string) =>
  post(id, "auto", {
    id: draftIdOf(id),
    text,
    attachments: [],
    comments: [],
    context: [],
  });

async function post(
  id: string,
  delivery: Delivery,
  draft: TakenDraft,
  text?: string,
): Promise<boolean> {
  const prompt = promptOf({ ...draft, text: text ?? draft.text });
  const worked = await trackSend(
    id,
    prompt,
    attempt(() => api.sendToSession(id, prompt, delivery, draft.id)),
  );
  if (worked) wake(id);
  else returnDraft(id, draft, { why: "failed", written: text });
  return worked;
}

/** What of a session is on its way until the answer: the words in its box, which stay there
 *  so long, or a press on its goal. */
export const useGoingOut = createStore<Record<string, "box" | "goal">>(
  () => ({}),
);

/** A second press is refused. */
async function whileGoingOut(
  id: string,
  what: "box" | "goal",
  write: () => Promise<boolean>,
): Promise<boolean> {
  if (useGoingOut.getState()[id]) return false;
  useGoingOut.setState({ [id]: what });
  try {
    return await write();
  } finally {
    useGoingOut.setState(({ [id]: _, ...others }) => others, true);
  }
}

/** Takes what was sent out of the box. What joined it meanwhile is for the next message. */
const takeSent = (key: DraftKey, sent: DraftContent) =>
  get().setDraft(key, (now) => ({
    text: now.text === sent.text ? "" : now.text,
    attachments: without(now.attachments, sent.attachments),
    comments: without(now.comments, sent.comments),
    context: without(now.context, sent.context),
  }));

/** Steers an agent that another one was picked over. The backend refuses it once that one
 *  has finished: queued, it would go to the other. */
export const steerBefore = (id: string, text?: string) =>
  whileGoingOut(id, "box", async () => {
    const draft = get().drafts[id];
    if (!draft || !hasContent(draft)) return false;
    const prompt = promptOf({ ...draft, text: text ?? draft.text });
    const worked = await trackSend(
      id,
      prompt,
      attempt(() => api.sendToSession(id, prompt, "steer", draft.id)),
    );
    if (!worked) return false;
    takeSent(id, draft);
    wake(id);
    return true;
  });

/** Sets a goal, or takes one up again, which starts its first turn. */
const activate = async (id: string, text: string) => {
  const goal = { text, state: "active" as const };
  const worked = (await configure(id, { goal })) !== null;
  if (worked) wake(id);
  return worked;
};

/** Sets the goal that is typed in the session's box, whose text leaves once it is set. */
export const setGoal = (id: string, words: string) =>
  whileGoingOut(id, "box", async () => {
    const typed = get().drafts[id]?.text ?? "";
    if (!(await activate(id, words))) return false;
    // A draft that went away with its session isn't made again.
    if (isDraftGone(id)) return true;
    takeSent(id, { ...NOTHING_ELSE, text: typed });
    const left = get().drafts[id];
    const stays = left !== undefined && hasContent({ ...left, text: "" });
    const goesOn = goalGoesOn(sessionAt(id)?.agent ?? "unknown");
    say(id, stays ? `${GOAL_ONLY_WORDS} ${goesOn}` : goesOn);
    return true;
  });
const NOTHING_ELSE = { attachments: [], comments: [], context: [] };

export const goOnWithGoal = (id: string, text: string) =>
  whileGoingOut(id, "goal", () => activate(id, text));

export const stopGoal = (id: string, text: string) =>
  whileGoingOut(
    id,
    "goal",
    async () =>
      (await configure(id, { goal: { text, state: "stopped" } })) !== null,
  );

/** Takes an ended goal off the page. */
export const closeGoal = (id: string) =>
  whileGoingOut(
    id,
    "goal",
    async () => (await configure(id, { goal: null })) !== null,
  );

// `text` as in `start`.
export const send = (id: string, text?: string) => deliver(id, "auto", text);
export const steer = (id: string, text?: string) => deliver(id, "steer", text);
export const queue = (id: string, text?: string) => deliver(id, "queue", text);

/** Answering a snoozed session ends its snooze. That it stays snoozed when this fails is
 *  no reason to call the message failed. */
function wake(id: string) {
  const until = sessionAt(id)?.snoozedUntil;
  if (until !== undefined && (until === 0 || until > Date.now()))
    void change(id, { snoozedUntil: null }).catch(() => undefined);
}

export const changeQueue = (id: string, op: QueueOp) =>
  attempt(() => api.changeQueue(id, op));

export const stop = (id: string) => attempt(() => api.stopSession(id));

export const stopItem = (id: string, itemId: string) =>
  attempt(() => api.stopSessionItem(id, itemId));

/** One that was answered already counts as worked: the request is gone either way. */
export async function reply(
  id: string,
  requestId: string,
  answer: Reply,
): Promise<boolean> {
  const forget = noteAnswered(id, requestId);
  const worked = await attempt(() => api.replyToRequest(id, requestId, answer));
  if (worked) wake(id);
  else forget();
  return worked;
}

/** Answers a request with what is typed in the session's box. Only the text goes; when it
 *  reached nobody it waits above the box. */
export async function replyWithDraft(
  id: string,
  requestId: string,
  build: (text: string) => Reply,
): Promise<boolean> {
  const draft = takeText(id);
  if (!draft) return false;
  const forget = noteAnswered(id, requestId);
  let why: UnsentWhy = "requestClosed";
  try {
    const replied = await api.replyToRequest(id, requestId, build(draft.text));
    if (replied === "sent") {
      wake(id);
      return true;
    }
    toast.info(ANSWERED_ALREADY);
  } catch (error) {
    forget();
    why = "answerFailed";
    toastError(error);
  }
  returnDraft(id, draft, { why });
  return false;
}

/** Picks up an interrupted session where its last turn broke off. */
export const continueTurn = (id: string) =>
  whileBusy(id, "continue", async () => {
    await api.continueSession(id);
    return true;
  });

// ---------------------------------------------------------------- settings

async function change(
  id: string,
  patch: ConfigurePatch,
): Promise<ConfigureResult> {
  const shown = startChange(id, patch);
  try {
    const result = await api.configureSession(id, patch);
    shown.succeed();
    return result;
  } catch (error) {
    shown.fail();
    throw error;
  }
}

/** Null = it failed. The title, pin, snooze, "Move to Earlier" and unread show at once
 *  and are taken back on a failure; the rest shows when the backend says so. */
export async function configure(
  id: string,
  patch: ConfigurePatch,
): Promise<ConfigureResult | null> {
  try {
    return await change(id, patch);
  } catch (error) {
    toastError(error);
    return null;
  }
}

const REPORT_DIR = ".gitdesktop/research";

/** A file name to know the report by; the backend cleans it again. */
const slugOf = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 80)
    .replace(/^-+|-+$/g, "") || "research";

/** Writes a session's report into its repository and keeps the way to it. */
export const saveReport = (id: string, title: string, content: string) =>
  whileBusy(id, "saveReport", async () => {
    const repoPath = sessionAt(id)?.repoPath;
    if (repoPath === undefined) return false;
    const path = await api.saveReport(
      repoPath,
      REPORT_DIR,
      slugOf(title),
      content,
    );
    toast.success(`Saved to ${path}`);
    await configure(id, { savedReport: path });
    return true;
  });

export async function markUnread(id: string): Promise<boolean> {
  holdUnread(id);
  return (await configure(id, { seenSeq: 0 })) !== null;
}

/** "Seen, up to whatever has happened": the backend clamps it to the session's last
 *  `seq`, so a session that isn't open can be marked too. */
const EVERYTHING_SO_FAR = Number.MAX_SAFE_INTEGER;

export async function markRead(id: string): Promise<boolean> {
  allowSeen(id);
  return (await configure(id, { seenSeq: EVERYTHING_SO_FAR })) !== null;
}

// ---------------------------------------------------------------- the conversation

export const startEditing = (
  id: string,
  workspace: NewWorkspace,
  agent?: Agent,
) =>
  whileBusy(id, "startEditing", async () => {
    await api.startEditingSession(id, workspace, agent);
    return true;
  });

/** Goes back to the end of `turnId`; `null` = to before the first turn. */
export const rewind = (
  id: string,
  turnId: string | null,
  restoreFiles: boolean,
) =>
  whileBusy(id, "rewind", async () => {
    await api.rewindSession(id, turnId, restoreFiles);
    return true;
  });

/** `isHere` as `stillHere` in `start`. */
export const fork = (input: ForkInput, isHere?: () => boolean) =>
  whileBusy(input.id, "fork", async () => {
    const stillHere = isHere ?? pressHere();
    const parent = sessionAt(input.id);
    const id = await api.forkSession(input);
    if (stillHere()) showNew(id);
    else
      toast.info(
        `Forked “${parent ? sessionLabel(parent) : "a session"}” in the background.`,
      );
    return true;
  });

// ---------------------------------------------------------------- side chats

/** Asks what is written for a session's next side chat. It stays in its box until the
 *  backend has it, and moves above the box for a new session when its own is gone by
 *  then. Settles for `parentId` alone, whatever is on screen. `text` as in
 *  `start`. */
export async function askAside(
  parentId: string,
  text?: string,
): Promise<boolean> {
  const key = sideDraftKey(parentId);
  const asked = get().drafts[key];
  const parent = sessionAt(parentId);
  if (!parent || !asked || !hasContent(asked)) return false;
  if (useSideChats.getState().asking[parentId]) return false;
  const newSession = newDraftKey(parent.repoPath);
  const home = followDraft(newSession);
  useSideChats.setState(({ asking }) => ({
    asking: { ...asking, [parentId]: true },
  }));
  try {
    const id = await api.forkSession({
      id: parentId,
      as: "side",
      workspace: { mode: "share" },
      prompt: promptOf({ ...asked, text: text ?? asked.text }),
      draftId: asked.id,
    });
    takeSent(key, asked);
    useSideChats.setState(({ picked }) =>
      picked[parentId] === NEW_SIDE_CHAT
        ? { picked: { ...picked, [parentId]: id } }
        : {},
    );
    return true;
  } catch (error) {
    if (isDraftGone(parentId)) {
      returnDraft(home(), asked, { why: "failed", written: text });
      toastComposedError({
        title: `${SESSION_GONE} Your question waits above the box for a new session${inRepo(parent.repoPath)}.`,
        errors: [error],
      });
    } else toastError(error);
    return false;
  } finally {
    useSideChats.setState(({ asking: { [parentId]: _, ...asking } }) => ({
      asking,
    }));
  }
}

const without = <T>(now: T[], gone: T[]): T[] =>
  now.filter((one) => !gone.includes(one));

// ---------------------------------------------------------------- the end

/** Whether something keeps the session from ending. It is said: the user pressed
 *  something. */
function isHeld(id: string, why = discardReason): boolean {
  const reason: EndReason | null = why(get(), id);
  if (reason) toast.info(endHoldText(reason, heldFor(get(), id, reason)).long);
  return reason !== null;
}

/** The session, while it may still be discarded; read again after every wait. */
function discardable(id: string, why = discardReason): SessionSummary | null {
  const summary = sessionAt(id);
  return summary && !summary.kept && !isHeld(id, why) ? summary : null;
}

/** The same for Keep, which only frees a worktree: who rests in there is in nobody's way. */
const keepable = (id: string): SessionSummary | null =>
  sessionAt(id)?.workspace.mode === "worktree"
    ? discardable(id, endReason)
    : null;

/** Stops what runs in `folder` around a write that deletes it. False = `still` no longer
 *  held once everything had stopped, so nothing was written. */
async function withFolderReleased(
  folder: string,
  still: () => boolean,
  write: () => Promise<unknown>,
): Promise<boolean> {
  const release = await releaseFolder(folder);
  try {
    if (!still()) return false;
    await write();
    await release.forget();
    return true;
  } finally {
    release.done();
  }
}

/** The refusal of a removal that would delete another worktree along with the session's own.
 *  Null = nothing is in the way, or nobody could look, or its folder stays anyway. */
const refusalOverNested = ({
  id,
  workspace: { mode },
}: SessionSummary): Promise<AppError | null> =>
  mode === "worktree"
    ? api.sessionNestedRefusal(id).catch(() => null)
    : Promise.resolve(null);

/** Whether git ran the squash's commit and something said no to it. Its other failures, the
 *  removal of the worktree after a squash that worked included, end with another code. */
const isCommitRefused = (error: unknown): boolean =>
  isAppError(error) && error.kind === "git" && error.code === 1;

/** Why the engine refuses what the user agreed to: it isn't what they were asked about. */
export const isRefusedAs = (
  error: unknown,
  code: AgentSessionRefusal,
): boolean =>
  isAppError(error) && error.kind === "agentSession" && error.code === code;

/** For the engine to compare with, once nobody else can work in the session. An engine
 *  that counts no turns compares nothing. */
const seenOf = ({ turns, lastTurnId }: SessionSummary) =>
  turns === undefined ? undefined : { turns, lastTurnId: lastTurnId ?? null };

/** A session as it was when a prompt or the Keep dialog counted it. */
export interface Counted {
  summary: SessionSummary;
  did: string;
  /** What the user was told of its worktree. */
  told?: api.ToldGone;
}

/** What a session and all that goes along with it have done, to compare with later. `last`
 *  alone misses a turn that the user went back before. Without its count of changes: git's
 *  answer to that can come long after the turn. */
const didOf = (id: string): string =>
  JSON.stringify(
    [sessionAt(id), ...besideOf(get().summaries, id)].map(
      (one) =>
        one && [
          one.id,
          one.last,
          one.turns,
          one.lastTurnId,
          one.queued,
          one.workspace.path,
        ],
    ),
  );

const counted = (summary: SessionSummary): Counted => ({
  summary,
  did: didOf(summary.id),
});

/** Whether it still rests as it did, with no turn more. */
function isAsCounted({ summary: { id }, did }: Counted): boolean {
  const now = sessionAt(id);
  return (
    !!now && !now.kept && discardReason(get(), id) === null && didOf(id) === did
  );
}

/** The `key` tells apart what the names don't: only the first files are named, and two can be
 *  shown alike. */
export type Looked = Ignored & { id: string; key: string };

/** Only a worktree of its own goes with a session. */
const lookForIgnored = (
  ...sessions: Pick<SessionSummary, "id" | "workspace">[]
): Promise<Looked[]> =>
  Promise.all(
    sessions
      .filter(({ workspace }) => workspace.mode === "worktree")
      .map(({ id }) =>
        api.sessionIgnored(id).then(
          (found) => ({ ...found, id, isUnsure: false }),
          () => ({ id, names: [], more: 0, key: "", isUnsure: true }),
        ),
      ),
  );

/** One answer for all of them; a name that several have counts once. */
export const allIgnored = (looked: Looked[]): Ignored => ({
  names: [...new Set(looked.flatMap(({ names }) => names))],
  more: looked.reduce((sum, { more }) => sum + more, 0),
  isUnsure: looked.some(({ isUnsure }) => isUnsure),
});

/** Whether a session is known to have other files than a question made from `said` spoke of. Of
 *  one it wasn't sure about it said that any file goes. */
function hasOthers({ id, key, isUnsure }: Looked, said: Looked[]): boolean {
  const was = said.find((one) => one.id === id);
  return !isUnsure && !was?.isUnsure && key !== "" && key !== was?.key;
}

/** Whether a question made from `said` holds for all that is there now. */
const isSaid = (now: Looked[], said: Looked[]): boolean =>
  now.every(
    (one) =>
      !hasOthers(one, said) &&
      (!one.isUnsure || said.some((was) => was.id === one.id && was.isUnsure)),
  );

/** What a look found in one session, for the engine to compare with. Undefined = nobody could
 *  look. */
function toldOf(looked: Looked[], id: string): api.ToldIgnored | undefined {
  const own = looked.find((one) => one.id === id);
  return own && !own.isUnsure
    ? { names: [...own.names], key: own.key }
    : undefined;
}

/** The same for a discard, where only a worktree of its own goes with the session. */
const goneWith = (
  { id, workspace }: SessionSummary,
  nothing: boolean,
  looked: Looked[],
): api.ToldGone | undefined =>
  workspace.mode === "worktree"
    ? { nothing, ignored: toldOf(looked, id) }
    : undefined;

/** What is there now of what a Keep would delete. Of the others it leaves out those that no
 *  longer rest as they did. */
async function lookOver(
  summary: SessionSummary,
  counted: Counted[],
): Promise<Omit<KeepAsk, "wasAsked" | "isNews" | "filesOnly">> {
  const { id } = summary;
  const arms = counted.map((one) => one.summary);
  const [looked, aside] = await Promise.all([
    lookForIgnored(summary, ...arms),
    findSetAside(...arms),
  ]);
  const others = counted.filter(isAsCounted);
  const ids = others.map((one) => one.summary.id);
  return {
    others,
    said: looked.filter((one) => one.id === id || ids.includes(one.id)),
    told: toldOf(looked, id),
    ignored: allIgnored(looked.filter((one) => one.id === id)),
    aside,
    beside: besideCounts(...ids),
  };
}

/** What the Keep dialog has to ask about. Null = there is no such session to keep. Says
 *  nothing: a session that went back to work is still looked at. */
export async function lookToKeep(id: string): Promise<KeepAsk | null> {
  const isThere = () => {
    const now = sessionAt(id);
    return now?.workspace.mode === "worktree" && !now.kept ? now : null;
  };
  const summary = isThere();
  if (!summary) return null;
  // One whose folder is only partly there is kept by itself.
  const others =
    cutOffBy(summary) === null ? restingArms(get(), summary).map(counted) : [];
  const found = await lookOver(summary, others);
  return (
    isThere() && {
      ...found,
      wasAsked: false,
      isNews: false,
      filesOnly: false,
    }
  );
}

/** Whoever wrote to a file called `nul` meant to keep nothing of it, so the engine lets it go;
 *  only Windows can't have such a file. */
const isThrownAway = ({ path, staged }: FileEntry): boolean =>
  isWindows && staged === null && /(^|\/)nul$/i.test(path);

const isConflicted = ({ staged, unstaged }: FileEntry): boolean =>
  staged === "conflicted" || unstaged === "conflicted";

/** What git is in the middle of in a folder on `on`, where that keeps it from being kept: on
 *  the session's own branch only a merge does, since a commit ends the others. */
function halfWay(
  state: RepoOpState | null,
  on: string | null,
  branch: string,
): RepoOp | null {
  if (state?.merging) return "merge";
  if (state === null || on === branch) return null;
  if (state.rebasing && on === null) return "rebase";
  if (state.cherryPicking) return "cherry-pick";
  return state.reverting ? "revert" : null;
}

const refused = (message: string): AppError => ({ kind: "command", message });

/** Why a session can't be kept from a folder in this state, whatever is in no commit there, and
 *  its files. `branch` = the session's own. */
async function folderRefusal(
  path: string,
  branch: string,
): Promise<{ refusal: AppError | null; entries: FileEntry[] }> {
  const [status, state] = await Promise.all([
    gitStatus(path).catch(() => null),
    gitOpState(path).catch(() => null),
  ]);
  const entries = status?.entries ?? [];
  const why = (() => {
    if (!status) return null;
    const conflicts = entries.filter(isConflicted).length;
    if (conflicts > 0) return KEEP_REFUSED.conflicts(conflicts);
    const on = status.branch.name;
    const operation = halfWay(state, on, branch);
    if (operation) return KEEP_REFUSED.halfWay(operation);
    // Without the state another reason than the branch may be the engine's.
    return state && on !== branch ? KEEP_REFUSED.offBranch(on, branch) : null;
  })();
  return { refusal: why === null ? null : refused(why), entries };
}

/** The refusal that is certain to answer a Keep, in the order the engine looks. Its own words
 *  where files are in no commit: git's name a flag that would delete them. A squash takes along
 *  what is staged, and only that. `branch` = the session's own, as the engine has just answered
 *  it. Null = the engine decides. */
async function certainKeepRefusal(
  summary: SessionSummary,
  branch: string,
  squashes: boolean,
): Promise<AppError | null> {
  const {
    repoPath,
    workspace: { path },
  } = summary;
  const folder = await folderRefusal(path, branch);
  if (folder.refusal) return folder.refusal;
  const refusal = await certainRemoveRefusal(repoPath, path);
  // Over another worktree, but of a folder that it can't tell from the session's own.
  if (refusal?.kind === "invalidArgument") return refusalOverNested(summary);
  if (!refusal || !isUncommittedRefusal(refusal)) return refusal;
  const lost = folder.entries.filter(
    (one) => !isThrownAway(one) && !(squashes && one.unstaged === null),
  );
  // The engine counts both names of a rename.
  const files = lost.length + lost.filter(isRename).length;
  return files === 0 ? null : refused(wouldBeLost(files));
}

const isRename = ({ staged, unstaged }: FileEntry): boolean =>
  staged === "renamed" || unstaged === "renamed";

export interface KeepHow {
  wish: BranchWish;
  /** Then discards the others that the dialog counted. */
  discardOthers: boolean;
}

export type KeepAnswer =
  | { type: "kept"; branch: string }
  /** It isn't what the user was asked about any more. Nothing was deleted. */
  | { type: "asksAgain"; ask: KeepAsk }
  /** `error` null = nothing to say, or it was said. `underName` = it is about the name. */
  | { type: "refused"; error: unknown | null; underName: boolean };

const CHANGED_SINCE: AppError = {
  kind: "agentSession",
  code: "changedSince",
  message: JOIN_CHANGED,
};

/** The refusal that is certain to answer what a Keep wants of the branch, by the rules the engine
 *  goes by. `settled` = the branch's name, as it has just answered it. Null = the engine decides,
 *  also where the commits can't be read. */
async function certainWishRefusal(
  id: string,
  { branch, join }: BranchWish,
  settled: string,
): Promise<AppError | null> {
  if (
    branch !== undefined &&
    branch !== settled &&
    !isSessionBranchName(settled)
  )
    return refused(HAS_NAME(settled));
  const now = join && (await api.sessionCommits(id).catch(() => undefined));
  if (!join || !now || now.whyNot === "unknown") return null;
  const { tip, from, staged } = join.of;
  return now.tip === tip &&
    now.from === from &&
    // Nothing staged any more is no reason.
    (now.staged === null || now.staged === staged)
    ? null
    : CHANGED_SINCE;
}

const NOT_KEPT: KeepAnswer = { type: "refused", error: null, underName: false };

/** What a branch that got another name owes the app's own stores. */
function noteRename(repoPath: string, was: string, now: string | undefined) {
  if (now !== undefined && now !== was)
    followLocalRename(queryClient, repoPath, { oldName: was, newName: now });
}

const rereadBranches = (repoPath: string) =>
  queryClient.invalidateQueries({
    queryKey: branchesOptions(repoPath).queryKey,
  });

/** Frees the worktree and keeps its branch, as `how` wants it. `before` = what the user was
 *  asked about; where that isn't so any more it deletes nothing and answers with what is
 *  there now. `openedIn` = the repository on screen at the press, for a caller that has waited
 *  since. Takes no busy mark: its caller owns the press. */
export async function keep(
  id: string,
  { wish, discardOthers }: KeepHow,
  before: KeepAsk | null,
  openedIn = useUiStore.getState().repoPath,
): Promise<KeepAnswer> {
  try {
    const pressed = keepable(id);
    if (!pressed) return NOT_KEPT;
    const repoPath = openedIn ?? pressed.repoPath;
    const nested = await refusalOverNested(pressed);
    const session = keepable(id);
    if (!session) return NOT_KEPT;
    if (nested) throw nested;
    const asked =
      before?.others ??
      (discardOthers ? restingArms(get(), session).map(counted) : []);
    const look = await lookOver(session, asked);
    const summary = keepable(id);
    if (!summary) return NOT_KEPT;
    // Those that stay are nothing the user has to agree to.
    const found = look.said.filter((one) => one.id === id || discardOthers);
    const askAgain = (
      now: typeof look,
      said: Looked[],
      filesOnly: boolean,
    ): KeepAnswer => {
      const wasAsked = before?.wasAsked ?? false;
      const isNews = wasAsked && now.said.some((one) => hasOthers(one, said));
      return {
        type: "asksAgain",
        ask: { ...now, wasAsked, isNews, filesOnly },
      };
    };
    const said = before?.said ?? [];
    if (
      !isSaid(found, said) ||
      (discardOthers && (!before || look.others.length < asked.length))
    )
      return askAgain(look, said, before?.filesOnly ?? false);
    const others = discardOthers
      ? look.others.map((one) => ({
          ...one,
          told: goneWith(one.summary, false, found),
        }))
      : [];
    const { path } = summary.workspace;
    let { branch } = summary.workspace;
    // A certain refusal answers before anything is stopped for it. In a folder that is only
    // partly there git counts what is missing as edits, so git isn't asked.
    let refusal: AppError | null;
    if (cutOffBy(summary) === null) {
      // The folder is judged as the Keep will find it: on the branch that is the session's now,
      // with what is left over committed and a join that was cut off undone.
      const settled = await nameBranch(id, {}, repoPath).catch(
        async (error: unknown) => {
          // The engine speaks of the branch alone then. Edits it couldn't commit aren't said to
          // be lost: its error tells why they weren't.
          const own = sessionAt(id)?.workspace.branch ?? branch;
          throw (await folderRefusal(path, own)).refusal ?? error;
        },
      );
      branch = settled.branch;
      refusal =
        (await certainKeepRefusal(summary, branch, wish.join !== undefined)) ??
        (await certainWishRefusal(id, wish, branch));
      // The dialog shows them before its next press.
      if (refusal === CHANGED_SINCE) await rereadCommits(queryClient);
    } else refusal = await refusalOverNested(summary);
    // First: the page can hear later than the answer that the session rests again, and "it is
    // working" would stand in the place of the reason.
    if (refusal) throw refusal;
    if (!keepable(id)) return NOT_KEPT;
    const answer: { done?: BranchDone } = {};
    try {
      await withFolderReleased(
        path,
        () => keepable(id) !== null,
        async () => {
          answer.done = await api.keepSessionAs(id, wish, look.told);
        },
      );
    } catch (error) {
      // A hook of the join can leave a file behind. The branch has its name and its one commit
      // by then.
      const isLeft = isRefusedAs(error, "ignoredLeft");
      noteRename(
        repoPath,
        branch,
        isLeft ? wish.branch : sessionAt(id)?.workspace.branch,
      );
      void rereadBranches(repoPath);
      await rereadCommits(queryClient);
      if (!isLeft || before?.filesOnly) throw error;
      return askAgain(
        await lookOver(summary, discardOthers ? look.others : []),
        look.said,
        true,
      );
    }
    const { done } = answer;
    if (!done) return NOT_KEPT;
    toast.success(`Kept on branch ${done.branch}`);
    if (done.warning) toast.info(done.warning);
    noteRename(repoPath, branch, done.branch);
    void afterKeep(id, repoPath, others);
    return { type: "kept", branch: done.branch };
  } catch (error) {
    return {
      type: "refused",
      error,
      underName: isRefusedAs(error, "branchName"),
    };
  }
}

/** Gives the branch its name and its commits their words, as `wish` has them, while the session
 *  stays as it is; an empty one commits what is left over. `openedIn` as for `keep`. Takes no
 *  busy mark and throws on: its caller owns the press and shows its outcome. */
export async function nameBranch(
  id: string,
  wish: BranchWish,
  openedIn = useUiStore.getState().repoPath,
): Promise<BranchDone> {
  const was = sessionAt(id);
  const repoPath = openedIn ?? was?.repoPath ?? "";
  const reread = async (now: string | undefined) => {
    if (was) noteRename(repoPath, was.workspace.branch, now);
    void rereadBranches(repoPath);
    await rereadCommits(queryClient);
  };
  try {
    const done = await api.setSessionBranch(id, wish);
    if (done.warning) toast.info(done.warning);
    void reread(done.branch);
    return done;
  } catch (error) {
    // It can have joined the commits before it failed, and a dialog goes on with them.
    await reread(sessionAt(id)?.workspace.branch);
    throw error;
  }
}

/** What a Keep leaves to do, once its press is over and its dialog closes. */
async function afterKeep(id: string, repoPath: string, others: Counted[]) {
  await new Promise((resolve) => setTimeout(resolve));
  void rereadBranches(repoPath);
  void rereadCommits(queryClient);
  void saySetAside(id);
  await discardCounted(others);
}

/** Whether it was the one commit of `join` that Git said no to. */
const isJoinRefused = ({ join }: BranchWish, error: unknown) =>
  join !== undefined && isCommitRefused(error);

/** What a dialog says of a press that failed. `refused` = what didn't happen where Git refused
 *  the one commit, whose own words can be a hook's alone. */
export function failedText(
  refused: string,
  wish: BranchWish,
  error: unknown,
): string {
  const { summary } = presentError(error);
  return isJoinRefused(wish, error) ? `${refused} ${summary}` : summary;
}

/** The same where no dialog is left to show it. */
export function toastFailed(refused: string, wish: BranchWish, error: unknown) {
  if (isJoinRefused(wish, error))
    toastComposedError({
      title: refused,
      description: presentError(error).summary,
      errors: [error],
    });
  else toastError(error);
}

/** Names the session when the user can't see which one it is about. */
export const keepTitle = (id: string): string => {
  const summary = sessionAt(id);
  return !summary || isInSight(id) ? KEEP_THIS : `Keep ${quotedTitle(summary)}`;
};

/** Every way to keep a session: its dialog, or the Keep itself where the branch has its name
 *  and nothing is there to ask about. */
export async function askKeep(id: string): Promise<void> {
  const { repoPath } = useUiStore.getState();
  if (repoPath === null) return;
  const isHere = () => useUiStore.getState().repoPath === repoPath;
  const canPress = () =>
    isHere() &&
    useAgentDialogs.getState().dialog === null &&
    !get().busy[id] &&
    keepable(id) !== null;
  if (!canPress()) return;
  for (let ahead = promptAhead(); ahead; ahead = promptAhead()) {
    await ahead;
    if (!canPress()) return;
  }
  const open = (shown?: KeepAsk) =>
    openAgentDialog(
      { kind: "keep", id, repoPath, shown },
      keepTitle(id),
      canPress,
    );
  const summary = sessionAt(id);
  if (!summary) return;
  if (
    isSessionBranchName(summary.workspace.branch) ||
    restingArms(get(), summary).length > 0
  ) {
    await open();
    return;
  }
  const shown = await ownBusy(id, "keep", async () => {
    const look = await lookToKeep(id);
    if (!look || look.others.length > 0 || !isSaid(look.said, [])) return look;
    const how: KeepHow = { wish: {}, discardOthers: false };
    const answer = await keep(id, how, look, repoPath);
    if (answer.type === "asksAgain") return answer.ask;
    if (answer.type === "refused" && answer.error !== null)
      toastFailed(COMMIT_REFUSED, how.wish, answer.error);
    return null;
  });
  if (shown && canPress()) await open(shown);
}

/** A failed look stays quiet here: nothing of it is deleted, and the prompt that would do it
 *  asks again. */
async function saySetAside(id: string) {
  const summary = sessionAt(id);
  if (!summary) return;
  const { folders } = await findSetAside(summary);
  if (folders.length > 0) toast.info(setAsideNote(folders));
}

/** Only a container's agent can put a repository there; an isolation nobody knows counts as
 *  one. */
async function findSetAside(
  ...sessions: Pick<SessionSummary, "id" | "isolation" | "workspace">[]
): Promise<SetAside> {
  const answers = await Promise.all(
    sessions
      .filter(
        ({ isolation, workspace }) => isolation !== "host" && workspace.path,
      )
      .map(({ id }) => api.sessionSetAside(id).catch(() => null)),
  );
  return {
    folders: answers.flatMap((one) => one ?? []),
    isUnsure: answers.includes(null),
  };
}

/** Discards those that still are what the dialog counted, and says how many aren't. */
async function discardCounted(others: Counted[]) {
  let stayed = 0;
  for (const one of others) {
    let hasChanged = false;
    const isGone = await whileBusy(one.summary.id, "discard", () =>
      discardNow(one, () => {
        hasChanged = true;
      }),
    );
    if (isGone) continue;
    // A discard that failed has said so itself.
    if (hasChanged || (sessionAt(one.summary.id) && !isAsCounted(one)))
      stayed++;
  }
  if (stayed > 0) toast.info(othersStayed(stayed));
}

/** What goes along when these sessions go. */
export function besideCounts(...ids: string[]): Beside {
  const { summaries } = get();
  return {
    sideChats: ids.flatMap((id) => sideChatsOf(summaries, id)).length,
    asked: ids.flatMap((id) => askedOf(summaries, id)).length,
  };
}

/** Only while `promptAhead` is null. */
const askFor = ({ title, body, confirmLabel }: EndPrompt) =>
  useConfirm
    .getState()
    .ask({ title, body, confirmLabel, confirmVariant: "destructive" });

/** Asks before it deletes anything: a conversation is lost even when no file is. A refusal over
 *  another worktree comes ahead of the question. Asks again when the session isn't
 *  what the prompt was about any more, but once in a row where only the engine says so, and not
 *  at all once the user went to another one. `from` = the session whose tab shows it. `waits`
 *  = it goes only once the prompt has given the focus back, which then can go on from its
 *  button. */
export const discard = (
  id: string,
  { from, waits = false }: { from?: string; waits?: boolean } = {},
): Promise<boolean> =>
  whileBusy(id, "discardLook", async () => {
    const { activeId } = get();
    const { repoPath } = useUiStore.getState();
    let hasAgreed = false;
    let refusals = 0;
    /** After a yes one line says that it stayed, in place of what holds it now. One that is
     *  gone is what the user wanted. */
    const sayStayed = () => {
      if (hasAgreed && sessionAt(id)) toast.info(DISCARD_CHANGED);
      return false;
    };
    const canGo = () =>
      hasAgreed
        ? sessionAt(id)?.kept === false && discardReason(get(), id) === null
        : discardable(id) !== null;
    for (;;) {
      const summary = sessionAt(id);
      if (!summary || !canGo()) return sayStayed();
      const asked = counted(summary);
      const [hasWork, aside, looked, nested] = await Promise.all([
        api.sessionHasWork(id).catch(() => true),
        findSetAside(summary),
        lookForIgnored(summary),
        refusalOverNested(summary),
      ]);
      const ahead = promptAhead();
      if (ahead) {
        await ahead;
        continue;
      }
      if (!canGo()) return sayStayed();
      if (
        get().activeId !== activeId ||
        useUiStore.getState().repoPath !== repoPath
      )
        return sayStayed();
      // What was found is of before then.
      if (!isAsCounted(asked)) continue;
      if (nested) throw nested;
      const prompt = promptToDiscard(
        summary,
        hasWork,
        aside,
        allIgnored(looked),
        from,
      );
      const { closesCompleted } = useConfirm.getState();
      const hasFolder = summary.workspace.mode === "worktree";
      const question = hasAgreed ? changedDiscard(prompt, hasFolder) : prompt;
      if (!(await askFor(question))) return false;
      hasAgreed = true;
      if (waits) await promptClosed(closesCompleted);
      setBusy(id, "discard");
      let isRefused = false;
      const told = goneWith(summary, !hasWork, looked);
      const isGone = await discardNow(
        { ...asked, told },
        () => {
          isRefused = true;
        },
        branchThatStays(summary),
      );
      if (isGone) return true;
      refusals = isRefused ? refusals + 1 : 0;
      if (refusals > 1) return sayStayed();
      setBusy(id, "discardLook");
    }
  });

/** A branch under a name of the app's goes along; any other name is the user's. */
export const branchThatStays = ({
  workspace: { mode, branch },
}: SessionSummary): string | null =>
  mode === "worktree" && !isSessionBranchName(branch) ? branch : null;

function promptToDiscard(
  summary: SessionSummary,
  hasWork: boolean,
  aside: SetAside,
  ignored: Ignored,
  from: string | undefined,
): EndPrompt {
  const { id, workspace } = summary;
  const { summaries } = get();
  const prompt = (() => {
    if (sideParentOf(summary, summaries) === null) {
      const stays = branchThatStays(summary);
      return discardPrompt(
        workspace.mode,
        hasWork,
        besideCounts(id),
        aside,
        ignored,
        stays === null ? undefined : DISCARD_NAMED(stays),
      );
    }
    const asker = askedBy(summary);
    if (asker === null) return DISCARD_SIDE_CHAT;
    const isCopy = from !== undefined && from !== asker;
    return discardAskedPrompt(isCopy ? summaries[asker] : undefined);
  })();
  return isInSight(id) ? prompt : namedDiscard(prompt, summary);
}

/** Discards a session that still is what the user was asked about, read again after every
 *  wait. `onChanged` = the engine found that it isn't, from a turn or a file that this page
 *  hasn't heard of. `saidStays` = the branch that the question said stays. */
async function discardNow(
  asked: Counted,
  onChanged: () => void,
  saidStays: string | null = null,
): Promise<boolean> {
  const { id, workspace } = asked.summary;
  const { mode, path, branch } = workspace;
  if (!isAsCounted(asked)) return false;
  // Again: the prompt can have been open for long, and the others of a Keep come without
  // the look of a discard.
  const nested = await refusalOverNested(asked.summary);
  if (!isAsCounted(asked)) return false;
  if (nested) throw nested;
  const write = async () => {
    const outcome = await api.discardSession(
      id,
      seenOf(asked.summary),
      asked.told,
    );
    const note = outcome && discardNote(outcome, branch, saidStays);
    if (note) toast.info(note);
  };
  try {
    if (mode === "worktree")
      return await withFolderReleased(path, () => isAsCounted(asked), write);
    await write();
  } catch (error) {
    if (!isRefusedAs(error, "changedSince")) throw error;
    onChanged();
    return false;
  }
  await endSessionShell(id).catch(toastError);
  return true;
}

const isRemovable = (id: string) => {
  const summary = sessionAt(id);
  return !!summary?.kept && isAtRest(summary) && !isHeld(id);
};

const resumable = (id: string): SessionSummary | null => {
  const summary = sessionAt(id);
  return summary && canResume(summary, isFolderGone(summary)) ? summary : null;
};

/** Builds the folder of a session again that is kept, or whose folder is gone or only partly
 *  there. Git completes what is left of that one, or it is deleted first when nobody could miss
 *  anything in it. Where neither works the resume refuses. */
export const resume = (id: string) =>
  whileBusy(id, "resume", async () => {
    const summary = resumable(id);
    if (!summary) return false;
    const { path } = summary.workspace;
    const write = async () => {
      await api.resumeSession(id);
      folderIsBack(path);
    };
    if (!summary.kept)
      return withFolderReleased(path, () => resumable(id) !== null, write);
    await write();
    return true;
  });

/** Those whose deletion was pressed: a second press is part of the first, also before the
 *  prompt. Not in `busy`, whose rows would say "Deleting" while it only asks. */
const removing = new Set<string>();

/** Deletes a kept session; its branch stays. */
export async function remove(id: string): Promise<boolean> {
  if (removing.has(id)) return false;
  removing.add(id);
  try {
    return await askToRemove(id);
  } finally {
    removing.delete(id);
  }
}

async function askToRemove(id: string): Promise<boolean> {
  const asked = sessionAt(id);
  if (!asked || get().busy[id] || !isRemovable(id)) return false;
  const { repoPath } = useUiStore.getState();
  const aside = await findSetAside(asked);
  for (let ahead = promptAhead(); ahead; ahead = promptAhead()) await ahead;
  if (!isRemovable(id) || useUiStore.getState().repoPath !== repoPath)
    return false;
  if (!(await askFor(removePrompt(besideCounts(id), aside)))) return false;
  return whileBusy(id, "remove", async () => {
    if (!isRemovable(id)) return false;
    await api.removeSession(id);
    // Its branch has lost its mark by that.
    void rereadBranches(repoPath ?? asked.repoPath);
    await endSessionShell(id).catch(toastError);
    return true;
  });
}
