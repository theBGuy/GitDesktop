import { type RefObject, useLayoutEffect, useRef, useState } from "react";

/** Where the ref'd element sits in the window, in CSS px. */
export interface SpaceAbove {
  /** Its top's integer distance below the window top: the room above it. */
  space: number;
  /** Its top's distance above the window bottom: the `bottom` that sets a
   *  fixed box on it. */
  fromBottom: number;
  left: number;
  width: number;
}

const same = (a: SpaceAbove | null, b: SpaceAbove) =>
  a !== null &&
  a.space === b.space &&
  a.fromBottom === b.fromBottom &&
  a.left === b.left &&
  a.width === b.width;

/**
 * The ref'd element's place in the window, for a `position: fixed` box that
 * opens above it: fixed, the box escapes every scrolling ancestor, so its room
 * runs up to the window top. That holds only while no ancestor is a containing
 * block for fixed boxes (a transform, filter, perspective, `contain`,
 * `will-change` of those); none is today, and adding one would misplace the box.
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
        space: Math.round(rect.top),
        fromBottom: window.innerHeight - rect.top,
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
