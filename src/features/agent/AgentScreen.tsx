import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { usePanelActive } from "@/components/panel-portal";
import { useAgentStore } from "@/features/agent/store";
import { useBoxRequest } from "@/features/agent/store/entry";
import { showConversation } from "@/features/agent/store/index";
import { TabPanel } from "@/features/repository/TabPanel";
import { SHORT_PANE_HOST_CLASS } from "@/lib/detail-column";
import { focusIsLost } from "@/lib/focus-lost";
import { useHotkeyAction } from "@/lib/hotkeys/hotkeys";
import { useContainerWidth } from "@/lib/use-container-width";
import { useToastClearance } from "@/lib/use-toast-clearance";
import { cn } from "@/lib/utils";
import { Composer } from "./composer/Composer";
import { Announcer } from "./conversation/Announcer";
import { boxBeside, PANE, sessionBox } from "./conversation/boxes";
import { Header } from "./conversation/Header";
import { markedText } from "./conversation/marked";
import { Opening } from "./conversation/Opening";
import { type Pane, PaneStrip } from "./conversation/PaneStrip";
import { sideHold } from "./conversation/rewind";
import { Step } from "./conversation/Step";
import { Timeline } from "./conversation/Timeline";
import { StartNotes } from "./entry/StartNotes";
import { startFromPull } from "./entry/start-from-pull";
import {
  askAbout,
  endSideAsk,
  openSideBox,
  useSideRequest,
} from "./panel/ask-side";
import { useSideTab } from "./panel/SideDot";
import {
  openTerminal,
  type PanelTab,
  type PanelTarget,
  SidePanel,
} from "./panel/SidePanel";
import { RequestDock } from "./requests/RequestDock";
import {
  bringForward,
  setFront,
  setMaximized,
  useFront,
  useMaximized,
} from "./store/front";
import { endSideRequest, isSideChat, useSideChats } from "./store/side";
import { useAskedName } from "./store/use-asked";
import { useBranchFollow } from "./store/use-branch-follow";
import { useCutOff } from "./store/use-cut-off";
import { useRecount } from "./store/use-recount";
import { isNews } from "./words/goal";

/** Narrower, one pane shows at a time. */
const TWO_PANES_PX = 900;

/** What shows of a session. Until the screen is measured, the conversation alone. */
function panesOf({
  sessionId,
  hasFolder,
  width,
  panel,
  front,
  isMaximized,
}: {
  sessionId: string;
  hasFolder: boolean;
  width: number | null;
  panel: PanelState;
  front: PanelTab | undefined;
  isMaximized: boolean;
}) {
  const isMeasured = width !== null;
  const isNarrow = isMeasured && width < TWO_PANES_PX;
  const isOpen = hasFolder ? !panel.closed : panel.openedFor === sessionId;
  const showsPanel = isMeasured && (isNarrow ? front !== undefined : isOpen);
  const showsConversation = !showsPanel || (!isNarrow && !isMaximized);
  return { isMeasured, isNarrow, isOpen, showsPanel, showsConversation };
}

/** What was said, what needs an answer, and the box to answer in. */
function Conversation({
  repoPath,
  sessionId,
  onViewDiff,
  onOpenSubagents,
}: {
  repoPath: string;
  sessionId: string;
  onViewDiff: (target: PanelTarget) => void;
  onOpenSubagents: () => void;
}) {
  const isOpen = useAgentStore((s) => s.open[sessionId] !== undefined);
  const asks = useAgentStore(
    (s) => (s.open[sessionId]?.requests.length ?? 0) > 0,
  );
  const dockRef = useRef<HTMLDivElement>(null);
  useToastClearance(dockRef, isOpen);
  if (!isOpen) return <Opening sessionId={sessionId} />;
  return (
    <>
      <Timeline
        sessionId={sessionId}
        onViewDiff={onViewDiff}
        onOpenSubagents={onOpenSubagents}
      />
      <div
        ref={dockRef}
        data-agent-dock=""
        className="relative min-h-0 overflow-x-hidden overflow-y-auto border-t"
      >
        <div className={cn("mx-auto w-full max-w-223 px-4", asks && "pt-2.5")}>
          <RequestDock sessionId={sessionId} />
        </div>
        <Composer repoPath={repoPath} sessionId={sessionId} />
      </div>
    </>
  );
}

/** One session, or the box that starts one. */
export function AgentScreen({ repoPath }: { repoPath: string }) {
  const sessionId = useAgentStore((s) => s.activeId);
  useRecount(sessionId);
  useBranchFollow(repoPath);
  const screenRef = useRef<HTMLDivElement | null>(null);
  const [measureRef, width] = useContainerWidth<HTMLDivElement>();
  const [panel, setPanel] = useState(FIRST_PANEL);
  const front = useFront((s) =>
    sessionId === null ? undefined : s[sessionId],
  );
  const { isMaximized } = useMaximized();
  const isLoaded = useAgentStore(
    (s) => sessionId === null || s.open[sessionId] !== undefined,
  );
  const hasFolder = useAgentStore(
    (s) =>
      sessionId !== null &&
      (s.summaries[sessionId]?.workspace.mode ?? "none") !== "none",
  );
  const isLocked = useAgentStore(({ open }) => {
    const session = sessionId === null ? undefined : open[sessionId];
    return !session || session.heldElsewhere || session.record.kept;
  });
  const isCutOff = useCutOff(sessionId ?? "") !== null;
  const panes = { hasFolder, width, panel, front, isMaximized };
  /** The session's own box shows and can be typed in. Else the screen takes the focus that a
   *  create dialog gives back. */
  const hasBox =
    sessionId !== null &&
    !isLocked &&
    !isCutOff &&
    panesOf({ sessionId, ...panes }).showsConversation;

  /** The session whose box still has to take the focus the one before it held. */
  const shown = useRef<string | null | undefined>(undefined);
  useLayoutEffect(() => {
    const isNew = shown.current !== sessionId;
    if (!isNew || !isLoaded) return;
    shown.current = sessionId;
    // A press inside the screen lost its control with the session it was in.
    if (focusIsLost()) landFocus(sessionBox(screenRef.current));
  }, [sessionId, isLoaded]);

  /** What asks for the new-session box asks for the focus in it, from wherever that is.
   *  A hidden tab runs no effect, so the request waits until the box shows. */
  const request = useBoxRequest((s) => s.box);
  useLayoutEffect(() => {
    if (request === null) return;
    if (sessionId !== null || request.repoPath !== repoPath) return;
    if (landFocus(sessionBox(screenRef.current)))
      useBoxRequest.setState({ box: null });
  }, [request, sessionId, repoPath]);

  /** The box was asked for from behind the panel, which gives way first. */
  const owesBox = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the panel changed
  useLayoutEffect(() => {
    if (owesBox.current) landFocus(sessionBox(screenRef.current));
    owesBox.current = false;
  }, [panel, front, isMaximized]);
  useHotkeyAction(
    "agent-focus-composer",
    () => {
      // Of two conversations, the one the user is in; in its box already, the other's.
      const focused = document.activeElement;
      const pane = focused?.closest(PANE);
      const own = pane && boxBeside(pane);
      if (own && own !== focused && landFocus(own)) return;
      if (sessionId !== null && (isMaximized || front)) {
        owesBox.current = true;
        bringForward(sessionId);
      } else landFocus(sessionBox(screenRef.current));
    },
    isLoaded,
  );

  return (
    <div
      ref={(node) => {
        screenRef.current = node;
        measureRef(node);
      }}
      data-agent-screen=""
      data-focus-rescue=""
      data-create-pr-return={hasBox ? undefined : ""}
      tabIndex={-1}
      className={cn(
        "relative flex h-full min-h-0 min-w-0 flex-col text-xs outline-none",
        SHORT_PANE_HOST_CLASS,
      )}
    >
      {sessionId === null ? (
        <>
          <StartNotes repoPath={repoPath} />
          <Composer
            repoPath={repoPath}
            sessionId={null}
            onStartFromPull={startFromPull(repoPath)}
          />
        </>
      ) : (
        <Session
          repoPath={repoPath}
          sessionId={sessionId}
          {...panes}
          setPanel={setPanel}
        />
      )}
      <Announcer sessionId={sessionId} />
    </div>
  );
}

interface PanelState {
  tab: PanelTab;
  /** The user closed it beside a session that has a folder. */
  closed: boolean;
  /** The session without a folder it was opened for. */
  openedFor: string | null;
  target?: PanelTarget & { sessionId: string };
}

const FIRST_PANEL: PanelState = {
  tab: "changes",
  closed: false,
  openedFor: null,
};

const shownOn = (
  now: PanelState,
  sessionId: string,
  tab: PanelTab,
): PanelState => ({
  ...now,
  tab,
  closed: false,
  openedFor: sessionId,
  target: undefined,
});

function Session({
  repoPath,
  sessionId,
  hasFolder,
  width,
  panel,
  front,
  isMaximized,
  setPanel,
}: {
  repoPath: string;
  sessionId: string;
  hasFolder: boolean;
  width: number | null;
  panel: PanelState;
  /** In a narrow window: what stands in front of the conversation. */
  front: PanelTab | undefined;
  /** In a wide one: whether the panel covers it. */
  isMaximized: boolean;
  setPanel: Dispatch<SetStateAction<PanelState>>;
}) {
  const summary = useAgentStore((s) => s.summaries[sessionId]);
  const requests = useAgentStore((s) => s.open[sessionId]?.requests.length);
  const asked = useAskedName(sessionId);
  const hasItems = useAgentStore(
    (s) =>
      s.open[sessionId]?.turns.some(
        (turn) =>
          !turn.hidden && turn.items.some(({ type }) => type === "subagent"),
      ) ?? false,
  );
  // One that waits is listed even when the turn that asked it isn't shown any more.
  const hasSubagents = hasItems || asked !== null;
  const isSide = summary !== undefined && isSideChat(summary);
  const side = useSideTab(sessionId);
  const stripRef = useRef<HTMLDivElement>(null);
  /** A pane hid, or left, with focus inside it. */
  const owesFocus = useRef(false);
  const paneRef = useCallback(
    (node: HTMLDivElement) => () => {
      if (node.contains(document.activeElement)) owesFocus.current = true;
    },
    [],
  );

  const isActive = usePanelActive();
  const { isMeasured, isNarrow, isOpen, showsPanel, showsConversation } =
    panesOf({ sessionId, hasFolder, width, panel, front, isMaximized });
  // A side chat whose session is gone has none of its own.
  const wantedTab = (isNarrow && front) || panel.tab;
  const tab = isSide && wantedTab === "side" ? "changes" : wantedTab;
  const pane: Pane = showsPanel ? tab : "conversation";
  const isInView = isActive && showsConversation;
  useLayoutEffect(
    () => showConversation(sessionId, isInView),
    [sessionId, isInView],
  );

  const openPanel = (tab: PanelTab, target?: PanelTarget) => {
    if (tab === "terminal") openTerminal(sessionId);
    setPanel((now) => ({
      ...shownOn(now, sessionId, tab),
      target: target && { ...target, sessionId },
    }));
    setFront(sessionId, tab);
  };
  const closePanel = () => {
    setPanel((now) => ({
      ...now,
      closed: true,
      openedFor: null,
    }));
    setMaximized(false);
    setFront(sessionId, undefined);
  };
  const toggle = (next: PanelTab) =>
    showsPanel && tab === next ? closePanel() : openPanel(next);
  useHotkeyAction("agent-toggle-view", () => toggle("changes"));
  useHotkeyAction("agent-toggle-terminal", () => toggle("terminal"));
  // The narrow strip has no such tab while there is nothing in it.
  useHotkeyAction(
    "agent-toggle-subagents",
    () => toggle("subagents"),
    !isNarrow || hasSubagents,
  );

  const asks = useAgentStore((s) => sideHold(s, sessionId) === null);
  useHotkeyAction(
    "agent-side-chat",
    () => {
      const marked = markedText();
      if (marked) askAbout(sessionId, marked);
      else openSideBox(sessionId);
    },
    asks && !isSide,
  );
  /** Something elsewhere leads to a side chat of this session, or to an agent it asked. */
  const wanted = useSideChats(({ wanted: at }) =>
    at?.parentId === sessionId ? at.tab : null,
  );
  const isQuiet = useSideRequest(
    ({ asked }) => asked?.kind === "quiet" && asked.parentId === sessionId,
  );
  useLayoutEffect(() => {
    if (wanted) {
      setPanel((now) => shownOn(now, sessionId, wanted));
      setFront(sessionId, wanted);
      endSideRequest();
    } else if (isQuiet) {
      setPanel((now) => shownOn(now, sessionId, "side"));
      // It takes the conversation's place from another pane only.
      if (useFront.getState()[sessionId]) setFront(sessionId, "side");
      endSideAsk();
    }
  }, [wanted, isQuiet, sessionId, setPanel]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when a pane came or went
  useLayoutEffect(() => {
    const owes = owesFocus.current;
    owesFocus.current = false;
    // Another tab hides the panes too, and may have the focus by now.
    if (!owes || !focusIsLost()) return;
    const shownTab = stripRef.current?.querySelector(
      '[role="tab"][data-active]',
    );
    if (landFocus(shownTab)) return;
    const screen = document.querySelector("[data-agent-screen]");
    if (!landFocus(sessionBox(screen))) landFocus(screen);
  }, [showsPanel, showsConversation, isNarrow]);

  const target =
    panel.target?.sessionId === sessionId ? panel.target : undefined;
  return (
    <>
      {summary && (
        <Header
          key={sessionId}
          repoPath={repoPath}
          summary={summary}
          narrow={isNarrow}
          onShowPanel={
            isMeasured && !isNarrow && !isOpen
              ? () => openPanel(panel.tab)
              : undefined
          }
        />
      )}
      {isNarrow && (
        <PaneStrip
          pane={pane}
          counts={{
            conversation: showsConversation ? 0 : (requests ?? 0),
            changes: summary?.changes?.files ?? 0,
          }}
          hasAnswer={
            !showsConversation &&
            !requests &&
            summary !== undefined &&
            isNews(summary)
          }
          hasSubagents={hasSubagents}
          hasSide={side.isUsed && !isSide}
          sideNews={side.news}
          askedWaits={asked !== null}
          stripRef={stripRef}
          onPick={(next) =>
            next === "conversation"
              ? setFront(sessionId, undefined)
              : openPanel(next)
          }
        />
      )}
      <div className="flex min-h-0 flex-1">
        <TabPanel active={isInView}>
          <div
            ref={paneRef}
            data-agent-conversation=""
            className="flex min-h-0 min-w-0 flex-1 flex-col"
          >
            <Conversation
              key={sessionId}
              repoPath={repoPath}
              sessionId={sessionId}
              onViewDiff={(at) => openPanel("changes", at)}
              onOpenSubagents={() => openPanel("subagents")}
            />
          </div>
        </TabPanel>
        {showsPanel && (
          <div
            ref={paneRef}
            className={cn(
              "min-h-0 min-w-0",
              showsConversation ? "w-117.5 shrink-0 border-l" : "flex-1",
            )}
          >
            <SidePanel
              sessionId={sessionId}
              tab={tab}
              onTabChange={(next) => {
                setPanel((now) => ({ ...now, tab: next }));
                if (front) setFront(sessionId, next);
              }}
              target={target}
              maximized={isMaximized}
              onToggleMaximized={() => setMaximized(!isMaximized)}
              onClose={closePanel}
              hideTabs={isNarrow}
              renderStep={(step, turnId) => (
                <Step
                  sessionId={sessionId}
                  step={step}
                  turnId={turnId}
                  onViewDiff={(at) => openPanel("changes", at)}
                />
              )}
            />
          </div>
        )}
      </div>
    </>
  );
}
