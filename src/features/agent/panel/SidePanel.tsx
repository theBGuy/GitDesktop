import {
  ArrowsInSimpleIcon,
  ArrowsOutSimpleIcon,
  ChatCircleIcon,
  GitDiffIcon,
  type Icon,
  TerminalWindowIcon,
  TreeStructureIcon,
  XIcon,
} from "@phosphor-icons/react";
import { type ReactNode, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { Item, LineComment } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { isSideChat } from "@/features/agent/store/side";
import { useAskedName } from "@/features/agent/store/use-asked";
import { SHORT_PANE_HOST_CLASS } from "@/lib/detail-column";
import { FOCUS_RESCUE_ATTR } from "@/lib/focus-rescue";
import { cn } from "@/lib/utils";
import { ChangesPane } from "./ChangesPane";
import { SideChatPane } from "./SideChatPane";
import { SideDot, useSideTab } from "./SideDot";
import { SubagentsPane, useRunningSubagents } from "./SubagentsPane";
import { firstAutomatic, nextAutomatic } from "./scopes";
import { openTerminal, TerminalPane } from "./TerminalPane";
import { useTurnMarks } from "./use-changes";

export { openTerminal } from "./TerminalPane";

export type PanelTab = "changes" | "terminal" | "subagents" | "side";

export interface PanelTarget {
  path?: string;
  turnId?: string;
  comment?: LineComment;
}

export type StepItem = Extract<Item, { type: "tool" }>;

export interface SidePanelProps {
  sessionId: string;
  tab: PanelTab;
  onTabChange(tab: PanelTab): void;
  /** Acted on once per object: pass a new object per press. */
  target?: PanelTarget;
  maximized: boolean;
  onToggleMaximized(): void;
  onClose(): void;
  /** The narrow layout draws the tabs in its own strip; the panel then has no top row. */
  hideTabs?: boolean;
  renderStep(step: StepItem, turnId: string): ReactNode;
}

const TABS: Record<PanelTab, { label: string; icon: Icon }> = {
  changes: { label: "Changes", icon: GitDiffIcon },
  terminal: { label: "Terminal", icon: TerminalWindowIcon },
  subagents: { label: "Subagents", icon: TreeStructureIcon },
  side: { label: "Side chat", icon: ChatCircleIcon },
};
const TAB_ORDER = ["changes", "terminal", "subagents", "side"] as const;
/** Forced colors drop the background that marks the selected tab. */
const FORCED_MARK =
  "forced-colors:data-active:outline-2 forced-colors:data-active:-outline-offset-2";

/** The session's changes, its terminal, its subagents and its side chats. It can go away at any time:
 *  what must last is in this folder's store and in the terminal registry. */
export function SidePanel({
  sessionId,
  tab,
  onTabChange,
  target,
  maximized,
  onToggleMaximized,
  onClose,
  hideTabs = false,
  renderStep,
}: SidePanelProps) {
  const running = useRunningSubagents(sessionId);
  const { news } = useSideTab(sessionId);
  const asked = useAskedName(sessionId);
  const isSide = useAgentStore((s) => {
    const summary = s.summaries[sessionId];
    return !!summary && isSideChat(summary);
  });
  /** With two marks on the tabs, not every name fits beside them at the panel's own width. */
  const isCrowded = [news, running > 0, asked].filter(Boolean).length > 1;
  const ids = useId();
  const bodyId = `${ids}-body`;
  return (
    <section
      aria-label={hideTabs ? TABS[tab].label : "Session panel"}
      className="@container/panel flex h-full min-h-0 min-w-0 flex-col bg-background"
    >
      {hideTabs ? null : (
        <div className="flex h-10 shrink-0 items-center gap-1 border-b px-2">
          <Tabs
            value={tab}
            onValueChange={(next: PanelTab) => {
              if (next === "terminal") openTerminal(sessionId);
              onTabChange(next);
            }}
          >
            <TabsList>
              {TAB_ORDER.map((one) => {
                // A side chat whose session is gone starts none of its own.
                if (one === "side" && isSide) return null;
                const { label, icon: TabIcon } = TABS[one];
                return (
                  <TabsTrigger
                    key={one}
                    value={one}
                    id={`${ids}-${one}`}
                    aria-controls={one === tab ? bodyId : undefined}
                    title={label}
                    className={FORCED_MARK}
                  >
                    <TabIcon aria-hidden className="size-3.5" />
                    <span
                      className={
                        isCrowded && one !== tab
                          ? "@max-[32rem]/panel:sr-only"
                          : "@max-[27rem]/panel:sr-only"
                      }
                    >
                      {label}
                    </span>
                    {one === "side" ? <SideDot news={news} /> : null}
                    {one === "subagents" && running > 0 ? (
                      <>
                        <span aria-hidden className="tabular-nums">
                          {running}
                        </span>
                        <span className="sr-only">{running} running</span>
                      </>
                    ) : null}
                    {one === "subagents" && asked ? (
                      <SideDot news="askedNeedsYou" />
                    ) : null}
                  </TabsTrigger>
                );
              })}
            </TabsList>
          </Tabs>
          <span className="flex-1" />
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={maximized ? "Restore panel size" : "Maximize panel"}
            title={maximized ? "Restore panel size" : "Maximize panel"}
            onClick={onToggleMaximized}
          >
            {maximized ? <ArrowsInSimpleIcon /> : <ArrowsOutSimpleIcon />}
          </Button>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label="Close panel"
            title="Close panel"
            onClick={onClose}
          >
            <XIcon />
          </Button>
        </div>
      )}
      <PanelBody
        key={sessionId}
        sessionId={sessionId}
        tab={tab}
        target={target}
        renderStep={renderStep}
        id={bodyId}
        labelledBy={hideTabs ? undefined : `${ids}-${tab}`}
      />
    </section>
  );
}

/** Keyed by session, so nothing of one shows in the next. */
function PanelBody({
  sessionId,
  tab,
  target,
  renderStep,
  id,
  labelledBy,
}: Pick<SidePanelProps, "sessionId" | "tab" | "target" | "renderStep"> & {
  id: string;
  /** Its tab, where the panel draws the tabs. */
  labelledBy?: string;
}) {
  const idle = useAgentStore((s) => s.summaries[sessionId]?.phase === "idle");
  const turns = useTurnMarks(sessionId);
  // Above the tabs, so a tab change doesn't decide it again.
  const [automatic, setAutomatic] = useState(() => firstAutomatic(idle));
  // Here too: it holds the scope, and only the Changes tab can show it.
  const [picking, setPicking] = useState<string | null>(null);
  if (tab !== "changes" && picking !== null) setPicking(null);
  const next = nextAutomatic(automatic, turns, picking !== null);
  if (next !== automatic) setAutomatic(next);
  return (
    <div
      id={id}
      role={labelledBy === undefined ? undefined : "tabpanel"}
      aria-labelledby={labelledBy}
      {...{ [FOCUS_RESCUE_ATTR]: "" }}
      tabIndex={-1}
      className={cn(
        "flex min-h-0 flex-1 flex-col outline-none",
        SHORT_PANE_HOST_CLASS,
      )}
    >
      {tab === "changes" ? (
        <ChangesPane
          sessionId={sessionId}
          target={target}
          automatic={next}
          picking={picking}
          onPicking={setPicking}
        />
      ) : null}
      {tab === "terminal" ? <TerminalPane sessionId={sessionId} /> : null}
      {tab === "subagents" ? (
        <SubagentsPane sessionId={sessionId} renderStep={renderStep} />
      ) : null}
      {tab === "side" ? <SideChatPane parentId={sessionId} /> : null}
    </div>
  );
}
