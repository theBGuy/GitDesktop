// A conversation's jump moves any column scrolling around the thread the least
// that shows the edge it jumped to. jsdom lays nothing out, so the outer column
// and the thread's viewport carry stubbed metrics whose rects follow the
// outer column's scrollTop.
import { act, render, screen, waitFor } from "@testing-library/react";
import { createRef, type ReactNode } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  ConversationScrollArea,
  type ConversationScrollHandle,
} from "@/features/conversations/ConversationScrollArea";

/** A 400px outer column (1000px of content) whose content holds the thread's
 *  300px viewport 500px down; the viewport scrolls 2000px of thread. */
function renderThread({
  header,
  thread = <p>thread</p>,
}: {
  header?: ReactNode;
  thread?: ReactNode;
} = {}) {
  const handle = createRef<ConversationScrollHandle>();
  const { container } = render(
    <div data-testid="column">
      {header}
      <ConversationScrollArea ref={handle}>{thread}</ConversationScrollArea>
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

/** No motion: the jump lands in its own call, so there is nothing to land. */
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
  return () => undefined;
}

/** jsdom has no scrollTo: a stand-in that holds each smooth scroll until the
 *  test lands it, so the outer reveal runs while the viewport still animates,
 *  and counts any write to the animating scroller's offset meanwhile. */
function smoothScrollLands() {
  const proto = HTMLElement.prototype as Partial<HTMLElement>;
  const had = Object.hasOwn(proto, "scrollTo");
  const prior = proto.scrollTo;
  const pending: {
    el: HTMLElement;
    options: ScrollToOptions;
    writes: number;
    restore: () => void;
  }[] = [];
  proto.scrollTo = function (this: HTMLElement, options?: unknown) {
    const own = Object.getOwnPropertyDescriptor(this, "scrollTop");
    const call = {
      el: this,
      options: options as ScrollToOptions,
      writes: 0,
      restore: () => {
        if (own) Object.defineProperty(this, "scrollTop", own);
      },
    };
    if (own?.set) {
      const set = own.set;
      Object.defineProperty(this, "scrollTop", {
        ...own,
        set: (v: number) => {
          call.writes += 1;
          set.call(this, v);
        },
      });
    }
    pending.push(call);
  } as HTMLElement["scrollTo"];
  onTestFinished(() => {
    if (had) proto.scrollTo = prior;
    else Reflect.deleteProperty(proto, "scrollTo");
  });
  return () => {
    expect(pending.length).toBeGreaterThan(0);
    for (const call of pending.splice(0)) {
      expect(call.options.behavior).toBe("smooth");
      expect(call.writes, "a write to the animating scroller").toBe(0);
      call.restore();
      call.el.scrollTop = call.options.top ?? call.el.scrollTop;
      call.el.dispatchEvent(new Event("scrollend"));
    }
  };
}

// Each thread here overflows its viewport. Control: drop the focus onto the
// overflowing viewport; red: each case's focus check.
describe.each([
  ["reduced motion", reduceMotion],
  ["a smooth scroll", smoothScrollLands],
])("a conversation's jump under %s", (_, setUp) => {
  it("to the bottom also shows the thread's end in the outer column", () => {
    const land = setUp();
    const { handle, column, viewport, scrollable } = renderThread();
    scrollable(column, 400, 1000, 0);
    scrollable(viewport, 300, 2000, 0);
    act(() => handle.current?.jumpToBottom());
    // The outer column moved before the viewport's own scroll lands.
    expect(column.scrollTop).toBe(400);
    // An overflowing thread takes focus onto its scroller with the jump.
    expect(viewport).toHaveFocus();
    act(land);
    expect(viewport.scrollTop).toBe(1700);
    const box = viewport.getBoundingClientRect();
    expect(box.bottom).toBeLessThanOrEqual(400);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(column.scrollTop).toBe(400);
  });

  it("to the top also shows the thread's start in the outer column", () => {
    const land = setUp();
    const { handle, column, viewport, scrollable } = renderThread();
    scrollable(column, 400, 1000, 600);
    scrollable(viewport, 300, 2000, 1700);
    act(() => handle.current?.jumpToTop());
    expect(column.scrollTop).toBe(500);
    expect(viewport).toHaveFocus();
    act(land);
    expect(viewport.scrollTop).toBe(0);
    const box = viewport.getBoundingClientRect();
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.bottom).toBeLessThanOrEqual(400);
    expect(column.scrollTop).toBe(500);
  });

  it("lines a thread taller than the column up on the edge it jumped to", () => {
    const land = setUp();
    const { handle, column, viewport, scrollable } = renderThread();
    column.getBoundingClientRect = () => new DOMRect(0, 0, 300, 200);
    scrollable(column, 200, 1000, 0);
    scrollable(viewport, 300, 2000, 0);
    act(() => handle.current?.jumpToBottom());
    expect(viewport.getBoundingClientRect().bottom).toBe(200);
    expect(viewport).toHaveFocus();
    act(land);
    act(() => handle.current?.jumpToTop());
    expect(viewport.getBoundingClientRect().top).toBe(0);
    act(land);
    expect(viewport.scrollTop).toBe(0);
  });
});

/** An engine's scrolling as far as a replaced jump needs: a smooth scroll
 *  keeps animating toward its target until an instant scroll stops it, and
 *  lands when the test runs the animation. */
function engineScroll() {
  const proto = HTMLElement.prototype as Partial<HTMLElement>;
  const had = Object.hasOwn(proto, "scrollTo");
  const prior = proto.scrollTo;
  const animating = new Map<HTMLElement, number>();
  proto.scrollTo = function (this: HTMLElement, options?: unknown) {
    const { top, behavior } = options as ScrollToOptions;
    if (behavior === "smooth") {
      animating.set(this, top ?? this.scrollTop);
      return;
    }
    animating.delete(this);
    if (top !== undefined) this.scrollTop = top;
  } as HTMLElement["scrollTo"];
  onTestFinished(() => {
    if (had) proto.scrollTo = prior;
    else Reflect.deleteProperty(proto, "scrollTo");
  });
  return () => {
    for (const [el, top] of animating) {
      el.scrollTop = top;
      el.dispatchEvent(new Event("scrollend"));
    }
    animating.clear();
  };
}

describe("a jump that replaces a smooth one still under way", () => {
  // Control: drop the instant stop; red: the thread lands at its bottom.
  it("stops the earlier jump when the replacement is already where it goes", () => {
    const animate = engineScroll();
    const { handle, column, viewport, scrollable } = renderThread();
    scrollable(column, 400, 1000, 0);
    scrollable(viewport, 300, 2000, 0);
    act(() => handle.current?.jumpToBottom());
    // Bottom's animation hasn't moved the thread yet when Top replaces it.
    expect(viewport.scrollTop).toBe(0);
    act(() => handle.current?.jumpToTop());
    act(animate);
    expect(viewport.scrollTop).toBe(0);
  });

  // Control: run the replacement instantly; red: the 900 before the animation.
  it("runs a replacement that moves as a smooth jump of its own", () => {
    const animate = engineScroll();
    const { handle, column, viewport, scrollable } = renderThread();
    scrollable(column, 400, 1000, 0);
    scrollable(viewport, 300, 2000, 900);
    act(() => handle.current?.jumpToBottom());
    act(() => handle.current?.jumpToTop());
    // Still animating: the thread hasn't moved until the animation runs.
    expect(viewport.scrollTop).toBe(900);
    act(animate);
    expect(viewport.scrollTop).toBe(0);
  });
});

describe("showing another record's thread at its top", () => {
  it("moves the thread to offset zero, and neither focus nor the outer column", () => {
    const { handle, column, viewport, scrollable } = renderThread({
      header: <button type="button">Edit</button>,
    });
    scrollable(column, 400, 1000, 350);
    scrollable(viewport, 300, 2000, 900);
    act(() => viewport.dispatchEvent(new Event("scroll")));
    screen.getByRole("button", { name: "Jump to top" });
    const edit = screen.getByRole("button", { name: "Edit" });
    act(() => edit.focus());
    act(() => handle.current?.showTop());
    expect(viewport.scrollTop).toBe(0);
    expect(column.scrollTop).toBe(350);
    expect(edit).toHaveFocus();
    return waitFor(() =>
      expect(screen.queryByRole("button", { name: "Jump to top" })).toBeNull(),
    );
  });

  // Control: drop the cancel; red: the thread lands at its bottom, and a later
  // scroll offers no way back to the top.
  it("cancels a jump still under way", () => {
    const animate = engineScroll();
    const { handle, column, viewport, scrollable } = renderThread();
    scrollable(column, 400, 1000, 0);
    scrollable(viewport, 300, 2000, 500);
    act(() => handle.current?.jumpToBottom());
    act(() => handle.current?.showTop());
    expect(viewport.scrollTop).toBe(0);
    act(animate);
    expect(viewport.scrollTop).toBe(0);
    // The cancelled jump no longer holds the edges' measure back.
    viewport.scrollTop = 600;
    act(() => viewport.dispatchEvent(new Event("scroll")));
    screen.getByRole("button", { name: "Jump to top" });
  });
});

/** Lays `el` out `offset` px down the column's content. */
function placeIn(
  el: HTMLElement,
  column: HTMLElement,
  offset: number,
  height = 21,
) {
  el.getBoundingClientRect = () =>
    new DOMRect(0, offset - column.scrollTop, 80, height);
}

// A thread that fits its viewport: focus moves onto the thread only when the
// jump's column move left it out of view, wherever in the column it sat.
describe("a jump with a thread that fits", () => {
  // Control: drop the keep-in-view step; red: focus stays on the hidden Edit.
  it("hands header focus the column's move hid to the thread", () => {
    reduceMotion();
    const { handle, column, viewport, scrollable } = renderThread({
      header: <button type="button">Edit</button>,
    });
    scrollable(column, 400, 1000, 0);
    scrollable(viewport, 300, 300, 0);
    const edit = document.querySelector("button") as HTMLButtonElement;
    placeIn(edit, column, 10);
    act(() => edit.focus());
    act(() => handle.current?.jumpToBottom());
    expect(column.scrollTop).toBe(400);
    expect(viewport).toHaveFocus();
  });

  // Control: focus the thread on every jump; red: focus leaves Edit.
  it("leaves header focus the column's small move kept in view", () => {
    reduceMotion();
    const { handle, column, viewport, scrollable } = renderThread({
      header: <button type="button">Edit</button>,
    });
    viewport.getBoundingClientRect = () =>
      new DOMRect(0, 150 - column.scrollTop, 300, 300);
    scrollable(column, 400, 1000, 0);
    scrollable(viewport, 300, 300, 0);
    const edit = document.querySelector("button") as HTMLButtonElement;
    placeIn(edit, column, 100);
    act(() => edit.focus());
    act(() => handle.current?.jumpToBottom());
    expect(column.scrollTop).toBe(50);
    expect(edit).toHaveFocus();
  });

  it("leaves focus where it is when the column doesn't move", () => {
    reduceMotion();
    const { handle, column, viewport, scrollable } = renderThread({
      header: <button type="button">Edit</button>,
    });
    viewport.getBoundingClientRect = () =>
      new DOMRect(0, 50 - column.scrollTop, 300, 300);
    scrollable(column, 400, 1000, 0);
    scrollable(viewport, 300, 300, 0);
    const edit = document.querySelector("button") as HTMLButtonElement;
    placeIn(edit, column, 10);
    act(() => edit.focus());
    act(() => handle.current?.jumpToBottom());
    expect(column.scrollTop).toBe(0);
    expect(edit).toHaveFocus();
  });

  // A 256 px thread in a 200 px column: lining its bottom up hides its top.
  // Control: drop the keep-in-view step; red: focus stays on the hidden Reply.
  it("hands focus inside the thread that the column's move hid to the thread", () => {
    reduceMotion();
    const { handle, column, viewport, scrollable } = renderThread({
      thread: <button type="button">Reply</button>,
    });
    column.getBoundingClientRect = () => new DOMRect(0, 0, 300, 200);
    viewport.getBoundingClientRect = () =>
      new DOMRect(0, 180 - column.scrollTop, 300, 256);
    scrollable(column, 200, 1000, 180);
    scrollable(viewport, 256, 256, 0);
    const reply = document.querySelector("button") as HTMLButtonElement;
    placeIn(reply, column, 196);
    act(() => reply.focus());
    act(() => handle.current?.jumpToBottom());
    expect(column.scrollTop).toBe(236);
    expect(reply.getBoundingClientRect().bottom).toBeLessThan(0);
    expect(viewport).toHaveFocus();
  });

  // Control: focus the thread on every jump; red: focus leaves Reply.
  it("leaves focus inside the thread that the column's move kept in view", () => {
    reduceMotion();
    const { handle, column, viewport, scrollable } = renderThread({
      thread: <button type="button">Reply</button>,
    });
    scrollable(column, 400, 1000, 0);
    scrollable(viewport, 300, 300, 0);
    const reply = document.querySelector("button") as HTMLButtonElement;
    placeIn(reply, column, 516);
    act(() => reply.focus());
    act(() => handle.current?.jumpToBottom());
    expect(column.scrollTop).toBe(400);
    expect(reply).toHaveFocus();
  });
});
