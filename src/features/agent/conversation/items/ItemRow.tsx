import {
  ChatCircleDotsIcon,
  InfoIcon,
  TreeStructureIcon,
  WarningIcon,
} from "@phosphor-icons/react";
import { memo } from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { editInBox } from "@/features/agent/composer/pending";
import type { Access, Item, Prompt } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { isSamePrompt } from "@/features/agent/store/drafts";
import { rowOfReturned } from "@/features/agent/store/index";
import { openAsked } from "@/features/agent/store/side";
import { askedSaid, askedState } from "@/features/agent/words/asked";
import {
  isWarning,
  STEER_STATE_WORD,
  SUBAGENT_STATUS_WORD,
  TRIGGER_LABEL,
} from "@/features/agent/words/timeline";
import { clipTitleFromText } from "@/lib/clip-title";
import { useUiStore } from "@/lib/stores/ui";
import { boxBeside } from "../boxes";
import { useStepScope } from "../context";
import { PlanCard, ReportCard, TasksBox } from "./Artifacts";
import { Bubble } from "./Bubble";
import { ReasoningRow } from "./ReasoningRow";
import { RowAction, StepRow } from "./StepRow";
import { TextItem } from "./TextItem";
import { ToolRow } from "./ToolRow";

type ItemOf<T extends Item["type"]> = Extract<Item, { type: T }>;

/** What the session's agent asked another one through GitDesktop. */
function AskedRow({
  item: { name, status, summary },
  childId,
}: {
  item: ItemOf<"subagent">;
  childId: string;
}) {
  const { sessionId, onOpenSubagents } = useStepScope();
  const child = useAgentStore((s) => s.summaries[childId]);
  const { state, word } = askedState(status, child);
  const said = askedSaid(status, summary);
  const open = child
    ? () => {
        useUiStore.getState().noteUserInteraction();
        openAsked(sessionId, childId);
      }
    : onOpenSubagents;
  return (
    <StepRow
      icon={TreeStructureIcon}
      verb="Asked"
      end={
        open && (
          <RowAction
            label={`${child ? "Open" : "View"} ${name}`}
            onClick={open}
          >
            {child ? "Open" : "View"}
          </RowAction>
        )
      }
    >
      <span
        dir="auto"
        onMouseEnter={clipTitleFromText}
        className="min-w-0 truncate"
      >
        {name}
      </span>
      <span
        className={
          state === "needsYou"
            ? "shrink-0 font-medium text-warning"
            : "shrink-0 text-muted-foreground"
        }
      >
        {word[0].toUpperCase() + word.slice(1)}
      </span>
      {said && (
        // Gets what the name leaves.
        <span
          onMouseEnter={clipTitleFromText}
          className="min-w-0 flex-1 basis-0 truncate text-muted-foreground"
        >
          {said}
        </span>
      )}
    </StepRow>
  );
}

function SubagentRow({
  item,
  steps,
}: {
  item: ItemOf<"subagent">;
  steps: number;
}) {
  const { onOpenSubagents } = useStepScope();
  const { name, status, summary } = item;
  return (
    <StepRow
      icon={TreeStructureIcon}
      verb={name}
      end={
        <>
          {steps > 0 && <span>{`${steps} step${steps === 1 ? "" : "s"}`}</span>}
          {onOpenSubagents && (
            <RowAction
              label={`View the steps of ${name}`}
              onClick={onOpenSubagents}
            >
              View steps
            </RowAction>
          )}
        </>
      }
    >
      <span className="shrink-0">{SUBAGENT_STATUS_WORD[status]}</span>
      {summary && (
        <span
          onMouseEnter={clipTitleFromText}
          className="min-w-0 truncate text-muted-foreground"
        >
          {summary}
        </span>
      )}
    </StepRow>
  );
}

/** Brings a message that came back into the box, from its place in the conversation. Without
 *  `item` it is the turn's own message. */
export function PutInBox({
  turnId,
  item,
  prompt,
}: {
  turnId: string;
  item?: ItemOf<"steer">;
  prompt: Prompt;
}) {
  const { sessionId } = useStepScope();
  const isOver = useAgentStore((s) => {
    const session = s.open[sessionId];
    if (!session) return true;
    const { record, heldElsewhere, queue, turns } = session;
    const at = turns.findIndex(({ id }) => id === turnId);
    return (
      record.kept ||
      heldElsewhere ||
      queue.some((one) => `${turnId}/${one.id}` === item?.id) ||
      // The queue sent it since, or the user.
      turns
        .slice(at + 1)
        .some((one) => !one.hidden && isSamePrompt(one.prompt, prompt))
    );
  });
  return isOver ? null : (
    <RowAction
      onClick={({ currentTarget }) => {
        const row = rowOfReturned(sessionId, turnId, item);
        if (row) editInBox(sessionId, row);
        else landFocus(boxBeside(currentTarget));
      }}
    >
      Put it in the box
    </RowAction>
  );
}

/** What the user said while the agent worked. */
function SteerRow({ item, turnId }: { item: ItemOf<"steer">; turnId: string }) {
  const { state, prompt } = item;
  return (
    <Bubble
      label={TRIGGER_LABEL.user}
      detail={
        <>
          <span>{`· ${STEER_STATE_WORD[state]}`}</span>
          {(state === "returned" || state === "takenBack") && (
            <PutInBox turnId={turnId} item={item} prompt={prompt} />
          )}
        </>
      }
      prompt={prompt}
    />
  );
}

/** GitDesktop's own words, and text only: it can come back from a file. */
function NoteRow({ code, text }: { code: string; text: string }) {
  if (typeof text !== "string" || !text.trim()) return null;
  if (isWarning(code))
    return (
      <div className="flex max-w-180 items-start gap-2 border border-warning/50 px-2.5 py-1.5 leading-4.5">
        <WarningIcon
          aria-hidden
          weight="fill"
          className="mt-0.5 size-3.5 shrink-0 text-warning"
        />
        <span className="sr-only">Warning:</span>
        <span className="min-w-0 wrap-break-word">{text}</span>
      </div>
    );
  return (
    <div className="flex items-start gap-1.75 px-2 py-0.5 text-[11px] leading-4 text-muted-foreground">
      <InfoIcon aria-hidden className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0 wrap-break-word">{text}</span>
    </div>
  );
}

/** One item of a turn. Memoized: an event leaves every item it doesn't touch the same
 *  object. */
export const ItemRow = memo(function ItemRow({
  item,
  turnId,
  access,
  live,
  isNewest,
  steps,
}: {
  item: Item;
  turnId: string;
  access: Access;
  /** Its turn still runs. */
  live: boolean;
  isNewest: boolean;
  /** How many steps ran under a subagent. */
  steps: number;
}) {
  switch (item.type) {
    case "text":
      return <TextItem item={item} access={access} live={live} />;
    case "reasoning":
      return <ReasoningRow text={item.text} />;
    case "tool":
      return <ToolRow item={item} turnId={turnId} isNewest={isNewest} />;
    case "tasks":
      return <TasksBox item={item} />;
    case "plan":
      return <PlanCard item={item} access={access} live={live} />;
    case "report":
      return <ReportCard item={item} />;
    case "steer":
      return <SteerRow item={item} turnId={turnId} />;
    case "subagent":
      return item.sessionId === undefined ? (
        <SubagentRow item={item} steps={steps} />
      ) : (
        <AskedRow item={item} childId={item.sessionId} />
      );
    case "answered":
      return (
        <StepRow icon={ChatCircleDotsIcon} verb="Answered">
          <span onMouseEnter={clipTitleFromText} className="min-w-0 truncate">
            {item.summary}
          </span>
        </StepRow>
      );
    case "note":
      return <NoteRow code={item.code} text={item.text} />;
    default:
      // Written by a newer build.
      return null;
  }
});
