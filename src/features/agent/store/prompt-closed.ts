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
