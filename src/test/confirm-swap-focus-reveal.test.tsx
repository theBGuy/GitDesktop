import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InlineConfirm,
  useConfirmSwapFocus,
} from "@/components/confirm-swap-focus";

// jsdom lays nothing out: the scroller is a 256 px box at the top of the
// viewport over 3000 px of content, and every element carrying `data-at` sits
// at that content offset, 24 px tall, moving with the scroller's offset.
const VIEW = 256;
const HEIGHT = 24;

let scroller: HTMLElement | null = null;

beforeEach(() => {
  const real = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this === scroller)
        return DOMRect.fromRect({ x: 0, y: 0, width: 400, height: VIEW });
      const at = this.closest<HTMLElement>("[data-at]")?.dataset.at;
      if (at === undefined || scroller === null) return real.call(this);
      return DOMRect.fromRect({
        x: 0,
        y: Number(at) - scroller.scrollTop,
        width: 80,
        height: HEIGHT,
      });
    },
  );
});

afterEach(() => {
  cleanup();
  scroller = null;
  vi.restoreAllMocks();
});

/** Gives the scroller its box and content height, scrolled to `top`. */
function stubScroller(el: HTMLElement, top: number) {
  scroller = el;
  Object.defineProperty(el, "clientHeight", {
    value: VIEW,
    configurable: true,
  });
  Object.defineProperty(el, "scrollHeight", {
    value: 3000,
    configurable: true,
  });
  Object.defineProperty(el, "clientTop", { value: 0, configurable: true });
  Object.defineProperty(el, "scrollTop", {
    value: top,
    writable: true,
    configurable: true,
  });
}

/** A content offset's box, read through the scroller's current offset. */
const inScroller = (at: number) => {
  const top = at - (scroller?.scrollTop ?? 0);
  return top >= 0 && top + HEIGHT <= VIEW;
};

/** One trigger that swaps with its inline confirm, at content offset `at`. */
function SwapHost({ at }: { at: number }) {
  const swapFocus = useConfirmSwapFocus();
  const [confirming, setConfirming] = useState(false);
  return (
    <div data-testid="scroller" style={{ overflowY: "auto" }}>
      <div data-at={at}>
        {confirming ? (
          <InlineConfirm
            actLabel="Delete"
            swapFocusRef={swapFocus("one")}
            onCancel={() => setConfirming(false)}
            onAct={() => undefined}
          />
        ) : (
          <button
            type="button"
            ref={swapFocus("one")}
            onClick={() => setConfirming(true)}
          >
            Trim
          </button>
        )}
      </div>
    </div>
  );
}

/** Rows whose Delete confirms remove the row, each at its own offset. */
function RowsHost({ rows }: { rows: { id: string; at: number }[] }) {
  const swapFocus = useConfirmSwapFocus();
  const [listed, setListed] = useState(rows);
  const [confirming, setConfirming] = useState<string | null>(null);
  return (
    <div data-testid="scroller" style={{ overflowY: "auto" }}>
      <div data-confirm-section>
        {listed.map((row) => (
          <div key={row.id} data-confirm-row data-at={row.at}>
            {confirming === row.id ? (
              <InlineConfirm
                actLabel={`Delete ${row.id}`}
                swapFocusRef={swapFocus(row.id)}
                onCancel={() => setConfirming(null)}
                onAct={() => {
                  setConfirming(null);
                  setListed((cur) => cur.filter((r) => r.id !== row.id));
                }}
              />
            ) : (
              <button
                type="button"
                ref={swapFocus(row.id)}
                onClick={() => setConfirming(row.id)}
              >
                {`Remove ${row.id}`}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

const spyOnFocus = () => vi.spyOn(HTMLElement.prototype, "focus");

/** Every focus call the landing made on `landed` asked for no native scroll:
 *  that also moves overflow-hidden clip boxes and the window. */
function expectLandedWithoutScroll(
  focus: ReturnType<typeof spyOnFocus>,
  landed: HTMLElement,
) {
  const calls = focus.mock.contexts.flatMap((el, i) =>
    el === landed ? [focus.mock.calls[i]] : [],
  );
  expect(calls.length, "the landing focused it").toBeGreaterThan(0);
  for (const args of calls) expect(args).toEqual([{ preventScroll: true }]);
  focus.mockRestore();
}

describe("a confirm swap's focus landing", () => {
  it("scrolls a landing below its scroller's box into it, the least that shows it", async () => {
    const user = userEvent.setup();
    render(<SwapHost at={2588} />);
    const box = screen.getByTestId("scroller");
    await user.click(screen.getByRole("button", { name: "Trim" }));
    stubScroller(box, 255);
    const focus = spyOnFocus();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    const trim = screen.getByRole("button", { name: "Trim" });
    expect(document.activeElement).toBe(trim);
    expectLandedWithoutScroll(focus, trim);
    // Its bottom edge lines up 2 px inside the box's bottom edge.
    expect(box.scrollTop).toBe(2588 + HEIGHT + 2 - VIEW);
    expect(inScroller(2588)).toBe(true);
  });

  it("moves nothing for a landing already in view", async () => {
    const user = userEvent.setup();
    render(<SwapHost at={300} />);
    const box = screen.getByTestId("scroller");
    await user.click(screen.getByRole("button", { name: "Trim" }));
    stubScroller(box, 255);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Trim" }),
    );
    expect(box.scrollTop).toBe(255);
  });

  it("reveals a successor landing the same way when the row left with the focus", async () => {
    const user = userEvent.setup();
    render(
      <RowsHost
        rows={[
          { id: "a", at: 260 },
          { id: "b", at: 1200 },
        ]}
      />,
    );
    const box = screen.getByTestId("scroller");
    await user.click(screen.getByRole("button", { name: "Remove a" }));
    stubScroller(box, 255);
    const focus = spyOnFocus();
    await user.click(screen.getByRole("button", { name: "Delete a" }));
    await act(async () => undefined);
    const next = screen.getByRole("button", { name: "Remove b" });
    expect(document.activeElement).toBe(next);
    expectLandedWithoutScroll(focus, next);
    expect(box.scrollTop).toBe(1200 + HEIGHT + 2 - VIEW);
    expect(inScroller(1200)).toBe(true);
  });

  it("moves nothing for a successor landing already in view", async () => {
    const user = userEvent.setup();
    render(
      <RowsHost
        rows={[
          { id: "a", at: 260 },
          { id: "b", at: 300 },
        ]}
      />,
    );
    const box = screen.getByTestId("scroller");
    await user.click(screen.getByRole("button", { name: "Remove a" }));
    stubScroller(box, 255);
    await user.click(screen.getByRole("button", { name: "Delete a" }));
    await act(async () => undefined);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Remove b" }),
    );
    expect(box.scrollTop).toBe(255);
  });
});
