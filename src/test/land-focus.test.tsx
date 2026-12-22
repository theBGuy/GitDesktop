import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keepFocusInView, landFocus } from "@/components/confirm-swap-focus";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Whether a keydown on `el` came back prevented. */
const prevented = (el: HTMLElement, key: string, repeat: boolean) =>
  !fireEvent.keyDown(el, { key, repeat });

function Buttons({ onPress }: { onPress: () => void }) {
  return (
    <>
      <button type="button" onClick={onPress}>
        Target
      </button>
      <button type="button">Elsewhere</button>
    </>
  );
}

describe("landFocus", () => {
  it("refuses a detached or unfocusable element", () => {
    render(
      <button type="button" disabled>
        Held
      </button>,
    );
    expect(landFocus(null)).toBe(false);
    expect(landFocus(document.createElement("button"))).toBe(false);
    expect(landFocus(screen.getByRole("button", { name: "Held" }))).toBe(false);
  });

  it("focuses without native scroll and reveals the landing in its scroller", () => {
    render(
      <div data-testid="box" style={{ overflowY: "auto" }}>
        <button type="button">Target</button>
      </div>,
    );
    const box = screen.getByTestId("box");
    const target = screen.getByRole("button", { name: "Target" });
    Object.defineProperty(box, "clientHeight", { value: 100 });
    Object.defineProperty(box, "scrollHeight", { value: 1000 });
    Object.defineProperty(box, "clientTop", { value: 0 });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this === box) return DOMRect.fromRect({ y: 0, height: 100 });
        if (this === target)
          return DOMRect.fromRect({ y: 500 - box.scrollTop, height: 20 });
        return DOMRect.fromRect();
      },
    );
    const focus = vi.spyOn(target, "focus");
    expect(landFocus(target)).toBe(true);
    expect(document.activeElement).toBe(target);
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
    // Its bottom edge lines up 2 px inside the box's bottom edge.
    expect(box.scrollTop).toBe(500 + 20 + 2 - 100);
  });

  it("ignores an Enter held from the press that landed it until a fresh key", async () => {
    const onPress = vi.fn();
    const user = userEvent.setup();
    render(<Buttons onPress={onPress} />);
    const target = screen.getByRole("button", { name: "Target" });
    const opener = screen.getByRole("button", { name: "Elsewhere" });
    opener.addEventListener("click", () => landFocus(target));
    opener.focus();
    // The first Enter presses the opener, which lands on the target; the
    // repeats of that held key arrive there.
    await user.keyboard("{Enter>4/}");
    expect(document.activeElement).toBe(target);
    expect(onPress).not.toHaveBeenCalled();
    // A fresh Enter acts, and ends the guard.
    await user.keyboard("{Enter}");
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(prevented(target, "Enter", true)).toBe(false);
  });

  it("lets a held key other than Enter through, and a fresh one ends the guard", () => {
    render(<Buttons onPress={() => undefined} />);
    const target = screen.getByRole("button", { name: "Target" });
    landFocus(target);
    expect(prevented(target, "ArrowDown", true)).toBe(false);
    expect(prevented(target, "Enter", true)).toBe(true);
    expect(prevented(target, "Shift", false)).toBe(false);
    expect(prevented(target, "Enter", true)).toBe(false);
  });

  it("keeps a held Enter's newline out of a landed textarea", async () => {
    const user = userEvent.setup();
    render(<textarea aria-label="Box" defaultValue="" />);
    const box = screen.getByRole("textbox", { name: "Box" });
    landFocus(box);
    expect(prevented(box, "Enter", true)).toBe(true);
    await user.keyboard("a{Enter}");
    expect((box as HTMLTextAreaElement).value).toBe("a\n");
  });

  it("drops the guard once the landing loses focus", () => {
    render(<Buttons onPress={() => undefined} />);
    const target = screen.getByRole("button", { name: "Target" });
    landFocus(target);
    screen.getByRole("button", { name: "Elsewhere" }).focus();
    target.focus();
    expect(prevented(target, "Enter", true)).toBe(false);
  });

  it("leaves no listener behind, a re-landing replacing the first guard", () => {
    render(<Buttons onPress={() => undefined} />);
    const target = screen.getByRole("button", { name: "Target" });
    const live = new Set<unknown>();
    const add = target.addEventListener.bind(target);
    const remove = target.removeEventListener.bind(target);
    vi.spyOn(target, "addEventListener").mockImplementation((type, fn, opt) => {
      live.add(`${type}:${String(opt)}:${String(fn)}`);
      live.add(fn);
      add(type, fn, opt);
    });
    vi.spyOn(target, "removeEventListener").mockImplementation(
      (type, fn, opt) => {
        live.delete(`${type}:${String(opt)}:${String(fn)}`);
        live.delete(fn);
        remove(type, fn, opt);
      },
    );
    landFocus(target);
    expect(live.size).toBeGreaterThan(0);
    const first = new Set([...live].filter((x) => typeof x === "function"));
    landFocus(target);
    for (const fn of first) expect(live.has(fn)).toBe(false);
    fireEvent.keyDown(target, { key: "x", repeat: false });
    expect(live.size).toBe(0);
  });
});

/** A 300 px host above a 200 px scope `scopeTop` px down it; inside the scope a
 *  Destination button 10 px down and a 100 px inner scroller 50 px down, whose
 *  Target button sits 500 px down its content. Every box follows the offsets. */
function renderHosts(scopeTop = 0) {
  render(
    <>
      <div data-testid="outer" style={{ overflowY: "auto" }}>
        <div data-testid="scope" style={{ overflowY: "auto" }}>
          <button type="button">Destination</button>
          <div data-testid="inner" style={{ overflowY: "auto" }}>
            <button type="button">Target</button>
          </div>
        </div>
      </div>
      <button type="button">Outside</button>
    </>,
  );
  const outer = screen.getByTestId("outer");
  const scope = screen.getByTestId("scope");
  const inner = screen.getByTestId("inner");
  const target = screen.getByRole("button", { name: "Target" });
  const destination = screen.getByRole("button", { name: "Destination" });
  const outside = screen.getByRole("button", { name: "Outside" });
  for (const [el, client] of [
    [outer, 300],
    [scope, 200],
    [inner, 100],
  ] as const)
    Object.defineProperties(el, {
      clientHeight: { value: client },
      scrollHeight: { value: 1000 },
      clientTop: { value: 0 },
      scrollTop: { value: 0, writable: true },
    });
  const boxes = new Map<Element, () => DOMRect>([
    [outer, () => DOMRect.fromRect({ y: 0, height: 300 })],
    [
      scope,
      () => DOMRect.fromRect({ y: scopeTop - outer.scrollTop, height: 200 }),
    ],
    [
      inner,
      () =>
        DOMRect.fromRect({
          y: scopeTop + 50 - outer.scrollTop - scope.scrollTop,
          height: 100,
        }),
    ],
    [
      target,
      () =>
        DOMRect.fromRect({
          y:
            scopeTop +
            550 -
            outer.scrollTop -
            scope.scrollTop -
            inner.scrollTop,
          height: 20,
        }),
    ],
    [
      destination,
      () =>
        DOMRect.fromRect({
          y: scopeTop + 10 - outer.scrollTop - scope.scrollTop,
          height: 20,
        }),
    ],
  ]);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return boxes.get(this)?.() ?? DOMRect.fromRect();
    },
  );
  const offsets = () => [outer, scope, inner].map((el) => el.scrollTop);
  return { scope, inner, target, destination, outside, offsets };
}

describe("keepFocusInView", () => {
  it("leaves focus outside the scope alone", () => {
    const { scope, destination, outside, offsets } = renderHosts();
    outside.focus();
    keepFocusInView(scope, destination);
    keepFocusInView(scope);
    expect(outside).toHaveFocus();
    expect(offsets()).toEqual([0, 0, 0]);
  });

  it("leaves focus wholly in view alone", () => {
    const { scope, inner, target, destination, offsets } = renderHosts();
    inner.scrollTop = 490;
    target.focus();
    keepFocusInView(scope, destination);
    keepFocusInView(scope);
    expect(target).toHaveFocus();
    expect(offsets()).toEqual([0, 0, 490]);
  });

  it("counts a partly clipped focus as out of view and reveals it", () => {
    const { scope, inner, target, offsets } = renderHosts();
    // 140-160 against the inner scroller's 50-150.
    inner.scrollTop = 410;
    target.focus();
    keepFocusInView(scope);
    expect(target).toHaveFocus();
    // Its bottom edge lines up 2 px inside the inner scroller's.
    expect(offsets()).toEqual([0, 0, 410 + 160 + 2 - 150]);
  });

  it("hands hidden focus to the destination without scrolling, guarding a held Enter", () => {
    const { scope, target, destination, offsets } = renderHosts();
    // The destination above the scope's fold, so revealing it would move it.
    scope.scrollTop = 100;
    target.focus();
    const focus = vi.spyOn(destination, "focus");
    keepFocusInView(scope, destination);
    expect(destination).toHaveFocus();
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
    expect(offsets()).toEqual([0, 100, 0]);
    expect(prevented(destination, "Enter", true)).toBe(true);
  });

  it("reveals through a host above the scope when that host clips the focus", () => {
    // The scope sits below the outer host's fold, so only the host above the
    // scope can bring the target into view.
    const { scope, target, offsets } = renderHosts(400);
    target.focus();
    keepFocusInView(scope);
    expect(target).toHaveFocus();
    // The inner scroller brings the target to 528-548, past the outer's 300.
    expect(offsets()).toEqual([548 + 2 - 300, 0, 970 + 2 - 550]);
  });

  it("leaves a host above the scope alone when it doesn't clip the focus", () => {
    const { scope, target, offsets } = renderHosts(50);
    target.focus();
    keepFocusInView(scope);
    expect(target).toHaveFocus();
    // The inner scroller alone brings the target to 178-198, inside the outer.
    expect(offsets()).toEqual([0, 0, 620 + 2 - 200]);
  });
});
