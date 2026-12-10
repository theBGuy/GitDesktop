/** The height cap of MarkdownEditor's long-form box (a description):
 *  window-relative, so a tall window gives a long draft room. */
export const LONG_FORM_MAX_H = "max-h-[60vh]";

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

/** Whether the caret line spanning `caretTop` to `caretTop + caretHeight`
 *  (content pixels) lies wholly inside a box `clientHeight` tall scrolled to
 *  `scrollTop`. */
export function caretLineVisible(
  scrollTop: number,
  clientHeight: number,
  caretTop: number,
  caretHeight: number,
): boolean {
  return (
    caretTop >= scrollTop && caretTop + caretHeight <= scrollTop + clientHeight
  );
}
