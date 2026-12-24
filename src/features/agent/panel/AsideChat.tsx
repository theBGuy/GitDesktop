import { type RefObject, useLayoutEffect, useRef } from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { Composer } from "@/features/agent/composer/Composer";
import { Announcer } from "@/features/agent/conversation/Announcer";
import { Opening } from "@/features/agent/conversation/Opening";
import { Timeline } from "@/features/agent/conversation/Timeline";
import { RequestDock } from "@/features/agent/requests/RequestDock";
import { useAgentStore } from "@/features/agent/store";
import { showSide } from "@/features/agent/store/index";
import { focusIsLost } from "@/lib/focus-lost";
import { useToastClearance } from "@/lib/use-toast-clearance";
import { cn } from "@/lib/utils";

export const BOX = "[data-agent-composer-input]";

/** One conversation beside a session: what was said, what needs an answer, and the box to go
 *  on in. */
export function AsideChat({
  id,
  parentId,
  prefix,
  owesBox,
}: {
  id: string;
  parentId: string;
  /** Said before its news, which the session's own stand beside. */
  prefix: string;
  /** Set = its box takes the focus once it shows. */
  owesBox?: RefObject<boolean>;
}) {
  useLayoutEffect(() => showSide(id), [id]);
  const repoPath = useAgentStore((s) => s.open[id]?.record.repoPath);
  const asks = useAgentStore((s) => (s.open[id]?.requests.length ?? 0) > 0);
  const dockRef = useRef<HTMLDivElement>(null);
  const isOpen = repoPath !== undefined;
  useToastClearance(dockRef, isOpen);
  useLayoutEffect(() => {
    if (!isOpen || !owesBox?.current) return;
    owesBox.current = false;
    if (focusIsLost()) landFocus(dockRef.current?.querySelector(BOX));
  }, [isOpen, owesBox]);
  return (
    <>
      {isOpen ? (
        <>
          <Timeline sessionId={id} asideOf={parentId} />
          <div
            ref={dockRef}
            data-agent-dock=""
            className="relative min-h-0 overflow-x-hidden overflow-y-auto border-t"
          >
            <div className={cn("px-4", asks && "pt-2.5")}>
              <RequestDock sessionId={id} asideOf={parentId} />
            </div>
            <Composer repoPath={repoPath} sessionId={id} asideOf={parentId} />
          </div>
        </>
      ) : (
        <Opening sessionId={id} />
      )}
      <Announcer sessionId={id} prefix={prefix} />
    </>
  );
}
