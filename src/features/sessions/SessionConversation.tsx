import {
  ArrowCounterClockwiseIcon,
  ArrowDownIcon,
  SparkleIcon,
} from "@phosphor-icons/react";
import { AnimatePresence, m } from "motion/react";
import {
  type MouseEvent,
  startTransition,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useFindScope } from "@/features/find/use-find-scope";
import { DOCKED_CONTENT_MIN_PX } from "@/features/sessions/AgentPickers";
import { quickTransition } from "@/lib/motion";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";
import { useToastClearance } from "@/lib/use-toast-clearance";
import { cn } from "@/lib/utils";
import { AgentNarration } from "./AgentNarration";
import { AgentTranscript } from "./AgentTranscript";
import { SessionComposer, type SessionComposerHandle } from "./SessionComposer";
import { type AgentSession, type SessionTurn, useSessionsStore } from "./store";
import {
  atColumnBottom,
  ColumnLayoutAnchorContext,
  useColumnLayoutAnchor,
} from "./use-column-layout-anchor";

/** The transcript's least height, shared with the other docked views: room
 *  for the Latest button with its focus ring, the transcript's top padding and
 *  two lines of narration. */
export const TRANSCRIPT_MIN_PX = DOCKED_CONTENT_MIN_PX;

/**
 * The conversation column of the agent canvas: a document-style log of turns
 * (your prompt, then the agent's streamed narration + per-turn status), with a
 * composer pinned at the bottom for follow-ups. Auto-scrolls to the newest
 * output while you're at the bottom, but yields if you've scrolled up to read —
 * a "Latest" affordance brings you back so the composer is never lost. Each turn
 * can be reloaded into the composer to edit and resend (handy after a failure).
 */
export function SessionConversation({
  session,
  repoPath,
  terminalOpen,
  dockCompact = false,
  onFloorChange,
}: {
  session: AgentSession;
  repoPath: string;
  /** The terminal dock is open below this column. */
  terminalOpen: boolean;
  /** The open dock is short enough to put the reply bar in the toasts' lane
   *  (TerminalDock's `onCompactChange`). */
  dockCompact?: boolean;
  /** The height this column needs to show its reply bar whole above a
   *  transcript of {@link TRANSCRIPT_MIN_PX}, reported on mount and on each
   *  change of its value. */
  onFloorChange?: (px: number) => void;
}) {
  const resume = useSessionsStore((s) => s.resume);
  const busy = useSessionsStore((s) => s.busyId === session.id);
  const scrollRef = useRef<HTMLDivElement>(null);
  const paneEl = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<SessionComposerHandle>(null);
  // Toasts clear the bottom bar while it sits in their corner's lane: with the
  // dock closed, or open but shorter than that lane. Above a taller dock the bar
  // sits clear of them, and lifting them would only strand them mid-window.
  const bottomBarRef = useRef<HTMLDivElement>(null);
  useToastClearance(bottomBarRef, !terminalOpen || dockCompact);
  const barBodyRef = useRef<HTMLDivElement>(null);
  const transcriptBoxRef = useRef<HTMLDivElement>(null);
  // Each report re-renders the canvas, and the observers fire on every resize
  // of their boxes, so only a new value is reported.
  const reportedFloor = useRef<number | null>(null);
  // The floor counts the bar's natural height (content plus border), not its
  // box: a bar capped by a short column would otherwise report the cap and
  // never get its room back.
  const reportFloor = useEffectEvent(() => {
    const pane = paneEl.current;
    const box = transcriptBoxRef.current;
    const bar = bottomBarRef.current;
    if (!pane || !box || !bar || pane.offsetHeight === 0) return;
    const rest = Math.max(
      0,
      pane.offsetHeight - box.offsetHeight - bar.offsetHeight,
    );
    const natural = bar.scrollHeight + bar.offsetHeight - bar.clientHeight;
    const floor = rest + natural + TRANSCRIPT_MIN_PX;
    if (floor === reportedFloor.current) return;
    reportedFloor.current = floor;
    onFloorChange?.(floor);
  });
  // The observer's report runs in a transition, never flushSync or a plain
  // update: it resizes the dock and so the transcript box, an observed box,
  // and a commit inside the delivery raises Chromium's ResizeObserver loop
  // error. A sync external-store update in the same delivery (the toast
  // clearance AppToaster reads) would pull a plain update into its commit.
  // Until it lands the bar shrinks and scrolls rather than reaching under the
  // dock. The pane is watched too, so a report skipped while it read 0 runs
  // once it lays out, even when nothing inside it resizes.
  useLayoutEffect(() => {
    reportFloor();
    const pane = paneEl.current;
    const bar = bottomBarRef.current;
    const body = barBodyRef.current;
    const box = transcriptBoxRef.current;
    if (!pane || !bar || !body || !box) return;
    const observer = new ResizeObserver(() =>
      startTransition(() => reportFloor()),
    );
    observer.observe(pane);
    observer.observe(bar);
    observer.observe(body);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  // Whether the view is pinned to the bottom (so streaming output keeps it
  // there). `atBottom` mirrors it for rendering the "Latest" button; `stick`
  // is read by the auto-scroll effect without a stale closure.
  const stick = useRef(true);
  // True while a smooth "jump to latest" animates, so onScroll ignores the
  // intermediate positions (otherwise the button flickers back in mid-scroll).
  const jumping = useRef(false);
  const [atBottom, setAtBottom] = useState(true);
  // Open step diffs change height on a Unified/Split switch; the column keeps
  // its place around them, or its bottom while it sits there or `jumping`
  // animates it there (read from the column at the switch, never `stick`).
  const column = useColumnLayoutAnchor(scrollRef, jumping);
  // One scope for the whole conversation, live while the agent streams: only
  // the agent's rendered Markdown is searched, never the prompts or tool rows.
  const visitKey = useRepoVisitKey(repoPath);
  const find = useFindScope({
    scopeKey: `${visitKey}:${session.id}`,
    available: true,
    rowPad: "px-3",
  });

  const last = session.turns[session.turns.length - 1];
  // A cheap signature of everything that grows during streaming, so the
  // auto-scroll effect fires on each delta without deep-watching the array.
  // A tool step or note appends a segment and leaves the narration as it was.
  const streamSig = `${session.turns.length}:${last?.narration.length ?? 0}:${last?.segments?.length ?? 0}:${last?.statusText ?? ""}:${last?.status ?? ""}`;
  const prevLen = useRef(session.turns.length);

  // The reader ends a find with the follow state of their last choice while the
  // bar was open (Latest clicked = following), else the one they had at open,
  // applied at the close; null while no bar has opened since the last close.
  const followOnClose = useRef<boolean | null>(null);
  // Where the close left the column: removing the bar grows the viewport, and
  // the scroll event its clamp fires is not the reader's.
  const closedTop = useRef<number | null>(null);

  const onScroll = () => {
    const el = scrollRef.current;
    // While find is open the follow state stays as the bar found it: a
    // match's reveal is not the reader choosing to follow or to stop.
    if (!el || jumping.current || find.open) return;
    const closed = closedTop.current;
    closedTop.current = null;
    if (closed === el.scrollTop) return;
    const bottom = atColumnBottom(el);
    stick.current = bottom;
    setAtBottom(bottom);
  };

  const jumpToLatest = (e: MouseEvent<HTMLButtonElement>) => {
    // The button leaves with this click, so focus it held moves to the pane
    // root, where the pane's keys (Escape closing find) still answer.
    if (e.currentTarget.contains(document.activeElement)) {
      paneEl.current?.focus({ preventScroll: true });
    }
    const el = scrollRef.current;
    if (!el) return;
    if (find.open) followOnClose.current = true;
    stick.current = true;
    setAtBottom(true);
    const reduce = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    if (reduce) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    // Smooth-scroll to the bottom, ignoring scroll events until it settles.
    jumping.current = true;
    const clear = () => {
      jumping.current = false;
      el.removeEventListener("scrollend", clear);
    };
    el.addEventListener("scrollend", clear);
    window.setTimeout(clear, 1000); // fallback if `scrollend` doesn't fire
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-pin on each stream delta
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // A brand-new turn means the user just sent one — always jump to it. While a
    // turn streams, only keep pinned if they're already at the bottom.
    const grew = session.turns.length > prevLen.current;
    prevLen.current = session.turns.length;
    // The jump to a new turn outranks a hold on the place the reader had.
    if (grew) column.release();
    // A reader with find open is reading, not following: output streams in
    // below without moving a revealed match until the bar closes.
    if (grew || (stick.current && !find.open)) el.scrollTop = el.scrollHeight;
  }, [streamSig]);

  // The open edge reads the follow state before the reveal scroll reaches
  // onScroll; a following close scrolls to the bottom itself, since output that
  // grew meanwhile fired no scroll to show Latest.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on the bar's open and close edges only
  useLayoutEffect(() => {
    if (find.open) {
      followOnClose.current = stick.current;
      return;
    }
    const follow = followOnClose.current;
    followOnClose.current = null;
    const el = scrollRef.current;
    if (follow === null || !el) return;
    if (follow) {
      column.release();
      stick.current = true;
      setAtBottom(true);
      el.scrollTop = el.scrollHeight;
    }
    closedTop.current = el.scrollTop;
  }, [find.open]);

  return (
    <div
      ref={(node) => {
        paneEl.current = node;
        find.paneRef(node);
      }}
      tabIndex={-1}
      onKeyDown={find.onPaneKeyDown}
      className="flex min-h-0 flex-1 flex-col outline-none"
    >
      {find.bar}
      <div
        ref={transcriptBoxRef}
        className="relative flex-1"
        style={{ minHeight: TRANSCRIPT_MIN_PX }}
      >
        {/* Positioned: the column anchor measures step boxes by their offset
            chain up to this element, which must sit on that chain. */}
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="relative h-full overflow-y-auto"
        >
          <ColumnLayoutAnchorContext value={column}>
            <div
              ref={find.rootRef}
              className="mx-auto flex max-w-3xl flex-col gap-6 p-4"
            >
              {session.turns.map((turn, i) => (
                <TurnView
                  key={`${i}:${turn.prompt.slice(0, 32)}`}
                  turn={turn}
                  baseDir={
                    session.kept ? session.repoPath : session.worktreePath
                  }
                  // Inline edit-step diffs need the live worktree (freed once kept)
                  // and the base to diff against; omitted for kept sessions. While the
                  // session runs, the worktree keeps changing, so an open diff polls.
                  editDiffBase={session.kept ? undefined : session.base}
                  editDiffLive={session.running}
                  resendable={!session.kept}
                  onEditResend={() =>
                    composerRef.current?.setPrompt(turn.prompt)
                  }
                />
              ))}
            </div>
          </ColumnLayoutAnchorContext>
        </div>
        <AnimatePresence>
          {!atBottom && (
            // Centering = left-1/2 + motion x:-50% (NOT a -translate-x-1/2
            // class — motion owns the x transform so it can compose with the
            // animated y; re-adding that class would double-center it off-screen).
            <m.button
              key="latest"
              type="button"
              onClick={jumpToLatest}
              style={{ x: "-50%" }}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 6 }}
              transition={quickTransition}
              className="absolute bottom-3 left-1/2 flex items-center gap-1.5 border bg-background px-2.5 py-1 text-[11px] font-medium shadow-sm transition-colors hover:bg-muted focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
            >
              <ArrowDownIcon className="size-3.5" />
              Latest
            </m.button>
          )}
        </AnimatePresence>
      </div>
      {/* The dock keeps the bar's room, so the bar shrinks and scrolls only in
          a column too short for it beside the transcript's minimum. The
          floor's observer watches its body, since a capped bar's own box
          keeps its size when the content grows, and its own box, which alone
          shrinks when a find bar opens over a transcript at its minimum.
          Positioned, so the composer's sr-only reason line overflows the bar,
          never the document. */}
      <div
        ref={bottomBarRef}
        className="relative min-h-0 overflow-x-hidden overflow-y-auto border-t"
      >
        <div ref={barBodyRef} className="p-2">
          {session.kept ? (
            <div className="flex items-center gap-2 px-1 py-1">
              <span className="min-w-0 flex-1 text-[11px] text-muted-foreground">
                Kept on <span className="font-mono">{session.branch}</span> —
                resume to continue the conversation.
              </span>
              <Button
                size="sm"
                className="shrink-0"
                disabled={busy}
                onClick={() => resume(session.id)}
              >
                Resume
              </Button>
            </div>
          ) : (
            <SessionComposer
              repoPath={repoPath}
              session={session}
              handleRef={composerRef}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function RoleLabel({ children, agent }: { children: string; agent?: boolean }) {
  return (
    <div className="flex items-center gap-1.5 text-[11px] font-medium text-foreground/70">
      {agent && <SparkleIcon className="size-3.5 text-primary" />}
      {children}
    </div>
  );
}

function TurnView({
  turn,
  baseDir,
  editDiffBase,
  editDiffLive,
  resendable,
  onEditResend,
}: {
  turn: SessionTurn;
  baseDir: string;
  /** Session base commit for inline edit-step diffs (undefined = kept session). */
  editDiffBase?: string;
  /** The session is still running, so an open edit diff polls to stay fresh. */
  editDiffLive?: boolean;
  /** Whether edit & resend is available (false for a kept session — no composer). */
  resendable: boolean;
  onEditResend: () => void;
}) {
  const running = turn.status === "running" || turn.status === "committing";
  // A turn that finished with no narration and no commit (or errored) produced
  // nothing — offer to edit & resend it so a failure is easy to retry. Normal,
  // successful turns stay clean (recall any prompt with ↑/↓ in the composer).
  const unproductive =
    resendable &&
    !running &&
    (turn.status === "error" || (!turn.commitHash && !turn.narration));
  return (
    <div className="flex flex-col gap-3 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-bottom-1">
      <div className="flex flex-col gap-1.5">
        <RoleLabel>You</RoleLabel>
        <div className="bg-muted/50 px-3 py-2 text-xs leading-relaxed break-words whitespace-pre-wrap">
          {turn.prompt}
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <RoleLabel agent>Agent</RoleLabel>
        {turn.segments?.length ? (
          <AgentTranscript
            segments={turn.segments}
            baseDir={baseDir}
            editDiffBase={editDiffBase}
            editDiffLive={editDiffLive}
            // Only "running" can still change the text: "committing" starts
            // once the agent run has returned.
            streaming={turn.status === "running"}
          />
        ) : turn.narration ? (
          // Reloaded session (segments are in-memory) or a whole-message agent.
          <AgentNarration
            text={turn.narration}
            baseDir={baseDir}
            streaming={turn.status === "running"}
          />
        ) : (
          !running &&
          turn.status !== "error" && (
            <p className="px-0.5 text-xs text-muted-foreground">No response.</p>
          )
        )}
        <TurnStatus
          turn={turn}
          running={running}
          canResend={unproductive}
          onEditResend={onEditResend}
        />
      </div>
    </div>
  );
}

function TurnStatus({
  turn,
  running,
  canResend,
  onEditResend,
}: {
  turn: SessionTurn;
  running: boolean;
  /** Show the resend control (a turn that produced nothing / errored). */
  canResend: boolean;
  onEditResend: () => void;
}) {
  const cancelled = turn.status === "error" && turn.error === "Cancelled.";
  const failed = turn.status === "error" && !cancelled;
  const text = running
    ? turn.statusText ||
      (turn.status === "committing" ? "Committing this turn…" : "Working…")
    : turn.status === "error"
      ? (turn.error ?? "Failed")
      : turn.commitHash
        ? "Committed"
        : "No changes";

  return (
    <div
      className={cn(
        "mt-0.5 flex items-center gap-1.5 px-0.5 text-[11px]",
        failed ? "text-destructive" : "text-muted-foreground",
      )}
    >
      {running && <Spinner className="size-3" />}
      <span aria-live={running ? "polite" : undefined}>{text}</span>
      {turn.costUsd != null && (
        <span className="tabular-nums">· ${turn.costUsd.toFixed(3)}</span>
      )}
      {!running && canResend && (
        <button
          type="button"
          onClick={onEditResend}
          title="Edit & resend"
          className="ml-1 inline-flex items-center gap-1 font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none"
        >
          <ArrowCounterClockwiseIcon className="size-3" />
          Edit &amp; resend
        </button>
      )}
    </div>
  );
}
