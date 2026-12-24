import { ChatCircleIcon } from "@phosphor-icons/react";
import {
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { DisabledReasonButton } from "@/components/disabled-reason-button";
import { ASKING_HOLD, askAbout } from "@/features/agent/panel/ask-side";
import { useAgentStore } from "@/features/agent/store";
import { useSideChats } from "@/features/agent/store/side";
import { FIND_SKIP_ATTR } from "@/features/find/find-dom";
import { timelineBeside } from "./boxes";
import { atColumnBottom } from "./column";
import { isSameRange, type Marked, markedIn, noteMarked } from "./marked";
import { sideHold } from "./rewind";

const GAP_PX = 4;
const HEIGHT_PX = 26;
/** At least the button's. */
const WIDTH_PX = 164;
const EDGE_PX = 8;
/** How long after a new layout a scroll can still be its echo. */
const SETTLE_MS = 100;

/** In the timeline. Null = every line in view is marked, so the button gets a row of its own
 *  below them. */
type Place = { top: number; right: number } | null;

/** Below the last marked line, or above the first one when that is where the room is.
 *  Undefined = no marked line is in view. */
function placeOf(range: Range, column: Element): Place | undefined {
  const view = column.getBoundingClientRect();
  const origin = timelineBeside(column)?.getBoundingClientRect() ?? view;
  const lines = [...range.getClientRects()].filter(
    ({ width, height }) => width > 0 && height > 0,
  );
  const top = Math.min(...lines.map((line) => line.top));
  const bottom = Math.max(...lines.map((line) => line.bottom));
  if (!lines.some((one) => one.bottom > view.top && one.top < view.bottom))
    return undefined;
  const last = lines.findLast((line) => line.bottom === bottom);
  const first = lines.find((line) => line.top === top);
  const place = (y: number, line: DOMRect | undefined) => ({
    top: y - origin.top,
    // It ends where the line does, but never sticks out on the left.
    right: Math.max(
      EDGE_PX,
      Math.min(
        view.right - (line?.right ?? view.right),
        view.width - WIDTH_PX - EDGE_PX,
      ),
    ),
  });
  const below = bottom + GAP_PX;
  if (below >= view.top && below + HEIGHT_PX <= view.bottom)
    return place(below, last);
  const above = top - GAP_PX - HEIGHT_PX;
  if (above >= view.top && above + HEIGHT_PX <= view.bottom)
    return place(above, first);
  return null;
}

const isSamePlace = (a: Place | undefined, b: Place | undefined) =>
  a === b || (!!a && !!b && a.top === b.top && a.right === b.right);

/** The marked text of a conversation, once the press or the key that marked it is over. */
function useMarked(
  contentRef: RefObject<HTMLElement | null>,
  scrollRef: RefObject<HTMLElement | null>,
) {
  /** Its place is undefined while a new layout keeps the text out of view. */
  const [shown, setShown] = useState<
    (Marked & { place: Place | undefined }) | null
  >(null);
  /** One that scrolled away doesn't come back with the next key. */
  const passed = useRef<Range | null>(null);
  /** The column as it was measured last. */
  const layout = useRef({ height: 0, view: 0, width: 0 });
  const laidOutAt = useRef(Number.NEGATIVE_INFINITY);

  const show = (next: typeof shown) => {
    noteMarked(next?.text ?? null);
    setShown(next);
  };
  /** Only the button goes: the text stands marked, and the action can still ask. */
  const hide = () => {
    passed.current = shown?.range ?? null;
    setShown(null);
  };
  /** Whether the column is laid out anew since the last look. */
  const isNewLayout = (column: HTMLElement) => {
    const before = layout.current;
    layout.current = {
      height: column.scrollHeight,
      view: column.clientHeight,
      width: column.clientWidth,
    };
    return (
      layout.current.height !== before.height ||
      layout.current.view !== before.view ||
      layout.current.width !== before.width
    );
  };
  const look = useEffectEvent(() => {
    const [content, column] = [contentRef.current, scrollRef.current];
    if (!content || !column) return;
    const marked = markedIn(content);
    if (!marked) {
      if (shown) show(null);
      return;
    }
    if (passed.current && isSameRange(passed.current, marked.range)) return;
    passed.current = null;
    if (shown && isSameRange(shown.range, marked.range)) return;
    isNewLayout(column);
    show({ ...marked, place: placeOf(marked.range, column) ?? null });
  });
  const onSelection = useEffectEvent(() => {
    const known = shown?.range ?? passed.current;
    if (!known || !contentRef.current) return;
    const marked = markedIn(contentRef.current);
    if (marked && isSameRange(marked.range, known)) return;
    passed.current = null;
    show(null);
  });
  const onScroll = useEffectEvent(() => {
    const column = scrollRef.current;
    if (!shown || shown.place === null || !column) return;
    // New text or another width moved it along, not the reader.
    const isEcho =
      (isNewLayout(column) && atColumnBottom(column)) ||
      performance.now() - laidOutAt.current < SETTLE_MS;
    const place = placeOf(shown.range, column);
    if (isEcho && place !== null) setShown({ ...shown, place });
    else hide();
  });
  const onLayout = useEffectEvent(() => {
    const column = scrollRef.current;
    if (!shown || !column) return;
    isNewLayout(column);
    laidOutAt.current = performance.now();
    const place = placeOf(shown.range, column);
    if (!isSamePlace(place, shown.place)) setShown({ ...shown, place });
  });
  useEffect(() => {
    // A press on marked text drops it only after the release.
    const onUp = () => setTimeout(look);
    const column = scrollRef.current;
    document.addEventListener("pointerup", onUp);
    document.addEventListener("keyup", look);
    document.addEventListener("selectionchange", onSelection);
    column?.addEventListener("scroll", onScroll, { passive: true });
    const observer = new ResizeObserver(() => onLayout());
    for (const one of [column, contentRef.current])
      if (one) observer.observe(one);
    return () => {
      observer.disconnect();
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("keyup", look);
      document.removeEventListener("selectionchange", onSelection);
      column?.removeEventListener("scroll", onScroll);
      noteMarked(null);
    };
  }, [scrollRef, contentRef]);
  return {
    shown,
    drop: () => {
      passed.current = shown?.range ?? null;
      show(null);
    },
  };
}

/** Asks about the marked text of a session's conversation in a side chat. */
export function AskAside({
  sessionId,
  contentRef,
  scrollRef,
}: {
  sessionId: string;
  contentRef: RefObject<HTMLElement | null>;
  scrollRef: RefObject<HTMLElement | null>;
}) {
  const { shown, drop } = useMarked(contentRef, scrollRef);
  const beside = useAgentStore((s) => sideHold(s, sessionId));
  const isAsking = useSideChats(({ asking }) => sessionId in asking);
  // Its place is in the box of the question that is on its way out.
  const hold = beside ?? (isAsking ? ASKING_HOLD : null);
  // It leaves with the focus in it when the text is dropped by other means than a press.
  const hadFocus = useRef(false);
  const isDrawn = shown !== null && shown.place !== undefined;
  useLayoutEffect(() => {
    if (isDrawn || !hadFocus.current) return;
    hadFocus.current = false;
    if (document.activeElement === document.body)
      scrollRef.current?.focus({ preventScroll: true });
  }, [isDrawn, scrollRef]);
  if (shown?.place === undefined) return null;
  const { place, text } = shown;
  return (
    <div
      {...{ [FIND_SKIP_ATTR]: "" }}
      data-ask-aside={place ? "text" : "row"}
      onFocus={() => {
        hadFocus.current = true;
      }}
      onBlur={({ relatedTarget }) => {
        if (relatedTarget) hadFocus.current = false;
      }}
      style={place ?? undefined}
      className={
        // A held button is translucent, and lies on text.
        place
          ? "absolute z-10 flex bg-background"
          : "flex shrink-0 justify-end border-t px-4 py-1"
      }
    >
      <DisabledReasonButton
        size="sm"
        variant="outline"
        className="h-6.5 bg-background text-[11px] shadow-sm dark:bg-background"
        disabled={hold !== null}
        reason={hold}
        // The press would drop the text it is about.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          drop();
          askAbout(sessionId, text);
        }}
      >
        <ChatCircleIcon aria-hidden />
        Ask in a side chat
      </DisabledReasonButton>
    </div>
  );
}
