import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keepFocusInView, landFocus } from "@/components/confirm-swap-focus";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Whether a keydown on `el` came back prevented. */
const prevented = (el: HTMLElement, key: string, repeat: boolean) =>
  !fireEvent.keyDown(el, { key, repeat });

/** The listeners added to `els` from now on and not yet removed. */
function liveListeners(...els: HTMLElement[]) {
  const live: { el: HTMLElement; type: string; fn: unknown; opt: unknown }[] =
    [];
  for (const el of els) {
    const add = el.addEventListener.bind(el);
    const remove = el.removeEventListener.bind(el);
    vi.spyOn(el, "addEventListener").mockImplementation((type, fn, opt) => {
      live.push({ el, type, fn, opt });
      add(type, fn, opt);
    });
    vi.spyOn(el, "removeEventListener").mockImplementation((type, fn, opt) => {
      const at = live.findIndex(
        (l) => l.el === el && l.type === type && l.fn === fn && l.opt === opt,
      );
      if (at >= 0) live.splice(at, 1);
      remove(type, fn, opt);
    });
  }
  return live;
}

/** The keydowns `at` hears from now on, a repeated one marked as held. */
function hearKeys(at: HTMLElement | Document, capture: boolean) {
  const heard: string[] = [];
  const hear = (e: Event) => {
    if (e instanceof KeyboardEvent)
      heard.push(`${e.key}${e.repeat ? " held" : ""}`);
  };
  at.addEventListener("keydown", hear, capture);
  return {
    heard,
    stop: () => at.removeEventListener("keydown", hear, capture),
  };
}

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

/** Two buttons React doesn't own, so a test can remove or move one. */
function boxOfTwo() {
  const box = render(<div data-testid="box" />).getByTestId("box");
  const first = box.appendChild(document.createElement("button"));
  const second = box.appendChild(document.createElement("button"));
  return { box, first, second };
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

  it("keeps a held Enter from handlers that act on the key itself, until a fresh one", () => {
    const heard: string[] = [];
    const hear = (at: string) => (e: { repeat: boolean; key: string }) =>
      heard.push(`${at} ${e.key}${e.repeat ? " held" : ""}`);
    render(
      <div onKeyDown={hear("wrapper")}>
        <button type="button" onKeyDown={hear("target")}>
          Target
        </button>
      </div>,
    );
    const target = screen.getByRole("button", { name: "Target" });
    landFocus(target);
    fireEvent.keyDown(target, { key: "Enter", repeat: true });
    expect(heard).toEqual([]);
    fireEvent.keyDown(target, { key: "ArrowDown", repeat: true });
    fireEvent.keyDown(target, { key: "Enter" });
    fireEvent.keyDown(target, { key: "Enter", repeat: true });
    expect(heard).toEqual([
      "target ArrowDown held",
      "wrapper ArrowDown held",
      "target Enter",
      "wrapper Enter",
      "target Enter held",
      "wrapper Enter held",
    ]);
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

  it("keeps a held Enter from a capture listener the landing already had, until a fresh one", () => {
    render(<Buttons onPress={() => undefined} />);
    const target = screen.getByRole("button", { name: "Target" });
    const { heard } = hearKeys(target, true);
    landFocus(target);
    fireEvent.keyDown(target, { key: "Enter", repeat: true });
    expect(heard).toEqual([]);
    fireEvent.keyDown(target, { key: "Enter" });
    fireEvent.keyDown(target, { key: "Enter", repeat: true });
    expect(heard).toEqual(["Enter", "Enter held"]);
  });

  it("sends a landed terminal the next fresh Enter, and no held one", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const terminal = new Terminal();
    try {
      terminal.open(host);
      const sent: string[] = [];
      terminal.onData((data) => sent.push(data));
      const input = terminal.textarea as HTMLElement;
      const enter = { key: "Enter", keyCode: 13 };
      expect(landFocus(input)).toBe(true);
      fireEvent.keyDown(input, { ...enter, repeat: true });
      expect(sent).toEqual([]);
      fireEvent.keyDown(input, enter);
      expect(sent).toEqual(["\r"]);
    } finally {
      terminal.dispose();
      host.remove();
    }
  });

  it("leaves a held Enter to a capture listener on the document", () => {
    render(<Buttons onPress={() => undefined} />);
    const target = screen.getByRole("button", { name: "Target" });
    const { heard, stop } = hearKeys(document, true);
    landFocus(target);
    fireEvent.keyDown(target, { key: "Enter", repeat: true });
    stop();
    expect(heard).toEqual(["Enter held"]);
  });

  it("leaves a sibling focused afterwards its own held Enter", () => {
    render(<Buttons onPress={() => undefined} />);
    const target = screen.getByRole("button", { name: "Target" });
    const sibling = screen.getByRole("button", { name: "Elsewhere" });
    const { heard } = hearKeys(sibling, false);
    landFocus(target);
    sibling.focus();
    expect(prevented(sibling, "Enter", true)).toBe(false);
    expect(heard).toEqual(["Enter held"]);
  });

  it("ends the guard of a landing removed without a focusout at the next key under its parent", () => {
    const { box, first, second } = boxOfTwo();
    const live = liveListeners(first, box);
    landFocus(first);
    first.remove();
    // Still there, so the key below is what ends it.
    expect(live.length).toBeGreaterThan(0);
    expect(prevented(second, "Enter", true)).toBe(false);
    expect(live).toEqual([]);
  });

  it("guards two landings under one parent each for itself", () => {
    const { box, first, second } = boxOfTwo();
    const live = liveListeners(first, second, box);
    landFocus(first);
    const perGuard = live.length;
    // Leaving with no focusout keeps the first's guard beside the second's.
    first.remove();
    landFocus(second);
    expect(live).toHaveLength(2 * perGuard);
    expect(prevented(second, "Enter", true)).toBe(true);
    // The first's guard ended there, and the second's is still in place.
    expect(live).toHaveLength(perGuard);
    expect(prevented(second, "Enter", true)).toBe(true);
    box.prepend(first);
    landFocus(first);
    expect(prevented(first, "Enter", true)).toBe(true);
    expect(prevented(second, "Enter", true)).toBe(false);
  });

  it("guards a landing that has no parent element", () => {
    const root = document.documentElement;
    root.tabIndex = -1;
    try {
      expect(root.parentElement).toBeNull();
      expect(landFocus(root)).toBe(true);
      expect(prevented(root, "Enter", true)).toBe(true);
      expect(prevented(root, "Enter", false)).toBe(false);
      expect(prevented(root, "Enter", true)).toBe(false);
    } finally {
      root.removeAttribute("tabindex");
    }
  });

  it("leaves no listener behind, a re-landing replacing the first guard", () => {
    render(<Buttons onPress={() => undefined} />);
    const target = screen.getByRole("button", { name: "Target" });
    const live = liveListeners(target, target.parentElement as HTMLElement);
    landFocus(target);
    const first = live.map((l) => l.fn);
    expect(first.length).toBeGreaterThan(0);
    landFocus(target);
    expect(live).toHaveLength(first.length);
    for (const l of live) expect(first).not.toContain(l.fn);
    fireEvent.keyDown(target, { key: "x", repeat: false });
    expect(live).toEqual([]);
  });

  it("clears a guard from the old parent when its landing moved and landed again", () => {
    const { box, first } = boxOfTwo();
    const other = box.appendChild(document.createElement("div"));
    const live = liveListeners(first, box, other);
    landFocus(first);
    other.append(first);
    landFocus(first);
    expect(prevented(first, "Enter", true)).toBe(true);
    expect(live.filter((l) => l.el === box)).toEqual([]);
    fireEvent.keyDown(first, { key: "x" });
    expect(live).toEqual([]);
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
