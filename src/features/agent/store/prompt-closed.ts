import { DIALOG_CLAIM_MS } from "@/lib/focus-lost";
import { useConfirm } from "@/lib/stores/confirm";

/** Resolves once the prompt has given focus back, so a landing after it holds. `before` is
 *  the `closesCompleted` of when it was asked. */
export function promptClosed(before: number): Promise<void> {
  return new Promise((resolve) => {
    const settle = () => {
      stop();
      clearTimeout(bound);
      // Its focus return runs right after it reports.
      setTimeout(resolve);
    };
    const bound = setTimeout(settle, DIALOG_CLAIM_MS);
    const stop = useConfirm.subscribe((state) => {
      if (state.closesCompleted !== before) settle();
    });
    if (useConfirm.getState().closesCompleted !== before) settle();
  });
}

/** The last prompt from its answer until it has closed: its buttons work that long. */
let closing: { before: number; since: number } | null = null;
useConfirm.subscribe(({ request, closesCompleted }, was) => {
  if (request || closesCompleted !== was.closesCompleted) closing = null;
  else if (was.request)
    closing = { before: closesCompleted, since: performance.now() };
});

/** For a question that comes a while after its press: a new one would take the place of an
 *  open prompt, and the key meant for that one. Resolves after an answer or a close; then ask
 *  here again, and look again at what the question is about. Null = ask at once, in this same
 *  task. */
export function promptAhead(): Promise<void> | null {
  const { request } = useConfirm.getState();
  if (request)
    return new Promise((resolve) => {
      const stop = useConfirm.subscribe((state) => {
        if (state.request === request) return;
        stop();
        resolve();
      });
    });
  // Without a dialog on the page nothing reports the close.
  return closing && performance.now() - closing.since < DIALOG_CLAIM_MS
    ? promptClosed(closing.before)
    : null;
}
