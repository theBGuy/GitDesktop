import {
  CaretRightIcon,
  ChatCircleDotsIcon,
  CheckCircleIcon,
  CircleDashedIcon,
  CircleNotchIcon,
  type Icon,
  StopCircleIcon,
  TreeStructureIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react";
import {
  Fragment,
  type ReactNode,
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { landFocus } from "@/components/confirm-swap-focus";
import type { Item, SubagentStatus, Turn } from "@/features/agent/contract";
import { isAtRest, useAgentStore } from "@/features/agent/store";
import {
  askedOf,
  openAsked,
  useSideChats,
  waitingAsked,
} from "@/features/agent/store/side";
import { askedSaid, askedState } from "@/features/agent/words/asked";
import { agentShown, sessionLabel } from "@/features/agent/words/copy";
import {
  SUBAGENT_STATUS_WORD,
  TRIGGER_LABEL,
} from "@/features/agent/words/timeline";
import { DiffPlaceholder } from "@/features/diff/DiffPlaceholder";
import { formatUsd } from "@/lib/ai/cost";
import { clipTitleFromText } from "@/lib/clip-title";
import { focusIsLost } from "@/lib/focus-lost";
import { useRovingRows } from "@/lib/list-keyboard-nav";
import { cn } from "@/lib/utils";
import { AskedChat } from "./AskedChat";
import type { StepItem } from "./SidePanel";

type Subagent = Extract<Item, { type: "subagent" }>;

const STATUS_ICON: Record<
  SubagentStatus | "needsYou",
  { icon: Icon; tone: string }
> = {
  needsYou: { icon: ChatCircleDotsIcon, tone: "text-warning" },
  running: {
    icon: CircleNotchIcon,
    tone: "animate-spin text-primary motion-reduce:animate-none",
  },
  done: { icon: CheckCircleIcon, tone: "text-success" },
  failed: { icon: WarningCircleIcon, tone: "text-destructive" },
  stopped: { icon: StopCircleIcon, tone: "text-muted-foreground" },
  unknown: { icon: CircleDashedIcon, tone: "text-muted-foreground" },
};

const NO_TURNS: Turn[] = [];

export const useRunningSubagents = (sessionId: string): number =>
  useAgentStore((s) =>
    (s.open[sessionId]?.turns ?? NO_TURNS).reduce(
      (count, turn) =>
        turn.hidden
          ? count
          : count +
            turn.items.filter(
              (item) => item.type === "subagent" && item.status === "running",
            ).length,
      0,
    ),
  );

interface Group {
  /** Of the turn; null for those whose turn isn't shown any more. */
  number: number | null;
  agents: Subagent[];
}

interface Step {
  item: StepItem;
  turnId: string;
}

/** The subagents and their steps in two flat lists, compared by item: the reducer keeps a
 *  finished item, so streaming text redraws nothing here. */
function useSubagents(sessionId: string) {
  const agents = useAgentStore(
    useShallow((s) => {
      const shown = s.open[sessionId]?.turns.filter((turn) => !turn.hidden);
      return shown?.flatMap((turn, at) => {
        const mine = turn.items.filter((item) => item.type === "subagent");
        return mine.length === 0 ? [] : [at + 1, ...mine];
      });
    }),
  );
  const steps = useAgentStore(
    useShallow((s) => {
      const shown = s.open[sessionId]?.turns.filter((turn) => !turn.hidden);
      return shown?.flatMap((turn) => {
        const mine = turn.items.filter(
          (item) =>
            item.type === "tool" &&
            item.parentId !== undefined &&
            !item.shownElsewhere,
        );
        return mine.length === 0 ? [] : [turn.id, ...mine];
      });
    }),
  );
  const groups: Group[] = [];
  for (const one of agents ?? [])
    if (typeof one === "number") groups.push({ number: one, agents: [] });
    else if (one.type === "subagent") groups.at(-1)?.agents.push(one);
  // A step can come in a later turn than its subagent.
  const byParent = new Map<string, Step[]>();
  let turnId = "";
  for (const one of steps ?? []) {
    if (typeof one === "string") turnId = one;
    else if (one.type === "tool" && one.parentId !== undefined) {
      const mine = byParent.get(one.parentId) ?? [];
      byParent.set(one.parentId, mine);
      mine.push({ item: one, turnId });
    }
  }
  groups.reverse();
  const listed = new Set(
    groups.flatMap((group) => group.agents.map((one) => one.sessionId)),
  );
  // It still holds the session's end, or waits for the user, and nothing else leads there.
  const left = useAgentStore(
    useShallow((s) =>
      askedOf(s.summaries, sessionId).filter(
        (one) => !isAtRest(one) || waitingAsked([one]) !== undefined,
      ),
    ),
  ).filter((one) => !listed.has(one.id));
  if (left.length > 0)
    groups.push({
      number: null,
      agents: left.map((one) => ({
        type: "subagent",
        id: `left/${one.id}`,
        name: `${agentShown(one)}: ${sessionLabel(one)}`,
        status: one.phase === "idle" ? "done" : "running",
        sessionId: one.id,
      })),
    });
  return { loaded: agents !== undefined, groups, byParent };
}

interface PaneProps {
  sessionId: string;
  renderStep: (step: StepItem, turnId: string) => ReactNode;
}

/** The agents that worked for the session's own one: those its CLI started, whose steps
 *  unfold in place, and those it asked through GitDesktop, with a conversation each. */
export function SubagentsPane({ sessionId, renderStep }: PaneProps) {
  const picked = useSideChats((s) => s.pickedAsked[sessionId]);
  const isThere = useAgentStore(
    (s) => picked !== undefined && picked in s.summaries,
  );
  const shown = isThere && picked !== undefined ? picked : null;
  const paneRef = useRef<HTMLDivElement>(null);
  const was = useRef(shown);
  useLayoutEffect(() => {
    const left = was.current;
    was.current = shown;
    if (left === null || shown !== null || !focusIsLost()) return;
    const pane = paneRef.current;
    landFocus(
      pane?.querySelector(`[data-asked="${CSS.escape(left)}"]`) ??
        pane?.querySelector('[data-row][tabindex="0"]'),
    );
  }, [shown]);
  return (
    <div ref={paneRef} className="contents">
      {shown === null ? (
        <SubagentList sessionId={sessionId} renderStep={renderStep} />
      ) : (
        <AskedChat key={shown} id={shown} parentId={sessionId} />
      )}
    </div>
  );
}

/** Hands the focus to the row that takes the place of one that went with it. */
function useRowSuccessor(ids: string[], land: (id: string) => void) {
  const order = useRef(ids);
  const owes = useRef<string | null>(null);
  const key = ids.join();
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when a row came or went
  useLayoutEffect(() => {
    const [gone, before] = [owes.current, order.current];
    owes.current = null;
    order.current = ids;
    if (gone === null || ids.length === 0 || ids.includes(gone)) return;
    const next = ids[Math.min(before.indexOf(gone), ids.length - 1)];
    if (next !== undefined && focusIsLost()) land(next);
  }, [key]);
  // Its cleanup runs before the row leaves the page, so the focus can still be told.
  return useCallback(
    (node: HTMLButtonElement) => () => {
      if (node === document.activeElement)
        owes.current = node.dataset.row ?? null;
    },
    [],
  );
}

function SubagentList({ sessionId, renderStep }: PaneProps) {
  const { loaded, groups, byParent } = useSubagents(sessionId);
  const failedOpen = useAgentStore((s) => sessionId in s.openErrors);
  const none = useAgentStore((s) => {
    const can = s.open[sessionId]?.capabilities;
    if (!can || can.subagents)
      return "No subagents yet. When the agent hands work to another agent, you can follow it here.";
    return (
      can.notes.find(({ feature }) => feature === "subagents")?.text ??
      "This agent doesn't report its subagents."
    );
  });
  const rows = groups.flatMap(({ agents }) => agents);
  const { onRowKeyDown, rowProps } = useRovingRows({
    items: rows,
    rowKey: ({ id }) => id,
  });
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const listRef = useRef<HTMLDivElement>(null);
  const rowRef = useRowSuccessor(
    rows.map(({ id }) => id),
    (id) =>
      landFocus(
        listRef.current?.querySelector(`[data-row="${CSS.escape(id)}"]`),
      ),
  );
  if (rows.length === 0) {
    const waiting = failedOpen
      ? "This session couldn't be opened."
      : "Opening the session…";
    return (
      <div className="min-h-0 flex-1 px-6 text-center">
        <DiffPlaceholder
          icon={TreeStructureIcon}
          message={loaded ? none : waiting}
        />
      </div>
    );
  }
  return (
    <div
      ref={listRef}
      role="group"
      aria-label="Subagents"
      className="relative min-h-0 flex-1 overflow-y-auto"
      onKeyDown={onRowKeyDown}
    >
      {groups.map(({ number, agents }) => (
        <Fragment key={number}>
          {groups.length > 1 ? (
            <h3 className="px-3 pt-3 pb-1 text-[11px] font-medium text-muted-foreground">
              {number === null
                ? "From a turn that isn't shown"
                : `Turn ${number}`}
            </h3>
          ) : null}
          {agents.map((agent) => {
            const open =
              toggled[agent.id] ??
              (agent.status === "running" && agent.sessionId === undefined);
            return (
              <SubagentRow
                key={agent.id}
                agent={agent}
                steps={byParent.get(agent.id) ?? []}
                open={open}
                onToggle={() =>
                  setToggled((now) => ({ ...now, [agent.id]: !open }))
                }
                onOpen={(id) => openAsked(sessionId, id)}
                rowRef={rowRef}
                rowProps={rowProps(agent)}
                renderStep={renderStep}
              />
            );
          })}
        </Fragment>
      ))}
    </div>
  );
}

/** Why a row whose agent was asked has no conversation to open. One that failed or was
 *  stopped may never have had one. */
const NOT_THERE: Record<SubagentStatus, string> = {
  running: "Its conversation hasn't started yet.",
  done: "Its conversation was discarded.",
  failed: "There is no conversation to open.",
  stopped: "There is no conversation to open.",
  unknown: "There is no conversation to open.",
};

function SubagentRow({
  agent: { name, status, summary, sessionId },
  steps,
  open: isUnfolded,
  onToggle,
  onOpen,
  rowRef,
  rowProps,
  renderStep,
}: {
  agent: Subagent;
  steps: Step[];
  open: boolean;
  onToggle: () => void;
  /** Opens the conversation of one that was asked. */
  onOpen: (sessionId: string) => void;
  rowRef: (node: HTMLButtonElement) => () => void;
  rowProps: ReturnType<ReturnType<typeof useRovingRows<Subagent>>["rowProps"]>;
  renderStep: (step: StepItem, turnId: string) => ReactNode;
}) {
  const body = useId();
  const child = useAgentStore((s) => s.summaries[sessionId ?? ""]);
  // Only one asked through GitDesktop has a session.
  const isAsked = sessionId !== undefined;
  const open = isUnfolded && !child;
  const { state, word } = askedState(status, child);
  const { icon: StatusIcon, tone } = STATUS_ICON[state];
  const said = isAsked ? askedSaid(status, summary) : summary;
  return (
    <div className="border-b">
      <button
        type="button"
        ref={rowRef}
        {...rowProps}
        data-asked={sessionId}
        aria-expanded={child ? undefined : open}
        aria-controls={open ? body : undefined}
        onClick={child ? () => onOpen(child.id) : onToggle}
        className="flex w-full items-start gap-2 px-3 py-2 text-left text-xs outline-none hover:bg-muted/60 focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <CaretRightIcon
          aria-hidden
          className={cn(
            "mt-0.5 size-3 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
        <StatusIcon
          aria-hidden
          weight={state === "needsYou" ? "fill" : "regular"}
          className={cn("mt-px size-3.5 shrink-0", tone)}
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-baseline gap-2">
            <span
              dir="auto"
              onMouseEnter={clipTitleFromText}
              className="min-w-0 flex-1 truncate font-medium"
            >
              {name}
            </span>
            {isAsked ? null : (
              <span className="shrink-0 text-[11px] text-muted-foreground">
                {SUBAGENT_STATUS_WORD[status]}
                {steps.length === 0
                  ? null
                  : `, ${steps.length === 1 ? "1 step" : `${steps.length} steps`}`}
              </span>
            )}
          </span>
          {isAsked ? (
            <span className="text-[11px] text-muted-foreground">
              {`${TRIGGER_LABEL.asked}, `}
              <span
                className={
                  state === "needsYou" ? "font-medium text-warning" : undefined
                }
              >
                {word}
              </span>
              {child?.costUsd ? `, ${formatUsd(child.costUsd)}` : null}
            </span>
          ) : null}
          {said && !open ? (
            <span
              dir="auto"
              className="truncate text-[11px] text-muted-foreground"
            >
              {said}
            </span>
          ) : null}
        </span>
      </button>
      {open ? (
        <div id={body} className="space-y-2 pr-3 pb-3 pl-8 text-xs">
          {said ? (
            <p
              dir="auto"
              className="leading-relaxed whitespace-pre-wrap wrap-anywhere"
            >
              {said}
            </p>
          ) : null}
          {steps.length === 0 ? (
            <p className="text-[11px] text-muted-foreground">
              {isAsked ? NOT_THERE[status] : "It didn't report its steps."}
            </p>
          ) : (
            steps.map(({ item, turnId }) => (
              <Fragment key={item.id}>{renderStep(item, turnId)}</Fragment>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}
