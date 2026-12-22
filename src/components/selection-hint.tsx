import { XIcon } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import { InfoNote } from "@/components/info-note";
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { SnapshotMark } from "@/features/diff/snapshot-mark";
import {
  useFocusOnControlsSwap,
  useHiddenTriggerFocus,
} from "@/features/diff/use-hidden-trigger-focus";
import { formatBinding } from "@/lib/hotkeys/binding";
import { cn } from "@/lib/utils";

type SelectionNoun = "file" | "card" | "row";

const ADDITIVE_MODIFIER = formatBinding("mod");
const DISMISS_LABEL = "Don't show again";
// One sentence for every noun: the narrowest strip fits 24 characters.
const SHORT_SENTENCE = `${ADDITIVE_MODIFIER}-click selects more.`;

const fullSentence = (noun: SelectionNoun) =>
  `${ADDITIVE_MODIFIER}-click to select ${noun}s individually, Shift-click for a range.`;

// Shared by the real strip and its reservation, so both keep one box at every
// width. The condensed line's visible token stays out of here: under the query
// it would override the reservation's inherited `invisible` and paint it.
const STRIP_CLASS = "@max-[22rem]/selection-hint:py-0.5";
const LANDING_CLASS = "block outline-none";
const FULL_CLASS = "@max-[22rem]/selection-hint:hidden";
const CONDENSED_CLASS =
  "invisible flex size-0 min-w-0 flex-1 items-center gap-2 overflow-hidden @max-[22rem]/selection-hint:size-auto @max-[22rem]/selection-hint:overflow-visible";
const SHORT_CLASS = "min-w-0 flex-1 truncate";
const MORE_CLASS =
  "shrink-0 cursor-pointer font-medium whitespace-nowrap underline underline-offset-2 hover:no-underline";
const DISMISS_CLASS =
  "relative shrink-0 cursor-pointer font-medium whitespace-nowrap underline underline-offset-2 hover:no-underline @max-[22rem]/selection-hint:flex @max-[22rem]/selection-hint:size-6 @max-[22rem]/selection-hint:items-center @max-[22rem]/selection-hint:justify-center @max-[22rem]/selection-hint:no-underline";

const DISMISS_CONTENT = (
  <>
    <span className="@max-[22rem]/selection-hint:sr-only">{DISMISS_LABEL}</span>
    <XIcon
      aria-hidden
      className="hidden size-3.5 @max-[22rem]/selection-hint:block"
    />
  </>
);

/** The one-time tip on building a multi-selection. A strip under 22rem folds
 *  it to one line whose More popover holds the full text; the dismiss button
 *  turns into an icon there. */
export function SelectionHint({
  noun,
  shown,
  active,
  onDismiss,
  className,
}: {
  noun: SelectionNoun;
  /** Whether the strip is drawn. The component stays mounted either way: its
   *  focus sink outlives the strip. */
  shown: boolean;
  /** False while the tab holding it is hidden: More closes and forgets its
   *  open state. */
  active: boolean;
  /** Writes the caller's own setting; a rejection only means the hint shows
   *  again. */
  onDismiss: () => Promise<unknown>;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const live = shown && active;
  if (open && !live) setOpen(false);
  const { wrapRef, controlsRef, returnFocusIfTriggerHidden } =
    useHiddenTriggerFocus({ open: open && live, close: () => setOpen(false) });
  const rootRef = useRef<HTMLDivElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const sinkRef = useRef<HTMLSpanElement>(null);
  const heldFocusRef = useRef(false);
  useFocusOnControlsSwap(shown, sinkRef, heldFocusRef);
  // The only claim on focus, read in the commit that removes the strip: a
  // dismiss press can't make it, since the user may move on while its write
  // runs. The popup is a portal, so it is asked on its own.
  const readHeldFocus = () => {
    const focused = document.activeElement;
    heldFocusRef.current =
      rootRef.current?.contains(focused) === true ||
      popupRef.current?.contains(focused) === true;
  };
  const full = fullSentence(noun);
  return (
    <div ref={rootRef} className="@container/selection-hint relative shrink-0">
      {/* Outside the strip, to be still mounted in the commit that removes it. */}
      <SnapshotMark on={shown ? "shown" : "hidden"} read={readHeldFocus} />
      <span ref={sinkRef} tabIndex={-1} className="sr-only" />
      {shown ? (
        <InfoNote
          className={cn(className, STRIP_CLASS)}
          action={
            <button
              type="button"
              title={DISMISS_LABEL}
              onClick={() => {
                void onDismiss().catch(() => undefined);
              }}
              className={DISMISS_CLASS}
            >
              {DISMISS_CONTENT}
            </button>
          }
        >
          {/* A silent landing spot for focus when a widen hides More's
              trigger. The condensed line collapses in flow, never with
              display:none, so More still anchors its popup. */}
          <span ref={controlsRef} tabIndex={-1} className={LANDING_CLASS}>
            <span className={FULL_CLASS}>{full}</span>
            <span
              ref={wrapRef}
              className={cn(
                CONDENSED_CLASS,
                "@max-[22rem]/selection-hint:visible",
              )}
            >
              <span className={SHORT_CLASS}>{SHORT_SENTENCE}</span>
              <Popover
                open={open && live}
                onOpenChange={(next) => {
                  setOpen(next);
                  if (!next) returnFocusIfTriggerHidden();
                }}
              >
                <PopoverTrigger
                  render={
                    <button
                      type="button"
                      aria-label={`More about selecting several ${noun}s`}
                      className={MORE_CLASS}
                    />
                  }
                >
                  More
                </PopoverTrigger>
                <PopoverContent ref={popupRef} align="start">
                  <PopoverHeader>
                    <PopoverTitle>{`Select several ${noun}s`}</PopoverTitle>
                  </PopoverHeader>
                  <p className="leading-snug">{full}</p>
                </PopoverContent>
              </Popover>
            </span>
          </span>
        </InfoNote>
      ) : null}
    </div>
  );
}

/** The loading frame's reservation: the same box at every width, nothing
 *  visible or focusable. */
export function SelectionHintReserve({
  noun,
  className,
}: {
  noun: SelectionNoun;
  className?: string;
}) {
  return (
    <div className="@container/selection-hint shrink-0">
      <InfoNote
        reserve
        className={cn(className, STRIP_CLASS)}
        action={<span className={DISMISS_CLASS}>{DISMISS_CONTENT}</span>}
      >
        <span className={LANDING_CLASS}>
          <span className={FULL_CLASS}>{fullSentence(noun)}</span>
          <span className={CONDENSED_CLASS}>
            <span className={SHORT_CLASS}>{SHORT_SENTENCE}</span>
            <span className={MORE_CLASS}>More</span>
          </span>
        </span>
      </InfoNote>
    </div>
  );
}
