// A conversation's jump moves any column scrolling around the thread the least
// that shows the edge it jumped to. jsdom lays nothing out, so the outer column
// and the thread's viewport carry stubbed metrics whose rects follow the
// outer column's scrollTop.
import { act, render } from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  ConversationScrollArea,
  type ConversationScrollHandle,
} from "@/features/conversations/ConversationScrollArea";

/** A 400px outer column (1000px of content) whose content holds the thread's
 *  300px viewport 500px down; the viewport scrolls 2000px of thread. */
function renderThread() {
  const handle = createRef<ConversationScrollHandle>();
  const { container } = render(
    <div data-testid="column">
      <ConversationScrollArea ref={handle}>
        <p>thread</p>
      </ConversationScrollArea>
    </div>,
  );
  const column = container.querySelector<HTMLElement>(
    '[data-testid="column"]',
  ) as HTMLElement;
  const viewport = container.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  ) as HTMLElement;
  column.style.overflowY = "auto";
  const scrollable = (
    el: HTMLElement,
    client: number,
    content: number,
    start: number,
  ) => {
    let scrolled = start;
    Object.defineProperties(el, {
      clientHeight: { value: client, configurable: true },
      scrollHeight: { value: content, configurable: true },
      scrollTop: {
        get: () => scrolled,
        set: (v: number) => {
          scrolled = Math.max(0, Math.min(content - client, v));
        },
        configurable: true,
      },
    });
  };
  column.getBoundingClientRect = () => new DOMRect(0, 0, 300, 400);
  viewport.getBoundingClientRect = () =>
    new DOMRect(0, 500 - column.scrollTop, 300, 300);
  return { handle, column, viewport, scrollable };
}

function reduceMotion() {
  const media = vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: () => false,
      }) as MediaQueryList,
  );
  onTestFinished(() => media.mockRestore());
}

/** jsdom has no scrollTo: a stand-in that lands at once and reports it. */
function smoothScrollLands() {
  const proto = HTMLElement.prototype as Partial<HTMLElement>;
  const had = Object.hasOwn(proto, "scrollTo");
  const prior = proto.scrollTo;
  proto.scrollTo = function (this: HTMLElement, options?: unknown) {
    this.scrollTop = (options as ScrollToOptions).top ?? this.scrollTop;
    this.dispatchEvent(new Event("scrollend"));
  } as HTMLElement["scrollTo"];
  onTestFinished(() => {
    if (had) proto.scrollTo = prior;
    else Reflect.deleteProperty(proto, "scrollTo");
  });
}

describe.each([
  ["reduced motion", reduceMotion],
  ["a smooth scroll", smoothScrollLands],
])("a conversation's jump under %s", (_, setUp) => {
  it("to the bottom also shows the thread's end in the outer column", () => {
    setUp();
    const { handle, column, viewport, scrollable } = renderThread();
    scrollable(column, 400, 1000, 0);
    scrollable(viewport, 300, 2000, 0);
    act(() => handle.current?.jumpToBottom());
    expect(viewport.scrollTop).toBe(1700);
    const box = viewport.getBoundingClientRect();
    expect(box.bottom).toBeLessThanOrEqual(400);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(column.scrollTop).toBe(400);
  });

  it("to the top also shows the thread's start in the outer column", () => {
    setUp();
    const { handle, column, viewport, scrollable } = renderThread();
    scrollable(column, 400, 1000, 600);
    scrollable(viewport, 300, 2000, 1700);
    act(() => handle.current?.jumpToTop());
    expect(viewport.scrollTop).toBe(0);
    const box = viewport.getBoundingClientRect();
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(400);
    expect(column.scrollTop).toBe(500);
  });

  it("lines a thread taller than the column up on the edge it jumped to", () => {
    setUp();
    const { handle, column, viewport, scrollable } = renderThread();
    column.getBoundingClientRect = () => new DOMRect(0, 0, 300, 200);
    scrollable(column, 200, 1000, 0);
    scrollable(viewport, 300, 2000, 0);
    act(() => handle.current?.jumpToBottom());
    expect(viewport.getBoundingClientRect().bottom).toBe(200);
    act(() => handle.current?.jumpToTop());
    expect(viewport.getBoundingClientRect().top).toBe(0);
    expect(viewport.scrollTop).toBe(0);
  });
});
