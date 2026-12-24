import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { membersOf, type Row } from "./group";

/** How many steps of one turn are drawn at first, and with every "Show earlier steps". */
export const ROWS = 200;
/** How far a growing turn may go past that before its oldest rows leave. */
const SLACK = 50;

const COLUMN = "[data-agent-column]";
const ROW = "[data-timeline-row]";

/** The rows of a turn that are drawn: its newest, and as many earlier ones as the reader
 *  asked for. `slides` = older rows may leave as new ones come; `wantsAll` draws every one,
 *  from then on. */
export function useRowWindow(
  rows: Row[],
  listRef: RefObject<HTMLElement | null>,
  { slides, wantsAll }: { slides: boolean; wantsAll: boolean },
) {
  /** A step names the row it is in now: a row's own key leaves when it joins a group. */
  const stepAt = (at: number) => {
    const row = rows.at(at);
    return row ? membersOf(row)[0] : null;
  };
  const newest = () => stepAt(-ROWS);
  /** Null = from the turn's first row. */
  const [firstStep, setFirstStep] = useState(() =>
    wantsAll ? null : newest(),
  );
  const [asked, setAsked] = useState(wantsAll);
  const first =
    firstStep === null
      ? 0
      : rows.findIndex((row) => membersOf(row).includes(firstStep));
  const isGone = first < 0;
  const isLong = rows.length - first > ROWS + SLACK;
  if (isGone || (slides && !asked && isLong)) {
    const next = newest();
    if (next !== firstStep) setFirstStep(next);
  }
  const start = isGone ? Math.max(rows.length - ROWS, 0) : first;

  /** What the reader looks at, before earlier rows come in above it. */
  const anchor = useRef<{ row: Element; top: number } | null>(null);
  const focusesFirst = useRef(false);
  const drawFrom = (step: string | null) => {
    const row = listRef.current?.querySelector(ROW);
    if (row) anchor.current = { row, top: row.getBoundingClientRect().top };
    setAsked(true);
    setFirstStep(step);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: only when `wantsAll` turns true
  useLayoutEffect(() => {
    if (wantsAll && start > 0) drawFrom(null);
  }, [wantsAll]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once the first drawn row changed
  useLayoutEffect(() => {
    const held = anchor.current;
    const focuses = focusesFirst.current;
    anchor.current = null;
    focusesFirst.current = false;
    const list = listRef.current;
    const column = list?.closest(COLUMN);
    if (!list || !column || !held?.row.isConnected) return;
    // The browser may have kept the place already; then nothing is left to add. A turn
    // below the view moves nothing in it.
    if (held.top <= column.getBoundingClientRect().bottom)
      column.scrollTop += held.row.getBoundingClientRect().top - held.top;
    const row = list.querySelector<HTMLElement>(ROW);
    // The button can leave with its press.
    if (!focuses || !row) return;
    row.tabIndex = -1;
    row.focus({ preventScroll: true });
  }, [firstStep]);

  return {
    shown: start === 0 ? rows : rows.slice(start),
    showEarlier: () => {
      focusesFirst.current = true;
      drawFrom(start > ROWS ? stepAt(start - ROWS) : null);
    },
  };
}
