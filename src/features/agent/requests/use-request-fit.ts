import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { dockOf, SLACK_PX } from "./use-card-sight";

/** A longer request is reviewed in a dialog. */
const MAX_LINES = 12;
/** What its card shows of it. */
const FIRST_LINES = 8;
const MAX_TITLE_LINES = 3;
/** Every text of a request is set in this line height, the title included. */
const LINE_PX = 16;
/** The line above the pane. */
const EDGE_PX = 1;

/** Marks each block of a request's text, so its drawn lines can be counted. A line inside
 *  that stands for several has their number in `data-request-folded`. */
export const LINES = { "data-request-lines": "" };

interface Cut {
  /** The lines of the whole request, and how many of them the card leaves out. A run of
   *  empty ones that is drawn as one counts in full. */
  lines: number;
  more: number;
  /** Where its first lines end. */
  height: number;
}

const linesOf = (height: number) => Math.round(height / LINE_PX);
const linesIn = (node: Element) => linesOf(node.getBoundingClientRect().height);

function firstLines(text: Element, blocks: Element[]): number {
  const { top, height } = text.getBoundingClientRect();
  let left = FIRST_LINES;
  for (const block of blocks) {
    const lines = linesIn(block);
    if (left <= lines)
      return block.getBoundingClientRect().top - top + left * LINE_PX;
    left -= lines;
  }
  return height;
}

/** The lines that aren't drawn because one stands for them, from `top` on. */
const foldedBelow = (text: Element, top: number) =>
  [...text.querySelectorAll<HTMLElement>("[data-request-folded]")]
    .filter((line) => line.getBoundingClientRect().top >= top - SLACK_PX)
    .reduce((sum, line) => sum + Number(line.dataset.requestFolded) - 1, 0);

/** How tall the pane around the cards can get: what stands above it keeps its least
 *  height. */
function roomIn(dock: Element): number {
  const above = dock.previousElementSibling;
  const least = above
    ? Number.parseFloat(getComputedStyle(above).minHeight)
    : 0;
  return (dock.parentElement?.clientHeight ?? 0) - (least || 0) - EDGE_PX;
}

/** Whether a request can be shown whole, with its buttons. Nothing measured here depends on
 *  the card's form now, or it would change back and forth. */
export function useRequestFit() {
  const titleRef = useRef<HTMLHeadingElement>(null);
  /** The whole text, inside the box that may cut it. */
  const textRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);
  /** As tall as they last were with every button in them. */
  const actionsHeight = useRef(0);
  /** Null = it is shown whole. */
  const [cut, setCut] = useState<Cut | null>(null);
  const isWhole = cut === null;

  const measure = useCallback(() => {
    const title = titleRef.current;
    const text = textRef.current;
    const actions = actionsRef.current;
    const dock = dockOf(text);
    const card = text?.closest<HTMLElement>("[data-agent-request-card]");
    const box = text?.parentElement;
    if (!title || !text || !actions || !dock || !card || !box) return;
    if (isWhole) actionsHeight.current = actions.offsetHeight;
    const blocks = [...text.querySelectorAll("[data-request-lines]")];
    const lines = blocks.reduce((sum, block) => sum + linesIn(block), 0);
    const titleLines = linesOf(title.scrollHeight);
    const around =
      card.offsetHeight -
      title.offsetHeight -
      box.offsetHeight -
      actions.offsetHeight;
    const needs =
      around + title.scrollHeight + text.offsetHeight + actionsHeight.current;
    const fits =
      lines <= MAX_LINES &&
      titleLines <= MAX_TITLE_LINES &&
      needs <= roomIn(dock) + SLACK_PX;
    setCut((now) => {
      if (fits) return null;
      const height = firstLines(text, blocks);
      const next = {
        lines: titleLines + lines + foldedBelow(text, Number.NEGATIVE_INFINITY),
        more:
          Math.max(titleLines - MAX_TITLE_LINES, 0) +
          Math.max(lines - FIRST_LINES, 0) +
          foldedBelow(text, text.getBoundingClientRect().top + height),
        height,
      };
      return now?.lines === next.lines &&
        now.more === next.more &&
        now.height === next.height
        ? now
        : next;
    });
  }, [isWhole]);

  useLayoutEffect(() => {
    // Again right after the buttons changed, so no form is painted that is taken back.
    measure();
    const dock = dockOf(textRef.current);
    const observer = new ResizeObserver(measure);
    for (const node of [
      titleRef.current,
      textRef.current,
      actionsRef.current,
      dock,
      dock?.parentElement,
    ])
      if (node) observer.observe(node);
    return () => observer.disconnect();
  }, [measure]);

  return { titleRef, textRef, actionsRef, cut };
}
