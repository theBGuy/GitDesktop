/** Holds a detail view's header, strips and active body and scrolls them as one
 *  once their minimums exceed the pane; it is the hidden spans' positioned
 *  ancestor, and footer actions stay outside it. */
export const DETAIL_SCROLL_CLASS =
  "relative flex min-h-0 flex-1 flex-col overflow-y-auto";

/** What the active tab's body (or a detail's main content) keeps beside a tall
 *  header, on a zero basis so a long body never sizes itself to its content. */
export const DETAIL_BODY_MIN_CLASS = "min-h-64 flex-1";

/** Makes a body the `pane` size container its `short-pane:` utilities query, so
 *  they apply while it is under 40rem tall. Its height must come from its parent
 *  (flex, a fixed size), never its content: size containment zeroes that. */
export const SHORT_PANE_HOST_CLASS =
  "[container-type:size] [container-name:pane]";

/** Overflow values that clip a box on an axis: find-dom's `inView` clip set,
 *  restated because lib can't import from a feature. */
const CLIPS = /^(hidden|clip|auto|scroll|overlay)$/;

/** Puts a detail column back at its top left for a newly shown entity (its
 *  overflow-x computes to auto, so a narrow pane scrolls sideways too), then
 *  moves the column alone (never an ancestor, as `scrollIntoView` would) the
 *  least that shows a focused descendant a child's landing already placed, on
 *  each axis: its box as clipped by the scrollers between it and the column,
 *  start-aligned when larger than the column, and left at the origin when
 *  nothing of it shows. */
export function resetDetailColumn(column: HTMLElement | null): void {
  if (!column) return;
  column.scrollTop = 0;
  column.scrollLeft = 0;
  const doc = column.ownerDocument;
  const view = doc.defaultView;
  const focused = doc.activeElement;
  if (!view || !focused || focused === column || !column.contains(focused))
    return;
  const box = focused.getBoundingClientRect();
  let { top, bottom, left, right } = box;
  for (
    let el = focused.parentElement;
    el && el !== column;
    el = el.parentElement
  ) {
    const style = view.getComputedStyle(el);
    const clipsY = CLIPS.test(style.overflowY);
    const clipsX = CLIPS.test(style.overflowX);
    if (!clipsY && !clipsX) continue;
    const rect = el.getBoundingClientRect();
    if (clipsY) {
      const clipTop = rect.top + el.clientTop;
      top = Math.max(top, clipTop);
      bottom = Math.min(bottom, clipTop + el.clientHeight);
    }
    if (clipsX) {
      const clipLeft = rect.left + el.clientLeft;
      left = Math.max(left, clipLeft);
      right = Math.min(right, clipLeft + el.clientWidth);
    }
  }
  if (box.height > 0 ? bottom <= top : bottom < top) return;
  if (box.width > 0 ? right <= left : right < left) return;
  const rect = column.getBoundingClientRect();
  column.scrollTop += overshoot(
    top,
    bottom,
    rect.top + column.clientTop,
    column.clientHeight,
  );
  column.scrollLeft += overshoot(
    left,
    right,
    rect.left + column.clientLeft,
    column.clientWidth,
  );
}

/** How far a just-reset column moves on one axis to show `[start, end]` in its
 *  client box from `viewStart`, `size` long. */
function overshoot(
  start: number,
  end: number,
  viewStart: number,
  size: number,
): number {
  // Before the start can't happen right after the reset; a guard, not a case.
  if (start < viewStart || end <= viewStart + size) return 0;
  return end - start > size ? start - viewStart : end - (viewStart + size);
}
