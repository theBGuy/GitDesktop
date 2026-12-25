// When the command palette opens, and which actions are picks in it.

/** The palette's own field, which takes the focus as it opens. */
const FIELD = 'input[aria-label="Search commands"]';

/** What Base UI puts around a popup, so that Tab goes round in it. */
const GUARD = "[data-base-ui-focus-guard]";

let opened: Element | null = null;
let isPick = false;
let ends: ReturnType<typeof setTimeout> | undefined;
/** `from` = what had the focus until then. */
type Look = (from: Element | null) => void;
const openers = new Set<Look>();

/** Calls `look` as the palette opens, before it takes the focus and with it a
 *  selection. */
export const onPaletteOpen = (look: Look) => {
  openers.add(look);
};
/** Whether an action that runs now was picked in the palette. */
export const isPalettePick = () => isPick;

document.addEventListener(
  "focusin",
  ({ target, relatedTarget }) => {
    if (!(target instanceof Element) || !target.matches(FIELD)) return;
    const from = relatedTarget instanceof Element ? relatedTarget : null;
    // Focus also comes back to it while it is open, and one that is still fading out
    // opens again as the same field.
    const isInside =
      !from ||
      from.matches(GUARD) ||
      target.closest('[role="dialog"]')?.contains(from);
    if (opened === target && isInside) return;
    opened = target;
    for (const look of openers) look(from);
  },
  true,
);

const onPress = ({ target }: Event) => {
  const popup =
    target instanceof Element ? target.closest('[role="dialog"]') : null;
  if (!popup?.querySelector(FIELD)) return;
  isPick = true;
  // The palette runs its pick one task later, so this ends right behind that, and never
  // because of the press before it.
  clearTimeout(ends);
  ends = setTimeout(() => {
    ends = setTimeout(() => {
      isPick = false;
    });
  });
};
for (const type of ["click", "keydown"])
  document.addEventListener(type, onPress, true);
