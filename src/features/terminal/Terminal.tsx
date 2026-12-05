import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef } from "react";
import { attachTerminalSession } from "@/features/terminal/sessions";

/**
 * Shows one terminal session (sessions.ts) in its host element. The view never
 * starts, stops or focuses a process: mounting attaches and unmounting
 * detaches, so a re-key, a StrictMode replay or an `<Activity>` hide leaves the
 * process and its output untouched. An unknown id renders the empty host.
 */
export function Terminal({
  sessionId,
  className,
}: {
  sessionId: string;
  className?: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    return attachTerminalSession(sessionId, host);
  }, [sessionId]);

  return <div ref={hostRef} className={className} />;
}
