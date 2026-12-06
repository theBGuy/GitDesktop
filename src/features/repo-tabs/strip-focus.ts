// DOM helpers for the tab strip's focus model. Items carry `data-strip-item`
// (a tab identity, "keep" or "plus") and tab cells `data-strip-cell`; both hold
// identities verbatim, so lookups compare dataset values and never build a
// selector from a user-controlled string.

export function stripItem(
  root: ParentNode | null,
  key: string,
): HTMLElement | null {
  if (root === null) return null;
  for (const el of root.querySelectorAll<HTMLElement>("[data-strip-item]"))
    if (el.dataset.stripItem === key) return el;
  return null;
}

/** The tab identity of the cell holding `target`, or null. */
export function cellOf(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  return (
    target.closest<HTMLElement>("[data-strip-cell]")?.dataset.stripCell ?? null
  );
}

/** The roving item `target` belongs to: its own item key, else its cell's tab. */
export function itemKeyOf(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  const item = target.closest<HTMLElement>("[data-strip-item]");
  return item?.dataset.stripItem ?? cellOf(target);
}

const TABBABLE = "button, [href], input, select, textarea, [tabindex]";

/** Focuses the first control Tab would reach inside `root`, trying each in order
 *  and skipping one that does not take the focus (an unrendered control matches
 *  the selectors). Returns whether one took it. */
export function focusFirstTabbable(root: Element): boolean {
  for (const el of root.querySelectorAll<HTMLElement>(TABBABLE)) {
    if (el.tabIndex < 0 || el.matches(":disabled")) continue;
    if (el.closest("[hidden], [inert], [aria-hidden='true']")) continue;
    el.focus();
    if (document.activeElement === el) return true;
  }
  return false;
}

// Whether an Enter or Space press is still held. A button activates on the
// keydown of a held Enter's every repeat, so a landing caused by one waits for
// its keyup: otherwise the control focus lands on is pressed too.
const ACTIVATION_KEYS = new Set(["Enter", " "]);
let held: string | null = null;
const waiting = new Set<() => void>();
let tracking = 0;

function release(): void {
  held = null;
  const run = [...waiting];
  waiting.clear();
  for (const land of run) land();
}
function onKeyDown(e: KeyboardEvent): void {
  if (ACTIVATION_KEYS.has(e.key)) held = e.key;
}
function onKeyUp(e: KeyboardEvent): void {
  if (e.key === held) release();
}

/** Starts tracking held activation keys; returns the stop. */
export function trackActivationKeys(): () => void {
  if (tracking++ === 0) {
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", release);
  }
  return () => {
    if (--tracking > 0) return;
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("blur", release);
    held = null;
    waiting.clear();
  };
}

/** Runs `land` now, or on the keyup of an Enter or Space still held down. */
export function afterActivationRelease(land: () => void): void {
  if (held === null) land();
  else waiting.add(land);
}

/** Every strip control's focus ring. Inset, so the row's clip never cuts it. */
export const FOCUS_RING =
  "outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/** Drops a repeated Enter or Space keydown, answering whether it did. A menu
 *  item's `onKeyDown`: Base UI activates an item on every keydown with no repeat
 *  check, so a key still held from opening the menu would pick it. On a native
 *  button, preventing the keydown is what cancels the key's click. */
export function dropHeldActivation(e: {
  repeat: boolean;
  key: string;
  preventDefault: () => void;
  preventBaseUIHandler?: () => void;
}): boolean {
  if (!e.repeat || !ACTIVATION_KEYS.has(e.key)) return false;
  e.preventDefault();
  e.preventBaseUIHandler?.();
  return true;
}
