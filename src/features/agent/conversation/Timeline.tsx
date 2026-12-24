import { ArrowDownIcon } from "@phosphor-icons/react";
import { AnimatePresence, m } from "motion/react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { Item, Turn } from "@/features/agent/contract";
import { DOCKED_CONTENT_MIN_PX } from "@/features/agent/pickers/AgentPickers";
import { useAgentStore } from "@/features/agent/store";
import { askedBy, isSideChat } from "@/features/agent/store/side";
import { useFindScope } from "@/features/find/use-find-scope";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { quickTransition } from "@/lib/motion";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";
import { AskAside } from "./AskAside";
import { halfOf } from "./boxes";
import type { DiffTarget } from "./context";
import { StepScopeContext } from "./context";
import { namesOf, useWorkFolder } from "./folder";
import { forkHold, rewindHold } from "./rewind";
import { TurnBlock } from "./TurnBlock";
import { useFollow } from "./use-follow";
import { useTurnWindow } from "./use-turn-window";

/** How long the newest item is; cheaper than its text. */
const sizeOf = (item: Item | undefined): number => {
  switch (item?.type) {
    case "text":
    case "reasoning":
      return item.text.length;
    case "tool":
      return item.output?.text.length ?? 0;
    case "tasks":
      return item.entries.length;
    default:
      return 0;
  }
};

/** Its row, which may not take the conversation's last lines. */
const FIND_BAR_PX = 40;

function signatureOf(turns: Turn[]): string {
  const last = turns.at(-1);
  return [
    turns.length,
    last?.items.length,
    sizeOf(last?.items.at(-1)),
    last?.outcome,
    last?.checkpoint?.type,
  ].join(":");
}

/** Everything a session said and did, oldest first. */
export function Timeline({
  sessionId,
  asideOf,
  onViewDiff,
  onOpenSubagents,
}: {
  sessionId: string;
  /** The session beside it, for a side chat: that one has the shortcuts, and the panel's
   *  other tabs are about it. */
  asideOf?: string;
  onViewDiff?: (target: DiffTarget) => void;
  onOpenSubagents?: () => void;
}) {
  const allTurns = useAgentStore((s) => s.open[sessionId]?.turns);
  const record = useAgentStore((s) => s.open[sessionId]?.record);
  const folder = useWorkFolder(sessionId);
  const capabilities = useAgentStore((s) => s.open[sessionId]?.capabilities);
  const phase = useAgentStore((s) => s.open[sessionId]?.phase);
  /** The cards below, which take their room from the column. */
  const cards = useAgentStore((s) =>
    s.open[sessionId]?.requests.map(({ id }) => id).join(),
  );
  const goBack = useAgentStore((s) => rewindHold(s, sessionId));
  const copy = useAgentStore((s) => forkHold(s, sessionId));
  const isSide = useAgentStore((s) => {
    const summary = s.summaries[sessionId];
    return asideOf !== undefined || (!!summary && isSideChat(summary));
  });
  const isAsked = useAgentStore((s) => {
    const summary = s.summaries[sessionId];
    return summary !== undefined && askedBy(summary) !== null;
  });
  const name = isAsked
    ? "Another agent's conversation"
    : isSide
      ? "Side chat"
      : "Conversation";
  const visitKey = useRepoVisitKey(record?.repoPath ?? "");
  const paneRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const find = useFindScope({
    scopeKey: `${visitKey}:${sessionId}`,
    available: true,
    rowPad: "px-4",
    besideAnother: asideOf !== undefined,
    half: () => halfOf(paneRef.current),
  });
  const turns = (allTurns ?? []).filter((turn) => !turn.hidden);
  const { shown, showEarlier } = useTurnWindow(turns, scrollRef, find.open);
  const { atBottom, column, jumpToLatest } = useFollow({
    scrollRef,
    contentRef,
    signature: `${signatureOf(turns)}:${phase}:${cards}`,
    turns,
    findOpen: find.open,
  });
  useHotkeyAction("agent-jump-latest", jumpToLatest, !atBottom && !asideOf);
  const newest = turns.at(-1)?.id;
  const namesAgent = turns.some(({ agent }) => agent !== turns[0].agent);
  const reads = !atBottom || find.open;
  // A new turn closes the outputs of the one before it, not while they are being read.
  const [openFrom, setOpenFrom] = useState(newest);
  if (!reads && openFrom !== newest) setOpenFrom(newest);
  const openAt = shown.findIndex(({ id }) => id === openFrom);
  if (!record || !capabilities) return null;
  return (
    <StepScopeContext
      value={{
        sessionId,
        folder,
        folders: namesOf(folder, record),
        canStopItem: capabilities.stopItem,
        stopItemNote: capabilities.notes.find(
          ({ feature }) => feature === "stopItem",
        )?.text,
        rewindHold: goBack,
        forkHold: copy,
        isCommitting: phase === "committing",
        asideOf,
        onViewDiff,
        onOpenSubagents,
      }}
    >
      <div
        ref={(node) => {
          paneRef.current = node;
          find.paneRef(node);
        }}
        data-agent-timeline=""
        tabIndex={-1}
        onKeyDown={find.onPaneKeyDown}
        className="relative flex flex-1 flex-col outline-none"
        style={{
          minHeight: DOCKED_CONTENT_MIN_PX + (find.open ? FIND_BAR_PX : 0),
        }}
      >
        {find.bar}
        <div className="relative min-h-0 flex-1">
          <div
            ref={scrollRef}
            data-agent-column=""
            // An answer can be all text: without a stop of its own, no key would scroll it.
            role="region"
            aria-label={name}
            tabIndex={0}
            {...column}
            // Nothing the agent writes may be drawn over the cards below.
            className="peer relative h-full overflow-x-hidden overflow-y-auto outline-none contain-paint"
          >
            <div
              ref={(node) => {
                contentRef.current = node;
                find.rootRef(node);
              }}
              className="mx-auto flex w-full max-w-223 flex-col gap-6 px-4 py-3.5 text-xs"
            >
              {shown.length < turns.length && (
                <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                  <Button size="sm" variant="outline" onClick={showEarlier}>
                    Show earlier messages
                  </Button>
                  <span>
                    {`Showing the newest ${shown.length} of ${turns.length} turns.`}
                  </span>
                </div>
              )}
              {shown.map((turn, index) => (
                <TurnBlock
                  key={turn.id}
                  turn={turn}
                  isNewest={
                    turn.id === newest || (openAt >= 0 && index >= openAt)
                  }
                  slides={turn.id === newest && !reads}
                  wantsAll={find.open}
                  showReasoning={capabilities.reasoning}
                  namesAgent={namesAgent}
                />
              ))}
            </div>
          </div>
          {/* Its ring, over what is in it: a background would cover one of its own. */}
          <div
            aria-hidden
            className="pointer-events-none absolute inset-0 hidden ring-1 ring-ring ring-inset peer-focus-visible:block"
          />
          <AnimatePresence>
            {!atBottom && (
              // Centered by motion's own x, which a class would fight with.
              <m.button
                key="latest"
                type="button"
                onClick={(e) => {
                  // It leaves with this press.
                  if (e.currentTarget.contains(document.activeElement))
                    scrollRef.current?.focus({ preventScroll: true });
                  jumpToLatest();
                }}
                style={{ x: "-50%" }}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 6 }}
                transition={quickTransition}
                className="absolute bottom-3 left-1/2 flex items-center gap-1.5 border bg-background px-2.5 py-1 text-[11px] font-medium shadow-sm transition-colors outline-none hover:bg-muted focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
              >
                <ArrowDownIcon aria-hidden className="size-3.5" />
                Latest
              </m.button>
            )}
          </AnimatePresence>
        </div>
        {isSide ? null : (
          <AskAside
            sessionId={sessionId}
            contentRef={contentRef}
            scrollRef={scrollRef}
          />
        )}
      </div>
    </StepScopeContext>
  );
}
