// The header's chips row cuts off what doesn't fit in it. A control there can only be used
// while all of it shows.
import { type RefObject, useLayoutEffect, useState } from "react";
import { landFocus } from "@/components/confirm-swap-focus";
import { SCREEN } from "./boxes";

/** On a control of such a row; the value names it. */
export const WHOLE_ATTR = "data-whole";

/** Zoom puts edges that meet on fractions of a pixel. */
const SLACK_PX = 0.5;

type Edges = Pick<DOMRect, "left" | "right">;

export const fits = (row: Edges, control: Edges): boolean =>
  control.left >= row.left - SLACK_PX && control.right <= row.right + SLACK_PX;

/** The names of the row's controls that are cut off, joined by spaces. One that holds the focus
 *  hands it to the screen first: an inert one would drop it. */
export function useCutControls(rowRef: RefObject<HTMLElement | null>): string {
  const [cut, setCut] = useState("");
  // After every render, since each can bring another chip.
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const controls = [...row.querySelectorAll<HTMLElement>(`[${WHOLE_ATTR}]`)];
    const measure = () => {
      const room = row.getBoundingClientRect();
      const over = controls.filter(
        (one) => !fits(room, one.getBoundingClientRect()),
      );
      if (over.some((one) => one.contains(document.activeElement)))
        landFocus(row.closest(SCREEN));
      setCut(over.map((one) => one.getAttribute(WHOLE_ATTR)).join(" "));
    };
    measure();
    // Each chip too: one that grows pushes the next.
    const observer = new ResizeObserver(measure);
    for (const one of new Set([row, ...row.children, ...controls]))
      observer.observe(one);
    return () => observer.disconnect();
  });
  return cut;
}
