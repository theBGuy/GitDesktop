import {
  type RefCallback,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
} from "react";
import { flushSync } from "react-dom";

/** The popup the wrapper's trigger names in `aria-controls` (Base UI's popover
 *  and menu triggers), which it carries only while the popup is open. */
function popupOf(wrap: HTMLElement): HTMLElement | null {
  const id = wrap
    .querySelector("[aria-controls]")
    ?.getAttribute("aria-controls");
  return id ? document.getElementById(id) : null;
}

/** The open popup, else the one `seen` last kept while it stays mounted. */
function knownPopup(
  wrap: HTMLElement,
  seen: RefObject<HTMLElement | null>,
): HTMLElement | null {
  const live = popupOf(wrap);
  if (live !== null) seen.current = live;
  else if (seen.current?.isConnected === false) seen.current = null;
  return seen.current;
}

/** Whether the query hides the wrapper: collapsed (zero size,
 *  `visibility: hidden`, so its trigger still anchors a popup) or, for an
 *  ancestor's `display: none`, not laid out at all. */
function isHidden(wrap: HTMLElement): boolean {
  return (
    wrap.offsetParent === null || getComputedStyle(wrap).visibility === "hidden"
  );
}

/** Whether focus is lost with the wrapper hidden: on nothing or `<body>`,
 *  detached, inside the hidden wrapper, on the landing spot itself, or inside
 *  the popup (still mounted while it animates out). */
function focusLost(
  wrap: HTMLElement,
  landing: HTMLElement | null,
  popup: HTMLElement | null,
): boolean {
  const active = document.activeElement;
  return (
    active === null ||
    active === document.body ||
    !active.isConnected ||
    wrap.contains(active) ||
    active === landing ||
    popup?.contains(active) === true
  );
}

/** The inline properties that take a popup off screen at once for a close
 *  the resize caused. The popup's `duration-100` leaves `transition-property`
 *  at `all`, so the hide would itself transition unless transitions are off
 *  too. Neither Base UI nor the vendored popup writes these on a close, so
 *  React's style updates leave them in place until the popup unmounts. */
const SKIP_EXIT = {
  animation: "none",
  "transition-property": "none",
  visibility: "hidden",
} as const;

function markSkipExit(popup: HTMLElement) {
  for (const [name, value] of Object.entries(SKIP_EXIT))
    popup.style.setProperty(name, value);
}

/** Visibility comes back first, with transitions still off and style
 *  flushed, so the reopen never transitions it: a popup still turning
 *  visible takes no initial focus. */
function clearSkipExit(popup: HTMLElement) {
  popup.style.removeProperty("visibility");
  void getComputedStyle(popup).visibility;
  popup.style.removeProperty("transition-property");
  popup.style.removeProperty("animation");
}

/** A frame after a close, lands lost focus while the wrapper is hidden. */
function landLostFocusNextFrame(
  wrap: HTMLElement,
  landingRef: RefObject<HTMLElement | null>,
  popup: HTMLElement | null,
) {
  requestAnimationFrame(() => {
    if (!isHidden(wrap)) return;
    if (focusLost(wrap, landingRef.current, popup)) landingRef.current?.focus();
  });
}

/**
 * Keeps a popover whose trigger a container query hides from outliving its
 * trigger, and keeps focus out of the hidden part.
 *
 * The query hides the wrapper by collapsing it, never with `display: none`:
 * zero size and `visibility: hidden`, so its trigger leaves the tab order and
 * the accessibility tree but stays a valid anchor, and a popup opened or
 * closing against it stays at the wrapper's place (a display:none trigger
 * would put it at the window's corner). The wrapper stays in flow, a negative
 * margin taking back any flex gap: a query that also moved it out of flow left
 * WebKit on macOS laying its parent out at the old width once it returned.
 *
 * Attach `wrapRef` to that wrapper and `controlsRef` to a focusable neighbour
 * that survives: a `tabIndex={-1}` landing spot, or the control that takes the
 * hidden one's place. Pass the popup's controlled `open` and a `close` that
 * sets it false; a wrapper with no popup passes a constant false. The layout
 * follows the pane's width alone, so a resize that hides the wrapper (seen by a
 * ResizeObserver on it, as its box collapses) closes the popup right then and
 * lands focus on `controlsRef` when focus was in the wrapper or the popup and
 * is now lost. Engines differ when a focused node is hidden: focus may stay on
 * it with no event, or blur to `<body>` with a focusout whose `relatedTarget`
 * is null; a focusout to nowhere counts as leaving only while the wrapper is
 * still shown. A resize that finds the popup still fading out of an earlier
 * close lands lost focus a frame later wherever it was before (an outside press
 * drops it to `<body>`), since Base UI returns focus from a popup its trigger
 * opened to that trigger, now hidden.
 *
 * Call `returnFocusIfTriggerHidden` from the close arm of `onOpenChange` too:
 * a close while the trigger is hidden sends Base UI's focus-return to a node
 * that can't take focus. A frame later it moves focus only when focus is lost
 * (as above), so focus on any other connected element stays put, a sibling
 * control inside the landing spot too. It does nothing while the wrapper is
 * shown.
 */
export function useHiddenTriggerFocus({
  open,
  close,
}: {
  open: boolean;
  close: () => void;
}): {
  wrapRef: RefCallback<HTMLSpanElement>;
  controlsRef: RefObject<HTMLSpanElement | null>;
  returnFocusIfTriggerHidden: () => void;
} {
  const wrapNodeRef = useRef<HTMLSpanElement | null>(null);
  const controlsRef = useRef<HTMLSpanElement>(null);
  const popoverRef = useRef({ open, close });
  const skippedExitRef = useRef<HTMLElement | null>(null);
  // The popup last seen open, kept while it stays mounted: the trigger drops
  // `aria-controls` at the close, but the popup fades out for a while after,
  // and a resize in that window must still reach it and focus inside it.
  const popupElRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    popoverRef.current = { open, close };
    // Base UI mounts the popup in the commit that opens it, so this sees it
    // before any close path can drop the trigger's `aria-controls`.
    if (open && wrapNodeRef.current !== null)
      knownPopup(wrapNodeRef.current, popupElRef);
    // A reopen before the popup unmounted reuses its element: it shows and
    // animates in as any open does.
    if (open && skippedExitRef.current !== null) {
      clearSkipExit(skippedExitRef.current);
      skippedExitRef.current = null;
    }
  });
  const returnFocusIfTriggerHidden = () => {
    const wrap = wrapNodeRef.current;
    if (wrap)
      landLostFocusNextFrame(wrap, controlsRef, knownPopup(wrap, popupElRef));
  };
  // A callback ref, so a wrapper that mounts or remounts later (a toolbar arm
  // that comes and goes) is observed from its own mount to its unmount.
  const wrapRef = useCallback((wrap: HTMLSpanElement | null) => {
    wrapNodeRef.current = wrap;
    if (wrap === null) return;
    const inPart = (node: EventTarget | null) =>
      node instanceof Node &&
      (wrap.contains(node) ||
        knownPopup(wrap, popupElRef)?.contains(node) === true);
    let hidden = isHidden(wrap);
    let focusWasHere = inPart(document.activeElement);
    const onFocusIn = (e: FocusEvent) => {
      focusWasHere = inPart(e.target);
    };
    const onFocusOut = (e: FocusEvent) => {
      if (e.relatedTarget === null && !isHidden(wrap)) focusWasHere = false;
    };
    const observer = new ResizeObserver(() => {
      const nowHidden = isHidden(wrap);
      const hides = nowHidden && !hidden;
      hidden = nowHidden;
      if (!hides) return;
      const landing = controlsRef.current;
      const popup = knownPopup(wrap, popupElRef);
      const here = focusWasHere || inPart(document.activeElement);
      const { open: isOpen, close: closePopover } = popoverRef.current;
      // Observers run after layout and before paint, and flushSync commits the
      // close inside this one. Base UI re-anchors a closing popup to the
      // collapsed trigger, so any exit animation or transition, a fade an
      // earlier close started included, would paint it across the pane: the
      // mark turns both off and hides it at once.
      if (isOpen) flushSync(closePopover);
      // Marked after the close commits: that commit can drop Base UI's opening
      // `transition: none` shorthand, which clears our longhand with it.
      if (popup !== null) {
        markSkipExit(popup);
        skippedExitRef.current = popup;
      }
      const returnOwed = !isOpen && !here && popup !== null;
      if ((isOpen && here) || returnOwed)
        landLostFocusNextFrame(wrap, controlsRef, popup);
      if (here && focusLost(wrap, landing, popup)) landing?.focus();
    });
    observer.observe(wrap);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    return () => {
      observer.disconnect();
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onFocusOut, true);
      wrapNodeRef.current = null;
    };
  }, []);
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
