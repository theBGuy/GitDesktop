import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import type { Turn } from "@/features/agent/contract";

/** How many turns are drawn at first, and with every "Show earlier messages". Drawing one
 *  parses all of its Markdown. */
export const WINDOW = 30;

const TURN = "[data-turn]";

/** The turns that are drawn: the newest, and as many earlier ones as the reader asked for.
 *  One that was drawn stays. `wantsAll` draws every one, from then on. */
export function useTurnWindow(
  turns: Turn[],
  scrollRef: RefObject<HTMLElement | null>,
  wantsAll: boolean,
) {
  const newest = () => (turns.at(-WINDOW) ?? turns.at(0))?.id;
  const [firstId, setFirstId] = useState(newest);
  // A session can start without a turn, and going back can hide the first one.
  const first = turns.findIndex(({ id }) => id === firstId);
  if (first < 0 && turns.length > 0) setFirstId(newest());
  const start = Math.max(first, 0);

  /** What the reader looks at, before earlier turns come in above it. */
  const anchor = useRef<{ turn: Element; top: number } | null>(null);
  const focusesFirst = useRef(false);
  const drawFrom = (index: number) => {
    const turn = scrollRef.current?.querySelector(TURN);
    if (turn) anchor.current = { turn, top: turn.getBoundingClientRect().top };
    setFirstId(turns[index]?.id);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: only when `wantsAll` turns true
  useLayoutEffect(() => {
    if (wantsAll && start > 0) drawFrom(0);
  }, [wantsAll]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once the first drawn turn changed
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const held = anchor.current;
    anchor.current = null;
    if (!scroller || !held?.turn.isConnected) return;
    // The browser may have kept the place already; then nothing is left to add.
    scroller.scrollTop += held.turn.getBoundingClientRect().top - held.top;
    if (!focusesFirst.current) return;
    focusesFirst.current = false;
    // The button can leave with its press.
    scroller.querySelector<HTMLElement>(TURN)?.focus({ preventScroll: true });
  }, [firstId]);

  return {
    shown: start === 0 ? turns : turns.slice(start),
    showEarlier: () => {
      focusesFirst.current = true;
      drawFrom(Math.max(start - WINDOW, 0));
    },
  };
}
