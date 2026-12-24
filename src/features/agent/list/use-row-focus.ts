import {
  type FocusEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { CLAIM_HOLD_SELECTOR, focusIsLost } from "@/lib/focus-lost";

/** The row element an event came from, or null for a heading and the space around. */
export function rowOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element
    ? target.closest<HTMLElement>("[data-row]")
    : null;
}

export const findRow = (list: Element | null, id: string | undefined) =>
  id === undefined
    ? null
    : (list?.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`) ??
      null);

/** Keeps the keyboard in the list when the row it was on goes away: focus lands on the
 *  row now in its place, or on `fallback` when none is left. Landing never opens a
 *  session. */
export function useRowFocus({
  list,
  ids,
  visit,
  first,
  fallback,
  onHold,
}: {
  list: () => HTMLElement | null;
  /** The drawn rows, in order. */
  ids: readonly string[];
  /** `useRepoVisitKey`'s: another visit's rows have no place in this one's. */
  visit: string;
  /** Where focus lands in a list that wasn't on screen before. */
  first: string | undefined;
  fallback: () => HTMLElement | null;
  /** The row that has the focus now, or lent it to its menu or to a prompt. */
  onHold: (id: string | null) => void;
}) {
  const [lastId, setLastId] = useState<string | null>(null);
  // What `onHold` was told last.
  const holder = useRef<string | null>(null);
  const drawn = useRef({ ids, visit, first });
  const frame = useRef(0);

  function hold(id: string | null) {
    holder.current = id;
    onHold(id);
  }

  function land(index: number, from: string) {
    if (focusIsLost()) {
      const { ids, visit, first } = drawn.current;
      const id = visit === from ? ids[Math.min(index, ids.length - 1)] : first;
      if (!landFocus(findRow(list(), id))) landFocus(fallback());
      return;
    }
    // A prompt or menu holds focus for as long as it is open, and then hands it back to
    // a row that is gone.
    if (document.activeElement?.closest(CLAIM_HOLD_SELECTOR))
      frame.current = requestAnimationFrame(() => land(index, from));
  }

  useLayoutEffect(() => {
    const before = drawn.current;
    drawn.current = { ids, visit, first };
    const id = holder.current;
    if (id === null || ids.includes(id)) return;
    hold(null);
    cancelAnimationFrame(frame.current);
    land(before.ids.indexOf(id), before.visit);
  });
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  return {
    lastId,
    onFocus(e: FocusEvent) {
      const id = rowOf(e.target)?.dataset.row;
      if (id === undefined) return;
      hold(id);
      setLastId(id);
    },
    onBlur(e: FocusEvent) {
      const next = e.relatedTarget;
      if (next !== null) {
        if (!next.closest(CLAIM_HOLD_SELECTOR)) hold(null);
        return;
      }
      const row = rowOf(e.target);
      const id = row?.dataset.row;
      // A row that is leaving loses focus too, and so does one whose window did.
      queueMicrotask(() => {
        if (row?.isConnected && document.activeElement !== row)
          if (holder.current === id) hold(null);
      });
    },
  };
}
