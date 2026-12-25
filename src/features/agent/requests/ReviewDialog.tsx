import { type ReactNode, useCallback, useRef } from "react";
import { DIALOG_SCROLL_X_HIDDEN } from "@/components/dialog-scroll";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { Agent, Approval } from "@/features/agent/contract";
import { AGENT_LABEL } from "@/features/agent/words/copy";
import { cn } from "@/lib/utils";
import { CardNote, ignoreHeldPress } from "./card";
import { isRecent, useNote, watchDrawn } from "./use-card-sight";
import { Visible } from "./visible";

const JUST_OPENED = "This only just opened. Press again.";

/** The whole of a long request, with its yes behind the last line. */
export function ReviewDialog({
  open,
  onOpenChange,
  request,
  agent,
  buttons,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  request: Approval;
  agent: Agent;
  buttons: ReactNode;
  /** Its text below the title. */
  children: ReactNode;
}) {
  const { note, say } = useNote();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** Right behind the last line of the text. */
  const endRef = useRef<HTMLSpanElement>(null);
  const end = useRef<ReturnType<typeof watchDrawn> | null>(null);
  /** When it opened or changed its size, which puts the buttons elsewhere. */
  const movedAt = useRef(0);
  const attach = useCallback((node: HTMLDivElement) => {
    scrollRef.current = node;
    const moved = () => {
      movedAt.current = Date.now();
    };
    moved();
    const observer = new ResizeObserver(moved);
    observer.observe(node);
    if (endRef.current) end.current = watchDrawn(endRef.current, node);
    return () => {
      observer.disconnect();
      end.current?.stop();
    };
  }, []);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-agent-request-review=""
        initialFocus={scrollRef}
        className="flex max-h-[85vh] flex-col sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle className="pr-8">
            {`${AGENT_LABEL[agent]}'s whole request`}
          </DialogTitle>
        </DialogHeader>
        <div
          ref={attach}
          role="group"
          aria-label="The whole request"
          tabIndex={0}
          className={cn(
            DIALOG_SCROLL_X_HIDDEN,
            "relative min-h-0 flex-1 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
          )}
        >
          <div className="flex flex-col gap-2.5">
            <p className="leading-4 font-medium wrap-anywhere">
              <Visible text={request.title} />
            </p>
            {children}
            <div
              className="relative flex flex-wrap items-center gap-2 pt-1 pb-1"
              onKeyDown={ignoreHeldPress}
              onClickCapture={(e) => {
                const isQuiet = e.detail > 0 && isRecent(movedAt.current);
                if (!isQuiet && end.current?.isDrawn()) return;
                e.preventDefault();
                e.stopPropagation();
                say(JUST_OPENED);
              }}
            >
              <span
                ref={endRef}
                aria-hidden
                className="absolute inset-x-0 top-0 h-1"
              />
              {buttons}
              <CardNote note={note} />
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
