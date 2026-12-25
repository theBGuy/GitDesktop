/** Whether the column sits at its bottom, where streamed output keeps it. */
export function atColumnBottom(scroller: HTMLElement): boolean {
  return (
    scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48
  );
}
