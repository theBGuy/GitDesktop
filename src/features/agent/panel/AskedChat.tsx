import { ArrowLeftIcon, TrashIcon } from "@phosphor-icons/react";
import { useLayoutEffect, useRef } from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { Button } from "@/components/ui/button";
import { endReason, heldFor, useAgentStore } from "@/features/agent/store";
import { discard } from "@/features/agent/store/actions";
import { closeAsked, useSideChats } from "@/features/agent/store/side";
import { agentShown, sessionLabel } from "@/features/agent/words/copy";
import { busyText } from "@/features/agent/words/status";
import { endHoldText } from "@/features/agent/words/timeline";
import { clipTitleFromText } from "@/lib/clip-title";
import { focusIsLost } from "@/lib/focus-lost";
import { AsideChat } from "./AsideChat";

/** The conversation of an agent that `parentId`'s agent asked, in place of the list it was
 *  opened from. */
export function AskedChat({ id, parentId }: { id: string; parentId: string }) {
  const summary = useAgentStore((s) => s.summaries[id]);
  const busy = useAgentStore((s) => s.busy[id] ?? null);
  const reason = useAgentStore((s) => endReason(s, id));
  const other = useAgentStore((s) => heldFor(s, id, endReason(s, id)));
  const isRead = useAgentStore((s) => id in s.open || id in s.openErrors);
  const isLanding = useSideChats((s) => s.landing === id);
  const paneRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);

  // On the way back at once, and on what waits for an answer when that can be shown.
  const isLanded = useRef(false);
  useLayoutEffect(() => {
    if (!isLanding) return;
    const back = backRef.current;
    const isMine = focusIsLost() || document.activeElement === back;
    if (!isLanded.current || isMine)
      landFocus(
        paneRef.current?.querySelector("[data-agent-request-card]") ?? back,
      );
    isLanded.current = !isRead;
    if (isRead) useSideChats.setState({ landing: null });
  }, [isLanding, isRead]);

  const title = summary
    ? `${agentShown(summary)}: ${sessionLabel(summary)}`
    : "";
  return (
    <div
      ref={paneRef}
      data-agent-pane=""
      className="flex min-h-0 flex-1 flex-col text-xs"
    >
      <div className="flex shrink-0 flex-wrap items-center border-b px-2 py-1">
        <Button
          ref={backRef}
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => closeAsked(parentId)}
        >
          <ArrowLeftIcon aria-hidden />
          Back to subagents
        </Button>
        <div className="flex min-w-0 flex-1 basis-48 items-center gap-1 pl-2.5">
          <h2
            dir="auto"
            onMouseEnter={clipTitleFromText}
            className="min-w-0 flex-1 truncate font-medium"
          >
            {title}
          </h2>
          <DisabledReasonButton
            size="icon-sm"
            variant="ghost"
            aria-label="Discard conversation"
            title="Discard conversation"
            disabled={(busy ?? reason) !== null}
            reason={
              busy ? busyText(busy) : reason && endHoldText(reason, other).long
            }
            onClick={() => void discard(id, { from: parentId, waits: true })}
          >
            <TrashIcon />
          </DisabledReasonButton>
        </div>
      </div>
      <AsideChat id={id} parentId={parentId} prefix="Another agent: " />
    </div>
  );
}
