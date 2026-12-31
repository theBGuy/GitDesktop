// Between a place in the DOM and a place in the file. Counts are UTF-16 units of the drawn text,
// which is a prefix of its line, so a drawn column is the line's own column.
import type { LinePosition } from "./line-positions";

/** On a row's text cell, the one part of a row whose text is the file's. */
export const LINE_TEXT_ATTR = "data-line-text";

export interface DomPoint {
  node: Node;
  offset: number;
}

const lengthOf = (node: Node) =>
  node instanceof CharacterData ? node.data.length : node.childNodes.length;

/** The point with its offset inside the node: WebKit keeps an old one past a text that got
 *  shorter, and every range call throws on it. */
export function heldPoint(node: Node, offset: number): DomPoint {
  return { node, offset: Math.min(offset, lengthOf(node)) };
}

const cellOf = (row: Element) => row.querySelector(`[${LINE_TEXT_ATTR}]`);
const lineOf = (row: Element) => Number(row.getAttribute("data-index"));

/** The end of what a row draws of its line. */
export function drawnEnd(row: Element): LinePosition {
  return { line: lineOf(row), column: cellOf(row)?.textContent?.length ?? 0 };
}

/** The file's place at a point in `rows`; null for a point outside them. A row's number stands for
 *  the start of its line and its cut note for the drawn end. */
export function positionIn(
  rows: Element,
  { node, offset }: DomPoint,
): LinePosition | null {
  if (!rows.contains(node)) return null;
  if (node === rows) {
    const row = rows.children[offset];
    if (row) return { line: lineOf(row), column: 0 };
    return rows.lastElementChild ? drawnEnd(rows.lastElementChild) : null;
  }
  const around = node instanceof Element ? node : node.parentElement;
  const row = around?.closest("[data-index]");
  const cell = row && cellOf(row);
  if (!row || !cell) return null;
  const range = document.createRange();
  range.selectNodeContents(cell);
  const side = range.comparePoint(node, offset);
  if (side < 0) return { line: lineOf(row), column: 0 };
  if (side > 0) return drawnEnd(row);
  range.setEnd(node, offset);
  return { line: lineOf(row), column: range.toString().length };
}

/** Whether a point outside `rows` comes before them. */
export function comesBefore(
  rows: Element,
  { node, offset }: DomPoint,
): boolean {
  if (!node.contains(rows))
    return (
      (rows.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING) >
      0
    );
  let child: Node = rows;
  while (child.parentNode && child.parentNode !== node)
    child = child.parentNode;
  return offset <= Array.prototype.indexOf.call(node.childNodes, child);
}

/** The point in `rows` that draws a place, or null while its row isn't mounted. */
export function pointIn(rows: Element, at: LinePosition): DomPoint | null {
  const row = rows.querySelector(`:scope > [data-index="${at.line}"]`);
  const cell = row && cellOf(row);
  if (!cell) return null;
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  let left = at.column;
  let last: DomPoint = { node: cell, offset: 0 };
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const { length } = (node as Text).data;
    if (left <= length) return { node, offset: left };
    left -= length;
    last = { node, offset: length };
  }
  return last;
}

/** The first and last rows with a whole pixel in the scroller's box; null while none has. */
export function rowsInView(
  rows: Element,
  scroller: Element,
): { first: Element; last: Element } | null {
  const box = scroller.getBoundingClientRect();
  const top = box.top + scroller.clientTop;
  const bottom = top + scroller.clientHeight;
  let first: Element | null = null;
  let last: Element | null = null;
  for (const row of rows.children) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom < top + 1 || rect.top > bottom - 1) continue;
    first ??= row;
    last = row;
  }
  return first && last ? { first, last } : null;
}
