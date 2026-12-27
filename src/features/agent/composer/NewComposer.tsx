import {
  CaretRightIcon,
  CircleDashedIcon,
  GitPullRequestIcon,
  type Icon,
  UsersThreeIcon,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { useRelativeNow } from "@/components/relative-time";
import { withNewestHead } from "@/features/agent/entry/start-from-pull";
import {
  newDraftKey,
  type PickedWhen,
  useAgentStore,
  useDraft,
} from "@/features/agent/store";
import { pressHere, start, startAgain } from "@/features/agent/store/actions";
import { hasContent } from "@/features/agent/store/drafts";
import { editUnsent } from "@/features/agent/store/index";
import {
  endScheduledLine,
  schedule,
  useWrite,
} from "@/features/agent/store/schedules";
import { newGoalHold } from "@/features/agent/words/goal";
import {
  neverAsksHelp,
  SCHEDULE_HELP,
  SCHEDULE_HOLD,
  SCHEDULES_UNREADABLE,
  SEND_AGAIN_HOLD,
} from "@/features/agent/words/schedule";
import { choicesHelp } from "@/features/agent/words/timeline";
import { focusIsLost } from "@/lib/focus-lost";
import {
  type ForgeProbe,
  forgeProbeState,
  useForgeStatus,
  useRemotes,
} from "@/lib/git/queries";
import { setLost } from "@/lib/settings/file-state";
import { useUiStore } from "@/lib/stores/ui";
import {
  ARIA_DISABLED_CLASS,
  useDisabledReason,
} from "@/lib/use-disabled-reason";
import { cn } from "@/lib/utils";
import { AgentModelPick, EffortPick } from "./AgentModel";
import { CompareArms, comparePicks } from "./CompareArms";
import { checkoutHold, READS_HERE } from "./isolation";
import { LevelButtons, ResearchStylePick } from "./Level";
import { MessageBox, type MessageBoxHandle } from "./MessageBox";
import { type ReferenceKind, useComposerMentions } from "./mention-source";
import { LooserLine, PermissionPick } from "./Permission";
import { say, sayHold, useBoxState, warns } from "./pending";
import { endCorrected, inPlace, PLACE_LOST } from "./place";
import { ScheduleList } from "./ScheduleList";
import { SendButton } from "./SendButton";
import {
  DEFAULT_PERMISSION,
  eachOnce,
  notesFor,
  type StartPull,
  scheduleHold,
  startNotes,
  whenHold,
} from "./start-choices";
import { composerState } from "./state";
import { shownServers, ToolsPick, useTools } from "./Tools";
import { UnsentRows } from "./UnsentRows";
import { useBoxHold } from "./use-box-hold";
import { useSlash } from "./use-slash";
import { useStart } from "./use-start";
import { WhenFields, WhenPick } from "./When";
import {
  IsolationPick,
  LineButton,
  PickLine,
  WorkspacePick,
} from "./Workspace";

const NO_ENTRIES: string[] = [];
const PROBE_HOLD: Record<ForgeProbe, string> = {
  checking: "GitDesktop is still checking this repository's host.",
  unreachable:
    "This repository's host couldn't be checked. Check your network connection.",
};
const COMPARE_HOLD =
  "Each agent needs its own worktree to work on the same task.";

/** The form that starts a session. */
export function NewComposer({
  repoPath,
  onStartFromPull,
}: {
  repoPath: string;
  onStartFromPull?: (pull: StartPull) => void;
}) {
  const key = newDraftKey(repoPath);
  const draft = useDraft(key);
  const setDraft = useAgentStore((s) => s.setDraft);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const boxRef = useRef<MessageBoxHandle>(null);
  const [only, setOnly] = useState<ReferenceKind | null>(null);
  const openSettings = useUiStore((s) => s.openSettings);
  const setup = useStart(repoPath);
  const { choices, pick, capabilities, asking, failed, isolationNote } = setup;
  const { access, agent, model, effort, isolation, workspace } = choices;
  const { permission, researchStyle } = choices;
  const { when } = setup;
  const mentions = useComposerMentions({ repoPath, folder: repoPath, only });
  const slash = useSlash(repoPath, agent, draft.text, "new");
  const tools = useTools(repoPath, agent, { isolation, capabilities });
  // The next form that shows is for something else.
  useEffect(() => endScheduledLine, []);
  const boxHold = useBoxHold(key);
  const { notice, held } = useBoxState(key);
  const retry = isolationNote?.retry;
  const goal = slash.acts(draft.text);
  const now = useRelativeNow();
  const isSaving = useWrite(key) !== undefined;
  const isUnreadable = useAgentStore((s) => s.schedulesUnreadable);
  const timeHold = when ? whenHold(when, now) : null;
  /** Why what is in the form can't be a schedule. */
  const formHold = when
    ? (scheduleHold(choices, draft, goal !== null) ?? timeHold)
    : null;
  const hold =
    (isSaving ? SCHEDULE_HOLD.saving : null) ??
    setup.holdWith(draft.attachments) ??
    boxHold ??
    slash.hold ??
    (when && isUnreadable ? SCHEDULES_UNREADABLE : null) ??
    formHold ??
    (goal && newGoalHold(goal.args, choices, draft));
  const isSaidInBox = formHold !== null && formHold === (notice ?? held);
  const compares = choices.compareWith !== undefined;
  const isEmpty = !hasContent(draft);

  const view = composerState({
    sessionId: null,
    session: undefined,
    summary: undefined,
    hasContent: !isEmpty,
    hasText: draft.text.trim() !== "",
    editing: false,
    wantsFolder: false,
    recalling: false,
  });

  function submit() {
    if (isEmpty) {
      inputRef.current?.focus();
      return;
    }
    if (hold !== null) {
      sayHold(key, hold);
      return;
    }
    if (warns(key, draft.text, [slash.unread])) return;
    const written = slash.written(draft.text);
    if (written === "clear") {
      setDraft(key, { text: "" });
      return;
    }
    say(key, null);
    if (when) {
      // What the form says is what runs, whatever becomes the default until then.
      const mcpServers = shownServers(tools, choices.mcpServers);
      void inPlace(
        repoPath,
        isolation,
        setup.refreshSettings,
        {
          changed:
            "You changed this before it was scheduled. Press Schedule again.",
        },
        () => schedule(repoPath, { ...choices, mcpServers }, when, written),
      );
      return;
    }
    void inPlace(
      repoPath,
      isolation,
      setup.refreshSettings,
      {
        press: pressHere,
        changed: "You changed this before it started. Press Start again.",
      },
      (pressed) =>
        withNewestHead(
          repoPath,
          choices,
          (all, stillHere) =>
            goal
              ? start(repoPath, { ...all, goal: true }, goal.args, stillHere)
              : start(repoPath, all, written, stillHere),
          { pressed },
        ),
    );
  }

  function sendAgain(rowId: string) {
    void inPlace(
      repoPath,
      isolation,
      setup.refreshSettings,
      {
        press: pressHere,
        changed: "You changed this before it started. Press Send again.",
      },
      (pressed) =>
        withNewestHead(
          repoPath,
          choices,
          (all, stillHere) => startAgain(repoPath, all, rowId, stillHere),
          { rowId, pressed },
        ),
    );
  }

  /** Its button goes with the reason, and the focus with it. */
  async function lookAgain(retry: () => Promise<boolean>, from: Element) {
    if (!(await retry())) return;
    if (document.activeElement === from || focusIsLost())
      inputRef.current?.focus();
  }

  function pickWhen(next: PickedWhen | undefined) {
    pick({ when: next });
    // A press can have found the time before this one passed.
    if (notice === SCHEDULE_HOLD.passed) say(key, null);
  }

  function editRow(id: string) {
    // What is on its way would arrive in the other text.
    const why = boxHold ?? (isSaving ? SCHEDULE_HOLD.saving : null);
    if (why !== null) {
      say(key, why);
      return;
    }
    editUnsent(key, id);
    say(key, null);
    inputRef.current?.focus();
  }
  const newest = draft.unsent?.at(-1);

  const edits = access === "edit";
  const wanted = draft.start?.permission ?? DEFAULT_PERMISSION;
  const showsLevel = edits && !setup.looser;
  /** What stands under the form about the level that the one shown stands in for. */
  const lossNotes =
    showsLevel && wanted !== permission ? notesFor(capabilities, wanted) : [];
  /** The notes about servers say nothing to somebody without one. */
  const showsTools = tools.servers.length > 0;
  const toolsNote = capabilities && !capabilities.mcp;
  const pull = mentions.source.prNoun;
  const probe = forgeProbeState(useForgeStatus(repoPath));
  // Its host can't be read either, and no network would change that.
  const hasNoRemote = useRemotes(repoPath).data?.length === 0;
  /** Why a row can't list its kind now. */
  const rowHold = (kind: ReferenceKind, onBitbucket: string) => {
    const noun = kind === "pull" ? pull : "issue";
    switch (true) {
      case mentions.triggerFor(kind) !== null:
        return null;
      case probe !== null && !hasNoRemote:
        return PROBE_HOLD[probe ?? "checking"];
      case mentions.source.refs?.provider === "bitbucket":
        return onBitbucket;
      default:
        return `${noun[0].toUpperCase()}${noun.slice(1)}s can't be listed here. This repository has no host that you're signed in to.`;
    }
  };
  return (
    <div className="@container/composer flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="m-auto flex w-full max-w-210 flex-col gap-3.5 px-10 py-8 @max-[40rem]/composer:px-4">
        <h1 className="text-xl leading-7 font-bold text-balance">
          What should the agent do?
        </h1>
        <div className="flex flex-col gap-2">
          <UnsentRows
            draftKey={key}
            inputRef={inputRef}
            sendHold={(files) =>
              when ? SEND_AGAIN_HOLD : setup.holdWith(files)
            }
            onSendAgain={(id) => {
              if (boxHold !== null) sayHold(key, boxHold);
              else sendAgain(id);
            }}
            onEdit={editRow}
          />
          <MessageBox
            ref={boxRef}
            draftKey={key}
            repoPath={repoPath}
            mentions={mentions}
            slash={slash}
            agent={agent}
            capabilities={capabilities}
            placeholder={view.placeholder}
            frozen={isSaving}
            hold={hold}
            entries={NO_ENTRIES}
            recall={null}
            onRecall={() => undefined}
            onTake={newest && (() => editRow(newest.id))}
            keys={{ submit, escape: () => false }}
            inputRef={inputRef}
            controlsKey={`${access}:${compares}`}
            tall
            onOnly={setOnly}
            onReference={({ kind, number, ref }) => {
              if (only === "pull" && kind === "pull")
                onStartFromPull?.({ number, ref, lens: mentions.lens });
            }}
            left={
              <>
                <LevelButtons
                  value={access}
                  onPick={(next) => pick({ access: next })}
                />
                {researchStyle ? (
                  <ResearchStylePick
                    value={researchStyle}
                    onPick={(next) => pick({ researchStyle: next })}
                  />
                ) : null}
                {compares ? null : (
                  <>
                    <AgentModelPick
                      agent={agent}
                      model={model}
                      onAgent={(next) => pick({ agent: next, model: "" })}
                      onModel={(next) => pick({ agent, model: next })}
                    />
                    <EffortPick
                      agent={agent}
                      model={model}
                      isolation={isolation}
                      effort={effort}
                      onEffort={(next) => pick({ effort: next })}
                    />
                  </>
                )}
              </>
            }
            right={
              <SendButton
                view={view}
                label={(() => {
                  if (when) return "Schedule";
                  return compares ? `Start ${setup.count} sessions` : undefined;
                })()}
                hold={hold}
                isEmpty={isEmpty}
                onSend={submit}
              />
            }
          />
        </div>
        {compares ? (
          <CompareArms
            repoPath={repoPath}
            start={setup}
            wanted={wanted}
            showsTools={showsTools}
          />
        ) : null}
        <div className="flex flex-wrap items-center gap-1">
          {edits ? (
            <WorkspacePick
              repoPath={repoPath}
              value={workspace}
              currentBranch={setup.currentBranch}
              checkoutHeld={
                (compares && COMPARE_HOLD) ||
                (when && SCHEDULE_HOLD.checkout) ||
                checkoutHold(isolation, "checkout") ||
                undefined
              }
              onPick={(next) => pick({ workspace: next })}
            />
          ) : null}
          <IsolationPick
            value={isolation}
            containerHeld={
              edits
                ? (checkoutHold("container", workspace.mode) ?? undefined)
                : READS_HERE
            }
            onPick={(next) => {
              pick({ isolation: next });
              endCorrected(repoPath);
              // The line about the lost settings was there, so this answers it for good:
              // the default is what later sessions get. Any other place is this one's only.
              if (next === "host" && isolationNote?.text === PLACE_LOST)
                setLost(false);
            }}
          />
          <PermissionPick
            agent={agent}
            isolation={isolation}
            workspace={workspace.mode}
            edits={edits}
            value={setup.looser ? null : permission}
            capabilities={capabilities}
            showsTools={showsTools}
            held={asking ?? failed?.text}
            picksAgain
            onPick={(next) => pick({ permission: next })}
          />
          {toolsNote ? null : (
            <ToolsPick
              tools={tools}
              value={choices.mcpServers}
              held={asking ?? failed?.text}
              onPick={(next) => pick({ mcpServers: next })}
            />
          )}
          <WhenPick value={when} onPick={pickWhen} />
        </div>
        {when ? (
          <WhenFields value={when} hold={timeHold} onPick={pickWhen} />
        ) : null}
        <div className="flex flex-col gap-1">
          {setup.looser ? (
            <LooserLine
              looser={setup.looser}
              onPick={(next) => pick({ permission: next })}
            />
          ) : (
            <PickLine>
              {when && edits && permission === "full"
                ? neverAsksHelp(isolation)
                : choicesHelp(
                    access,
                    workspace.mode,
                    permission,
                    isolation,
                    agent,
                    capabilities?.approvals,
                  )}
            </PickLine>
          )}
          {when && edits && permission !== "full" ? (
            <PickLine>{SCHEDULE_HELP.mayAsk}</PickLine>
          ) : null}
          {when ? <PickLine>{SCHEDULE_HELP.limits}</PickLine> : null}
          {formHold && !isSaidInBox ? (
            <PickLine strong>{formHold}</PickLine>
          ) : null}
          {/* There from the start, so that a screen reader says what comes into it. Empty it
              only takes the gap above it back. */}
          <div
            role="status"
            aria-atomic={false}
            className="flex flex-col gap-1 empty:-mt-1"
          >
            {lossNotes.map((note) => (
              <PickLine key={note}>{note}</PickLine>
            ))}
          </div>
          {eachOnce([
            ...(showsLevel ? startNotes(capabilities, permission) : []),
            ...(showsTools ? notesFor(capabilities, "mcp") : []),
          ])
            .filter((note) => !lossNotes.includes(note))
            .map((note) => (
              <PickLine key={note}>{note}</PickLine>
            ))}
          {isolationNote ? (
            <PickLine strong={isolationNote.blocks}>
              {isolationNote.once &&
              isolationNote.text === (notice ?? held) ? null : (
                <span>{isolationNote.text}</span>
              )}
              {isolationNote.settings ? (
                <LineButton onClick={() => openSettings("ai", "agent-sandbox")}>
                  Set up in Settings…
                </LineButton>
              ) : null}
              {retry ? (
                <LineButton
                  onClick={(e) => void lookAgain(retry, e.currentTarget)}
                >
                  Try again
                </LineButton>
              ) : null}
            </PickLine>
          ) : null}
          {failed ? (
            <PickLine strong>
              <span>{failed.text}</span>
              <LineButton onClick={failed.retry}>Try again</LineButton>
            </PickLine>
          ) : null}
        </div>
        <div className="mt-2 border-t">
          <WayIn
            icon={CircleDashedIcon}
            title="Start from an issue"
            detail="Brings its description and comments"
            hold={rowHold(
              "issue",
              "Issues of a repository on Bitbucket can't be picked here.",
            )}
            onPick={() => boxRef.current?.openReferences("issue")}
          />
          {onStartFromPull ? (
            <WayIn
              icon={GitPullRequestIcon}
              title={`Start from a ${pull}`}
              detail="Checks it out in a worktree"
              hold={rowHold(
                "pull",
                "Pull requests on Bitbucket can't be picked here. Check one out on its own page, then start from its branch.",
              )}
              onPick={() => boxRef.current?.openReferences("pull")}
            />
          ) : null}
          {edits && !compares ? (
            <WayIn
              icon={UsersThreeIcon}
              title="Send the same task to several agents"
              detail="Compare the results and keep the best"
              hold={when ? SCHEDULE_HOLD.agents : null}
              onPick={() => pick(comparePicks(choices))}
            />
          ) : null}
        </div>
        <ScheduleList repoPath={repoPath} inputRef={inputRef} />
      </div>
    </div>
  );
}

/** Another way to begin: a wide row under the form. */
function WayIn({
  icon: RowIcon,
  title,
  detail,
  hold = null,
  onPick,
}: {
  icon: Icon;
  title: string;
  detail: string;
  hold?: string | null;
  onPick: () => void;
}) {
  const held = useDisabledReason({
    disabled: hold !== null,
    reason: hold,
    onClick: onPick,
  });
  return (
    <div title={held.wrapperTitle} className="border-b">
      <button
        type="button"
        {...held.nativeProps}
        aria-describedby={held.describedBy}
        className={cn(
          "flex w-full items-center gap-2.5 px-1 py-2 text-left outline-none hover:bg-muted/50 focus-visible:ring-1 focus-visible:ring-ring",
          ARIA_DISABLED_CLASS,
        )}
      >
        <RowIcon className="size-4 shrink-0 text-muted-foreground" />
        {/* What doesn't fit beside the title goes under it. */}
        <span className="flex min-w-0 flex-1 flex-wrap justify-between gap-x-2.5">
          <span className="font-medium">{title}</span>
          <span className="text-muted-foreground">{detail}</span>
        </span>
        <CaretRightIcon className="size-3 shrink-0 text-muted-foreground" />
      </button>
      {held.blockedReason ? (
        <span id={held.reasonId} className="sr-only">
          {held.blockedReason}
        </span>
      ) : null}
    </div>
  );
}
