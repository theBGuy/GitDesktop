import { type RefObject, useLayoutEffect, useRef, useState } from "react";

/** Where the ref'd element sits in the window, in CSS px, and the room on
 *  each side of it. */
export interface SpaceAbove {
  /** Its top's integer distance below the window top, floored: the room above
   *  it. Floored so a box sized to it never crosses the window top. */
  space: number;
  /** Its top's distance above the window bottom: the `bottom` that sets a
   *  fixed box on it. */
  fromBottom: number;
  /** Its bottom's integer distance above the window bottom, floored: the room
   *  below it. */
  spaceBelow: number;
  /** Its bottom's distance below the window top: the `top` that sets a fixed
   *  box under it. */
  fromTop: number;
  left: number;
  width: number;
}

const same = (a: SpaceAbove | null, b: SpaceAbove) =>
  a !== null &&
  a.space === b.space &&
  a.fromBottom === b.fromBottom &&
  a.spaceBelow === b.spaceBelow &&
  a.fromTop === b.fromTop &&
  a.left === b.left &&
  a.width === b.width;

/**
 * The ref'd element's place in the window, for a `position: fixed` box that
 * opens above or below it: fixed, the box escapes every scrolling ancestor, so
 * its room runs up to the window top or down to the window bottom. That holds
 * only while no ancestor is a containing block for fixed boxes (a transform,
 * filter, perspective, `contain`, `will-change` of those); none is today, and
 * adding one would misplace the box. A box sized to these rooms stays inside
 * the window only while the element itself is: one scrolled past the window
 * top has a negative room above, and the room below then starts off screen.
 * Measured while `active`: before paint on activation, then on every window
 * resize, every resize of the element or an ancestor, and every scroll anywhere
 * in the document (once per frame), so the box follows a scrolled view.
 * Listeners exist only while `active`. `null` until the first measurement.
 */
export function useSpaceAbove<T extends HTMLElement>(
  active: boolean,
): [RefObject<T | null>, SpaceAbove | null] {
  const ref = useRef<T | null>(null);
  const [place, setPlace] = useState<SpaceAbove | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const next = {
        space: Math.floor(rect.top),
        fromBottom: window.innerHeight - rect.top,
        spaceBelow: Math.floor(window.innerHeight - rect.bottom),
        fromTop: rect.bottom,
        left: rect.left,
        width: rect.width,
      };
      setPlace((prev) => (same(prev, next) ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    for (let box: HTMLElement | null = el; box; box = box.parentElement)
      ro.observe(box);
    window.addEventListener("resize", measure);
    // Scroll doesn't bubble, but a capture listener on the window hears every
    // scroller's, coalesced to a measure per frame.
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    const scrollOptions = { capture: true, passive: true } as const;
    window.addEventListener("scroll", onScroll, scrollOptions);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", onScroll, scrollOptions);
      cancelAnimationFrame(frame);
    };
  }, [active]);
  return [ref, place];
}
