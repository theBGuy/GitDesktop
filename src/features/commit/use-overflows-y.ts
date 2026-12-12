import { type RefCallback, useCallback, useRef, useState } from "react";

/**
 * Whether the element the returned ref is attached to has content below its
 * bottom edge: Base UI's viewport rule, scrollHeight above clientHeight. The
 * element and each direct child are observed (a child mounting re-observes),
 * since a child growing changes the overflow without resizing the element.
 * Detaching resets to `false`; the next attach measures again.
 */
export function useOverflowsY<T extends HTMLElement>(): [
  RefCallback<T>,
  boolean,
] {
  const [overflows, setOverflows] = useState(false);
  const teardown = useRef<(() => void) | null>(null);
  const ref = useCallback((el: T | null) => {
    teardown.current?.();
    teardown.current = null;
    if (!el) {
      setOverflows(false);
      return;
    }
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight);
    const sizes = new ResizeObserver(measure);
    const observeAll = () => {
      sizes.disconnect();
      sizes.observe(el);
      for (const child of Array.from(el.children)) sizes.observe(child);
    };
    const children = new MutationObserver(() => {
      observeAll();
      measure();
    });
    children.observe(el, { childList: true });
    observeAll();
    measure();
    teardown.current = () => {
      sizes.disconnect();
      children.disconnect();
    };
  }, []);
  return [ref, overflows];
}
