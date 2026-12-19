import {
  ArrowClockwiseIcon,
  TerminalWindowIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import type { AgentSession } from "@/features/sessions/store";
import { TOAST_BAR_GAP } from "@/lib/toast-clearance";
import { LazyTerminal } from "./LazyTerminal";
import {
  consumeShellFocusRequest,
  shellPtyId,
  type TerminalLaunch,
} from "./session-shells";
import { cancelTerminalFocus, requestTerminalFocus } from "./sessions";

// The view loads lazily (LazyTerminal) so xterm.js and its CSS stay off the
// startup bundle and load only the first time a session opens a shell.
// TerminalDock itself (and its cheap `if (!launch) return null` gate) stays
// eager so sessions that never launch a terminal pull in none of that graph.

// The preferred dock height, kept across open/close within a session (not across
// restart), always within [MIN_HEIGHT, MAX_HEIGHT]; the window only ever clamps
// what is shown, never this.
let lastHeight = 260;
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 640;

const clampPreferred = (px: number) =>
  Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, px));

/** The terminal area's bottom padding: the view's `pb-1` below. */
const TERMINAL_PAD_PX = 4;
/** A terminal row before a view has drawn one. sessions.ts sets fontSize 12
 *  and leaves xterm's lineHeight at its default 1, and xterm sizes a row from
 *  the font's ascent plus descent, 1.16 to 1.32 times the size across that
 *  fontFamily list; rounding up keeps a sliver shorter than a row hidden. */
const FALLBACK_ROW_PX = Math.ceil(12 * 1.35);
/** A drawn row: xterm's DOM renderer sets each row's height inline. */
const XTERM_ROW = ".xterm-rows > div";

/** One terminal row plus the area's bottom padding, from the row the view in
 *  `box` drew, or the fallback while it has drawn none. A style read, so it
 *  forces no layout. */
function drawnRowPx(box: HTMLElement | null): number {
  const cell = Number.parseFloat(
    box?.querySelector<HTMLElement>(XTERM_ROW)?.style.height ?? "",
  );
  return (cell > 0 ? cell : FALLBACK_ROW_PX) + TERMINAL_PAD_PX;
}

/** The dock height below which the reply bar's last row sits in the toasts'
 *  lane: sonner 2.0.8's default bottom offset (24 px; AppToaster passes none
 *  while nothing is lifted), a one-line toast (16 px padding twice, a 1 px
 *  border twice, a 13 px title at line-height 1.5: 54 px), and the gap the
 *  clearance keeps (toast-clearance.ts). */
export const TOAST_LANE_PX = 24 + 54 + TOAST_BAR_GAP;

/** The shown dock height: `preferred` within [120, 640], further capped at the
 *  `room` the column above leaves it, but never below `floorPx`, the dock's
 *  header strip (drag handle and title row). `room` null means the area has
 *  not been measured yet. */
export function dockHeight(
  preferred: number,
  room: number | null,
  floorPx: number,
): number {
  const h = clampPreferred(preferred);
  if (room === null) return h;
  return Math.min(h, Math.max(floorPx, Math.floor(room)));
}

/**
 * The integrated-terminal bottom dock for a session — a resizable, collapsible
 * panel that shows the session's shell (session-shells.ts) in one
 * {@link LazyTerminal}. It's a *controlled* renderer: the parent owns the launch and
 * the open/collapse state. A collapsed dock keeps its view mounted at height 0
 * and inert, so closing it never unmounts a focused control and nothing hidden
 * stays reachable. `onRestart` re-runs the shell
 * (reconnecting into a still-up container); `onStop` tears the container down
 * (container sessions only).
 *
 * Its parent must be the box it shares with the column above it, holding
 * nothing else in flow: the dock reads that box's height as its area and shows
 * at most the area less `reserve`, the room the column above keeps, down to
 * its header strip, where none of the terminal area shows.
 */
export function TerminalDock({
  session,
  open,
  onOpenChange,
  launch,
  onRestart,
  onStop,
  reserve = 0,
  onCompactChange,
  onCloseFocus,
}: {
  session: AgentSession;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  launch: TerminalLaunch | null;
  onRestart: () => void;
  onStop: () => void;
  /** Pixels the column above the dock keeps out of the shared area. */
  reserve?: number;
  /** Hears each change of whether the open dock is shorter than
   *  {@link TOAST_LANE_PX}, so the bar above it sits in the toasts' lane; the
   *  first value is assumed false. */
  onCompactChange?: (compact: boolean) => void;
  /** Takes focus that was inside the dock when it closed: the closed dock is
   *  inert, so focus left there would fall to the page. */
  onCloseFocus?: () => void;
}) {
  const [height, setHeight] = useState(lastHeight);
  const token = launch?.token;
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  // The last non-zero area: a hidden `<Activity>` or an unlaid-out box reads 0,
  // which is no real size.
  const [area, setArea] = useState<number | null>(null);
  const room = area === null ? null : area - reserve;
  // The header strip's height (border, drag handle, title row), measured with
  // the area: it scales with zoom and font size.
  const [strip, setStrip] = useState(0);
  // One terminal row plus the area's bottom padding: less than this between
  // the strip and the dock's bottom shows none of the terminal.
  const [rowPx, setRowPx] = useState(FALLBACK_ROW_PX + TERMINAL_PAD_PX);
  const handleRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const landingRef = useRef<HTMLSpanElement>(null);
  const termRef = useRef<HTMLDivElement>(null);
  // The last read's area, strip and row, current before their state renders.
  const measuredRef = useRef<{
    area: number;
    strip: number;
    rowPx: number;
  } | null>(null);
  // A drag's listeners outlive the render that started it, and the room can
  // shrink mid-drag (the reply bar grows, the window resizes), so each move
  // reads the live room and strip through this ref.
  const fitRef = useRef({ room, strip });
  useLayoutEffect(() => {
    fitRef.current = { room, strip };
  });

  useLayoutEffect(() => {
    const parent = root?.parentElement;
    if (!root || !parent) return;
    const read = () => {
      const h = parent.clientHeight;
      if (h <= 0) return;
      const s =
        root.offsetHeight -
        root.clientHeight +
        (handleRef.current?.offsetHeight ?? 0) +
        (rowRef.current?.offsetHeight ?? 0);
      const r = drawnRowPx(termRef.current);
      measuredRef.current = { area: h, strip: s, rowPx: r };
      setArea(h);
      setStrip(s);
      setRowPx(r);
    };
    read();
    // Committing here resizes only the dock, below the observed box, so the
    // clamp lands in the frame the window changed without an observer loop.
    // The title row is shrink-0 and sized by its content and the dock's width,
    // so the dock's new height never resizes it either.
    const observer = new ResizeObserver(() => flushSync(read));
    observer.observe(parent);
    if (rowRef.current) observer.observe(rowRef.current);
    return () => observer.disconnect();
  }, [root]);

  // Whether the latest measurement shows none of the terminal; it reads the
  // read() that ran earlier in this commit, before its state renders. The row
  // is read again here: a view draws its first row without resizing anything
  // observed, and a changed row re-renders the inert state to match.
  const terminalHiddenNow = useEffectEvent(() => {
    const m = measuredRef.current;
    if (m === null) return false;
    const row = drawnRowPx(termRef.current);
    if (row !== m.rowPx) {
      measuredRef.current = { ...m, rowPx: row };
      setRowPx(row);
    }
    return dockHeight(height, m.area - reserve, m.strip) - m.strip < row;
  });

  // Focus only for a gesture's mark (launch, restart, closed→open), after the
  // commit that opened the dock or mounted the new shell's view; a mount, a
  // re-key or an `<Activity>` show finds no mark and leaves focus alone. It
  // waits for the root, so the first launch decides on a measured area. A
  // dock showing none of the terminal gives the gesture's focus to the title
  // row's landing spot: a request would land in the hidden terminal.
  useLayoutEffect(() => {
    if (token === undefined || !open || !root) return;
    if (!consumeShellFocusRequest(session.id)) return;
    if (terminalHiddenNow()) landingRef.current?.focus({ preventScroll: true });
    else requestTerminalFocus(shellPtyId(session.id, token));
  }, [session.id, token, open, root]);

  const shown = dockHeight(height, room, strip);
  // Below one row the terminal area is clipped out but stays mounted, and
  // inert, so neither Tab nor a click reaches a shell nobody sees. Focus inside
  // it lands on the title row's silent spot on that edge only, in this layout
  // effect, before the browser's focus fixup (at its next rendering update)
  // would drop it to the page; a request still armed for the view is dropped.
  // Focus anywhere else stays put, and growing back moves nothing.
  const terminalHidden = open && shown - strip < rowPx;
  const wasHidden = useRef(terminalHidden);
  // A row drawn since the last read may still fit: the re-render that row
  // gives clears the edge instead.
  const rowFitsNow = useEffectEvent(() => {
    const row = drawnRowPx(termRef.current);
    if (row === rowPx || shown - strip < row) return false;
    if (measuredRef.current) measuredRef.current.rowPx = row;
    setRowPx(row);
    return true;
  });
  useLayoutEffect(() => {
    const was = wasHidden.current;
    wasHidden.current = terminalHidden;
    if (!terminalHidden || was || !root || rowFitsNow()) return;
    if (token !== undefined) cancelTerminalFocus(shellPtyId(session.id, token));
    const focused = document.activeElement;
    if (!root.contains(focused) || rowRef.current?.contains(focused)) return;
    landingRef.current?.focus({ preventScroll: true });
  }, [terminalHidden, root, session.id, token]);

  // Closing puts focus inside the dock (Hide, the terminal, the landing spot)
  // on the parent's reopen control, in this commit, before the closed root's
  // inert drops it to the page; focus anywhere else stays put.
  const wasOpen = useRef(open);
  const returnFocus = useEffectEvent(() => onCloseFocus?.());
  useLayoutEffect(() => {
    const was = wasOpen.current;
    wasOpen.current = open;
    if (open || !was || !root) return;
    if (root.contains(document.activeElement)) returnFocus();
  }, [open, root]);

  // Each change, from the commit that made it; a show replay reports nothing.
  const compact = launch !== null && open && shown < TOAST_LANE_PX;
  const reportedCompact = useRef(false);
  const reportCompact = useEffectEvent((value: boolean) =>
    onCompactChange?.(value),
  );
  useLayoutEffect(() => {
    if (reportedCompact.current === compact) return;
    reportedCompact.current = compact;
    reportCompact(compact);
  }, [compact]);

  // Nothing launched yet → render nothing (the parent's port popover gates a
  // container launch; a host launch is immediate).
  if (!launch) return null;

  const isContainer = session.isolation === "container";
  const portsTitle =
    isContainer && launch.ports.length > 0
      ? `Published ports: ${launch.ports.join(" ")}`
      : undefined;

  const onResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = shown;
    const onMove = (ev: MouseEvent) => {
      const fit = fitRef.current;
      const next = dockHeight(
        startH + (startY - ev.clientY),
        fit.room,
        fit.strip,
      );
      // A cramped area may show less than the minimum, but the preference
      // it records never goes below it.
      const preferred = clampPreferred(next);
      setHeight(preferred);
      lastHeight = preferred;
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const termKey = shellPtyId(session.id, launch.token);

  return (
    <div
      ref={setRoot}
      data-terminal-dock=""
      inert={!open}
      className="flex shrink-0 flex-col overflow-hidden border-t bg-background"
      style={{ height: open ? shown : 0 }}
    >
      {/* Drag-to-resize handle along the top edge. */}
      <div
        ref={handleRef}
        onMouseDown={onResizeStart}
        className="h-1 shrink-0 cursor-row-resize bg-border/60 transition-colors hover:bg-primary/50"
      />
      <div
        ref={rowRef}
        className="@container/dock-title flex shrink-0 items-center gap-1.5 px-2 py-1 text-[11px]"
      >
        {/* tabIndex/outline-none make this a silent landing spot for focus
            the hidden terminal area gives up. The row stays one line, so the
            strip's height never depends on the pane's width. The label carries
            the published ports at every width in its title alone: Chromium and
            WebKit expose a title beside a name from content as the
            description, so a second copy in the content would read them twice. */}
        <span
          ref={landingRef}
          tabIndex={-1}
          title={portsTitle}
          className="flex shrink-0 items-center gap-1.5 whitespace-nowrap outline-none"
        >
          <TerminalWindowIcon className="size-3.5 text-muted-foreground" />
          <span className="font-medium">Terminal</span>
          <span className="text-muted-foreground">
            {isContainer ? "· container" : "· worktree"}
          </span>
        </span>
        {/* Shown only where the row has room for at least one mapping (about
            343 px at 11 px JetBrains Mono: 16 padding, 151 label, 53 for 8ch,
            28 Restart, 47 Stop, 24 Hide, 24 gaps); 22rem keeps a margin. Below
            it the label's title holds the list. Hidden from screen readers,
            which read the label's title. */}
        {portsTitle && (
          <span
            aria-hidden
            className="hidden min-w-0 truncate font-mono text-muted-foreground @min-[22rem]/dock-title:block"
            title={portsTitle}
          >
            {launch.ports.join(" ")}
          </span>
        )}
        <Button
          size="icon-xs"
          variant="ghost"
          className="ml-1"
          onClick={onRestart}
          title={
            isContainer ? "Restart / reconnect the shell" : "Restart the shell"
          }
          aria-label={
            isContainer ? "Restart or reconnect the shell" : "Restart the shell"
          }
        >
          <ArrowClockwiseIcon />
        </Button>
        {isContainer && (
          <Button
            size="xs"
            variant="ghost"
            onClick={onStop}
            title="Stop the container (frees its ports)"
          >
            Stop
          </Button>
        )}
        <Button
          size="icon-xs"
          variant="ghost"
          className="ml-auto text-muted-foreground"
          onClick={() => onOpenChange(false)}
          title="Hide the terminal (toggle with the terminal hotkey)"
          aria-label="Hide terminal"
        >
          <XIcon />
        </Button>
      </div>
      <div
        ref={termRef}
        inert={terminalHidden}
        className="flex min-h-0 flex-1 flex-col"
      >
        <LazyTerminal
          key={termKey}
          sessionId={termKey}
          className="min-h-0 flex-1 px-1 pb-1"
          loadingName="the terminal"
        />
      </div>
    </div>
  );
}
