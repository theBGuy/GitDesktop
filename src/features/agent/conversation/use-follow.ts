import {
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  type TouchEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type WheelEvent,
} from "react";
import type { Turn } from "@/features/agent/contract";
import { hasChordModifier, isEditableTarget } from "@/lib/hotkeys/binding";

/** Fallback for a smooth scroll that never reports its end. */
const JUMP_MS = 1000;

/** Rounding of zoomed layouts. */
const SLACK_PX = 2;

const UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

/** Whether a move up at `target` scrolls something, and that something is the column and
 *  not a box inside it. */
function scrollsColumn(target: EventTarget, column: HTMLElement): boolean {
  for (
    let node = target instanceof Element ? target : null;
    node && node !== column;
    node = node.parentElement
  )
    if (node.scrollTop > 0) return false;
  return column.scrollTop > 0;
}

/** Keeps a column at its bottom while the reader is there, and lets go the moment they
 *  move up, however little. What the layout moves is no choice of theirs. While find is open it neither follows nor learns: a match brought into view
 *  is not the reader choosing. */
export function useFollow({
  scrollRef,
  contentRef,
  signature,
  turns,
  findOpen,
}: {
  scrollRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  /** Changes with everything that makes the column longer or gives it another height. */
  signature: string;
  turns: Turn[];
  findOpen: boolean;
}) {
  const [atBottom, setAtBottom] = useState(true);
  const follows = useRef(true);
  const jumping = useRef(false);
  /** What the reader had, or chose, while find was open; null while it is closed. */
  const afterFind = useRef<boolean | null>(null);
  /** Where closing find left the column: the scroll its leaving bar causes isn't the
   *  reader's. */
  const leftAt = useRef<number | null>(null);

  /** The column as it was left: a scroll event alone doesn't say who moved it. */
  const last = useRef({ top: 0, height: 0, view: 0 });
  const touchY = useRef(0);
  /** A pointer pressed in the column, its scrollbar included. */
  const isHeld = useRef(false);

  const follow = (next: boolean) => {
    follows.current = next;
    setAtBottom(next);
  };
  const toBottom = () => {
    const column = scrollRef.current;
    if (!column) return;
    column.scrollTop = column.scrollHeight;
    last.current = {
      top: column.scrollTop,
      height: column.scrollHeight,
      view: column.clientHeight,
    };
  };

  /** Whether it stands further up than it was left, and not for what the browser takes back
   *  when the text gets shorter or the column taller. */
  const wentUp = ({ scrollTop, scrollHeight, clientHeight }: HTMLElement) =>
    scrollTop < last.current.top &&
    scrollHeight >= last.current.height &&
    clientHeight <= last.current.view;

  /** After something drew. Text that streams can come before the event of every step of a
   *  drag, and would pull each of them back. */
  const keepUp = () => {
    const column = scrollRef.current;
    if (column && isHeld.current && wentUp(column)) follow(false);
    else toBottom();
  };

  const turnsBefore = useRef(turns.length);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the column can have grown
  useLayoutEffect(() => {
    const isSent = turns
      .slice(turnsBefore.current)
      .some(({ trigger }) => trigger === "user");
    turnsBefore.current = turns.length;
    if (findOpen) {
      if (isSent) afterFind.current = true;
      return;
    }
    // The reader sent something, wherever they were reading.
    if (isSent) {
      follow(true);
      toBottom();
    } else if (follows.current) keepUp();
  }, [signature, turns.length]);

  // Deferred text, a diagram or a picture draws after the event that brought it, and the
  // message box takes room from the column as it grows.
  const onResize = useEffectEvent(() => {
    if (follows.current && !findOpen && !jumping.current) keepUp();
  });
  useEffect(() => {
    const observer = new ResizeObserver(() => onResize());
    for (const { current } of [scrollRef, contentRef])
      if (current) observer.observe(current);
    return () => observer.disconnect();
  }, [scrollRef, contentRef]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when find opens and closes
  useLayoutEffect(() => {
    if (findOpen) {
      afterFind.current = follows.current;
      return;
    }
    const next = afterFind.current;
    afterFind.current = null;
    if (next === null) return;
    if (next) {
      follow(true);
      toBottom();
    }
    leftAt.current = scrollRef.current?.scrollTop ?? null;
  }, [findOpen]);

  const onScroll = () => {
    const column = scrollRef.current;
    if (!column || jumping.current || findOpen) return;
    const left = leftAt.current;
    leftAt.current = null;
    const { scrollTop: top, scrollHeight: height, clientHeight: view } = column;
    const before = last.current;
    const isUp = wentUp(column);
    last.current = { top, height, view };
    // Neither is the echo of our own scroll.
    if (left === top || before.top === top) return;
    if (!follows.current) {
      if (!isUp && height - top - view <= SLACK_PX) follow(true);
      return;
    }
    // By the time this runs the layout can have changed more than once, so its moves can't be
    // told by their size. Without a hand on the column only a move in an unchanged one is a
    // reader's: a screen reader scrolls with no other event.
    const isUnchanged = height === before.height && view === before.view;
    if (isUp && (isHeld.current || isUnchanged)) follow(false);
    else toBottom();
  };

  /** Before the scroll it causes: text that arrives in between would pull the column back
   *  down. Input in a dialog opened from the column bubbles here through React and scrolls
   *  nothing of it. */
  const letGo = (target: EventTarget) => {
    const column = scrollRef.current;
    if (!column?.contains(target as Node) || findOpen) return;
    if (scrollsColumn(target, column)) follow(false);
  };
  const upInputs = {
    onWheel: (e: WheelEvent) => {
      if (e.deltaY < 0 && !hasChordModifier(e)) letGo(e.target);
    },
    onTouchStart: (e: TouchEvent) => {
      touchY.current = e.touches[0]?.clientY ?? 0;
    },
    onTouchMove: (e: TouchEvent) => {
      const y = e.touches[0]?.clientY ?? 0;
      if (y > touchY.current) letGo(e.target);
      touchY.current = y;
    },
    onKeyDown: (e: KeyboardEvent) => {
      const isUp = UP_KEYS.has(e.key) || (e.key === " " && e.shiftKey);
      if (isUp && !e.defaultPrevented && !isEditableTarget(e.target))
        letGo(e.target);
    },
    onFocus: ({ target }: FocusEvent) => {
      const column = scrollRef.current;
      // Focus in a dialog opened from the column scrolls nothing of it either.
      if (!column?.contains(target) || target === column || findOpen) return;
      const isAbove =
        target.getBoundingClientRect().top < column.getBoundingClientRect().top;
      // A press focuses without a scroll.
      if (isAbove && target.matches(":focus-visible")) follow(false);
    },
    onPointerDown: (e: PointerEvent) => {
      // A press in a dialog opened from the column is no hand on it.
      if (scrollRef.current?.contains(e.target as Node)) isHeld.current = true;
    },
    // A scrollbar that is let go of reports no end, but the next move has no button down.
    onPointerMove: (e: PointerEvent) => {
      if (e.buttons === 0) isHeld.current = false;
    },
  };
  useEffect(() => {
    const end = () => {
      isHeld.current = false;
    };
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
  }, []);

  const jumpToLatest = () => {
    const column = scrollRef.current;
    if (!column) return;
    if (findOpen) afterFind.current = true;
    follow(true);
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      toBottom();
      return;
    }
    // The places it passes on its way are no choice of the reader's.
    jumping.current = true;
    const land = () => {
      jumping.current = false;
      clearTimeout(fallback);
      column.removeEventListener("scrollend", land);
      // It aims at the bottom of the moment it started.
      if (follows.current && !findOpen) toBottom();
    };
    const fallback = setTimeout(land, JUMP_MS);
    column.addEventListener("scrollend", land);
    column.scrollTo({ top: column.scrollHeight, behavior: "smooth" });
  };

  return { atBottom, column: { onScroll, ...upInputs }, jumpToLatest };
}
