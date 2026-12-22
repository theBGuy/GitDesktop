import { act } from "@testing-library/react";
import { expect } from "vitest";

/** A hidden trigger wrapper's classes: zero size and invisible, still in flow. */
export const COLLAPSED = ["invisible", "size-0", "overflow-hidden"];

/** Fails when `el` leaves the flow at any width: WebKit on macOS keeps the
 *  parent's old width once a container query puts such an element back. */
export function expectStaysInFlow(el: Element) {
  const moves = Array.from(el.classList).filter((c) =>
    /^(absolute|fixed|static|sr-only|not-sr-only)$/.test(
      c.split(":").at(-1) ?? c,
    ),
  );
  expect(moves).toEqual([]);
}

/** Transition utilities whose property list leaves out `visibility`. */
const VISIBILITY_FREE_TRANSITIONS = new Set([
  "transition-colors",
  "transition-opacity",
  "transition-shadow",
  "transition-transform",
  "transition-none",
]);

/** Whether a collapsed wrapper, or a focusable descendant of it, can
 *  transition `visibility`: on the wrapper that delays the hide the resize close
 *  waits for, on a descendant it keeps that control tabbable meanwhile. Either
 *  a transition utility (variants included) outside the set above, or a
 *  duration with no property, since CSS's initial property is `all`. */
export function transitionsVisibility(el: Element): boolean {
  const bases = Array.from(el.classList, (c) => c.split(":").at(-1) ?? c);
  const props = bases.filter((b) => /^transition(-|$)/.test(b));
  if (props.some((p) => !VISIBILITY_FREE_TRANSITIONS.has(p))) return true;
  return props.length === 0 && bases.some((b) => b.startsWith("duration-"));
}

export const FOCUSABLE = "button, a[href], input, select, textarea, [tabindex]";

/** Records the observers made while it is installed. */
export class RecordingResizeObserver {
  static made: RecordingResizeObserver[] = [];
  callback: ResizeObserverCallback;
  observed: Element[] = [];
  disconnected = false;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    RecordingResizeObserver.made.push(this);
  }
  observe = (el: Element) => {
    this.observed.push(el);
  };
  unobserve = () => undefined;
  disconnect = () => {
    this.disconnected = true;
  };
  /** Delivers one notification for `target`, as the browser does after
   *  layout. */
  fire = (target: Element) =>
    this.callback(
      [{ target } as unknown as ResizeObserverEntry],
      this as unknown as ResizeObserver,
    );
}

/** Lays `wrap` out (jsdom reports every `offsetParent` as null, a hidden
 *  box) and returns the resize that hides it: the box leaves layout, `during`
 *  runs (an engine that blurs the node it hid), and the wrapper's observer
 *  delivers its notification, as the browser does after layout. */
export function laidOutWrap(wrap: HTMLElement) {
  const observers = RecordingResizeObserver.made.filter((o) =>
    o.observed.includes(wrap),
  );
  expect(observers).toHaveLength(1);
  const [observer] = observers;
  let laidOut = true;
  Object.defineProperty(wrap, "offsetParent", {
    configurable: true,
    get: () => (laidOut ? document.body : null),
  });
  const notify = () => observer.fire(wrap);
  act(notify);
  return (during?: () => void) =>
    act(() => {
      laidOut = false;
      during?.();
      notify();
    });
}
