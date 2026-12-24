// Two conversations can be on screen, the session's and a side chat's in the panel. Each
// half has a box, a timeline and cards of its own.

/** The half with the side chat. */
export const PANE = "[data-agent-pane]";
/** The session's half: its conversation, its cards and its box. */
const CONVERSATION = "[data-agent-conversation]";
export const SCREEN = "[data-agent-screen]";
const BOX = "[data-agent-composer-input]";

/** The box of the session, or the one that starts one: never the side chat's. */
export const sessionBox = (
  screen: Element | null = document.querySelector(SCREEN),
): Element | null =>
  [...(screen?.querySelectorAll(BOX) ?? [])].find(
    (one) => one.closest(PANE) === null,
  ) ?? null;

/** The box in the half that `node` is in. */
export function boxBeside(node: Element): Element | null {
  const pane = node.closest(PANE);
  return pane ? pane.querySelector(BOX) : sessionBox(node.closest(SCREEN));
}

/** The half that `node` is in. */
export const halfOf = (node: Element | null): HTMLElement | null =>
  node?.closest<HTMLElement>(`${PANE}, ${CONVERSATION}`) ?? null;

/** The conversation in the half that `node` is in. */
export const timelineBeside = (node: Element): Element | null =>
  (node.closest(PANE) ?? node.closest(SCREEN))?.querySelector(
    "[data-agent-timeline]",
  ) ?? null;
