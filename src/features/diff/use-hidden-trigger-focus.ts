import { type RefObject, useLayoutEffect, useRef } from "react";

/**
 * Focus rescue for a popover whose trigger can be hidden by a container query.
 *
 * Closing below the query's threshold re-hides the trigger in the same commit,
 * so Base UI's focus-return lands on a display:none node and focus falls to
 * `<body>`. Attach `wrapRef` to the element the query hides and `controlsRef`
 * to a `tabIndex={-1}` neighbour that survives, then call
 * `returnFocusIfTriggerHidden` from the close arm of `onOpenChange`: it catches
 * exactly that case — `offsetParent === null` means the wrapper really went
 * away — and leaves the normal return-to-trigger alone at wider widths.
 * It moves only focus that was lost with the popup (on `<body>`, detached,
 * where it sat at the close, or inside the wrapper or landing spot), never
 * focus the user moved elsewhere after the close (an outside press).
 */
export function useHiddenTriggerFocus(): {
  wrapRef: RefObject<HTMLSpanElement | null>;
  controlsRef: RefObject<HTMLSpanElement | null>;
  returnFocusIfTriggerHidden: () => void;
} {
  const wrapRef = useRef<HTMLSpanElement>(null);
  const controlsRef = useRef<HTMLSpanElement>(null);
  const returnFocusIfTriggerHidden = () => {
    const atClose = document.activeElement;
    requestAnimationFrame(() => {
      if (wrapRef.current?.offsetParent !== null) return;
      const active = document.activeElement;
      const lost =
        active === null ||
        active === document.body ||
        active === atClose ||
        !active.isConnected ||
        wrapRef.current.contains(active) ||
        controlsRef.current?.contains(active) === true;
      if (lost) controlsRef.current?.focus();
    });
  };
  return { wrapRef, controlsRef, returnFocusIfTriggerHidden };
}

/**
 * Focus rescue for a mode swap that unmounts the control holding focus (a
 * palette-driven flip — the picker and options gear leave the cluster),
 * dropping focus to `<body>`; land it on `controlsRef`'s silent landing spot
 * instead. Change-only (prev-ref guard), so a mount can never steal focus
 * from elsewhere; `active` may also name the mode (a string), any change of
 * it counting. `heldFocusRef` narrows it to the true -> false edge while the
 * leaving control held focus (the caller keeps the flag), so an edge the user
 * didn't cause from that control never pulls focus off `<body>`.
 * `afterCommit` lands a microtask after the swap's commit, checking `<body>`
 * then: a composite item the same commit mounts (a Base UI `TabsList`
 * trigger) learns its roving index only after that commit, and one focused
 * sooner takes none, leaving its composite with no tab stop.
 */
export function useFocusOnControlsSwap(
  active: boolean | string,
  controlsRef: RefObject<HTMLElement | null>,
  heldFocusRef?: RefObject<boolean>,
  options?: { afterCommit?: boolean },
) {
  const prevRef = useRef(active);
  const afterCommit = options?.afterCommit ?? false;
  useLayoutEffect(() => {
    if (prevRef.current === active) return;
    prevRef.current = active;
    if (heldFocusRef !== undefined) {
      const held = heldFocusRef.current;
      heldFocusRef.current = false;
      if (active || !held) return;
    }
    if (afterCommit) {
      queueMicrotask(() => {
        if (document.activeElement === document.body)
          controlsRef.current?.focus();
      });
      return;
    }
    if (document.activeElement === document.body) controlsRef.current?.focus();
  }, [active, controlsRef, heldFocusRef, afterCommit]);
}
