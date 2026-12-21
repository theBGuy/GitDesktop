import { useLayoutEffect } from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { focusIsLost, isRendered, markRescueLanding } from "@/lib/focus-lost";

/** Marks a detail view's focus host (a `tabIndex={-1}` element, never an
 *  activating control) as a rescue owner: when the element holding focus inside
 *  it leaves the DOM and nothing has landed focus by the next frame, focus lands
 *  on the nearest owner still shown. */
export const FOCUS_RESCUE_ATTR = "data-focus-rescue";
const OWNER_SELECTOR = `[${FOCUS_RESCUE_ATTR}]`;

/** The focused element and its owners, nearest first, read when it took focus. */
type Held = { el: Element; owners: HTMLElement[] };

let holders = 0;
let held: Held | null = null;
let observer: MutationObserver | null = null;

function release(): void {
  observer?.disconnect();
  observer = null;
  held = null;
}

function ownersOf(el: Element): HTMLElement[] {
  const owners: HTMLElement[] = [];
  for (
    let owner = el.closest<HTMLElement>(OWNER_SELECTOR);
    owner !== null;
    owner = owner.parentElement?.closest<HTMLElement>(OWNER_SELECTOR) ?? null
  )
    owners.push(owner);
  return owners;
}

// Watches only the outermost owner's subtree, and each batch costs one
// `isConnected` read until the held element leaves: the app rewrites DOM
// constantly (streaming transcripts, virtual lists).
function onFocusIn(e: FocusEvent): void {
  markRescueLanding(null);
  release();
  if (!(e.target instanceof Element)) return;
  const owners = ownersOf(e.target);
  if (owners.length === 0) return;
  const record: Held = { el: e.target, owners };
  held = record;
  const watch = new MutationObserver(() => {
    if (held !== record || record.el.isConnected) return;
    watch.disconnect();
    if (observer === watch) observer = null;
    // A frame, so every landing the commit owes goes first: layout effects
    // run inside it, and the focus handoffs' frames were requested before
    // this observer's callback ran.
    requestAnimationFrame(() => rescue(record));
  });
  observer = watch;
  watch.observe(owners[owners.length - 1], { childList: true, subtree: true });
}

// Focus that leaves for nowhere either left with its element (keep the record),
// left with the window (an app switch: keep it), or was blurred by the user, a
// press on something unfocusable (drop it). The microtask tells them apart
// whether or not the engine fires this on removal.
function onFocusOut(e: FocusEvent): void {
  const record = held;
  if (e.relatedTarget !== null || record === null || e.target !== record.el)
    return;
  queueMicrotask(() => {
    if (held === record && record.el.isConnected && document.hasFocus())
      release();
  });
}

// A press retires the landing's mark: from <body>, a press on the host would
// have focused it, and no taker takes focus from a host the user pressed.
function onPointerDown(): void {
  markRescueLanding(null);
}

function rescue(record: Held): void {
  if (held !== record) return;
  held = null;
  if (!focusIsLost()) return;
  // Marked once landed: the landing's own focusin clears any earlier mark.
  for (const owner of record.owners) {
    if (!owner.isConnected || !isRendered(owner)) continue;
    if (landFocus(owner)) {
      markRescueLanding(owner);
      return;
    }
  }
}

/** Starts the rescue; returns the stop. Ref-counted: one set of document
 *  capture listeners (`focusin`, `focusout`, `pointerdown`) while any caller
 *  holds it, and one observer while focus sits inside an owner. A popup's focus
 *  is portaled outside every owner, so closing one rescues nothing: its own
 *  focus return owns that. */
export function installFocusRescue(): () => void {
  if (holders++ === 0) {
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("pointerdown", onPointerDown, true);
  }
  // A second call of the same stop must not release another holder.
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    if (--holders > 0) return;
    document.removeEventListener("focusin", onFocusIn, true);
    document.removeEventListener("focusout", onFocusOut, true);
    document.removeEventListener("pointerdown", onPointerDown, true);
    release();
    markRescueLanding(null);
  };
}

/** Installs the rescue for the caller's lifetime (the app root). */
export function useFocusRescue(): void {
  useLayoutEffect(() => installFocusRescue(), []);
}
