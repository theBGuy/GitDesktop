let restore: (() => void) | undefined;

/** Records the `data-row` of every element scrolled into view, in order (jsdom
 *  has no `scrollIntoView`). A suite that records calls `restoreScrolls` after
 *  each test. */
export function recordScrolls() {
  restoreScrolls();
  const scrolled: (string | null)[] = [];
  const proto = Element.prototype;
  const original = Object.getOwnPropertyDescriptor(proto, "scrollIntoView");
  restore = () => {
    if (original) Object.defineProperty(proto, "scrollIntoView", original);
    else Reflect.deleteProperty(proto, "scrollIntoView");
  };
  Object.defineProperty(proto, "scrollIntoView", {
    configurable: true,
    writable: true,
    value(this: Element) {
      scrolled.push(this.getAttribute("data-row"));
    },
  });
  return scrolled;
}

/** Puts back the prototype's own `scrollIntoView`; a no-op when nothing is
 *  recording. */
export function restoreScrolls() {
  restore?.();
  restore = undefined;
}
