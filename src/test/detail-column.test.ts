// jsdom lays nothing out, so these tests pin the detail column's class tokens
// and drive the reset helper over stubbed metrics; the layout itself is
// verified in the running app.
import { twMerge } from "tailwind-merge";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  DETAIL_BODY_MIN_CLASS,
  DETAIL_SCROLL_CLASS,
  resetDetailColumn,
} from "@/lib/detail-column";

const tokens = (classes: string) => classes.split(" ");

function expectScrollTokens(value: string) {
  expect(tokens(value)).toEqual([
    "relative",
    "flex",
    "min-h-0",
    "flex-1",
    "flex-col",
    "overflow-y-auto",
  ]);
}

// ConversationScrollArea merges the caller's class last over its own
// `relative min-h-0 overflow-hidden`, so the body's floor must win that merge.
function expectBodyTokens(value: string) {
  expect(tokens(value)).toEqual(["min-h-64", "flex-1"]);
  const merged = tokens(twMerge("relative min-h-0 overflow-hidden", value));
  expect(merged).toContain("min-h-64");
  expect(merged).not.toContain("min-h-0");
}

describe("the detail column classes", () => {
  it("scroll the header, strips and body as one positioned column of exactly these tokens", () => {
    expectScrollTokens(DETAIL_SCROLL_CLASS);
  });

  it("keep the body's floor on a zero basis, winning a merge over min-h-0", () => {
    expectBodyTokens(DETAIL_BODY_MIN_CLASS);
  });

  it("fail the pins on a mutated value", () => {
    expect(() =>
      expectBodyTokens(DETAIL_BODY_MIN_CLASS.replace("min-h-64", "min-h-0")),
    ).toThrow();
  });
});

describe("resetDetailColumn", () => {
  /** A column whose client box runs from y 50 to 150 and x 0 to 200, scrolled
   *  to 120 down and 108 across before the reset, holding a button `at` px
   *  down its content and `x` px across, `height` tall and `width` wide,
   *  optionally inside an inner vertical scroller placed `inner.top` px down
   *  the content with `inner.height` px of client box. Rects follow the
   *  column's scroll offsets; the inner scroller stays at its own top. */
  function columnWith({
    at,
    height = 20,
    x = 0,
    width = 100,
    inner,
  }: {
    at: number;
    height?: number;
    x?: number;
    width?: number;
    inner?: { top: number; height: number };
  }) {
    const column = document.createElement("div");
    column.style.overflowY = "auto";
    column.tabIndex = -1;
    let scrolled = 120;
    let across = 108;
    Object.defineProperties(column, {
      clientHeight: { value: 100 },
      clientWidth: { value: 200 },
      scrollTop: {
        get: () => scrolled,
        set: (v: number) => {
          scrolled = v;
        },
      },
      scrollLeft: {
        get: () => across,
        set: (v: number) => {
          across = v;
        },
      },
    });
    column.getBoundingClientRect = () => new DOMRect(0, 50, 200, 100);
    const target = document.createElement("button");
    target.getBoundingClientRect = () =>
      new DOMRect(x - across, 50 + at - scrolled, width, height);
    let parent: HTMLElement = column;
    if (inner) {
      const box = document.createElement("div");
      box.style.overflowY = "auto";
      Object.defineProperty(box, "clientHeight", { value: inner.height });
      box.getBoundingClientRect = () =>
        new DOMRect(0, 50 + inner.top - scrolled, 200, inner.height);
      column.append(box);
      parent = box;
    }
    parent.append(target);
    const outside = document.createElement("button");
    document.body.append(column, outside);
    onTestFinished(() => {
      column.remove();
      outside.remove();
    });
    return { column, target, outside };
  }

  it("goes back to the top when focus is outside the column or on it", () => {
    const first = columnWith({ at: 300 });
    first.outside.focus();
    resetDetailColumn(first.column);
    expect(first.column.scrollTop).toBe(0);
    expect(first.column.scrollLeft).toBe(0);
    first.column.focus();
    first.column.scrollTop = 120;
    first.column.scrollLeft = 108;
    resetDetailColumn(first.column);
    expect(first.column.scrollTop).toBe(0);
    expect(first.column.scrollLeft).toBe(0);
  });

  it("goes back to the left edge with a focused descendant in view there", () => {
    const { column, target } = columnWith({ at: 40, x: 20 });
    target.focus();
    resetDetailColumn(column);
    expect(column.scrollLeft).toBe(0);
    expect(column.scrollTop).toBe(0);
  });

  it("moves the least that shows a focused descendant past the right edge", () => {
    const { column, target } = columnWith({ at: 40, x: 250, width: 40 });
    target.focus();
    resetDetailColumn(column);
    expect(column.scrollLeft).toBe(90);
    expect(target.getBoundingClientRect().right).toBe(200);
    const wide = columnWith({ at: 40, x: 250, width: 300 });
    wide.target.focus();
    resetDetailColumn(wide.column);
    expect(wide.column.scrollLeft).toBe(250);
  });

  it("moves the least that shows a focused descendant below the fold", () => {
    const { column, target } = columnWith({ at: 300 });
    target.focus();
    resetDetailColumn(column);
    expect(column.scrollTop).toBe(220);
    const shown = target.getBoundingClientRect();
    expect(shown.top).toBeGreaterThanOrEqual(50);
    expect(shown.bottom).toBe(150);
  });

  it("lines a focused descendant taller than the column up at its top", () => {
    const { column, target } = columnWith({ at: 300, height: 250 });
    target.focus();
    resetDetailColumn(column);
    expect(column.scrollTop).toBe(300);
    expect(target.getBoundingClientRect().top).toBe(50);
  });

  it("leaves a focused descendant already in view, or above the top, at 0", () => {
    const inside = columnWith({ at: 40 });
    inside.target.focus();
    resetDetailColumn(inside.column);
    expect(inside.column.scrollTop).toBe(0);
    const above = columnWith({ at: -60 });
    above.target.focus();
    resetDetailColumn(above.column);
    expect(above.column.scrollTop).toBe(0);
  });

  it("ignores a null column", () => {
    expect(() => resetDetailColumn(null)).not.toThrow();
  });

  it("leaves a descendant an inner scroller hides entirely at the top", () => {
    const { column, target } = columnWith({
      at: 300,
      inner: { top: 0, height: 100 },
    });
    target.focus();
    resetDetailColumn(column);
    expect(column.scrollTop).toBe(0);
  });

  it("reveals only the part an inner scroller shows", () => {
    // The button runs 280-320 down the content; the inner box clips it at 300.
    const { column, target } = columnWith({
      at: 280,
      height: 40,
      inner: { top: 200, height: 100 },
    });
    target.focus();
    resetDetailColumn(column);
    expect(column.scrollTop).toBe(200);
  });
});
