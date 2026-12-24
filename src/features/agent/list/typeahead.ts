/** A pause this long starts a new word. */
const PAUSE_MS = 750;

/** The row whose label starts with what was typed, looking onwards from the row at `from`
 *  and around the end; -1 when there is none. One letter, or the same one again, goes to
 *  the next row that starts with it. */
export function findTyped(
  labels: readonly string[],
  from: number,
  typed: string,
): number {
  const [first] = typed;
  const text = [...typed].every((letter) => letter === first) ? first : typed;
  const start = Math.max(from, 0) + (text.length === 1 && from >= 0 ? 1 : 0);
  for (let i = 0; i < labels.length; i++) {
    const at = (start + i) % labels.length;
    // Space presses the row, so it never reaches the typed text.
    if (labels[at].replace(/\s+/g, "").toLowerCase().startsWith(text))
      return at;
  }
  return -1;
}

/** Collects letters into the text typed so far. */
export function createTypeahead() {
  let typed = "";
  let last = Number.NEGATIVE_INFINITY;
  return (letter: string, at: number): string => {
    typed = (at - last > PAUSE_MS ? "" : typed) + letter.toLowerCase();
    last = at;
    return typed;
  };
}
