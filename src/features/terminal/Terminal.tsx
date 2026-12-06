import "@xterm/xterm/css/xterm.css";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { TerminalDisplayFailure } from "@/features/terminal/LazyTerminal";
import {
  attachTerminalSession,
  requestTerminalFocus,
  retryTerminalDisplay,
  subscribeTerminalDisplay,
  terminalDisplay,
} from "@/features/terminal/sessions";

/**
 * Shows one terminal session (sessions.ts) in its host element. The view never
 * starts or stops a process, and focuses one only after its own Retry: mounting
 * attaches and unmounting detaches, so a re-key, a StrictMode replay or an
 * `<Activity>` hide leaves the process and its output untouched. An unknown id
 * renders the empty host. When xterm's chunk fails to load, the host shows that
 * failure with a Retry that reloads the display only.
 */
export function Terminal({
  sessionId,
  className,
}: {
  sessionId: string;
  className?: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const display = useSyncExternalStore(subscribeTerminalDisplay, () =>
    terminalDisplay(sessionId),
  );
  const failed = display !== "ok";
  const retrying = display === "retrying";

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    return attachTerminalSession(sessionId, host);
  }, [sessionId]);

  // A Retry that loads unmounts under the user's focus; the terminal it
  // revealed takes that focus instead of `<body>`. Read in the ref cleanup,
  // which React runs just before removing the node.
  const retryHeldFocus = useRef(false);
  const failureRef = useCallback(
    (node: HTMLDivElement | null) => () => {
      retryHeldFocus.current =
        node !== null && node.contains(document.activeElement);
    },
    [],
  );
  useLayoutEffect(() => {
    if (failed || !retryHeldFocus.current) return;
    retryHeldFocus.current = false;
    if (document.activeElement === document.body)
      requestTerminalFocus(sessionId);
  }, [failed, sessionId]);

  // The failure renders inside the host, which stays the element FitAddon
  // sizes to: a session showing it has no xterm element to place there.
  return (
    <div ref={hostRef} className={className}>
      {failed ? (
        <TerminalDisplayFailure
          ref={failureRef}
          sessionId={sessionId}
          retrying={retrying}
          onRetry={() => retryTerminalDisplay(sessionId)}
        />
      ) : null}
    </div>
  );
}
