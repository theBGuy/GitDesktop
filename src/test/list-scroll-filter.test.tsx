import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  Activity,
  createElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetListScrollForTests,
  type ListFilterScroll,
  type ListScrollOptions,
  noteFilterChange,
  revealRow,
  useListFilterMark,
  useListScroll,
} from "@/lib/stores/list-scroll";
import { useUiStore } from "@/lib/stores/ui";

// The `filter` option of useListScroll over a plain div. jsdom neither clamps scrollTop
// nor fires on a write, so a test that needs either does it itself. `write` spies every
// offset the hook writes, and `hit` is where the highlighted row's reveal puts the list.

const A = "C:/repos/alpha";
const B = "C:/repos/beta";
const st = () => useUiStore.getState();

type HarnessProps = {
  repoPath?: string;
  ready?: boolean;
  arrival?: boolean;
  /** Omitted: the commit's options carry no `filter`. */
  k?: ListFilterScroll["key"];
  drawn?: boolean;
  /** Omitted: no drawn row is highlighted. */
  hit?: number;
  /** Draws a skeleton, with no scroller. */
  skeleton?: boolean;
  write?: ListScrollOptions["scrollTo"];
  log?: boolean[];
};

function list(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="list"]');
}

/** What a reveal does here: puts the list at `hit`, or finds no row. */
function revealAt(hit: number | undefined): boolean {
  const el = list();
  if (hit === undefined || el === null) return false;
  el.scrollTop = hit;
  return true;
}

function Harness({
  repoPath = A,
  ready = true,
  arrival,
  k,
  drawn = true,
  hit,
  skeleton,
  write,
  log,
}: HarnessProps) {
  const ref = useRef<HTMLDivElement>(null);
  const scroll = useListScroll({
    repoPath,
    tab: "pulls",
    ready,
    arrival,
    scrollTo: write,
    scroller: () => ref.current,
    filter:
      k === undefined
        ? undefined
        : { key: k, drawn, reveal: () => revealAt(hit) },
  });
  useEffect(() => {
    log?.push(scroll.returning());
  });
  if (skeleton) return <p>Loading</p>;
  return (
    <div ref={ref} data-testid="list">
      <div data-testid="content">
        <button type="button">Row</button>
      </div>
    </div>
  );
}

// createElement, since the lone-activity-boundary guard targets JSX tab panels.
function Shown({
  hidden = false,
  ...props
}: HarnessProps & { hidden?: boolean }) {
  return createElement(Activity, {
    mode: hidden ? "hidden" : "visible",
    children: <Harness {...props} />,
  });
}

/** A write spy whose scroller clamps at `max`, as a browser clamps at the content's end. */
function clampedWrite(max: number) {
  const range = { max };
  const write = vi.fn((top: number) => {
    const el = list();
    if (el) el.scrollTop = Math.min(top, range.max);
  });
  return { range, write };
}

/** Mounts with `props` and returns the scroller and a re-render over the same spy. */
function mount(props: HarnessProps & { hidden?: boolean }, max = 10_000) {
  const { range, write } = clampedWrite(max);
  const r = render(<Shown {...props} write={write} />);
  return {
    ...r,
    range,
    write,
    el: () => r.getByTestId("list"),
    show: (next: HarnessProps & { hidden?: boolean }) =>
      r.rerender(<Shown {...next} write={write} />),
  };
}

/** A settled visit under filter `a`, scrolled by the user to 500. */
function settledAt500(props: HarnessProps = {}) {
  const m = mount({ k: "a", ...props });
  expect(m.el().scrollTop).toBe(300);
  userScroll(m.el(), 500);
  expect(st().listScroll.pulls).toBe(500);
  m.write.mockClear();
  return m;
}

function userScroll(el: HTMLElement, top: number) {
  el.scrollTop = top;
  fireEvent.scroll(el);
}

/** One store set per repository, as a landing makes: the visit and its own offset. */
const land = (repoPath: string, repoVisit: number, pulls?: number) =>
  useUiStore.setState({
    repoPath,
    repoVisit,
    listScroll: pulls === undefined ? {} : { pulls },
  });

/** Delivers a resize to every observer watching the resized element. */
function stubResizeObserver() {
  const observers: { cb: () => void; targets: Set<Element> }[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly o: (typeof observers)[number];
      constructor(cb: () => void) {
        this.o = { cb, targets: new Set() };
        observers.push(this.o);
      }
      observe(target: Element) {
        this.o.targets.add(target);
      }
      unobserve(target: Element) {
        this.o.targets.delete(target);
      }
      disconnect() {
        this.o.targets.clear();
      }
    },
  );
  return (target: Element) => {
    for (const o of observers) if (o.targets.has(target)) o.cb();
  };
}

beforeEach(() => {
  __resetListScrollForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ view: "repo" });
  land(A, 1, 300);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useUiStore.setState(useUiStore.getInitialState(), true);
  __resetListScrollForTests();
});

describe("a filter change in a settled visit", () => {
  it("goes to the top with no highlighted row, and stores it", () => {
    const m = settledAt500();
    m.show({ k: "b" });
    expect(m.el().scrollTop).toBe(0);
    expect(st().listScroll.pulls).toBe(0);
  });

  it("reveals the highlighted row, writes no 0, and stores the read-back offset", () => {
    const m = settledAt500();
    m.show({ k: "b", hit: 140 });
    expect(m.write).not.toHaveBeenCalled();
    expect(m.el().scrollTop).toBe(140);
    expect(st().listScroll.pulls).toBe(140);
  });

  it("writes nothing on a commit with the same filter", () => {
    const m = settledAt500();
    m.show({ k: "a", hit: 140 });
    m.show({ k: "a" });
    expect(m.write).not.toHaveBeenCalled();
    expect(m.el().scrollTop).toBe(500);
    m.show({ k: "b" });
    userScroll(m.el(), 90);
    m.show({ k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(90);
  });

  it("reports no return in the commit that moves", () => {
    const log: boolean[] = [];
    const m = settledAt500({ log });
    m.show({ k: "b", log });
    expect(log).toEqual([true, false]);
  });

  it("leaves a list that passes no filter alone", () => {
    const m = mount({});
    userScroll(m.el(), 500);
    m.write.mockClear();
    m.show({});
    expect(m.write).not.toHaveBeenCalled();
    expect(m.el().scrollTop).toBe(500);
  });
});

describe("a hidden tab", () => {
  it("writes nothing on a show with the same filter", () => {
    const m = settledAt500();
    m.show({ k: "a", hidden: true });
    m.show({ k: "a", hit: 140 });
    expect(m.write).not.toHaveBeenCalled();
    expect(m.el().scrollTop).toBe(500);
  });

  it("moves once, on the show, for a filter changed while hidden", () => {
    const m = settledAt500();
    m.show({ k: "a", hidden: true });
    m.show({ k: "b", hidden: true });
    expect(m.write).not.toHaveBeenCalled();
    m.show({ k: "b" });
    expect(m.write.mock.calls).toEqual([[0]]);
    userScroll(m.el(), 90);
    m.show({ k: "b", hidden: true });
    m.show({ k: "b" });
    expect(m.write).toHaveBeenCalledTimes(1);
    expect(m.el().scrollTop).toBe(90);
  });
});

describe("a highlighted row that lands after the move", () => {
  it("is brought into view, once", () => {
    const m = settledAt500();
    m.show({ k: "b" });
    expect(m.el().scrollTop).toBe(0);
    m.show({ k: "b" });
    m.show({ k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(140);
    expect(st().listScroll.pulls).toBe(140);
    m.show({ k: "b", hit: 260 });
    expect(m.el().scrollTop).toBe(140);
    // Only the change itself wrote the top.
    expect(m.write.mock.calls).toEqual([[0]]);
  });

  it.each([
    ["a touch", (el: HTMLElement) => fireEvent.touchStart(el)],
    ["a press", (el: HTMLElement) => fireEvent.pointerDown(el)],
    [
      "a press of the secondary button",
      (el: HTMLElement) => fireEvent.pointerDown(el, { button: 2 }),
    ],
    [
      "the Menu key",
      (el: HTMLElement) => fireEvent.keyDown(el, { key: "ContextMenu" }),
    ],
    [
      "Shift+F10",
      (el: HTMLElement) =>
        fireEvent.keyDown(el, { key: "F10", shiftKey: true }),
    ],
    ["a key", (el: HTMLElement) => fireEvent.keyDown(el, { key: "k" })],
  ])("moves nothing after %s", (_, gesture) => {
    const m = settledAt500();
    m.show({ k: "b" });
    gesture(m.el());
    m.show({ k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(0);
  });

  it.each([
    ["the wheel", (el: HTMLElement) => fireEvent.wheel(el)],
    ["Tab", (el: HTMLElement) => fireEvent.keyDown(el, { key: "Tab" })],
    [
      "a chord",
      (el: HTMLElement) => fireEvent.keyDown(el, { key: "k", altKey: true }),
    ],
  ])("is still followed after %s", (_, press) => {
    const m = settledAt500();
    m.show({ k: "b" });
    press(m.el());
    m.show({ k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(140);
  });

  it("leaves a user who scrolled off the top alone, back at the top included", () => {
    const m = settledAt500();
    m.show({ k: "b" });
    userScroll(m.el(), 40);
    m.show({ k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(40);
    userScroll(m.el(), 0);
    m.show({ k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(0);
  });

  it("leaves a user alone whose scroll event is still to come", () => {
    const m = settledAt500();
    m.show({ k: "b" });
    m.el().scrollTop = 40;
    m.show({ k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(40);
  });

  it("leaves a user who scrolled off the top and back between two commits alone", () => {
    const m = settledAt500();
    m.show({ k: "b" });
    userScroll(m.el(), 500);
    userScroll(m.el(), 0);
    m.show({ k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(0);
  });

  it("is still followed after the scroll event of its own move", () => {
    const m = settledAt500();
    m.show({ k: "b" });
    fireEvent.scroll(m.el());
    m.show({ k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(140);
  });

  it("moves nothing under a filter that never changed", () => {
    land(A, 2);
    const m = mount({ k: "a" });
    m.write.mockClear();
    m.show({ k: "a", hit: 140 });
    expect(m.el().scrollTop).toBe(0);
    expect(m.write).not.toHaveBeenCalled();
  });

  it.each([
    ["pressed a key", (el: HTMLElement) => fireEvent.keyDown(el, { key: "k" })],
    [
      "pressed the secondary button",
      (el: HTMLElement) => fireEvent.pointerDown(el, { button: 2 }),
    ],
  ])("still makes a move owed when the user %s", (_, gesture) => {
    const m = settledAt500();
    m.show({ k: "b", drawn: false });
    gesture(m.el());
    m.show({ k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(140);
  });

  it("a press of the secondary button leaves a pending restore to finish", () => {
    const resize = stubResizeObserver();
    const m = mount({ k: "a" }, 100);
    expect(m.el().scrollTop).toBe(100);
    fireEvent.pointerDown(m.el(), { button: 2 });
    m.range.max = 1000;
    resize(m.getByTestId("content"));
    expect(m.el().scrollTop).toBe(300);
  });
});

describe("focus that moves into the list", () => {
  const focusRow = () =>
    act(() => screen.getByRole("button", { name: "Row" }).focus());

  it("ends the wait for a row that lands later", () => {
    const m = settledAt500();
    m.show({ k: "b" });
    focusRow();
    m.show({ k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(0);
  });

  it("leaves a pending restore to finish", () => {
    const resize = stubResizeObserver();
    const m = mount({ k: "a" }, 100);
    expect(m.el().scrollTop).toBe(100);
    focusRow();
    m.range.max = 1000;
    resize(m.getByTestId("content"));
    expect(m.el().scrollTop).toBe(300);
  });

  it("settles no visit", () => {
    const m = mount({ k: "a", ready: false });
    focusRow();
    m.show({ k: "a" });
    expect(m.el().scrollTop).toBe(300);
  });

  it("leaves a move owed", () => {
    const m = settledAt500();
    m.show({ k: "b", drawn: false });
    focusRow();
    m.show({ k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(140);
  });
});

describe("how long a highlighted row is waited for", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Off 0, where a move not yet timed would read as one made now.
    vi.advanceTimersByTime(1_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is brought into view 9 seconds after the move", () => {
    const m = settledAt500();
    // Counted from the move, not from the change that waited for its rows.
    m.show({ k: "b", drawn: false });
    vi.advanceTimersByTime(5_000);
    m.show({ k: "b" });
    vi.advanceTimersByTime(9_000);
    m.show({ k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(140);
  });

  it("moves nothing 11 seconds after it, nor on later commits", () => {
    const m = settledAt500();
    m.show({ k: "b" });
    vi.advanceTimersByTime(11_000);
    m.show({ k: "b", hit: 140 });
    m.show({ k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(0);
    expect(m.write.mock.calls).toEqual([[0]]);
  });

  it("starts anew with the next change", () => {
    const m = settledAt500();
    m.show({ k: "b" });
    vi.advanceTimersByTime(11_000);
    m.show({ k: "b" });
    m.show({ k: "c" });
    expect(m.write.mock.calls).toEqual([[0], [0]]);
    vi.advanceTimersByTime(9_000);
    m.show({ k: "c", hit: 140 });
    expect(m.el().scrollTop).toBe(140);
  });
});

// A gesture ends what an earlier change owes, never what its own change does: the hook's
// listeners must all have run by the time the change commits.
describe("the event order of a filter the user changes", () => {
  /** The list in its sidebar, under a filter box, a filter button and the tab strip. */
  function Sidebar({ hit, log }: { hit?: number; log: string[] }) {
    const [k, setK] = useState("");
    useLayoutEffect(() => {
      log.push(`commit ${k}`);
    }, [k, log]);
    return (
      <div data-repo-sidebar="">
        <div data-repo-sidebar-tabs="">
          <button type="button">Tags</button>
        </div>
        <input
          aria-label="Filter"
          value={k}
          onChange={(e) => setK(e.target.value)}
        />
        <button type="button" onClick={() => setK("closed")}>
          Closed
        </button>
        <Harness k={k} hit={hit} />
      </div>
    );
  }
  function open() {
    const log: string[] = [];
    const r = render(<Sidebar log={log} />);
    const side = r.container.querySelector("[data-repo-sidebar]");
    for (const type of ["pointerdown", "keydown", "input", "click", "keyup"])
      side?.addEventListener(type, () => log.push(type));
    log.length = 0;
    return {
      log,
      user: userEvent.setup(),
      land: () => r.rerender(<Sidebar log={log} hit={140} />),
      box: r.getByLabelText("Filter"),
      closed: r.getByRole("button", { name: "Closed" }),
      tags: r.getByRole("button", { name: "Tags" }),
    };
  }

  it("follows the late row of the last letter typed", async () => {
    const { log, user, box, land: rowLands } = open();
    await user.click(box);
    log.length = 0;
    await user.keyboard("ab");
    expect(log).toEqual(
      ["a", "ab"].flatMap((k) => ["keydown", "input", `commit ${k}`, "keyup"]),
    );
    expect(list()?.scrollTop).toBe(0);
    rowLands();
    expect(list()?.scrollTop).toBe(140);
  });

  it("follows the late row of a filter button pressed", async () => {
    const { log, user, box, closed, land: rowLands } = open();
    // An earlier change's debt, which the press ends.
    await user.type(box, "a");
    log.length = 0;
    await user.click(closed);
    expect(log).toEqual(["pointerdown", "click", "commit closed"]);
    expect(list()?.scrollTop).toBe(0);
    rowLands();
    expect(list()?.scrollTop).toBe(140);
  });

  it("follows it while Tab passes the controls above the list, and not into it", async () => {
    const first = open();
    await first.user.type(first.box, "a");
    await first.user.tab();
    expect(first.closed).toHaveFocus();
    first.land();
    expect(list()?.scrollTop).toBe(140);
    cleanup();
    __resetListScrollForTests();
    land(A, 2);

    const second = open();
    await second.user.type(second.box, "a");
    await second.user.tab();
    await second.user.tab();
    expect(screen.getByRole("button", { name: "Row" })).toHaveFocus();
    second.land();
    expect(list()?.scrollTop).toBe(0);
  });

  it("follows it past a press on the tab strip, and not past one on the box", async () => {
    const first = open();
    await first.user.type(first.box, "a");
    await first.user.click(first.tags);
    first.land();
    expect(list()?.scrollTop).toBe(140);
    cleanup();
    __resetListScrollForTests();
    land(A, 2);

    const second = open();
    await second.user.type(second.box, "a");
    await second.user.click(second.box);
    second.land();
    expect(list()?.scrollTop).toBe(0);
  });
});

describe("a new visit", () => {
  it("restores its own offset under another filter, and never moves for it", () => {
    const m = settledAt500();
    act(() => {
      land(B, 2, 700);
      m.show({ repoPath: B, k: "b" });
    });
    expect(m.el().scrollTop).toBe(700);
    m.show({ repoPath: B, k: "b", hit: 140 });
    expect(m.el().scrollTop).toBe(700);
    act(() => {
      land(A, 3, 500);
      m.show({ k: "a" });
    });
    expect(m.el().scrollTop).toBe(500);
    expect(m.write.mock.calls).toEqual([[700], [500]]);
  });

  it("restores after a batched A -> B -> A whose filter differs", () => {
    const m = settledAt500();
    act(() => {
      land(B, 2, 700);
      land(A, 3, 420);
      m.show({ k: "b" });
    });
    expect(m.el().scrollTop).toBe(420);
    expect(m.write.mock.calls).toEqual([[420]]);
    m.show({ k: "c" });
    expect(m.el().scrollTop).toBe(0);
  });

  it("drops what the last visit owed", () => {
    const m = settledAt500();
    m.show({ k: "b", drawn: false });
    act(() => {
      land(B, 2, 700);
      m.show({ repoPath: B, k: "b" });
    });
    expect(m.write.mock.calls).toEqual([[700]]);
  });

  it("restores over this filter's rows only", () => {
    const m = mount({ k: "a", drawn: false });
    expect(m.write).not.toHaveBeenCalled();
    m.show({ k: "a" });
    expect(m.write.mock.calls).toEqual([[300]]);
  });

  it("starts from the filter it comes back with after leaving the repository view", () => {
    const m = settledAt500();
    act(() => useUiStore.setState({ view: "settings" }));
    act(() => useUiStore.setState({ view: "repo" }));
    m.show({ k: "b" });
    expect(m.write.mock.calls).toEqual([[500]]);
  });
});

describe("another filter's rows still on screen", () => {
  it("hold the move, which happens once when this filter's are drawn", () => {
    const m = settledAt500();
    m.show({ k: "b", drawn: false });
    m.show({ k: "b", drawn: false });
    expect(m.write).not.toHaveBeenCalled();
    expect(m.el().scrollTop).toBe(500);
    m.show({ k: "b" });
    m.show({ k: "b" });
    expect(m.write.mock.calls).toEqual([[0]]);
  });

  it("still move once for a filter that changed and changed back", () => {
    const m = settledAt500();
    m.show({ k: "b", drawn: false });
    m.show({ k: "a", drawn: false });
    m.show({ k: "a" });
    m.show({ k: "a" });
    expect(m.write.mock.calls).toEqual([[0]]);
  });
});

describe("a move still owed", () => {
  const leaveAndReturn = () => {
    act(() => useUiStore.setState({ view: "settings" }));
    act(() => useUiStore.setState({ view: "repo" }));
  };

  it("opens the list at the top after the repository view is left", () => {
    const m = settledAt500();
    m.show({ k: "b", drawn: false });
    leaveAndReturn();
    m.show({ k: "b", hit: 140 });
    expect(m.write.mock.calls).toEqual([[0]]);
    expect(m.el().scrollTop).toBe(0);
    expect(st().listScroll.pulls).toBe(0);
  });

  it("opens the list at the top after a repository switch and back", () => {
    const m = settledAt500();
    m.show({ k: "b", drawn: false });
    // What the store holds is what the landing keeps for the way back.
    const kept = st().listScroll.pulls;
    act(() => {
      land(B, 2, 700);
      m.show({ repoPath: B, k: "b" });
    });
    act(() => {
      land(A, 3, kept);
      m.show({ k: "b", hit: 140 });
    });
    expect(m.write.mock.calls).toEqual([[700], [0]]);
    expect(st().listScroll.pulls).toBe(0);
  });

  it("opens the list at the top when the rows were gone as it was left", () => {
    const { write } = clampedWrite(10_000);
    const r = render(<Marked k="a" rows write={write} />);
    userScroll(r.getByTestId("list"), 500);
    write.mockClear();
    r.rerender(<Marked k="b" rows={false} write={write} />);
    leaveAndReturn();
    r.rerender(<Marked k="b" rows write={write} />);
    expect(write.mock.calls).toEqual([[0]]);
    expect(st().listScroll.pulls).toBe(0);
  });

  it("stores no scroll over the old rows, then its own offset once made", () => {
    const m = settledAt500();
    m.show({ k: "b", drawn: false });
    userScroll(m.el(), 90);
    expect(st().listScroll.pulls).toBe(0);
    m.show({ k: "b", hit: 140 });
    expect(st().listScroll.pulls).toBe(140);
    userScroll(m.el(), 200);
    expect(st().listScroll.pulls).toBe(200);
  });

  it("stores nothing for a gesture, which still ends a pending restore", () => {
    const resize = stubResizeObserver();
    const m = mount({ k: "a" }, 100);
    expect(m.el().scrollTop).toBe(100);
    m.show({ k: "b", drawn: false });
    fireEvent.keyDown(m.el(), { key: "k" });
    expect(st().listScroll.pulls).toBe(0);
    m.range.max = 1000;
    resize(m.getByTestId("content"));
    expect(m.el().scrollTop).toBe(100);
  });

  it("stores nothing for a gesture that settles the visit", () => {
    const m = mount({ k: "a", ready: false });
    m.show({ k: "b", ready: false });
    m.el().scrollTop = 77;
    fireEvent.keyDown(m.el(), { key: "k" });
    expect(st().listScroll.pulls).toBe(0);
  });

  it("stores nothing for a new scroller over the old rows", () => {
    const m = settledAt500();
    m.show({ k: "b", skeleton: true });
    const at = vi
      .spyOn(Element.prototype, "scrollTop", "get")
      .mockReturnValue(77);
    m.show({ k: "b", drawn: false });
    at.mockRestore();
    expect(st().listScroll.pulls).toBe(0);
  });

  it("stores nothing for an arrival that ends a pending restore", () => {
    const m = mount({ k: "a" }, 100);
    m.show({ k: "b", drawn: false, arrival: true });
    expect(m.el().scrollTop).toBe(100);
    expect(st().listScroll.pulls).toBe(0);
  });
});

describe("a filter change around a restore", () => {
  it("ends a pending restore, for good", () => {
    const resize = stubResizeObserver();
    const m = mount({ k: "a" }, 100);
    expect(m.el().scrollTop).toBe(100);
    expect(st().listScroll.pulls).toBe(300);
    m.show({ k: "b" });
    expect(st().listScroll.pulls).toBe(0);
    m.show({ k: "b" });
    m.range.max = 1000;
    resize(m.getByTestId("content"));
    expect(m.el().scrollTop).toBe(0);
  });

  it("ends one on a list already at the top, where no scroll event follows", () => {
    const resize = stubResizeObserver();
    const m = mount({ k: "a" }, 0);
    expect(m.el().scrollTop).toBe(0);
    m.show({ k: "b" });
    // A later commit would re-arm the observer for a restore still on record.
    m.show({ k: "b" });
    m.range.max = 1000;
    resize(m.getByTestId("content"));
    m.show({ k: "b", hidden: true });
    m.show({ k: "b" });
    expect(m.el().scrollTop).toBe(0);
    expect(st().listScroll.pulls).toBe(0);
  });

  it("settles the visit by moving when it comes before the restore", () => {
    const log: boolean[] = [];
    const m = mount({ k: "a", ready: false, log });
    m.show({ k: "b", ready: false, log });
    expect(m.write).not.toHaveBeenCalled();
    m.show({ k: "b", log });
    expect(m.write.mock.calls).toEqual([[0]]);
    expect(st().listScroll.pulls).toBe(0);
    expect(log.at(-1)).toBe(false);
    // No restore is left standing, so the first real scroll records, 1 px included.
    userScroll(m.el(), 1);
    expect(st().listScroll.pulls).toBe(1);
  });

  it("waits, neither restoring nor settling, while another filter's rows show", () => {
    const m = mount({ k: "a", ready: false });
    m.show({ k: "b", drawn: false });
    expect(m.write).not.toHaveBeenCalled();
    m.show({ k: "b", hit: 140 });
    expect(m.write).not.toHaveBeenCalled();
    expect(m.el().scrollTop).toBe(140);
    expect(st().listScroll.pulls).toBe(140);
  });

  it("moves the rows a filter typed over the skeleton brings", () => {
    const m = mount({ k: "a", ready: false, skeleton: true });
    m.show({ k: "b", ready: false, skeleton: true });
    m.show({ k: "b" });
    expect(m.write.mock.calls).toEqual([[0]]);
    expect(st().listScroll.pulls).toBe(0);
  });
});

describe("an arrival with a filter change", () => {
  it.each([true, false])(
    "reveals the opened row in one commit, settled %s, and stays there",
    (settled) => {
      const m = mount({ k: "a", ready: settled });
      m.write.mockClear();
      m.show({ k: "b", ready: settled, arrival: true, hit: 140 });
      expect(m.el().scrollTop).toBe(140);
      expect(st().listScroll.pulls).toBe(140);
      m.show({ k: "b", arrival: true, hit: 260 });
      m.show({ k: "b", hit: 260 });
      expect(m.write).not.toHaveBeenCalled();
      expect(m.el().scrollTop).toBe(140);
    },
  );

  it.each([true, false])(
    "goes to the top when the opened row isn't drawn, settled %s",
    (settled) => {
      const m = mount({ k: "a", ready: settled });
      m.el().scrollTop = 77;
      m.write.mockClear();
      m.show({ k: "b", ready: settled, arrival: true });
      expect(m.write.mock.calls).toEqual([[0]]);
      expect(st().listScroll.pulls).toBe(0);
    },
  );

  it("that lasts for many commits doesn't stop a later change", () => {
    const m = settledAt500();
    m.show({ k: "a", arrival: true });
    m.show({ k: "a", arrival: true });
    expect(m.write).not.toHaveBeenCalled();
    m.show({ k: "b", arrival: true });
    expect(m.write.mock.calls).toEqual([[0]]);
  });

  it("settles a visit that owes no move, whatever rows are on screen", () => {
    const m = mount({ k: "a", drawn: false, arrival: true });
    expect(m.write.mock.calls).toEqual([[0]]);
    m.show({ k: "a" });
    expect(m.write).toHaveBeenCalledTimes(1);
  });
});

describe("a filter in parts, null for one that isn't known now", () => {
  it("restores under a part unknown at first, and learns it without a move", () => {
    const m = mount({ k: [null, "x"] });
    expect(m.write.mock.calls).toEqual([[300]]);
    m.write.mockClear();
    m.show({ k: ["a", "x"], hit: 140 });
    expect(m.write).not.toHaveBeenCalled();
    expect(m.el().scrollTop).toBe(300);
    expect(st().listScroll.pulls).toBe(300);
    m.show({ k: ["b", "x"] });
    expect(m.write.mock.calls).toEqual([[0]]);
  });

  it("writes nothing on a commit with the same parts", () => {
    const m = settledAt500({ k: ["a", "x"] });
    m.show({ k: ["a", "x"], hit: 140 });
    expect(m.write).not.toHaveBeenCalled();
    expect(m.el().scrollTop).toBe(500);
  });

  it("moves for a known part at once, and not again for one learned later", () => {
    const m = settledAt500({ k: [null, "x"] });
    m.show({ k: [null, "y"] });
    expect(m.write.mock.calls).toEqual([[0]]);
    expect(st().listScroll.pulls).toBe(0);
    userScroll(m.el(), 90);
    m.show({ k: ["a", "y"] });
    expect(m.write).toHaveBeenCalledTimes(1);
    expect(m.el().scrollTop).toBe(90);
  });

  it("a change ends a pending restore before its own rows are drawn", () => {
    const resize = stubResizeObserver();
    const m = mount({ k: ["a"] }, 100);
    expect(m.el().scrollTop).toBe(100);
    m.show({ k: ["b"], drawn: false });
    m.write.mockClear();
    m.range.max = 1000;
    resize(m.getByTestId("content"));
    resize(m.el());
    expect(m.write).not.toHaveBeenCalled();
    expect(m.el().scrollTop).toBe(100);
  });

  it("held, stores the top and moves nothing, whatever is scrolled meanwhile", () => {
    const m = settledAt500({ k: ["a", "x"] });
    m.show({ k: ["a", null], hit: 140 });
    expect(st().listScroll.pulls).toBe(0);
    userScroll(m.el(), 620);
    expect(st().listScroll.pulls).toBe(0);
    fireEvent.keyDown(m.el(), { key: "k" });
    expect(st().listScroll.pulls).toBe(0);
    m.show({ k: ["a", null], hit: 140 });
    expect(m.write).not.toHaveBeenCalled();
    expect(m.el().scrollTop).toBe(620);
    expect(st().listScroll.pulls).toBe(0);
  });

  it("held, ends a pending restore", () => {
    const resize = stubResizeObserver();
    const m = mount({ k: ["a"] }, 100);
    m.show({ k: [null] });
    m.write.mockClear();
    m.range.max = 1000;
    resize(m.getByTestId("content"));
    expect(m.write).not.toHaveBeenCalled();
    expect(st().listScroll.pulls).toBe(0);
  });

  it("held as the repository view is left, opens at the top", () => {
    const m = settledAt500({ k: ["a"] });
    m.show({ k: [null] });
    userScroll(m.el(), 620);
    act(() => useUiStore.setState({ view: "settings" }));
    act(() => useUiStore.setState({ view: "repo" }));
    m.show({ k: ["b"] });
    expect(m.write.mock.calls).toEqual([[0]]);
    expect(m.el().scrollTop).toBe(0);
  });

  it("released to the same value, stores where the list is and moves nothing", () => {
    const m = settledAt500({ k: ["a", "x"] });
    m.show({ k: ["a", null] });
    userScroll(m.el(), 620);
    m.show({ k: ["a", "x"], hit: 140 });
    expect(m.write).not.toHaveBeenCalled();
    expect(m.el().scrollTop).toBe(620);
    expect(st().listScroll.pulls).toBe(620);
    userScroll(m.el(), 700);
    expect(st().listScroll.pulls).toBe(700);
  });

  it("released only once every part that was known is", () => {
    const m = settledAt500({ k: ["a", "x"] });
    m.show({ k: [null, null] });
    m.show({ k: ["a", null] });
    expect(st().listScroll.pulls).toBe(0);
    m.show({ k: ["a", "x"] });
    expect(st().listScroll.pulls).toBe(500);
  });

  it.each([
    ["to another value", ["b", "x"]],
    ["with a change of another part", ["a", "y"]],
  ])("released %s, moves", (_, k) => {
    const m = settledAt500({ k: ["a", "x"] });
    m.show({ k: [null, "x"] });
    m.show({ k });
    expect(m.write.mock.calls).toEqual([[0]]);
    expect(st().listScroll.pulls).toBe(0);
  });

  it("released past the end of its range, stores the end", () => {
    const m = settledAt500({ k: ["a"] });
    Object.defineProperty(m.el(), "clientHeight", { value: 600 });
    Object.defineProperty(m.el(), "scrollHeight", { value: 1600 });
    m.show({ k: [null] });
    // As WebKit's rubber-band reports it.
    m.el().scrollTop = 1040;
    m.show({ k: ["a"] });
    expect(st().listScroll.pulls).toBe(1000);
  });

  it("released with no scroller, keeps the top", () => {
    const m = settledAt500({ k: ["a"] });
    m.show({ k: [null], skeleton: true });
    m.show({ k: ["a"], skeleton: true });
    expect(st().listScroll.pulls).toBe(0);
  });

  it("released before the visit settles, stores no offset another list left", () => {
    const m = mount({ k: ["a"], ready: false });
    m.el().scrollTop = 777;
    m.show({ k: [null], ready: false });
    m.show({ k: ["a"], ready: false });
    expect(st().listScroll.pulls).toBe(0);
  });

  it("released over a move still owed, stores the top until it is made", () => {
    const m = settledAt500({ k: ["a", "x"] });
    m.show({ k: ["a", "y"], drawn: false });
    m.show({ k: [null, "y"], drawn: false });
    m.show({ k: ["a", "y"], drawn: false });
    expect(st().listScroll.pulls).toBe(0);
    m.show({ k: ["a", "y"], hit: 140 });
    expect(m.el().scrollTop).toBe(140);
    expect(st().listScroll.pulls).toBe(140);
  });

  it("a user who scrolls off the top while held isn't pulled to a late row", () => {
    const m = settledAt500({ k: ["a", "x"] });
    m.show({ k: ["a", "y"] });
    m.show({ k: [null, "y"] });
    userScroll(m.el(), 40);
    userScroll(m.el(), 0);
    m.show({ k: ["a", "y"], hit: 140 });
    expect(m.el().scrollTop).toBe(0);
  });
});

describe("noteFilterChange", () => {
  it("moves the list on its next commit, over a part never known", () => {
    const m = settledAt500({ k: [null, "x"] });
    act(() => noteFilterChange("pulls", A));
    expect(st().listScroll.pulls).toBe(0);
    m.show({ k: ["b", "x"], hit: 140 });
    expect(m.el().scrollTop).toBe(140);
  });

  it("stores the top for a list this visit hasn't shown", () => {
    noteFilterChange("pulls", A);
    expect(st().listScroll.pulls).toBe(0);
    const m = mount({ k: ["b"] });
    expect(m.write.mock.calls).toEqual([[0]]);
  });

  it("ends a pending restore", () => {
    const resize = stubResizeObserver();
    const m = mount({ k: [null] }, 100);
    noteFilterChange("pulls", A);
    m.write.mockClear();
    m.range.max = 1000;
    resize(m.getByTestId("content"));
    expect(m.write).not.toHaveBeenCalled();
  });

  it("from another view, opens the list at the top on the return", () => {
    const m = settledAt500({ k: ["a"] });
    act(() => useUiStore.setState({ view: "settings" }));
    m.show({ k: ["a"], skeleton: true });
    noteFilterChange("pulls", A);
    act(() => useUiStore.setState({ view: "repo" }));
    m.show({ k: ["b"] });
    expect(m.write.mock.calls).toEqual([[0]]);
    expect(m.el().scrollTop).toBe(0);
    expect(st().listScroll.pulls).toBe(0);
  });

  it("does nothing for a repository that isn't open", () => {
    const m = settledAt500({ k: ["a"] });
    noteFilterChange("pulls", B);
    m.show({ k: ["a"] });
    expect(m.write).not.toHaveBeenCalled();
    expect(st().listScroll.pulls).toBe(500);
  });
});

describe("commits that carry no filter", () => {
  it("restore as before, and the first that carries one moves nothing", () => {
    const m = mount({});
    expect(m.el().scrollTop).toBe(300);
    m.show({ k: "a" });
    m.show({ k: "a", hit: 140 });
    expect(m.el().scrollTop).toBe(300);
    m.show({ k: "b" });
    expect(m.el().scrollTop).toBe(0);
  });

  it("keep a debt recorded before them", () => {
    const m = settledAt500();
    m.show({ k: "b", drawn: false });
    m.show({});
    expect(m.write).not.toHaveBeenCalled();
    m.show({ k: "b" });
    expect(m.write.mock.calls).toEqual([[0]]);
  });
});

// The scroller outlives the hook's host, which is gone while nothing matches; the parent
// keeps the filter on record. The scroller renders first, so it is in the DOM by then.
function Marked({
  k,
  rows,
  write,
}: {
  k: ListFilterScroll["key"];
  rows: boolean;
  write: (top: number) => void;
}) {
  useListFilterMark("pulls", A, k);
  return (
    <>
      <div data-testid="list" />
      {rows && <Rows k={k} write={write} />}
    </>
  );
}
function Rows({
  k,
  write,
}: {
  k: ListFilterScroll["key"];
  write: (top: number) => void;
}) {
  useListScroll({
    repoPath: A,
    tab: "pulls",
    ready: true,
    scroller: list,
    scrollTo: write,
    filter: { key: k, drawn: true, reveal: () => false },
  });
  return null;
}

describe("useListFilterMark", () => {
  it("keeps a filter that changed and changed back while the rows were gone", () => {
    const { write } = clampedWrite(10_000);
    const r = render(<Marked k="a" rows write={write} />);
    const el = r.getByTestId("list");
    userScroll(el, 500);
    write.mockClear();
    r.rerender(<Marked k="b" rows={false} write={write} />);
    expect(el.scrollTop).toBe(500);
    r.rerender(<Marked k="a" rows write={write} />);
    r.rerender(<Marked k="a" rows write={write} />);
    expect(write.mock.calls).toEqual([[0]]);
    expect(st().listScroll.pulls).toBe(0);
  });

  it("records a batched A -> B -> A's baseline with no rows mounted", () => {
    const { write } = clampedWrite(10_000);
    const r = render(<Marked k="a" rows={false} write={write} />);
    act(() => {
      land(B, 2, 700);
      land(A, 3, 420);
    });
    r.rerender(<Marked k="b" rows write={write} />);
    // The filter changed inside the new visit, so its rows open at the top.
    expect(write.mock.calls).toEqual([[0]]);
  });

  it("keeps a held part's top while no rows are mounted", () => {
    const { write } = clampedWrite(10_000);
    const r = render(<Marked k={["all", "a"]} rows write={write} />);
    userScroll(r.getByTestId("list"), 500);
    r.rerender(<Marked k={["all", null]} rows={false} write={write} />);
    expect(st().listScroll.pulls).toBe(0);
    write.mockClear();
    r.rerender(<Marked k={["all", "a"]} rows write={write} />);
    expect(write).not.toHaveBeenCalled();
    expect(st().listScroll.pulls).toBe(500);
  });

  it("alone moves nothing, but stores the top for the rows to come", () => {
    const { write } = clampedWrite(10_000);
    const r = render(<Marked k="a" rows={false} write={write} />);
    const el = r.getByTestId("list");
    el.scrollTop = 500;
    r.rerender(<Marked k="b" rows={false} write={write} />);
    expect(el.scrollTop).toBe(500);
    expect(st().listScroll.pulls).toBe(0);
  });
});

describe("revealRow", () => {
  /** A scroller whose box spans 100 to 700, at offset 1000, and a row at `top`. */
  function boxed(top: number, height: number) {
    const scroller = document.createElement("div");
    const row = document.createElement("div");
    scroller.append(row);
    const writes: number[] = [];
    let at = 1000;
    Object.defineProperty(scroller, "scrollTop", {
      get: () => at,
      set: (v: number) => {
        at = v;
        writes.push(v);
      },
    });
    scroller.getBoundingClientRect = () => new DOMRect(0, 100, 300, 600);
    row.getBoundingClientRect = () => new DOMRect(0, top, 300, height);
    return { scroller, row, writes };
  }

  it.each([
    ["above, to its top edge", 40, 32, [940]],
    ["cut by the top edge, to its top edge", 90, 32, [990]],
    ["below, to its bottom edge", 900, 32, [1232]],
    ["cut by the bottom edge, to its bottom edge", 690, 32, [1022]],
    ["taller than the box and below, to its top edge", 900, 800, [1800]],
    ["already whole in view, nowhere", 300, 32, []],
    ["flush with both edges, nowhere", 100, 600, []],
  ])("moves for a row %s", (_, top, height, expected) => {
    const { scroller, row, writes } = boxed(top, height);
    expect(revealRow(scroller, row)).toBe(true);
    expect(writes).toEqual(expected);
  });

  it("answers false without a row or a scroller", () => {
    const { scroller, row, writes } = boxed(40, 32);
    expect(revealRow(scroller, null)).toBe(false);
    expect(revealRow(scroller, undefined)).toBe(false);
    expect(revealRow(null, row)).toBe(false);
    expect(writes).toEqual([]);
  });
});
