import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { LabeledGroup } from "@/components/form/labeled-group";
import type { Capabilities, SessionSummary } from "@/features/agent/contract";
import { sideHold } from "@/features/agent/conversation/rewind";
import {
  ASK_AGAIN_LABEL,
  ASKING_HOLD,
  askNow,
  openSideBox,
} from "@/features/agent/panel/ask-side";
import {
  type ConfigurePatch,
  type DraftPatch,
  editsStartIn,
  endHold,
  isReaderHold,
  type StartChoices,
  useAgentStore,
  useDraft,
} from "@/features/agent/store";
import {
  changeQueue,
  configure,
  continueTurn,
  resume,
  sendAgain,
  stopGoal,
  useGoingOut,
} from "@/features/agent/store/actions";
import { useBranchRow } from "@/features/agent/store/branch-row";
import { hasContent } from "@/features/agent/store/drafts";
import {
  editUnsent,
  isJustFilled,
  setTextAside,
} from "@/features/agent/store/index";
import { isSideChat, useSideChats } from "@/features/agent/store/side";
import { useCutOff } from "@/features/agent/store/use-cut-off";
import {
  GOAL_NEEDS_EDIT,
  goalHold,
  goalWords,
  isGoalActive,
  saysGoesOn,
} from "@/features/agent/words/goal";
import { cutOffText } from "@/features/agent/words/status";
import {
  checkoutLines,
  END_HOLD_REASON,
  FLAGGED_CAME_BACK,
  PAUSED_REASON,
  QUEUE_STOPPING,
  SESSION_STRIP,
} from "@/features/agent/words/timeline";
import type { AgentKind } from "@/lib/ai/agent";
import { focusIsLost } from "@/lib/focus-lost";
import { useBranches } from "@/lib/git/queries";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { useAgentCheck } from "./AgentCheck";
import { AgentModelPick, EffortPick } from "./AgentModel";
import { queuedHold } from "./attachments";
import { GoalStrip } from "./GoalStrip";
import { checkoutHold } from "./isolation";
import { LevelMenu, ResearchStylePick } from "./Level";
import { Meaning } from "./Meaning";
import { MessageBox } from "./MessageBox";
import { ContextMeter } from "./Meter";
import { type ReferenceKind, useComposerMentions } from "./mention-source";
import { usePlaceHold } from "./no-commit";
import { LooserLine, PermissionPick } from "./Permission";
import { PlanBar } from "./PlanBar";
import {
  boxAt,
  patchBox,
  say,
  sayHold,
  takeFromOutside,
  unwarn,
  useBoxState,
  warns,
} from "./pending";
import { QueueRows } from "./QueueRows";
import { promptHistory, type Recall } from "./recall";
import { SendButton, StopButton } from "./SendButton";
import { Strip } from "./Strip";
import { SwitchNote } from "./SwitchNote";
import { type ComposerSession, useComposerSession } from "./session";
import { type NoteFeature, notesFor } from "./start-choices";
import {
  agentBefore,
  composerState,
  lastUsed,
  noteUsed,
  type SendAction,
  takesSteer,
} from "./state";
import { hasTools, ToolsList, useTools } from "./Tools";
import { UnsentRows } from "./UnsentRows";
import { unaddedText } from "./unadded";
import { useBoxHold } from "./use-box-hold";
import { useLevel } from "./use-level";
import { useQueueEdit } from "./use-queue-edit";
import {
  carryOut,
  carryOutGoal,
  DELIVERY,
  MOVING_HOLD,
  type MoveTo,
  NO_PICKS,
} from "./use-send";
import { useSlash } from "./use-slash";
import { mergePicks } from "./use-start";
import { LineButton, PickLine, WorkspacePick } from "./Workspace";

/** Shown beside a choice that waits for the running turn. */
const NEXT_TURN = "from the next turn";

/** The fields whose control is the agent's own button, but for the agent itself: the note
 *  under the box says when another one takes over. */
const AGENT_FIELDS = ["model", "effort", "mcpServers"] as const;

const STEP_HOLD = "Wait until the last step is done.";
const GOAL_COMMAND = "/goal ";

/** An answer is only words. */
const NEEDS_WORDS = {
  decline:
    "A reason needs words. What you attached stays here for your next message.",
  answer:
    "An answer needs words. What you attached stays here for your next message.",
} as const;

/** Sends a change of the session's settings, and says which ones wait. The engine alone
 *  knows that. */
function useConfigure(sessionId: string, session: ComposerSession | undefined) {
  return {
    waits: (...fields: (keyof ConfigurePatch)[]) =>
      fields.some((one) => session?.nextTurn.includes(one)),
    change: (patch: ConfigurePatch) => configure(sessionId, patch),
  };
}

function NextTurn({ when }: { when: boolean }) {
  return when ? (
    <span className="text-[11px] text-muted-foreground">{NEXT_TURN}</span>
  ) : null;
}

/** The box under a session's conversation. */
export function SessionComposer({
  repoPath,
  sessionId,
  asideOf,
}: {
  repoPath: string;
  sessionId: string;
  /** The session beside it, for a side chat: that one's shortcuts and settings aren't
   *  offered twice. */
  asideOf?: string;
}) {
  const session = useComposerSession(sessionId);
  const summary = useAgentStore(
    (s): SessionSummary | undefined => s.summaries[sessionId],
  );
  const busy = useAgentStore((s) => s.busy[sessionId]);
  const goingOut = useGoingOut((s) => s[sessionId]);
  const answered = useAgentStore((s) => s.answered[sessionId]);
  const endHeld = useAgentStore((s) => endHold(s, sessionId));
  const isAside = asideOf !== undefined;
  /** The engine takes a message in the side chat of a session that is kept, and works
   *  in the user's own checkout then. */
  const besideHold = useAgentStore((s) =>
    asideOf === undefined ? null : sideHold(s, asideOf),
  );
  const isAsking = useSideChats(({ asking }) => sessionId in asking);
  const askHold = useAgentStore((s) => sideHold(s, sessionId));
  const setDraft = useAgentStore((s) => s.setDraft);
  const picked = useDraft(sessionId).start;
  const editing = useQueueEdit(sessionId, session?.queue);
  const boxKey = editing.key;
  const draft = useDraft(boxKey);
  const { aim } = useBoxState(boxKey);
  const { moving } = useBoxState(sessionId);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [only, setOnly] = useState<ReferenceKind | null>(null);
  const [recall, setRecall] = useState<Recall | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const lockId = useId();
  const meaningId = useId();
  const { waits, change } = useConfigure(sessionId, session);

  const record = session?.record;
  const agent = record?.agent ?? summary?.agent ?? "unknown";
  const branches = useBranches(repoPath);
  const branch = branches.isPending
    ? null
    : (branches.data?.find((one) => one.isCurrent)?.name ?? "HEAD");

  const source = useAgentStore((s) =>
    record ? editsStartIn(record, s.summaries) : null,
  );

  const at = useLevel(session, picked, branch);
  const { wantsFolder, workspace } = at;
  const placeHold = usePlaceHold(repoPath, record?.isolation);
  const cutOff = useCutOff(sessionId);
  const level = moving === null ? at.access : "edit";
  const agentCheck = useAgentCheck({
    record,
    verb: (name) => `Switch to ${name}`,
    unchanged: "the agent wasn't changed",
    modelFor: (next) => (session && lastUsed(session, next)?.model) ?? "",
    refusal: (capabilities, next) =>
      queuedHold(session?.queue ?? [], capabilities, next),
    onGo: (next, permission) => {
      if (session) noteUsed(session.record);
      void change({
        agent: next,
        ...(session && lastUsed(session, next)),
        ...(permission && { permission }),
      });
    },
  });

  const text = recall?.text ?? draft.text;
  const isSide = isAside || (summary !== undefined && isSideChat(summary));
  const takesCommands = !isSide && editing.id === null;
  const slashBox = takesCommands ? "session" : null;
  const slash = useSlash(repoPath, agent, text, slashBox);
  const before = session ? agentBefore(session) : null;
  /** What is steered goes to the agent that works. */
  const steers = useSlash(repoPath, before ?? agent, text, slashBox);
  const slashFor = (action: SendAction | null | undefined) =>
    action === "steer" ? steers : slash;
  const command = slash.acts(text);
  const isEmpty = recall === null && !hasContent(draft);
  const input = {
    sessionId,
    session,
    summary,
    hasContent: !isEmpty,
    hasText: text.trim() !== "",
    editing: editing.id !== null,
    wantsFolder,
    cutOff: cutOff !== null,
    recalling: recall !== null,
    command: command?.action,
    aside: isAside,
    meant: recall ? null : (draft.meant ?? null),
    aim: recall ? null : aim,
    answered,
  };
  const view = composerState(input);
  const isBranchGone = useBranchRow(
    repoPath,
    record ?? summary,
    view.name === "kept",
  ).isGone;
  /** Said before a message that would leave it behind. */
  const unadded = editing.id === null ? unaddedText(draft.unfinished) : null;
  useEffect(() => {
    if (unadded === null) return;
    // It is another one now, or was added: a press that heard of this one says nothing of
    // the next.
    return () => {
      unwarn(sessionId, unadded);
      if (boxAt(sessionId).notice?.includes(unadded)) say(sessionId, null);
    };
  }, [sessionId, unadded]);
  const { action: primary } = view.primary ?? {};
  const isReply = primary === "decline" || primary === "answer";

  const folder = record?.workspace.path || repoPath;
  const mentions = useComposerMentions({ repoPath, folder, only });
  const tools = useTools(repoPath, agent, {
    isolation: record?.isolation ?? "host",
    capabilities: at.capabilities,
    isSide,
  });
  const boxHold = useBoxHold(boxKey);

  /** Why this session takes nothing now. */
  const sessionHold = (() => {
    switch (true) {
      case besideHold !== null:
        return besideHold;
      case view.name === "opening":
        return "The session is still opening.";
      case moving !== null:
        return MOVING_HOLD[moving ?? "going"];
      case (busy !== undefined && busy !== "fork") || goingOut === "box":
        return STEP_HOLD;
      default:
        return null;
    }
  })();
  const stayHold =
    sessionHold ??
    (editing.saving ? "The message is being saved." : null) ??
    boxHold;
  /** A fork is made from the session as it stands, so it doesn't move meanwhile. */
  const moveHold =
    stayHold ?? (busy !== undefined ? STEP_HOLD : null) ?? slash.hold;
  const moveHere = moveHold ?? at.moveHold(draft.attachments);
  const editHold = moveHere ?? placeHold(workspace);
  /** Why the box's content can't go that way now. */
  const holdOf = (action: SendAction | undefined) => {
    switch (true) {
      // Nothing else in the box goes along, so nothing of it is waited for.
      case action === "side":
        return askHold ?? (isAsking && command?.args ? ASKING_HOLD : null);
      case action === "goal":
        return sessionHold ?? slash.hold ?? goalHoldNow();
      case stayHold !== null:
        return stayHold;
      // What it was written for is gone: the press only puts it above the box.
      case view.orphaned || editing.isGone:
        return null;
      // Only text goes along with an answer, and as it was typed.
      case action === "decline" || action === "answer":
        return text.trim() ? null : NEEDS_WORDS[action];
      case action === "editAndSend":
        return editHold;
      case wantsFolder && action !== "save":
        return at.runningHold;
      default:
        return (
          slashFor(action).hold ??
          at.messageHold(draft.attachments, action === "steer")
        );
    }
  };
  /** Only the words go along. Where Edit is picked for a session without a folder, they
   *  move it there first. */
  function goalHoldNow(): string | null {
    const why = goalHold(command?.args ?? "", level);
    if (why !== null || !wantsFolder) return why;
    return session?.phase === "idle"
      ? (moveHold ?? at.moveHold([]) ?? placeHold(workspace))
      : at.runningHold;
  }
  const hold = holdOf(primary);
  const isFrozen = moving === "going" || editing.saving || goingOut === "box";

  const pick = (patch: Partial<StartChoices>) =>
    setDraft(sessionId, ({ start }) => ({ start: mergePicks(start, patch) }));

  /** The other lines are about the session or the draft below; this one is about the text. */
  function showRecall(next: Recall | null) {
    setRecall(next);
    if (
      next !== null &&
      next.text !== draft.text &&
      boxAt(boxKey).notice === FLAGGED_CAME_BACK
    )
      say(boxKey, null);
  }

  /** What the first character typed into an empty box makes of the text holds until the
   *  box is empty again. An earlier prompt that is changed is a message. */
  function onType(typed: string): DraftPatch {
    if (recall) {
      setTextAside(boxKey, { why: "replaced" });
      patchBox(boxKey, { aim: null });
      return {};
    }
    if (!typed.trim()) patchBox(boxKey, { aim: aim?.request ? aim : null });
    else if (!draft.text.trim()) return { meant: view.begins ?? undefined };
    return {};
  }

  function makeMessage() {
    const whileOpen = session?.requests.map(({ id }) => id) ?? [];
    setDraft(boxKey, { meant: undefined });
    patchBox(boxKey, {
      aim: input.hasText ? null : { request: null, whileOpen },
    });
    inputRef.current?.focus();
  }

  async function act(
    action: SendAction | null,
    to: MoveTo = { workspace, permission: at.movesAt },
    /** Set by the plan's bar, which goes on without a text that can't be sent. */
    onLeft?: () => void,
  ) {
    const why = (() => {
      if (action !== "editAndSend") return holdOf(action ?? primary);
      return (to.agent ? moveHold : moveHere) ?? placeHold(to.workspace);
    })();
    if (why !== null) {
      // The line of a hold goes with it, and only the box's own is watched.
      if (why === hold) sayHold(boxKey, why);
      else say(boxKey, why);
      return;
    }
    if (action === null || !session) return;
    if (action === "side") {
      setRecall(null);
      setDraft(boxKey, { text: "" });
      patchBox(boxKey, { notice: null, held: null, aim: null });
      if (command?.args) askNow(sessionId, command.args);
      else openSideBox(sessionId);
      return;
    }
    const { unread, written: writtenOut } = slashFor(action);
    if (view.orphaned) {
      patchBox(boxKey, { aim: null });
      setTextAside(boxKey, { why: "requestClosed" });
      if (!onLeft) return;
    }
    if (editing.isGone) {
      editing.leave();
      return;
    }
    const leaves = action !== "goal" && action !== "save" && !isEmpty;
    if (
      !isReply &&
      !view.orphaned &&
      warns(boxKey, text, [unread, leaves ? unadded : null])
    )
      return;
    if (recall) {
      // The newest one can be what the box holds: a message that came back is in both.
      if (text !== draft.text) {
        setTextAside(boxKey, { why: "replaced" });
        setDraft(boxKey, { text });
      }
      setRecall(null);
    }
    patchBox(boxKey, { notice: null, held: null, aim: null, warned: null });
    if (!isReply) setDraft(boxKey, { meant: undefined });
    const written = isReply || view.orphaned ? undefined : writtenOut(text);
    if (action === "goal") {
      if (command)
        await carryOutGoal(sessionId, command.args, wantsFolder ? to : null);
      return;
    }
    if (written === "clear") {
      setDraft(boxKey, { text: "" });
      return;
    }
    if (action === "save") {
      await editing.save(written);
      return;
    }
    if (action === "start") return;
    if (action === "editAndSend") sayHold(boxKey, MOVING_HOLD.going);
    await carryOut(action, session, {
      written,
      to,
      requestId: view.answers,
      left: () => onLeft?.(),
    });
  }

  function submit(action: SendAction | null) {
    // Meant for what was there before the box filled by itself. An earlier message that the
    // user went up to isn't what filled it, unless it says the same.
    if (text === draft.text && isJustFilled(sessionId)) return;
    if (isEmpty) inputRef.current?.focus();
    else void act(action);
  }

  /** Frees the box for a text from above it. */
  function makeRoom(): boolean {
    // What is on its way into the box, or out of it, would meet the other text.
    if ((isFrozen || boxHold !== null) && hold !== null) {
      sayHold(boxKey, hold);
      return false;
    }
    setRecall(null);
    return true;
  }

  function editRow(id: string) {
    if (!makeRoom()) return;
    editing.putAway();
    editUnsent(sessionId, id);
    patchBox(sessionId, { aim: null, warned: null, notice: null });
    inputRef.current?.focus();
  }

  /** A card's button: what is typed next is for its request. */
  const answerRequest = useEffectEvent((request: string) => {
    if (!makeRoom()) return;
    editing.putAway();
    const { meant } = useAgentStore.getState().drafts[sessionId] ?? {};
    if (meant !== request) setTextAside(sessionId, { why: "replaced" });
    patchBox(sessionId, { aim: { request }, warned: null, notice: null });
    inputRef.current?.focus();
  });
  const takeRow = useEffectEvent((id: string | null) => {
    if (id !== null) editRow(id);
    // An earlier message can stand over the text that is asked for.
    else if (recall === null || makeRoom()) inputRef.current?.focus();
  });
  useEffect(
    () =>
      takeFromOutside(sessionId, {
        answer: (request) => answerRequest(request),
        row: (id) => takeRow(id),
      }),
    [sessionId],
  );
  // The cards stand outside, and say whether the box answers them.
  const isRecalling = recall !== null;
  useEffect(() => {
    patchBox(sessionId, { recalling: isRecalling });
    return () => patchBox(sessionId, { recalling: false });
  }, [sessionId, isRecalling]);

  /** How a text from above the box goes: as a message that is typed now. */
  const delivery =
    DELIVERY[
      composerState({
        ...input,
        hasContent: true,
        hasText: true,
        editing: false,
        command: undefined,
        wantsFolder: false,
        recalling: false,
        meant: null,
        aim: null,
      }).enter ?? "send"
    ] ?? "auto";
  const unsent = useDraft(sessionId).unsent;
  const newest = unsent?.at(-1);

  function leave(): boolean {
    switch (view.escape) {
      case "leaveRecall":
        setRecall(null);
        return true;
      case "leaveEditing":
        editing.leave();
        return true;
      default:
        return false;
    }
  }

  const queued = session?.queue ?? [];
  const isLocked = view.locked;
  const goal = session?.record.goal;
  const isOnGoal = isGoalActive({ goal });
  const goalShown =
    session && goal ? goalWords(goal, session, summary?.goal) : null;
  const goalStripHold = (() => {
    switch (true) {
      case view.name === "heldElsewhere":
        return SESSION_STRIP.heldElsewhere;
      case goingOut !== undefined:
        return STEP_HOLD;
      default:
        return null;
    }
  })();
  const hasSession = session !== undefined;
  // The line says how long the goal goes on, and that is over.
  useEffect(() => {
    if (!hasSession || isOnGoal) return;
    if (saysGoesOn(boxAt(sessionId).notice)) say(sessionId, null);
  }, [sessionId, hasSession, isOnGoal]);
  useHotkeyAction(
    "agent-set-goal",
    () => {
      setDraft(boxKey, { ...onType(GOAL_COMMAND), text: GOAL_COMMAND });
      inputRef.current?.focus();
    },
    hasSession &&
      takesCommands &&
      !isLocked &&
      !isFrozen &&
      recall === null &&
      draft.text === "" &&
      slash.acts(GOAL_COMMAND)?.action === "goal",
  );
  useHotkeyAction(
    "agent-stop-goal",
    () => {
      if (goal) void stopGoal(sessionId, goal.text);
    },
    !isAside && isOnGoal && goalStripHold === null,
  );
  const isSwitched = before !== null;
  /** What the agent of the next message can do. */
  const next = at.capabilities ?? session?.capabilities;
  const movingHold = moving && MOVING_HOLD[moving];
  const isPaused = !!session?.paused && queued.length > 0 && !isLocked;
  const stopHeld = busy !== undefined ? STEP_HOLD : null;
  /** Why what waits beside the box can't go now. */
  const goHold = besideHold ?? at.pickedHold;
  const continueHeld = stopHeld ?? goHold;
  useHotkeyAction(
    "agent-continue-session",
    () => void continueTurn(sessionId),
    !isAside && view.interrupted && continueHeld === null,
  );
  const showsPlan = at.planIsReady && view.name === "idle";

  const startFromPlan = (to: MoveTo) =>
    act("editAndSend", to, () => {
      // The folder took seconds, in which the user may have gone to type elsewhere.
      if (focusIsLost() || rootRef.current?.contains(document.activeElement))
        inputRef.current?.focus();
    });

  return (
    <div
      ref={rootRef}
      className="@container/composer mx-auto flex w-full max-w-223 flex-col gap-2 px-4 pt-2.5 pb-3"
    >
      {view.name === "heldElsewhere" ? (
        <Strip id={lockId}>{SESSION_STRIP.heldElsewhere}</Strip>
      ) : null}
      {view.name === "kept" ? (
        <Strip
          id={lockId}
          action={
            <DisabledReasonButton
              size="xs"
              disabled={stopHeld !== null}
              reason={stopHeld}
              onClick={() => void resume(sessionId)}
            >
              Resume
            </DisabledReasonButton>
          }
        >
          {SESSION_STRIP[isBranchGone ? "keptWithoutBranch" : "kept"](
            (record ?? summary)?.workspace.branch ?? "",
          )}
        </Strip>
      ) : null}
      {view.name === "cutOff" && cutOff !== null && summary ? (
        <Strip id={lockId}>{cutOffText(cutOff, summary)}</Strip>
      ) : null}
      {goal &&
      goalShown &&
      (isOnGoal || (view.name !== "kept" && view.name !== "cutOff")) ? (
        <GoalStrip
          sessionId={sessionId}
          goal={goal}
          words={goalShown}
          hold={goalStripHold}
          goOnHold={
            goalStripHold ??
            sessionHold ??
            (record?.access === "edit" ? null : GOAL_NEEDS_EDIT)
          }
        />
      ) : null}
      {view.interrupted ? (
        <Strip
          action={
            <DisabledReasonButton
              size="xs"
              variant="outline"
              disabled={continueHeld !== null}
              reason={continueHeld}
              onClick={() => void continueTurn(sessionId)}
            >
              Continue
            </DisabledReasonButton>
          }
        >
          {SESSION_STRIP.interrupted}
        </Strip>
      ) : null}
      {isPaused ? (
        <Strip
          action={
            <DisabledReasonButton
              size="xs"
              variant="outline"
              disabled={goHold !== null}
              reason={goHold}
              onClick={() => void changeQueue(sessionId, { op: "resume" })}
            >
              Resume queue
            </DisabledReasonButton>
          }
        >
          {PAUSED_REASON[session?.paused ?? "unknown"]}
        </Strip>
      ) : null}
      {session?.phase === "stopping" && queued.length > 0 ? (
        <Strip>{QUEUE_STOPPING}</Strip>
      ) : null}
      {isLocked ? null : (
        <QueueRows
          sessionId={sessionId}
          queue={queued}
          editing={editing.id}
          sendHeld={goHold}
          joinsTurn={
            session?.phase === "idle" ||
            (!isSwitched && session !== undefined && takesSteer(session))
          }
          firstGoes={!session?.paused && session?.phase !== "stopping"}
          inputRef={inputRef}
          onEdit={(one) => {
            if (!makeRoom()) return;
            editing.begin(one);
            inputRef.current?.focus();
          }}
          onRemove={(id) => void editing.remove(id)}
        />
      )}
      {isLocked ? null : (
        <UnsentRows
          draftKey={sessionId}
          inputRef={inputRef}
          sendHold={(attachments) =>
            sessionHold ??
            at.pickedHold ??
            at.messageHold(attachments, delivery === "steer")
          }
          onSendAgain={(id) => void sendAgain(sessionId, delivery, id)}
          onEdit={editRow}
        />
      )}
      {editing.isGone ? (
        <Strip>
          This message left the queue before you saved it. Close it, and your
          change stays above the box.
        </Strip>
      ) : null}
      {view.name === "editingQueued" && !editing.isGone ? (
        <Strip
          action={
            <DisabledReasonButton
              size="xs"
              variant="ghost"
              disabled={editing.saving}
              reason={hold}
              onClick={editing.leave}
            >
              Cancel
            </DisabledReasonButton>
          }
        >
          Editing the queued message
        </Strip>
      ) : null}
      {showsPlan && session ? (
        <PlanBar
          record={session.record}
          isSwitched={isSwitched}
          from={branch}
          source={source}
          hasFolder={at.hasFolder}
          move={at.move}
          hold={moveHere}
          otherHold={moveHold}
          placeHold={placeHold}
          loss={at.looser ? null : at.loss}
          note={
            at.looser ? (
              <LooserLine
                looser={at.looser}
                onPick={(next) => pick({ permission: next })}
              />
            ) : null
          }
          sends={view.orphaned ? hasContent({ ...draft, text: "" }) : !isEmpty}
          onStart={(to) =>
            void startFromPlan({
              ...to,
              permission: to.agent ? to.permission : at.movesAt,
            })
          }
        />
      ) : null}
      <MessageBox
        draftKey={boxKey}
        repoPath={repoPath}
        mentions={mentions}
        slash={slash}
        agent={agent}
        capabilities={at.attachesFor}
        placeholder={cutOff?.isRunning ? "" : view.placeholder}
        aside={isAside}
        label={isAside ? ASK_AGAIN_LABEL : undefined}
        readOnly={isLocked}
        frozen={isFrozen}
        hold={hold}
        entries={view.recalls ? promptHistory(session?.turns ?? []) : []}
        recall={recall}
        onRecall={showRecall}
        onTake={view.recalls && newest ? () => editRow(newest.id) : undefined}
        onType={onType}
        keys={{ submit: (chord) => submit(view[chord]), escape: leave }}
        inputRef={inputRef}
        describedBy={
          isLocked ? lockId : view.about !== null ? meaningId : undefined
        }
        meaning={
          view.about === null ? null : (
            <Meaning
              id={meaningId}
              about={view.about}
              hasText={input.hasText}
              onMessage={makeMessage}
            />
          )
        }
        controlsKey={[
          view.name,
          view.primary?.action,
          view.second?.action,
          view.stop,
          view.interrupted,
          goal?.state,
          goal?.why,
          view.orphaned,
          editing.isGone,
          isPaused,
          level,
          showsPlan,
        ].join(":")}
        onOnly={setOnly}
        left={
          record && session && !isAside ? (
            <>
              <LevelMenu
                value={level}
                agent={record.agent}
                approvals={at.capabilities?.approvals}
                held={movingHold}
                editHeld={
                  record.workspace.mode === "none" &&
                  endHeld &&
                  !isReaderHold(endHeld)
                    ? END_HOLD_REASON[endHeld].short
                    : undefined
                }
                onPick={(next) => {
                  if (next === "edit" && record.workspace.mode === "none") {
                    pick({ access: "edit" });
                    return;
                  }
                  pick(NO_PICKS);
                  if (next !== record.access) void change({ access: next });
                }}
              />
              <NextTurn when={waits("access")} />
              {level === "research" ? (
                <>
                  <ResearchStylePick
                    value={record.researchStyle ?? "brainstorm"}
                    onPick={(next) => void change({ researchStyle: next })}
                  />
                  <NextTurn when={waits("researchStyle")} />
                </>
              ) : null}
              {wantsFolder ? (
                <WorkspacePick
                  repoPath={repoPath}
                  value={workspace}
                  currentBranch={branch ?? "HEAD"}
                  source={source}
                  held={movingHold}
                  checkoutHeld={
                    checkoutHold(record.isolation, "checkout") ?? undefined
                  }
                  onPick={(next) => pick({ workspace: next })}
                />
              ) : null}
              <AgentModelPick
                agent={record.agent}
                model={record.model}
                held={movingHold}
                onAgent={(next) => void agentCheck.pick(next)}
                onClose={agentCheck.close}
                agentNote={agentCheck.note}
                onModel={(next) => void change({ model: next })}
              >
                <LabeledGroup label="Effort">
                  <EffortPick
                    agent={record.agent as AgentKind}
                    model={record.model}
                    isolation={record.isolation}
                    effort={record.effort}
                    onEffort={(next) => void change({ effort: next })}
                  />
                </LabeledGroup>
                {hasTools(tools) && (next?.mcp || tools.servers.length > 0) ? (
                  <LabeledGroup label="Tools">
                    {next?.mcp ? (
                      <ToolsList
                        tools={tools}
                        value={record.mcpServers}
                        onPick={(next) => void change({ mcpServers: next })}
                      />
                    ) : null}
                    {tools.servers.length > 0 ? (
                      <Notes texts={notesFor(next, "mcp")} />
                    ) : null}
                  </LabeledGroup>
                ) : null}
              </AgentModelPick>
              {/* As long as the agent itself waits, what waits with it is another agent's. After
                  a switch back, the record says so a moment before the engine's list does. */}
              <NextTurn
                when={!isSwitched && !waits("agent") && waits(...AGENT_FIELDS)}
              />
              <PermissionPick
                agent={record.agent}
                isolation={record.isolation}
                workspace={(wantsFolder ? at : record).workspace.mode}
                edits={level === "edit"}
                value={at.permission}
                capabilities={at.capabilities}
                compact
                held={movingHold ?? at.asking ?? at.failed?.text}
                picksAgain={wantsFolder}
                onPick={(next) =>
                  wantsFolder
                    ? pick({ permission: next })
                    : void change({ permission: next })
                }
              />
              <NextTurn when={level === "edit" && waits("permission")} />
            </>
          ) : null
        }
        right={
          <>
            {/* The number is that of the agent that ran last. */}
            <ContextMeter
              context={isSwitched ? undefined : session?.meter?.context}
            />
            <SendButton
              view={view}
              label={editing.isGone ? "Close" : undefined}
              hold={hold}
              secondHold={view.second && holdOf(view.second.action)}
              isEmpty={isEmpty}
              onSend={submit}
            />
            <StopButton
              sessionId={sessionId}
              state={view.stop}
              aside={isAside}
            />
          </>
        }
      />
      {session && !isLocked && !isAside ? (
        <SwitchNote
          repoPath={repoPath}
          session={session}
          answered={answered}
          next={at.capabilities}
          moves={wantsFolder}
        />
      ) : null}
      {session ? <Notes texts={missingHere(view.name, session)} /> : null}
      {/* There from the start, so that a screen reader says what comes into it. Empty it only
          takes the gap above it back. */}
      <div role="status" className="empty:-mt-2">
        {wantsFolder && at.loss && !isLocked ? (
          <Notes texts={[at.loss]} />
        ) : null}
      </div>
      {record && level === "edit" && !isLocked ? (
        <Notes
          texts={[
            ...((wantsFolder || isSwitched) && at.permission
              ? checkoutLines(
                  record.agent,
                  at.permission,
                  (wantsFolder ? workspace : record.workspace).mode,
                )
              : []),
            ...(at.permission ? notesFor(at.capabilities, at.permission) : []),
          ]}
        />
      ) : null}
      {wantsFolder && at.looser ? (
        <LooserLine
          looser={at.looser}
          onPick={(next) => pick({ permission: next })}
        />
      ) : null}
      {at.failed ? (
        <PickLine strong>
          <span>{at.failed.text}</span>
          <LineButton onClick={at.failed.retry}>Try again</LineButton>
        </PickLine>
      ) : null}
    </div>
  );
}

/** What the agent can't do in this state, where the user would look for it. */
function missingHere(
  name: ReturnType<typeof composerState>["name"],
  session: ComposerSession,
): string[] {
  const capabilities: Capabilities = session.capabilities;
  const missing: NoteFeature[] = [];
  if (name === "runningQueue" && session.phase !== "committing")
    missing.push("steer");
  if (
    session.requests.some((one) => one.type === "approval") &&
    !capabilities.declineFeedback
  )
    missing.push("declineFeedback");
  return notesFor(capabilities, ...missing);
}

function Notes({ texts }: { texts: string[] }) {
  return texts.map((text) => (
    <p key={text} className="text-[11px] text-pretty text-muted-foreground">
      {text}
    </p>
  ));
}
