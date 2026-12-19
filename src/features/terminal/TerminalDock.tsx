import {
  ArrowClockwiseIcon,
  TerminalWindowIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import type { AgentSession } from "@/features/sessions/store";
import { LazyTerminal } from "./LazyTerminal";
import {
  consumeShellFocusRequest,
  shellPtyId,
  type TerminalLaunch,
} from "./session-shells";
import { requestTerminalFocus } from "./sessions";

// The view loads lazily (LazyTerminal) so xterm.js and its CSS stay off the
// startup bundle and load only the first time a session opens a shell.
// TerminalDock itself (and its cheap `if (!launch) return null` gate) stays
// eager so sessions that never launch a terminal pull in none of that graph.

// The preferred dock height, kept across open/close within a session (not across
// restart); the window only ever clamps what is shown, never this.
let lastHeight = 260;
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 640;

/** The shown dock height: `preferred` within [120, 640], further capped at the
 *  `room` the column above leaves it (never below 120). `room` null means the
 *  area has not been measured yet. */
export function dockHeight(preferred: number, room: number | null): number {
  const h = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, preferred));
  if (room === null) return h;
  return Math.min(h, Math.max(MIN_HEIGHT, Math.floor(room)));
}

/**
 * The integrated-terminal bottom dock for a session — a resizable, collapsible
 * panel that shows the session's shell (session-shells.ts) in one
 * {@link LazyTerminal}. It's a *controlled* renderer: the parent owns the launch and
 * the open/collapse state. A collapsed dock keeps its view mounted at height 0,
 * so closing it never unmounts a focused control. `onRestart` re-runs the shell
 * (reconnecting into a still-up container); `onStop` tears the container down
 * (container sessions only).
 *
 * Its parent must be the box it shares with the column above it, holding
 * nothing else in flow: the dock reads that box's height as its area and shows
 * at most the area less `reserve`, the room the column above keeps.
 */
export function TerminalDock({
  session,
  open,
  onOpenChange,
  launch,
  onRestart,
  onStop,
  reserve = 0,
}: {
  session: AgentSession;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  launch: TerminalLaunch | null;
  onRestart: () => void;
  onStop: () => void;
  /** Pixels the column above the dock keeps out of the shared area. */
  reserve?: number;
}) {
  const [height, setHeight] = useState(lastHeight);
  const token = launch?.token;
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  // The last non-zero area: a hidden `<Activity>` or an unlaid-out box reads 0,
  // which is no real size.
  const [area, setArea] = useState<number | null>(null);
  const room = area === null ? null : area - reserve;
  // A drag's listeners outlive the render that started it, and the room can
  // shrink mid-drag (the reply bar grows, the window resizes), so each move
  // reads the live room through this ref.
  const roomRef = useRef(room);
  useLayoutEffect(() => {
    roomRef.current = room;
  });

  useLayoutEffect(() => {
    const parent = root?.parentElement;
    if (!parent) return;
    const read = () => {
      const h = parent.clientHeight;
      if (h > 0) setArea(h);
    };
    read();
    // Committing here resizes only the dock, below the observed box, so the
    // clamp lands in the frame the window changed without an observer loop.
    const observer = new ResizeObserver(() => flushSync(read));
    observer.observe(parent);
    return () => observer.disconnect();
  }, [root]);

  // Focus only for a gesture's mark (launch, restart, closed→open), after the
  // commit that opened the dock or mounted the new shell's view; a mount, a
  // re-key or an `<Activity>` show finds no mark and leaves focus alone.
  useLayoutEffect(() => {
    if (token === undefined || !open) return;
    if (!consumeShellFocusRequest(session.id)) return;
    requestTerminalFocus(shellPtyId(session.id, token));
  }, [session.id, token, open]);

  // Nothing launched yet → render nothing (the parent's port popover gates a
  // container launch; a host launch is immediate).
  if (!launch) return null;

  const isContainer = session.isolation === "container";
  const shown = dockHeight(height, room);

  const onResizeStart = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = shown;
    const onMove = (ev: MouseEvent) => {
      const next = dockHeight(startH + (startY - ev.clientY), roomRef.current);
      setHeight(next);
      lastHeight = next;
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
      className="flex shrink-0 flex-col overflow-hidden border-t bg-background"
      style={{ height: open ? shown : 0 }}
    >
      {/* Drag-to-resize handle along the top edge. */}
      <div
        onMouseDown={onResizeStart}
        className="h-1 shrink-0 cursor-row-resize bg-border/60 transition-colors hover:bg-primary/50"
      />
      <div className="flex shrink-0 items-center gap-1.5 px-2 py-1 text-[11px]">
        <TerminalWindowIcon className="size-3.5 text-muted-foreground" />
        <span className="font-medium">Terminal</span>
        <span className="text-muted-foreground">
          {isContainer ? "· container" : "· worktree"}
        </span>
        {isContainer && launch.ports.length > 0 && (
          <span
            className="font-mono text-muted-foreground"
            title="Published ports"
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
      <LazyTerminal
        key={termKey}
        sessionId={termKey}
        className="min-h-0 flex-1 px-1 pb-1"
        loadingName="the terminal"
      />
    </div>
  );
}
