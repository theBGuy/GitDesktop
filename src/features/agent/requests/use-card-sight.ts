import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** How long a card has to stand still before a click on it counts, and a key's grace once
 *  the card has focus: what was already on its way was meant for something else. */
export const SETTLE_MS = 400;
/** A clock that was set back holds nothing for longer. */
export const isRecent = (at: number) => Math.abs(Date.now() - at) < SETTLE_MS;

/** Rounding of zoomed layouts, which is no move and hides nothing. */
export const SLACK_PX = 2;
/** The scroller around the cards and the message box. */
const DOCK = "[data-agent-dock]";

export const dockOf = (node: Element | null) => node?.closest(DOCK) ?? null;

/** When something other than the reader brought the cards of a pane into view: a card
 *  that scrolled it, or a card's own dialog that closed. */
const scrolledAt = new WeakMap<Element, number>();

interface Place {
  top: number;
  bottom: number;
  scrollTop: number;
  scrollHeight: number;
}

function placeOf(card: Element): Place {
  const { top, bottom } = card.getBoundingClientRect();
  const dock = dockOf(card);
  return {
    top,
    bottom,
    scrollTop: dock?.scrollTop ?? 0,
    scrollHeight: dock?.scrollHeight ?? 0,
  };
}

/** Whether something other than a scroll of the pane, which is the reader's, put the card
 *  elsewhere. */
function hasMoved(before: Place, now: Place): boolean {
  const differs = (a: number, b: number) => Math.abs(a - b) > SLACK_PX;
  const down = now.top - before.top;
  const longer = now.bottom - before.bottom;
  if (!differs(down, 0) && !differs(longer, 0)) return false;
  const byScroll = before.scrollTop - now.scrollTop;
  return (
    differs(down, byScroll) ||
    differs(longer, byScroll) ||
    // A pane that got shorter can scroll by itself.
    differs(before.scrollHeight, now.scrollHeight)
  );
}

/** How much of a node counts as all of it: at a fractional zoom, or with an edge inside
 *  `SLACK_PX`, one that is shown whole reports a little less than 1. */
const WHOLE = 0.97;

/** Whether a frame was drawn with all of `node` inside `pane`. Its place alone doesn't say
 *  so: keys that waited behind a busy page run before the next frame. */
export function watchDrawn(node: Element, pane: Element) {
  let isDrawn = false;
  const take = (entries: IntersectionObserverEntry[]) => {
    const last = entries.at(-1);
    if (last) isDrawn = last.intersectionRatio >= WHOLE;
  };
  const observer = new IntersectionObserver(take, {
    root: pane,
    threshold: WHOLE,
  });
  observer.observe(node);
  return {
    isDrawn: () => {
      take(observer.takeRecords());
      return isDrawn;
    },
    stop: () => observer.disconnect(),
  };
}

/** Whether a card stood still long enough for a press to be meant for it. */
export function useCardSight() {
  const cardRef = useRef<HTMLDivElement>(null);
  const place = useRef<Place | null>(null);
  const movedAt = useRef(0);
  const drawn = useRef<ReturnType<typeof watchDrawn> | null>(null);

  const measure = useCallback(() => {
    if (!cardRef.current) return;
    const before = place.current;
    const now = placeOf(cardRef.current);
    place.current = now;
    if (!before || hasMoved(before, now)) movedAt.current = Date.now();
  }, []);

  useLayoutEffect(() => {
    place.current = null;
    measure();
    const dock = dockOf(cardRef.current);
    const observer = new ResizeObserver(measure);
    for (const node of [cardRef.current, dock, ...(dock?.children ?? [])])
      if (node) observer.observe(node);
    if (cardRef.current && dock)
      drawn.current = watchDrawn(cardRef.current, dock);
    dock?.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      drawn.current?.stop();
      drawn.current = null;
      dock?.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, [measure]);

  const isJustScrolled = () => {
    const dock = dockOf(cardRef.current);
    return dock !== null && isRecent(scrolledAt.get(dock) ?? 0);
  };
  return {
    cardRef,
    isUnsettled: () => {
      measure();
      return isJustScrolled() || isRecent(movedAt.current);
    },
    /** Whether all of the card is inside the pane now: its buttons can name what they
     *  allow too. */
    isInView: () => {
      const card = cardRef.current?.getBoundingClientRect();
      const dock = dockOf(cardRef.current)?.getBoundingClientRect();
      if (!card || !dock) return false;
      const edge = Math.min(dock.bottom, window.innerHeight);
      return card.top >= dock.top - SLACK_PX && card.bottom <= edge + SLACK_PX;
    },
    /** Whether what is in view came there too short a time ago to have been read:
     *  `showFromTop` brought it, or no frame has shown it yet. */
    isJustShown: () => isJustScrolled() || !drawn.current?.isDrawn(),
    /** A dialog over the cards closes. */
    uncovered: () => {
      const dock = dockOf(cardRef.current);
      if (dock) scrolledAt.set(dock, Date.now());
    },
    /** Brings the card's first line to the top of the pane. */
    showFromTop: () => {
      const card = cardRef.current;
      const dock = dockOf(card);
      if (!card || !dock) return;
      dock.scrollTop +=
        card.getBoundingClientRect().top - dock.getBoundingClientRect().top;
      scrolledAt.set(dock, Date.now());
    },
  };
}

export type CardSight = ReturnType<typeof useCardSight>;

/** What a card says about the last press on it. `count` makes a sentence said twice news
 *  again to a screen reader. */
export function useNote() {
  const [note, setNote] = useState({ text: "", count: 0 });
  const say = (text: string) =>
    setNote((now) => ({ text, count: now.count + 1 }));
  return { note, say };
}
