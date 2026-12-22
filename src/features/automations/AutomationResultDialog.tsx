import { useLayoutEffect, useRef } from "react";
import { DIALOG_SCROLL_AREA_FILL } from "@/components/dialog-scroll";
import { Markdown } from "@/components/markdown/markdown";
import { RelativeTime } from "@/components/relative-time";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import { ReviewNotices } from "@/features/pulls/ReviewHistory";
import { useAutomationResults } from "@/lib/automations/results";
import { clipTitleFromText } from "@/lib/clip-title";
import { reviewNotices } from "@/lib/pulls/reviews-history";
import { parseableDate } from "@/lib/time";
import { useRetained } from "@/lib/use-retained";

const viewportOf = (popup: HTMLElement | null) =>
  popup?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]') ??
  null;

/**
 * Viewer for automated commit reviews, the one review target with no comment
 * surface of its own. Opened from the completion toast or the result's inbox
 * row (which reads the persisted copy after a restart); mounted once at the app
 * root, so a cross-repo notification can open it without a repo switch.
 */
export function AutomationResultDialog() {
  const openId = useAutomationResults((s) => s.openId);
  const setOpen = useAutomationResults((s) => s.setOpen);
  const result = useAutomationResults((s) =>
    s.results.find((r) => r.id === s.openId),
  );
  const shownResult = useRetained(result);
  const popupRef = useRef<HTMLDivElement>(null);
  const shownId = shownResult?.id;
  // The viewport this popup opened on, recorded at its initial focus: the
  // popup mounts after the commit that opens it, so no effect run sees it.
  const openedViewportRef = useRef<HTMLElement | null>(null);
  // One viewport serves every result, so each result starts at its top. On a
  // switch, focus in the body (a reused link) or dropped to the page with a
  // removed one moves to the viewport, before Base UI would restore it to the
  // last tabbable; an open leaves focus to initialFocus.
  useLayoutEffect(() => {
    if (shownId === undefined) return;
    const viewport = viewportOf(popupRef.current);
    if (!viewport) return;
    const switched = openedViewportRef.current === viewport;
    viewport.scrollTop = 0;
    const active = document.activeElement;
    if (active === viewport) return;
    const dropped = active === null || active === document.body;
    if ((active && viewport.contains(active)) || (switched && dropped))
      viewport.focus();
  }, [shownId]);

  return (
    <Dialog
      open={openId !== null && result !== undefined}
      onOpenChange={(open) => {
        if (!open) setOpen(null);
      }}
    >
      <DialogContent
        ref={popupRef}
        className="flex max-h-[80vh] flex-col sm:max-w-2xl"
        // The review's scroll viewport, not the first tabbable: arrows scroll at
        // once, and opening a dialog must never arm a link in the review.
        initialFocus={() => {
          openedViewportRef.current = viewportOf(popupRef.current);
          return openedViewportRef.current;
        }}
      >
        <DialogHeader>
          <DialogTitle className="pr-8">
            AI {shownResult?.mode === "security" ? "security audit" : "review"}
          </DialogTitle>
          {/* Clamped so a very long subject can't squeeze the review away; the
              full line shows on hover only when the clamp cut it. Keyed per
              result: the hover title is set imperatively, so a reused node
              would keep the previous result's. */}
          <DialogDescription
            key={shownId}
            className="line-clamp-3"
            onMouseEnter={clipTitleFromText}
          >
            {shownResult?.hash && (
              <>
                <span className="font-mono">
                  {shownResult.hash.slice(0, 7)}
                </span>
                {" · "}
              </>
            )}
            {shownResult?.subject}
            {shownResult && parseableDate(shownResult.createdAt) && (
              <>
                {" — "}
                <RelativeTime date={shownResult.createdAt} />
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        {/* Says in words what the tone shows — kept output is not a review. */}
        {shownResult?.phase === "error" && (
          <div className="flex items-center gap-2">
            <Badge
              variant="outline"
              className="shrink-0 border-warning/40 bg-warning/10 text-warning"
            >
              {shownResult.timedOut === true
                ? "Timed out — partial output"
                : "Stopped early"}
            </Badge>
            {typeof shownResult.error === "string" && shownResult.error && (
              <span
                className="min-w-0 truncate text-muted-foreground text-sm"
                onMouseEnter={clipTitleFromText}
              >
                {shownResult.error}
              </span>
            )}
          </div>
        )}
        {shownResult && <ReviewNotices notices={reviewNotices(shownResult)} />}
        <ScrollArea className={DIALOG_SCROLL_AREA_FILL}>
          {/* pe-3 clears the overlay scrollbar (10px, hit-testable). */}
          {shownResult && (
            <Markdown className="pe-3">{shownResult.text}</Markdown>
          )}
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}
