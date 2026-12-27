import { CaretDownIcon, PencilSimpleIcon } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { MENU_HELD_ROW_CLASS } from "@/components/menu-held-row";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type {
  NewWorkspace,
  SessionRecord,
  SessionSummary,
} from "@/features/agent/contract";
import { planIntoContainer } from "@/features/agent/entry/start-from-plan";
import { useAgentStore } from "@/features/agent/store";
import {
  AGENT_LABEL,
  newestCommitOf,
  PERMISSION_LABEL,
} from "@/features/agent/words/copy";
import { checkoutWarning } from "@/features/agent/words/timeline";
import { clipTitleFromText } from "@/lib/clip-title";
import { useSettings } from "@/lib/settings/queries";
import { useAgentCheck } from "./AgentCheck";
import { AgentNote } from "./AgentNote";
import { attachedHold } from "./attachments";
import { useCanContain } from "./isolation";
import { detailOf } from "./Permission";
import { say } from "./pending";
import { AGENTS } from "./start-choices";
import { lastUsed } from "./state";
import type { Level } from "./use-level";
import type { MoveTo } from "./use-send";

const BRANCHES_HOLD = "Your branches are still loading.";

/** One place to edit in. Under its name stands the reason while it is held, else what to know
 *  before it is picked. */
function PlaceItem({
  name,
  hold = null,
  warning = null,
  onPick,
}: {
  name: string;
  hold?: string | null;
  warning?: string | null;
  onPick: () => void;
}) {
  const lineId = useId();
  const line = hold ?? warning;
  return (
    <DropdownMenuItem
      aria-label={name}
      aria-describedby={line ? lineId : undefined}
      disabled={hold !== null}
      className={MENU_HELD_ROW_CLASS}
      onClick={onPick}
    >
      <span className="flex min-w-0 flex-col gap-0.5">
        {name}
        {line ? (
          <span
            id={lineId}
            className="text-[11px] leading-4 text-pretty opacity-80"
          >
            {line}
          </span>
        ) : null}
      </span>
    </DropdownMenuItem>
  );
}

/** A ready plan's way into editing, in the same conversation. */
export function PlanBar({
  record,
  isSwitched,
  from,
  source,
  hasFolder,
  move,
  hold,
  otherHold,
  placeHold,
  loss,
  note,
  sends,
  onStart,
}: {
  record: SessionRecord;
  /** Another agent wrote the plan. */
  isSwitched: boolean;
  /** The branch a new worktree starts from; null while it is read. */
  from: string | null;
  /** The session at whose newest commit it starts instead. The engine finds that commit. */
  source: SessionSummary | null;
  /** The session goes on in the folder it has. */
  hasFolder: boolean;
  /** What the session's own agent would edit at. */
  move: Level["move"];
  /** Why the session's own agent can't start to edit now. */
  hold: string | null;
  /** Why no other one can either. */
  otherHold: string | null;
  /** Why it can't edit in that place yet. */
  placeHold: (workspace: NewWorkspace) => string | null;
  /** The stricter permission it edits at, and why. */
  loss: string | null;
  /** What has to be picked before it can edit. */
  note: ReactNode;
  /** The box holds a message, which goes out with it. */
  sends: boolean;
  onStart: (to: MoveTo) => void;
}) {
  const { id, agent, isolation, workspace: own } = record;
  const branchHold =
    from === null && !source && !hasFolder ? BRANCHES_HOLD : null;
  const reason = hold ?? branchHold;
  /** Where the plain button goes. The engine keeps a session in the folder it has. */
  const mainPlace = (): NewWorkspace =>
    hasFolder ? { mode: "none" } : { mode: "worktree", from: from ?? "HEAD" };
  const worktreeHold = placeHold(mainPlace());
  const worktreeReason = reason ?? worktreeHold;
  const otherReason = otherHold ?? branchHold ?? worktreeHold;
  const onHost = isolation !== "container";
  const isDefault = useSettings().data?.agentIsolation === "container";
  const place = (() => {
    if (hasFolder)
      return own.mode === "worktree"
        ? `In this session's worktree, on ${own.branch}.`
        : "In your current checkout.";
    const start = source ? newestCommitOf(source) : (from ?? "…");
    // Said to a user whose default is a container.
    return onHost && isDefault
      ? `On this computer, on a new branch from ${start}.`
      : `On a new branch from ${start}.`;
  })();
  const [showsPlaces, setShowsPlaces] = useState(false);
  const canContain = useCanContain(agent, onHost && showsPlaces) && onHost;
  /** What the bar says about the permission, and what another agent's line is held against. */
  const line =
    move === null
      ? undefined
      : detailOf(move.permission, {
          isolation,
          agent,
          workspace: own.mode,
          approvals: move.approvals,
        });
  const draftAt = () => useAgentStore.getState().drafts[id];
  const other = useAgentCheck({
    record,
    verb: (name) =>
      sends
        ? `Start editing with ${name} and send`
        : `Start editing with ${name}`,
    unchanged: "nothing was sent",
    shown: move && { permission: move.permission, line },
    // Once the session has moved, it gets the model this agent last had here.
    modelFor: (one) => {
      const session = useAgentStore.getState().open[id];
      return (session && lastUsed(session, one)?.model) ?? "";
    },
    refusal: (capabilities, one) =>
      attachedHold(draftAt()?.attachments ?? [], capabilities, one),
    // What was typed since isn't what the press was about.
    mayGo: () => {
      const before = draftAt();
      return () => draftAt() === before;
    },
    onGo: (one, permission) =>
      onStart({ workspace: mainPlace(), agent: one, permission }),
  });
  // The bar goes with the plan, and a check that still runs means nothing then.
  const cancel = useRef(other.cancel);
  useEffect(
    () => () => {
      const asked = cancel.current();
      if (asked)
        say(
          id,
          `${AGENT_LABEL[asked]} didn't start editing. Choose it again if you still want it to.`,
        );
    },
    [id],
  );
  const go = (workspace: NewWorkspace) => {
    other.cancel();
    onStart({ workspace });
  };
  return (
    <div
      role="group"
      aria-label="The plan is ready"
      className="border bg-card px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {/* A row of its own: beside the buttons its two lines would be four. */}
        <div className="min-w-0 basis-full">
          <p className="text-[11px] text-pretty text-muted-foreground">
            <span className="mr-1.5 text-xs font-medium text-foreground">
              Happy with it?
            </span>{" "}
            {`${AGENT_LABEL[agent]} ${isSwitched ? "gets a summary of" : "keeps"} this conversation and starts editing.`}
          </p>
          {worktreeHold === null ? (
            <p
              onMouseEnter={clipTitleFromText}
              className="truncate text-[11px] text-muted-foreground"
            >
              {place}
            </p>
          ) : (
            <p className="text-[11px] text-pretty text-muted-foreground">
              {worktreeHold}
            </p>
          )}
          {move ? (
            <p className="mt-1 text-[11px] text-pretty">
              Permission: {PERMISSION_LABEL[move.permission]}. {line}
            </p>
          ) : null}
          {/* There from the start, so that a screen reader says what comes into it. */}
          <div
            role="status"
            className="mt-1 text-[11px] text-pretty empty:mt-0"
          >
            {loss}
          </div>
          {note ? (
            <div className="mt-1 text-[11px] text-pretty">{note}</div>
          ) : null}
          {move?.notes.map((text) => (
            <AgentNote
              key={text}
              agent={agent}
              text={text}
              className="mt-1 text-muted-foreground"
            />
          ))}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <DisabledReasonButton
                variant="ghost"
                size="sm"
                wrapperClassName="ml-auto @max-[30rem]/composer:order-last @max-[30rem]/composer:ml-0"
                disabled={otherReason !== null}
                reason={otherReason}
              />
            }
          >
            Use another agent
            <CaretDownIcon className="size-3" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-auto">
            {AGENTS.filter((one) => one !== agent).map((one) => (
              <DropdownMenuItem key={one} onClick={() => void other.pick(one)}>
                {AGENT_LABEL[one]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="flex">
          <DisabledReasonButton
            size="sm"
            disabled={worktreeReason !== null}
            reason={worktreeReason}
            onClick={(e) => {
              if (e.detail < 2) go(mainPlace());
            }}
          >
            <PencilSimpleIcon />
            {sends ? "Start editing and send" : "Start editing"}
          </DisabledReasonButton>
          {hasFolder ? null : (
            <DropdownMenu open={showsPlaces} onOpenChange={setShowsPlaces}>
              <DropdownMenuTrigger
                render={
                  <DisabledReasonButton
                    size="icon-sm"
                    className="w-6 border-l-primary-foreground/25"
                    aria-label="Where to edit"
                    disabled={reason !== null}
                    reason={reason}
                  />
                }
              >
                <CaretDownIcon className="size-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-auto max-w-72">
                <PlaceItem
                  name="In a new worktree"
                  hold={worktreeHold}
                  onPick={() => go(mainPlace())}
                />
                <PlaceItem
                  name="In my current checkout"
                  hold={placeHold({ mode: "checkout" })}
                  warning={move && checkoutWarning(agent, move.permission)}
                  onPick={() => go({ mode: "checkout" })}
                />
                {canContain ? (
                  <PlaceItem
                    name="In a container, as a new session"
                    hold={worktreeHold}
                    onPick={() => {
                      other.cancel();
                      void planIntoContainer(id, source ?? from ?? "HEAD");
                    }}
                  />
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>
      {/* In no row above: empty it takes no room, and it isn't hidden, so that a screen
          reader knows it before it speaks. */}
      <div className="not-has-[>:empty]:mt-2">{other.note}</div>
    </div>
  );
}
