import { useEffect } from "react";
import { recountSession } from "@/features/agent/api";
import { isAtRest } from "./groups";
import { useAgentStore } from "./index";

const EVERY_MS = 15_000;

/** Has git look again at a session on screen that says "Not committed": its user can commit
 *  that in a terminal, and nothing tells of it. Goes on without the focus, since the terminal
 *  has it then. The answer comes with the session's row. */
export function useRecount(id: string | null) {
  const isLeft = useAgentStore((s) => {
    const summary = id === null ? undefined : s.summaries[id];
    return summary?.notCommitted !== undefined && isAtRest(summary);
  });
  useEffect(() => {
    if (id === null || !isLeft) return;
    // Nobody asked for it, and the next one can work.
    const recount = () => void recountSession(id).catch(() => undefined);
    recount();
    const timer = setInterval(recount, EVERY_MS);
    window.addEventListener("focus", recount);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", recount);
    };
  }, [id, isLeft]);
}
