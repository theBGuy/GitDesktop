import { type RefObject, useEffect } from "react";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SideDot } from "@/features/agent/panel/SideDot";
import type { PanelTab } from "@/features/agent/panel/SidePanel";
import type { SideNews } from "@/features/agent/store/side";

export type Pane = "conversation" | PanelTab;

const LABEL: Record<Pane, string> = {
  conversation: "Conversation",
  changes: "Changes",
  terminal: "Terminal",
  subagents: "Subagents",
  side: "Side chat",
};

/** The strip's own padding, kept beside a tab that is scrolled to. */
const EDGE_PX = 10;

const COUNT_WORDS: Partial<Record<Pane, (count: number) => string>> = {
  conversation: (count) =>
    count === 1 ? "1 needs your answer" : `${count} need your answer`,
  changes: (count) => `${count} file${count === 1 ? "" : "s"}`,
};

/** The panes of a narrow window, one at a time. */
export function PaneStrip({
  pane,
  counts,
  hasAnswer,
  hasSubagents,
  hasSide,
  sideNews,
  askedWaits,
  stripRef,
  onPick,
}: {
  pane: Pane;
  /** Shown beside a name; 0 and an absent one show nothing. */
  counts: Partial<Record<Pane, number>>;
  /** The conversation has something new to read. */
  hasAnswer: boolean;
  hasSubagents: boolean;
  /** There is a side chat, or a question for one. */
  hasSide: boolean;
  /** What the side chats have to say. */
  sideNews: SideNews | null;
  /** An agent that the session's own one asked waits for the user. */
  askedWaits: boolean;
  stripRef: RefObject<HTMLDivElement | null>;
  onPick: (pane: Pane) => void;
}) {
  const panes: Pane[] = ["conversation", "changes", "terminal"];
  if (hasSubagents || pane === "subagents") panes.push("subagents");
  if (hasSide || pane === "side") panes.push("side");
  const newsOf = (one: Pane) => {
    if (one === "side") return sideNews;
    if (one === "conversation") return hasAnswer ? "unread" : null;
    return one === "subagents" && askedWaits ? "askedNeedsYou" : null;
  };
  const withNews = panes.filter((one) => newsOf(one) !== null).join();
  useEffect(() => {
    const strip = stripRef.current;
    const tab = strip?.querySelector<HTMLElement>("[data-news-tab]");
    if (!withNews || !strip || !tab) return;
    // Whoever walks the tabs would lose the one they are on.
    const focused = document.activeElement;
    if (strip.contains(focused) && focused !== tab) return;
    const [view, box] = [strip, tab].map((one) => one.getBoundingClientRect());
    const past = Math.max(box.right - view.right + EDGE_PX, 0);
    const before = Math.min(box.left - view.left - EDGE_PX, 0);
    if (past === 0 && before === 0) return;
    strip.scrollBy({
      left: past || before,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
    });
  }, [withNews, stripRef]);
  return (
    <div
      ref={stripRef}
      className="shrink-0 overflow-x-auto border-b px-2.5 py-1.5"
    >
      <Tabs value={pane} onValueChange={(next: Pane) => onPick(next)}>
        <TabsList aria-label="Show">
          {panes.map((one) => {
            const count = counts[one] ?? 0;
            return (
              <TabsTrigger
                key={one}
                value={one}
                data-news-tab={newsOf(one) ? "" : undefined}
                className="flex-none"
              >
                {LABEL[one]} <SideDot news={newsOf(one)} />
                {count > 0 && (
                  <>
                    <span
                      aria-hidden
                      className={
                        one === "conversation"
                          ? "min-w-3.5 bg-warning px-0.5 text-center text-[10px] leading-3.5 font-bold text-background tabular-nums"
                          : "tabular-nums"
                      }
                    >
                      {count}
                    </span>{" "}
                    <span className="sr-only">{COUNT_WORDS[one]?.(count)}</span>
                  </>
                )}
              </TabsTrigger>
            );
          })}
        </TabsList>
      </Tabs>
    </div>
  );
}
