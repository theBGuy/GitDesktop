/** Dialog body scrollers. `overflow-y-auto` makes overflow-x compute to `auto`,
 *  and in LTR the inline-start edge only clips (it can never scroll), so pad the
 *  box for the focus ring and pull it back by the same 4px — DialogContent's own
 *  p-4 absorbs the overhang, leaving content aligned with the pinned header.
 *  The bottom pair holds a last Checkbox, Radio or Switch's 8px hit-area
 *  overhang inside the box and pulls it back so layout doesn't move. */
export const DIALOG_SCROLL = "-mx-1 -mb-2 overflow-y-auto px-1 pb-2";

/** The same, for bodies whose shrink-to-fit content would otherwise let the
 *  vertical scrollbar's width tip them into a phantom horizontal one. */
export const DIALOG_SCROLL_X_HIDDEN =
  "-mx-1 -mb-2 overflow-x-hidden overflow-y-auto px-1 pb-2";

/** A ScrollArea filling a `flex flex-col` Dialog capped by `max-h-*` alone.
 *  The vendored viewport's `size-full` is 100% of an indefinite height, which
 *  never resolves, so the viewport grows to its content and nothing scrolls;
 *  as the root's only flex item it shrinks to the root instead. The bars and
 *  the corner take no flex space: Base UI 1.10.0 positions them `absolute`
 *  inline (scroll-area/scrollbar/ScrollAreaScrollbar.mjs:168,
 *  scroll-area/corner/ScrollAreaCorner.mjs:30). */
export const DIALOG_SCROLL_AREA_FILL =
  "flex min-h-0 flex-1 flex-col [&>[data-slot=scroll-area-viewport]]:min-h-0 [&>[data-slot=scroll-area-viewport]]:flex-1";
