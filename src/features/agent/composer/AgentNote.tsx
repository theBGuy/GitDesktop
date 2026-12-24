import { useCallback } from "react";
import type { Agent } from "@/features/agent/contract";
import { cn } from "@/lib/utils";
import { noteRead } from "./notes-read";

/** At a fractional zoom a line that is shown whole reports a little less than 1. */
const WHOLE = 0.97;

/** What an agent says about itself, in full. It counts as read once all of it stood on the
 *  screen. */
export function AgentNote({
  agent,
  text,
  className,
}: {
  agent: Agent;
  text: string;
  className?: string;
}) {
  const ref = useCallback(
    (node: HTMLParagraphElement) => {
      const observer = new IntersectionObserver(
        (entries) => {
          if ((entries.at(-1)?.intersectionRatio ?? 0) < WHOLE) return;
          noteRead(agent, [text]);
          observer.disconnect();
        },
        { threshold: WHOLE },
      );
      observer.observe(node);
      return () => observer.disconnect();
    },
    [agent, text],
  );
  return (
    <p ref={ref} className={cn("text-[11px] text-pretty", className)}>
      {text}
    </p>
  );
}
