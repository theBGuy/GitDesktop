import { type RefObject, useLayoutEffect } from "react";
import { revealRow } from "@/lib/stores/list-scroll";

/**
 * Keeps an entry in view when its list changes size: the one with focus, since
 * Enter acts on it, else the one `current` selects. A list that comes and goes
 * under one owner says so in `mounted`.
 */
export function useRevealOnResize(
  listRef: RefObject<HTMLElement | null>,
  current: string,
  mounted = true,
) {
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!mounted || !list) return;
    const observer = new ResizeObserver(() => {
      const focused = document.activeElement;
      const inside = focused !== list && list.contains(focused);
      revealRow(list, inside ? focused : list.querySelector(current));
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, [listRef, current, mounted]);
}
