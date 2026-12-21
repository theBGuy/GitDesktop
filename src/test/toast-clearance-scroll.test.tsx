// Toast clearance follows a docked bar that a scroll of an ancestor moves.
// jsdom has no layout and no IntersectionObserver, so the bar's rect follows
// its scroller's scrollTop and a counting stand-in replaces the observer. The
// publish path is wrapped in a spy, since listeners hear only a changed value.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  publishToastClearance,
  TOAST_BAR_GAP,
  TOAST_MAX_HEIGHT,
  toastClearance,
} from "@/lib/toast-clearance";
import { useToastClearance } from "@/lib/use-toast-clearance";

vi.mock("@/lib/toast-clearance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/toast-clearance")>();
  return {
    ...actual,
    publishToastClearance: vi.fn(actual.publishToastClearance),
  };
});

function DockedBar() {
  const ref = useRef<HTMLDivElement>(null);
  useToastClearance(ref, true);
  return (
    <div>
      <div data-testid="scroller">
        <div data-testid="bar" ref={ref} />
      </div>
      <div data-testid="unrelated" />
    </div>
  );
}

/** Renders the bar 700px down its scroller's content (50px tall), counting
 *  reads of its rect and constructed move observers. */
function renderBar() {
  const observers = vi.fn();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor() {
        observers();
      }
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const reads = { count: 0 };
  const isBar = (el: Element) => el.getAttribute("data-testid") === "bar";
  const scrolled = () =>
    screen.queryByTestId("scroller")?.scrollTop ?? Number.NaN;
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (!isBar(this)) return new DOMRect();
      reads.count += 1;
      return new DOMRect(0, 700 - scrolled(), 300, 50);
    });
  const rects = vi
    .spyOn(HTMLElement.prototype, "getClientRects")
    .mockImplementation(function (this: HTMLElement) {
      return (isBar(this) ? [new DOMRect()] : []) as unknown as DOMRectList;
    });
  onTestFinished(() => {
    rect.mockRestore();
    rects.mockRestore();
  });
  render(<DockedBar />);
  const scroller = screen.getByTestId("scroller");
  let top = 0;
  Object.defineProperty(scroller, "scrollTop", {
    get: () => top,
    set: (v: number) => {
      top = v;
    },
  });
  return {
    reads,
    observers,
    scroller,
    unrelated: screen.getByTestId("unrelated"),
  };
}

const nextFrame = () =>
  act(() => new Promise((r) => requestAnimationFrame(() => r(null))));

const clearanceAt = (barTop: number) =>
  Math.round(window.innerHeight - barTop) + 12;

describe("toast clearance under a scrolling ancestor", () => {
  it("re-measures within a frame when an ancestor's scroll moves the bar", async () => {
    const { scroller } = renderBar();
    expect(toastClearance()).toBe(clearanceAt(700));
    scroller.scrollTop = 200;
    fireEvent.scroll(scroller);
    await nextFrame();
    expect(toastClearance()).toBe(clearanceAt(500));
  });

  it("a scroll that brings the bar near the window top keeps the tallest toast inside the window", async () => {
    const { scroller } = renderBar();
    scroller.scrollTop = 690;
    fireEvent.scroll(scroller);
    await nextFrame();
    // Sonner bottom-aligns the front toast on the offset.
    const toastTop = window.innerHeight - toastClearance() - TOAST_MAX_HEIGHT;
    expect(toastTop).toBe(TOAST_BAR_GAP);
    expect(toastClearance()).toBeLessThan(clearanceAt(10));
  });

  it("never reads the bar for a scroll of an element that doesn't hold it", async () => {
    const { reads, unrelated } = renderBar();
    const before = reads.count;
    fireEvent.scroll(unrelated);
    await nextFrame();
    expect(reads.count).toBe(before);
  });

  it("publishes nothing and arms no observer when the bar didn't move", async () => {
    const { reads, observers, scroller } = renderBar();
    const built = observers.mock.calls.length;
    const before = reads.count;
    const publishes = vi.mocked(publishToastClearance).mock.calls.length;
    const published = toastClearance();
    fireEvent.scroll(scroller);
    fireEvent.scroll(scroller);
    await nextFrame();
    expect(reads.count).toBe(before + 1);
    expect(observers).toHaveBeenCalledTimes(built);
    expect(publishToastClearance).toHaveBeenCalledTimes(publishes);
    expect(toastClearance()).toBe(published);
  });
});
