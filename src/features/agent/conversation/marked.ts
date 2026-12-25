// The text the user marked in a conversation, for a question about it.
import {
  isPalettePick,
  onPaletteOpen,
} from "@/features/agent/requests/palette";

export interface Marked {
  text: string;
  range: Range;
}

/** What is marked inside `content`, once the selection stands. Null for one that reaches
 *  outside: a press on a third click can end it at the start of what follows, with nothing
 *  of that in it. */
export function markedIn(content: Element): Marked | null {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0)
    return null;
  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(content)) return null;
  const inside = range.cloneRange();
  if (!content.contains(range.startContainer)) inside.setStart(content, 0);
  if (!content.contains(range.endContainer))
    inside.setEnd(content, content.childNodes.length);
  const text = selection.toString().trim();
  return text && inside.toString() === range.toString()
    ? { text, range: inside }
    : null;
}

/** Whether both begin and end at the same places. */
export const isSameRange = (a: Range, b: Range): boolean =>
  a.startContainer === b.startContainer &&
  a.startOffset === b.startOffset &&
  a.endContainer === b.endContainer &&
  a.endOffset === b.endOffset;

/** The text that stands marked, in view or scrolled out of it. */
let now: string | null = null;
let atPalette: string | null = null;

export const noteMarked = (text: string | null) => {
  now = text;
};
// Its field takes the selection away.
onPaletteOpen(() => {
  atPalette = now;
});

/** What a shortcut that runs now is about, or null. */
export const markedText = (): string | null =>
  isPalettePick() ? atPalette : now;
