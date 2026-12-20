import { Popover } from "@base-ui/react/popover";
import {
  ArrowClockwiseIcon,
  TerminalWindowIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { usePanelPortalContainer } from "@/components/panel-portal";
import { Button } from "@/components/ui/button";
import type { AgentSession } from "@/features/sessions/store";
import { cn } from "@/lib/utils";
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

/** One React key per entry: a port typed twice stays two rows, its later
 *  occurrences keyed by the port, a space and the count, since parsePorts
 *  never leaves a space in a port. */
function occurrenceKeys(ports: readonly string[]): string[] {
  const seen = new Map<string, number>();
  return ports.map((port) => {
    const n = (seen.get(port) ?? 0) + 1;
    seen.set(port, n);
    return n > 1 ? `${port} ${n}` : port;
  });
}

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
  // The title row's label: the ports button, or a silent span without ports.
  const landingRef = useRef<HTMLElement | null>(null);
  const setLanding = (el: HTMLElement | null) => {
    landingRef.current = el;
  };
  const termRef = useRef<HTMLDivElement>(null);
  const portalContainer = usePanelPortalContainer();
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

  // xterm 6's DOM renderer sizes rows with inline styles that resize nothing
  // observed, and its rows arrive inside the element it appends to the view's
  // host (DomRenderer.ts `_updateDimensions`; CoreBrowserTerminal.ts `open`).
  useLayoutEffect(() => {
    const box = termRef.current;
    if (!root || !box) return;
    // Cheap per record (xterm's viewport writes styles while output scrolls):
    // state is set only when the padded row changes.
    const rowChanged = () => {
      const m = measuredRef.current;
      const row = drawnRowPx(box);
      if (m === null || row === m.rowPx) return;
      measuredRef.current = { ...m, rowPx: row };
      flushSync(() => setRowPx(row));
    };
    const styles = new MutationObserver(rowChanged);
    styles.observe(box, {
      subtree: true,
      attributes: true,
      attributeFilter: ["style"],
    });
    // Child changes of the box and of each host only: a text render replaces
    // row children every frame.
    const arrivals = new MutationObserver(() => {
      watchHosts();
      rowChanged();
    });
    const watchHosts = () => {
      arrivals.disconnect();
      arrivals.observe(box, { childList: true });
      for (const host of box.children) {
        arrivals.observe(host, { childList: true });
      }
    };
    watchHosts();
    return () => {
      styles.disconnect();
      arrivals.disconnect();
    };
  }, [root]);

  // Whether the latest measurement shows none of the terminal; it reads the
  // read() that ran earlier in this commit, before its state renders. The row
  // is read again here: one drawn in this task is not delivered yet.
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

  // A gesture's request held for the commit after the one that consumed its
  // mark, while this commit's terminal is still inert: a browser refuses focus
  // there, and the request is spent at once. Declared before the gesture's
  // effect so it never runs in the commit that set it; it lives exactly one
  // commit, and a collapse, a new shell or a hide drops it.
  const carriedFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = carriedFocus.current;
    if (id === null) return;
    carriedFocus.current = null;
    if (!open || token === undefined || id !== shellPtyId(session.id, token))
      return;
    if (!termRef.current?.hasAttribute("inert")) requestTerminalFocus(id);
    else landingRef.current?.focus({ preventScroll: true });
  });
  useLayoutEffect(
    () => () => {
      carriedFocus.current = null;
    },
    [],
  );

  // Focus only for a gesture's mark (launch, restart, closed→open), after the
  // commit that opened the dock or mounted the new shell's view; a mount, a
  // re-key or an `<Activity>` show finds no mark and leaves focus alone. It
  // waits for the root, so the first launch decides on a measured area. A
  // dock showing none of the terminal gives the gesture's focus to the title
  // row's landing spot: a request would land in the hidden terminal. A
  // terminal the fresh measure shows but this commit rendered inert gets the
  // request carried (above).
  useLayoutEffect(() => {
    if (token === undefined || !open || !root) return;
    if (!consumeShellFocusRequest(session.id)) return;
    const id = shellPtyId(session.id, token);
    if (terminalHiddenNow()) landingRef.current?.focus({ preventScroll: true });
    else if (termRef.current?.hasAttribute("inert")) carriedFocus.current = id;
    else requestTerminalFocus(id);
  }, [session.id, token, open, root]);

  const shown = dockHeight(height, room, strip);
  // Below one row the terminal stays mounted but fully clipped and inert: the
  // dock's overflow clip alone leaves what fits of the first row painted, and
  // `invisible` would let a Retry Button's transition-all keep it painted
  // through the transition (visibility inherits); neither Tab nor a click may
  // reach a shell nobody can use. Focus inside it lands on the title row's
  // label on that edge only, in this layout effect, before the browser's focus
  // fixup (at its next rendering update) would drop it to the page; a request
  // still armed for the view is dropped. Focus anywhere else stays put, and
  // growing back moves nothing but the request a gesture carried into that
  // commit (above).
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
  // or its ports popup on the parent's reopen control, in this commit, before
  // the closed root's inert drops it to the page (the popup would hand it to
  // the inert label); focus anywhere else stays put.
  const wasOpen = useRef(open);
  const portsPopupRef = useRef<HTMLDivElement>(null);
  const returnFocus = useEffectEvent(() => onCloseFocus?.());
  useLayoutEffect(() => {
    const was = wasOpen.current;
    wasOpen.current = open;
    if (open || !was || !root) return;
    const focused = document.activeElement;
    if (root.contains(focused) || portsPopupRef.current?.contains(focused))
      returnFocus();
  }, [open, root]);

  // The ports popover is open for one shell (its pty id) and only while the
  // dock is: its portalled popup would outlive a closed dock, a replaced shell
  // or a Stop, and a reopen starts closed.
  const [portsFor, setPortsFor] = useState<string | null>(null);
  if (!open && portsFor !== null) setPortsFor(null);

  // Nothing launched yet → render nothing (the parent's port popover gates a
  // container launch; a host launch is immediate).
  if (!launch) return null;

  const isContainer = session.isolation === "container";
  const portsTitle =
    isContainer && launch.ports.length > 0
      ? `Requested ports: ${launch.ports.join(" ")}`
      : undefined;
  const portKeys = occurrenceKeys(launch.ports);
  const termKey = shellPtyId(session.id, launch.token);
  const portsOpen = open && portsTitle !== undefined && portsFor === termKey;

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

  const label = (
    <>
      <TerminalWindowIcon className="size-3.5 text-muted-foreground" />
      <span className="font-medium">Terminal</span>
      <span className="text-muted-foreground">
        {isContainer ? "· container" : "· worktree"}
      </span>
    </>
  );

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
        {/* The label is where focus the hidden terminal area gives up lands.
            With requested ports it is the button that opens their list, so the
            list is a Tab away at every width; otherwise a silent spot
            (tabIndex -1). The row stays one line, so the strip's height never
            depends on the pane's width: the button's padding is cancelled by
            an equal negative margin, and its focus line is an inset outline
            (no layout; forced colors keep it) beside the Buttons' shadow ring. */}
        {portsTitle ? (
          <Popover.Root
            open={portsOpen}
            onOpenChange={(next) => setPortsFor(next ? termKey : null)}
          >
            <Popover.Trigger
              ref={setLanding}
              aria-label="Terminal · container"
              className="-mx-1 flex shrink-0 items-center gap-1.5 px-1 whitespace-nowrap outline-none hover:bg-muted focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring focus-visible:ring-1 focus-visible:ring-ring/50 aria-expanded:bg-muted"
            >
              {label}
            </Popover.Trigger>
            <Popover.Portal container={portalContainer}>
              <Popover.Positioner
                side="top"
                align="start"
                sideOffset={6}
                className="isolate z-50"
              >
                <Popover.Popup
                  ref={portsPopupRef}
                  className="max-w-80 bg-popover p-3 text-popover-foreground shadow-md ring-1 ring-foreground/10"
                >
                  {/* The launch's ports, not a live mapping: the dock never
                      learns whether the container published them. */}
                  <Popover.Title className="mb-2 text-xs font-medium">
                    Requested ports
                  </Popover.Title>
                  {/* A tab stop, since WebKit can't focus a scroller by
                      itself; its focus line sits outside the list's text. */}
                  <ul
                    tabIndex={0}
                    className="relative max-h-60 overflow-y-auto font-mono text-xs break-all outline-none focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
                  >
                    {launch.ports.map((port, i) => (
                      <li key={portKeys[i]}>{port}</li>
                    ))}
                  </ul>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        ) : (
          <span
            ref={setLanding}
            tabIndex={-1}
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap outline-none"
          >
            {label}
          </span>
        )}
        {/* Shown only where the row has room for at least one mapping (about
            343 px at 11 px JetBrains Mono: 16 padding, 151 label, 53 for 8ch,
            28 Restart, 47 Stop, 24 Hide, 24 gaps); 22rem keeps a margin. Below
            it the label's popover holds the list. Hidden from screen readers,
            which reach the list through the label. */}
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
        className={cn(
          "flex min-h-0 flex-1 flex-col",
          terminalHidden && "[clip-path:inset(50%)]",
        )}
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
