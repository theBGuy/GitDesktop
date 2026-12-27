import { useLayoutEffect, useRef } from "react";

/** A link's dialog can open under a press meant for the browser, or for what stood there a
 *  moment ago. Longer than a double click, and shorter than it takes to read the dialog. */
export const EARLY_PRESS_MS = 700;

/**
 * Answers whether a press on a dialog that opened by itself comes too soon to be meant for
 * it. The time counts from the opening, or from the window's first focus after it: what was
 * pressed until then went to another program. Always false while the dialog is closed.
 */
export function useEarlyPress(isOpen: boolean): () => boolean {
  const seenAtRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!isOpen) return;
    const see = () => {
      seenAtRef.current ??= performance.now();
    };
    seenAtRef.current = null;
    if (document.hasFocus()) {
      see();
      return;
    }
    window.addEventListener("focus", see, { once: true });
    return () => window.removeEventListener("focus", see);
  }, [isOpen]);
  return () => {
    if (!isOpen) return false;
    // A focus that came without its event must not hold the dialog for good.
    if (document.hasFocus()) seenAtRef.current ??= performance.now();
    const seenAt = seenAtRef.current;
    return seenAt === null || performance.now() - seenAt < EARLY_PRESS_MS;
  };
}

/** Whether what closes a dialog is a press outside that nobody made there: an early one, or
 *  one on the root element, which gets every press while a view transition runs. */
export function isStrayOutsidePress(
  { reason, event }: { reason: string; event: Event },
  isEarly: () => boolean,
): boolean {
  if (reason !== "outside-press") return false;
  return event.target === document.documentElement || isEarly();
}
