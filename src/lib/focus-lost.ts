// Whether an element is rendered: it and every ancestor lay out.
export function isRendered(el: Element): boolean {
  // jsdom has no checkVisibility, and its layout reads answer "hidden" for
  // every element, so the fallback walks computed `display` instead.
  if (typeof el.checkVisibility === "function") return el.checkVisibility();
  for (let node: Element | null = el; node !== null; node = node.parentElement)
    if (getComputedStyle(node).display === "none") return false;
  return true;
}

/** The dialog, alertdialog and menu roles the lists use to detect popups
 *  while waiting for focus, regardless of where focus goes on close. */
export const CLAIM_HOLD_SELECTOR =
  '[role="dialog"],[role="alertdialog"],[role="menu"]';

/** How long a focus claim waits for a popup to hand focus back. ChangesPanel
 *  starts the wait when it sees the popup closing. DetailRail restarts it on
 *  each frame a popup outside the rail holds focus. The bound is in time
 *  (frame rates vary), well past the confirm's 100 ms exit animation. */
export const DIALOG_CLAIM_MS = 500;

// The element a focus rescue landed on, until focus next moves. Kept here, not
// in the rescue module, so this module imports nothing of it.
let rescueLanding: Element | null = null;

/** Marks `el` as a focus rescue's landing, or clears the mark (null). The
 *  rescue clears it on any other focus move and when it stops. */
export function markRescueLanding(el: Element | null): void {
  rescueLanding = el;
}

// Whether keyboard focus is somewhere the user can't continue from: nowhere,
// on <body>, on a detached node, or on an element that isn't rendered. The last
// is the `<Activity>` reveal case: the commit that hides the old tab sets
// `display: none` on it while focus still sits there, and the browser drops it
// to <body> only later. Callers only ever TAKE lost focus with it, so a rescue's
// landing still counts as lost: a taker that runs after the rescue's frame
// lands its own target, as it did when focus sat on <body>.
export function focusIsLost(): boolean {
  const el = document.activeElement;
  if (el === null || el === document.body || !el.isConnected) return true;
  if (el === rescueLanding) return true;
  return !isRendered(el);
}

/** Whether `el` may take focus when its view shows again: focus is lost, or on
 *  a box around `el`, where that view's own landing puts lost focus first. */
export function focusIsFreeFor(el: Element): boolean {
  if (focusIsLost()) return true;
  const active = document.activeElement;
  return active !== null && active !== el && active.contains(el);
}
