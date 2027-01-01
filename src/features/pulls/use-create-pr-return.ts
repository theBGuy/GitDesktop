import { type RefObject, useLayoutEffect, useRef } from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { focusIsLost, isRendered } from "@/lib/focus-lost";

/** Marks where focus goes when a create dialog closes over a page whose opener
 *  has gone, as an agent session's Create PR does once the pull request exists. */
const RETURN_SELECTOR = "[data-create-pr-return]";

/**
 * The `finalFocus` of a create dialog opened through the ui store: the element
 * that had focus at the open, or, when that one is gone, the first rendered
 * element that carries the mark. Undefined while not `active`, which leaves the
 * close to Base UI.
 *
 * The opener is recorded here because Base UI may miss it: the dialogs' seeds can
 * focus a field as it attaches, before Base UI looks at what had focus.
 */
export function useCreatePrReturn(
  popupRef: RefObject<HTMLElement | null>,
  open: boolean,
  active: boolean,
): (() => HTMLElement | boolean) | undefined {
  const openerRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  // Edge only: an `<Activity>` show runs this again with the dialog still open.
  useLayoutEffect(() => {
    const el = document.activeElement;
    if (open && !wasOpenRef.current)
      openerRef.current =
        el instanceof HTMLElement && el !== document.body ? el : null;
    wasOpenRef.current = open;
  }, [open]);
  if (!active) return undefined;
  return () => {
    // Focus that already moved on to something else keeps its place.
    if (!focusIsLost() && !popupRef.current?.contains(document.activeElement))
      return false;
    const opener = openerRef.current;
    if (opener?.isConnected && isRendered(opener)) return opener;
    const mark = Array.from(document.querySelectorAll(RETURN_SELECTOR)).find(
      isRendered,
    );
    if (mark === undefined) return true;
    // Landed here, not returned: Base UI would take a marked box's first
    // tabbable child, and an Enter still held would act in a marked field. Once
    // the popup is gone, since focus can't leave it before.
    queueMicrotask(() => {
      if (popupRef.current === null && focusIsLost()) landFocus(mark);
    });
    return false;
  };
}
