// Where the last presses landed. One that is meant for something else, a menu, a dialog or
// the page, is often the first half of a double click, and the second half hits the card
// that comes to light.
import { isRecent, SETTLE_MS } from "./use-card-sight";

interface Press {
  /** The request card it landed on, or null. */
  card: Element | null;
  pointer: number;
  at: number;
  /** When it was let go: some things close only then. */
  until: number;
}

/** The last one, and those that ended just before it. */
let presses: Press[] = [];

document.addEventListener(
  "pointerdown",
  ({ target, pointerId, timeStamp }) => {
    // Told now: what was pressed can be gone when the next press comes.
    const card =
      target instanceof Element
        ? target.closest("[data-agent-request-card]")
        : null;
    presses = [
      ...presses.filter(({ until }) => timeStamp - until < SETTLE_MS),
      { card, pointer: pointerId, at: timeStamp, until: timeStamp },
    ];
  },
  true,
);
for (const type of ["pointerup", "pointercancel"] as const)
  document.addEventListener(
    type,
    ({ pointerId, timeStamp }) => {
      const press = presses.findLast(({ pointer }) => pointer === pointerId);
      if (press) press.until = timeStamp;
    },
    true,
  );

/** Whether a click or a key on `card` comes right after a press somewhere else. It goes by
 *  when the user acted: a busy page hands both over late. */
export function followsPressElsewhere(
  card: Element,
  { timeStamp, detail = 0 }: { timeStamp: number; detail?: number },
): boolean {
  const last = presses.at(-1);
  // A click comes at the end of its press, which can be a long one.
  const at = detail > 0 && last?.card === card ? last.at : timeStamp;
  return presses.some(
    (press) => press.card !== card && at - press.until < SETTLE_MS,
  );
}

/** The card that the last shortcut reached. */
let reached = { key: "", at: 0 };

/** Whether a shortcut may answer the card `key` now. Right after it answered another one, the
 *  focus has moved on, or this card is the only one left: the press was meant for that one. */
export function takesShortcut(key: string): boolean {
  if (key !== reached.key && isRecent(reached.at)) return false;
  reached = { key, at: Date.now() };
  return true;
}

export const forgetPressesForTests = () => {
  presses = [];
  reached = { key: "", at: 0 };
};
