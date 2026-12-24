import { type PointerEvent, useLayoutEffect, useRef } from "react";
import { rowOf } from "./use-row-focus";

const rowsIn = (list: HTMLElement) => [
  ...list.querySelectorAll<HTMLElement>("[data-row]"),
];

/** Keeps the row the reader is at in its place while sessions join the list by themselves:
 *  the row with the focus, else the one under the pointer, else the first one in view. A
 *  list at its top that holds neither just grows. `read` goes into a `SnapshotMark` that
 *  changes with the rows. The scroller takes the handlers, and needs
 *  `overflow-anchor: none` meanwhile, or Chromium moves it a second time. */
export function useHeldPlace(list: () => HTMLElement | null, on: boolean) {
  const tops = useRef<ReadonlyMap<string, number> | null>(null);
  const pointed = useRef<string | undefined>(undefined);
  /** Of the commit before: the last rows of an import can come with its end. */
  const wasOn = useRef(false);
  // No dependencies: `read` says which commit moved the rows.
  useLayoutEffect(() => {
    wasOn.current = on;
    const before = tops.current;
    tops.current = null;
    const node = list();
    if (!node || !before) return;
    const rows = rowsIn(node);
    const topOf = (row: HTMLElement) => before.get(row.dataset.row ?? "");
    const focused = document.activeElement;
    const at =
      (focused && node.contains(focused) && rowOf(focused)) ||
      rows.find((row) => row.dataset.row === pointed.current) ||
      (node.scrollTop > 0 &&
        rows.find((row) => {
          const top = topOf(row);
          return top !== undefined && top + row.offsetHeight > node.scrollTop;
        }));
    const was = at ? topOf(at) : undefined;
    if (at && was !== undefined && at.offsetTop !== was)
      node.scrollTop += at.offsetTop - was;
  });
  return {
    /** Right before the rows change: rows also change their height between commits. */
    read: () => {
      const node = list();
      if (node && (on || wasOn.current))
        tops.current = new Map(
          rowsIn(node).map((row) => [row.dataset.row ?? "", row.offsetTop]),
        );
    },
    handlers: {
      onPointerOver: ({ target, pointerType }: PointerEvent) => {
        // A finger that was lifted points at nothing.
        pointed.current =
          pointerType === "touch" ? undefined : rowOf(target)?.dataset.row;
      },
      onPointerLeave: () => {
        pointed.current = undefined;
      },
    },
  };
}
