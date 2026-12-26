import { useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { fireEvent, render } from "@testing-library/react";
import { Activity, createElement, useLayoutEffect, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFilterScroll } from "@/lib/use-filter-scroll";

function Host({ filter, move }: { filter: string; move: () => void }) {
  useFilterScroll(filter, move);
  return null;
}

describe("when the move runs", () => {
  it("runs once per change, never on mount or on a render with the same filter", () => {
    const move = vi.fn();
    const r = render(<Host filter="" move={move} />);
    r.rerender(<Host filter="" move={move} />);
    expect(move).not.toHaveBeenCalled();
    r.rerender(<Host filter="a" move={move} />);
    expect(move).toHaveBeenCalledTimes(1);
    r.rerender(<Host filter="a" move={move} />);
    expect(move).toHaveBeenCalledTimes(1);
    r.rerender(<Host filter="" move={move} />);
    expect(move).toHaveBeenCalledTimes(2);
  });

  it("runs the closure of the commit that changed the filter", () => {
    const seen: string[] = [];
    const r = render(<Host filter="" move={() => seen.push("first")} />);
    r.rerender(<Host filter="" move={() => seen.push("second")} />);
    r.rerender(<Host filter="a" move={() => seen.push("third")} />);
    expect(seen).toEqual(["third"]);
  });

  // createElement, since the lone-activity-boundary guard targets JSX tab panels.
  it("stays quiet on a show, unless the filter changed while hidden", () => {
    const move = vi.fn();
    const at = (filter: string, hidden: boolean) =>
      createElement(Activity, {
        mode: hidden ? "hidden" : "visible",
        children: <Host filter={filter} move={move} />,
      });
    const r = render(at("a", false));
    r.rerender(at("a", true));
    r.rerender(at("a", false));
    expect(move).not.toHaveBeenCalled();
    r.rerender(at("a", true));
    r.rerender(at("b", true));
    expect(move).not.toHaveBeenCalled();
    r.rerender(at("b", false));
    expect(move).toHaveBeenCalledTimes(1);
  });
});

describe("over a virtualized list whose scroller unmounts on no match", () => {
  const undo: (() => void)[] = [];
  const define = (proto: object, key: string, desc: PropertyDescriptor) => {
    const original = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, { configurable: true, ...desc });
    undo.push(() => {
      if (original) Object.defineProperty(proto, key, original);
      else Reflect.deleteProperty(proto, key);
    });
  };
  /** The offsets virtual-core wrote, by scroller. */
  let writes: { el: Element; top: number }[] = [];
  // jsdom lays nothing out and has no `Element.scrollTo`, which virtual-core writes through.
  beforeEach(() => {
    writes = [];
    define(Element.prototype, "scrollTo", {
      writable: true,
      value(this: Element, options?: ScrollToOptions) {
        if (typeof options?.top !== "number") return;
        writes.push({ el: this, top: options.top });
        this.scrollTop = options.top;
      },
    });
    define(HTMLElement.prototype, "clientHeight", { get: () => 600 });
    define(HTMLElement.prototype, "clientWidth", { get: () => 300 });
    define(HTMLElement.prototype, "scrollHeight", { get: () => 32_000 });
  });
  afterEach(() => {
    for (const u of undo.splice(0).reverse()) u();
  });

  // The filter hook sits above the virtualizer: only a passive effect then runs after
  // the virtualizer's own write into a new scroller.
  function List({ filter, count }: { filter: string; count: number }) {
    const scroller = useRef<HTMLDivElement>(null);
    const held = useRef<Virtualizer<HTMLDivElement, Element> | null>(null);
    useFilterScroll(filter, () => held.current?.scrollToOffset(0));
    const virtualizer = useVirtualizer({
      count,
      getScrollElement: () => scroller.current,
      estimateSize: () => 32,
    });
    useLayoutEffect(() => {
      held.current = virtualizer;
    }, [virtualizer]);
    if (count === 0) return <p>No matches</p>;
    return (
      <div ref={scroller} data-testid="list">
        {virtualizer.getVirtualItems().map((row) => (
          <div key={row.key}>{row.index}</div>
        ))}
      </div>
    );
  }

  it("ends at the top, over the old offset written into the new scroller", () => {
    const r = render(<List filter="" count={1000} />);
    const first = r.getByTestId("list");
    first.scrollTop = 6400;
    fireEvent.scroll(first);
    r.rerender(<List filter="zz" count={0} />);
    expect(r.queryByTestId("list")).toBeNull();
    writes = [];
    r.rerender(<List filter="z" count={500} />);
    const second = r.getByTestId("list");
    expect(second).not.toBe(first);
    // The old offset did land in the new scroller, ahead of the move.
    expect(writes.map((w) => w.top)).toContain(6400);
    expect(second.scrollTop).toBe(0);
  });
});
