import { XIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { InfoNote } from "@/components/info-note";
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { formatBinding } from "@/lib/hotkeys/binding";
import { useHiddenTriggerFocus } from "./use-hidden-trigger-focus";

// The additive-drag modifier, derived per platform (never a hardcoded key):
// Cmd on macOS, Ctrl elsewhere — Ctrl-click is the secondary click on macOS.
const ADDITIVE_MODIFIER = formatBinding("mod");

/** The drag-the-line-numbers hint over the staging view. A pane under 28rem
 *  folds it to one line whose More popover holds the full text; the dismiss
 *  button turns into an icon there. */
export function LineStageHint({
  staged,
  selectionBinding,
  interactive,
  onDismiss,
}: {
  staged: boolean;
  selectionBinding: string | null;
  /** False while the slot is held: More closes and forgets its open state. */
  interactive: boolean;
  /** Whether focus sat inside the strip at the press, for the owner's rescue. */
  onDismiss: (focusInStrip: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  if (open && !interactive) setOpen(false);
  const { wrapRef, controlsRef, returnFocusIfTriggerHidden } =
    useHiddenTriggerFocus({
      open: open && interactive,
      close: () => setOpen(false),
    });
  const verb = staged ? "unstage" : "stage";
  const full = (
    <>
      Drag across the line numbers to {verb} just those lines, added and removed
      alike. Hold Shift while dragging to take one side of a change, or{" "}
      {ADDITIVE_MODIFIER} to add to the selection.
      {selectionBinding !== null && (
        <>
          {" "}
          Press {formatBinding(selectionBinding)} to {verb} the selection.
        </>
      )}
    </>
  );
  return (
    <InfoNote
      // Top-aligned while the full text shows, so the dismiss button keeps to
      // the strip's first line however far the text wraps.
      className="items-start @max-[28rem]/staging-pane:items-center @max-[28rem]/staging-pane:py-0.5"
      action={
        <button
          type="button"
          title="Don't show again"
          onClick={(e) =>
            onDismiss(
              e.currentTarget.parentElement?.contains(document.activeElement) ??
                false,
            )
          }
          className="relative shrink-0 cursor-pointer font-medium whitespace-nowrap underline underline-offset-2 hover:no-underline @max-[28rem]/staging-pane:flex @max-[28rem]/staging-pane:size-6 @max-[28rem]/staging-pane:items-center @max-[28rem]/staging-pane:justify-center @max-[28rem]/staging-pane:no-underline"
        >
          <span className="@max-[28rem]/staging-pane:sr-only">
            Don't show again
          </span>
          <XIcon
            aria-hidden
            className="hidden size-3.5 @max-[28rem]/staging-pane:block"
          />
        </button>
      }
    >
      {/* A silent landing spot for focus when More's trigger goes hidden.
          The strip follows the pane's width alone: a widen collapses the
          condensed line (out of flow, zero size, invisible, never
          display:none, so More still anchors its popup) and closes More at
          that resize, never under a later press. */}
      <span ref={controlsRef} tabIndex={-1} className="block outline-none">
        <span className="@max-[28rem]/staging-pane:hidden">{full}</span>
        <span
          ref={wrapRef}
          className="invisible absolute flex size-0 min-w-0 flex-1 items-center gap-2 overflow-hidden @max-[28rem]/staging-pane:visible @max-[28rem]/staging-pane:static @max-[28rem]/staging-pane:size-auto @max-[28rem]/staging-pane:overflow-visible"
        >
          <span className="min-w-0 flex-1 truncate">
            Drag line numbers to select lines to {verb}.
          </span>
          <Popover
            open={open && interactive}
            onOpenChange={(next) => {
              setOpen(next);
              if (!next) returnFocusIfTriggerHidden();
            }}
          >
            <PopoverTrigger
              render={
                <button
                  type="button"
                  aria-label="More about line staging"
                  className="shrink-0 cursor-pointer font-medium whitespace-nowrap underline underline-offset-2 hover:no-underline"
                />
              }
            >
              More
            </PopoverTrigger>
            <PopoverContent align="start">
              <PopoverHeader>
                <PopoverTitle>
                  {staged ? "Unstage lines" : "Stage lines"}
                </PopoverTitle>
              </PopoverHeader>
              <p className="leading-snug">{full}</p>
            </PopoverContent>
          </Popover>
        </span>
      </span>
    </InfoNote>
  );
}
