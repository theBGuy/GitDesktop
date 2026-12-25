/** The height cap of MarkdownEditor's long-form box (a description):
 *  window-relative, so a tall window gives a long draft room. */
export const LONG_FORM_MAX_H = "max-h-[60vh]";

/** The merge dialog's description cap at normal size: what is left of the
 *  dialog's 85vh, shared by the open boxes, so a long message doesn't push the
 *  delete option below them out of view, except in a window short enough for
 *  the 8rem floor to win. Everything but the boxes measured 318.5, 390.5 and
 *  442.5px in Chromium, with a three-line dialog description, two-line message
 *  footers and the delete option on one line.
 *  An open find bar's height (MERGE_FIND_ROW) comes off after that floor, so
 *  opening it adds no outer scrollbar until a box reaches its own min-height. */
export const MERGE_MESSAGE_MAX_H = {
  /** The one listed message, open. */
  single: "max-h-[calc(max(8rem,85vh-20rem)-var(--find-row,0px))]",
  /** Two listed, one of them open. */
  besideClosed: "max-h-[calc(max(8rem,85vh-24.5rem)-var(--find-row,0px))]",
  /** Two listed, both open. */
  both: "max-h-[calc(max(8rem,(85vh-28rem)/2)-var(--find-row,0px)/2)]",
} as const;

/** The gap between an open find bar and the first field of the dialog scroller
 *  below it: room for that field's focus ring, which the scroller would clip. */
export const FIND_BAR_GAP = "pt-3";

/** Goes on the merge dialog's pane while its find bar is open: the height the
 *  open bar costs, for MERGE_MESSAGE_MAX_H to subtract. The row is 2.25rem and
 *  its 1px border; under it the scroller trades `-mt-1 pt-1` for `mt-0` and
 *  FIND_BAR_GAP, 0.75rem more. */
export const MERGE_FIND_ROW = "[--find-row:calc(3rem+1px)]";

/** The `scrollTop` that shows the caret line spanning `caretTop` to
 *  `caretTop + caretHeight` (content pixels) in a box `clientHeight` tall: the
 *  line's top when it starts above the view, the least scroll that shows its
 *  bottom when it ends below, else `scrollTop` unchanged. */
export function scrollTopShowingCaret(
  scrollTop: number,
  clientHeight: number,
  caretTop: number,
  caretHeight: number,
): number {
  if (caretTop < scrollTop) return caretTop;
  const overshoot = caretTop + caretHeight - (scrollTop + clientHeight);
  return overshoot > 0 ? scrollTop + overshoot : scrollTop;
}
