import {
  type FocusEvent,
  type RefObject,
  useLayoutEffect,
  useRef,
} from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { focusIsLost } from "@/lib/focus-lost";

/** Keeps focus in a list whose rows go away under it: the row that takes the place of the
 *  one that left gets it, on the same control, else `fallback`. A row carries `data-row`,
 *  and a control that every row has `data-row-control`. The caller stays mounted while the
 *  list is empty. */
export function useRowLanding(
  ids: string[],
  fallback: RefObject<HTMLElement | null>,
) {
  const listRef = useRef<HTMLElement | null>(null);
  const held = useRef<{ id: string; index: number; control?: string } | null>(
    null,
  );
  const key = ids.join("\n");
  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` is `ids` by value.
  useLayoutEffect(() => {
    const at = held.current;
    if (!at) return;
    const index = ids.indexOf(at.id);
    if (index >= 0) {
      at.index = index;
      return;
    }
    held.current = null;
    if (!focusIsLost()) return;
    const next = ids[at.index];
    const row = listRef.current?.querySelector(
      `[data-row="${CSS.escape(next ?? "")}"]`,
    );
    const control =
      at.control && row?.querySelector(`[data-row-control="${at.control}"]`);
    landFocus(control || row || fallback.current);
  }, [key, fallback]);

  return {
    ref: (list: HTMLElement | null) => {
      listRef.current = list;
    },
    onFocus: ({ target }: FocusEvent<HTMLElement>) => {
      const id = target.closest<HTMLElement>("[data-row]")?.dataset.row;
      if (!id) return;
      held.current = {
        id,
        index: ids.indexOf(id),
        control:
          target.closest<HTMLElement>("[data-row-control]")?.dataset.rowControl,
      };
    },
    // A row that leaves with focus in it names nowhere that focus goes.
    onBlur: ({ currentTarget, relatedTarget }: FocusEvent<HTMLElement>) => {
      if (relatedTarget && !currentTarget.contains(relatedTarget as Node))
        held.current = null;
    },
  };
}
