import { memo, useLayoutEffect, useRef } from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { RelativeTime } from "@/components/relative-time";
import { Button } from "@/components/ui/button";
import type { Trigger, Turn } from "@/features/agent/contract";
import { hasContent } from "@/features/agent/store/drafts";
import { asTyped } from "@/features/agent/store/index";
import { AGENT_LABEL, RESEARCH_STYLE_LABEL } from "@/features/agent/words/copy";
import { TRIGGER_LABEL } from "@/features/agent/words/timeline";
import { focusIsLost } from "@/lib/focus-lost";
import { validEpochMs } from "@/lib/time";
import { shownItems } from "./closing-line";
import { countSteps, membersOf, type Row, rowsOf } from "./group";
import { Bubble } from "./items/Bubble";
import { EditsGroup, QuietGroup } from "./items/GroupRow";
import { ItemRow, PutInBox } from "./items/ItemRow";
import { TurnFooter } from "./TurnFooter";
import { useRowWindow } from "./use-row-window";

/** Enough of a message to know its turn by. */
const NAME_CHARS = 80;
const EMPTY_PROMPT = { text: "", attachments: [], comments: [], context: [] };

/** A prompt GitDesktop or the CLI wrote is not the user's. */
const SHOWS_PROMPT: Record<Trigger, boolean> = {
  user: true,
  queue: true,
  continue: true,
  goal: false,
  schedule: true,
  agent: false,
  asked: true,
  unknown: true,
};

function PromptOf({ turn, namesAgent }: { turn: Turn; namesAgent: boolean }) {
  const { trigger, prompt, startedAt, access, researchStyle, agent } = turn;
  // "You Claude" would read as one name.
  const dot = namesAgent ? "· " : null;
  return (
    <Bubble
      label={TRIGGER_LABEL[trigger]}
      prompt={SHOWS_PROMPT[trigger] ? prompt : EMPTY_PROMPT}
      detail={
        <>
          {namesAgent && (
            <span>
              {dot}
              {AGENT_LABEL[agent]}
            </span>
          )}
          {access === "research" && researchStyle && (
            <span>
              {dot}
              {RESEARCH_STYLE_LABEL[researchStyle]}
            </span>
          )}
          <span>
            {dot}
            {startedAt !== undefined && validEpochMs(startedAt) ? (
              <RelativeTime date={new Date(startedAt).toISOString()} />
            ) : (
              "Imported"
            )}
          </span>
          {turn.takenBack && hasContent(asTyped(prompt)) && (
            <PutInBox turnId={turn.id} prompt={prompt} />
          )}
        </>
      }
    />
  );
}

const stepsIn = (rows: Row[]) =>
  rows.reduce((sum, row) => sum + membersOf(row).length, 0);

/** Keeps focus on a step when its row folds into a group, or turns from one row into
 *  another: it goes to the row that shows the step now. */
function useRowFocus(rows: Row[]) {
  const listRef = useRef<HTMLDivElement>(null);
  const focused = useRef<string | null>(null);

  useLayoutEffect(() => {
    const key = focused.current;
    if (key === null || !focusIsLost()) return;
    focused.current = null;
    const row = rows.find((one) => membersOf(one).includes(key));
    if (!row) return;
    landFocus(
      listRef.current?.querySelector(
        `[data-timeline-row="${CSS.escape(row.key)}"] button`,
      ),
    );
  }, [rows]);

  return {
    listRef,
    onFocus: (e: React.FocusEvent<HTMLElement>) => {
      const row = (e.target as Element).closest<HTMLElement>(
        "[data-timeline-row]",
      );
      focused.current = row?.dataset.lastStep ?? null;
    },
    // A row that leaves the page takes its focus along without this event, or with no
    // place it went to. One that went to another row is that row's now.
    onBlur: (e: React.FocusEvent<HTMLElement>) => {
      const { target } = e;
      queueMicrotask(() => {
        const isInside = listRef.current?.contains(document.activeElement);
        if (target.isConnected && !isInside) focused.current = null;
      });
    },
  };
}

/** One turn: what was asked, what the agent did, what it came to. Memoized: a delta
 *  reaches the last turn only. */
export const TurnBlock = memo(function TurnBlock({
  turn,
  isNewest,
  slides,
  wantsAll,
  showReasoning,
  namesAgent,
}: {
  turn: Turn;
  isNewest: boolean;
  /** Its oldest rows may leave as new ones come. */
  slides: boolean;
  /** Every row is drawn, for find. */
  wantsAll: boolean;
  showReasoning: boolean;
  /** More than one agent worked in this conversation. */
  namesAgent: boolean;
}) {
  const { id, access, outcome } = turn;
  const items = shownItems(turn);
  const rows = rowsOf(items, showReasoning);
  const { listRef, ...focus } = useRowFocus(rows);
  const { shown, showEarlier } = useRowWindow(rows, listRef, {
    slides,
    wantsAll,
  });
  return (
    <div
      role="group"
      aria-label={
        (SHOWS_PROMPT[turn.trigger] && turn.prompt.text.slice(0, NAME_CHARS)) ||
        TRIGGER_LABEL[turn.trigger]
      }
      data-turn={id}
      tabIndex={-1}
      className="flex flex-col gap-3 outline-none"
    >
      <PromptOf turn={turn} namesAgent={namesAgent} />
      {shown.length < rows.length && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
          <Button size="sm" variant="outline" onClick={showEarlier}>
            Show earlier steps
          </Button>
          <span>
            {`Showing the newest ${stepsIn(shown)} of ${stepsIn(rows)} steps.`}
          </span>
        </div>
      )}
      {rows.length > 0 && (
        <div ref={listRef} {...focus} className="flex flex-col gap-3">
          {shown.map((row) => (
            <div
              key={row.key}
              className="outline-none"
              data-timeline-row={row.key}
              data-last-step={membersOf(row).at(-1)}
            >
              {row.kind === "item" && (
                <ItemRow
                  item={row.item}
                  turnId={id}
                  access={access}
                  live={outcome === undefined}
                  isNewest={isNewest}
                  steps={
                    row.item.type === "subagent"
                      ? countSteps(items, row.item.id)
                      : 0
                  }
                />
              )}
              {row.kind === "quiet" && (
                <QuietGroup items={row.items} turnId={id} />
              )}
              {row.kind === "edits" && (
                <EditsGroup items={row.items} turnId={id} />
              )}
            </div>
          ))}
        </div>
      )}
      {outcome !== undefined && <TurnFooter turn={turn} />}
    </div>
  );
});
