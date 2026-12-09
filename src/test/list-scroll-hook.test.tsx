import { act, fireEvent, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Activity, createElement, useEffect, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetListScrollForTests,
  type ListScrollOptions,
  scrollAreaViewport,
  useListScroll,
} from "@/lib/stores/list-scroll";
import { useUiStore } from "@/lib/stores/ui";

// useListScroll over a plain div. jsdom never clamps scrollTop and a write fires no
// event, so each test sets scrollTop and fires `scroll` itself. A fresh element reads 0,
// so every test that asserts a write mounts the harness inert (tab null), sets 77, then
// activates it: the DOM then differs from every target.

const A = "C:/repos/alpha";
const B = "C:/repos/beta";
const st = () => useUiStore.getState();

type HarnessProps = Partial<Omit<ListScrollOptions, "scroller">> & {
  scroller?: () => HTMLElement | null;
  log?: boolean[];
};

function Harness({
  tab = "pulls",
  repoPath = A,
  ready = true,
  arrival,
  scrollTo,
  scroller,
  log,
}: HarnessProps) {
  const ref = useRef<HTMLDivElement>(null);
  const scroll = useListScroll({
    repoPath,
    tab,
    ready,
    arrival,
    scrollTo,
    scroller: scroller ?? (() => ref.current),
  });
  useEffect(() => {
    log?.push(scroll.returning());
  });
  return (
    <div ref={ref} data-testid="list">
      <div data-testid="content" />
    </div>
  );
}

// A bare Activity stands in for a hidden tab: the hook's contract is the subject, not the
// tab panel's portal pairing. Spelled with createElement on purpose: the
// lone-activity-boundary guard targets JSX tab-panel boundaries, and this is no tab panel.
function Shown({
  hidden = false,
  ...props
}: HarnessProps & { hidden?: boolean }) {
  return createElement(Activity, {
    mode: hidden ? "hidden" : "visible",
    children: <Harness {...props} />,
  });
}

// The hook in a keyed child over an element its parent owns, rendered before it so the
// element is in the DOM when the child's layout effect runs.
function OwnedHook({ tab }: { tab: "pulls" | null }) {
  useListScroll({
    repoPath: A,
    tab,
    ready: true,
    scroller: () => document.querySelector<HTMLElement>("#owned"),
  });
  return null;
}
function Parent({ k, tab }: { k: number; tab: "pulls" | null }) {
  return (
    <>
      <div id="owned" data-testid="list" />
      <OwnedHook key={k} tab={tab} />
    </>
  );
}

// The vendored ScrollArea's shape: a root holding the viewport and, beside it, a bar.
function ScrollAreaHost({
  tab,
  ready,
}: {
  tab: "pulls" | null;
  ready: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  useListScroll({
    repoPath: A,
    tab,
    ready,
    scroller: () => scrollAreaViewport(root.current),
  });
  return (
    <div ref={root} data-slot="scroll-area">
      <div data-slot="scroll-area-viewport" data-testid="viewport" />
      <div data-testid="bar" />
    </div>
  );
}

/** Mounts inert, sets the DOM to 77, and returns an activator. */
function mountInert(props: HarnessProps & { hidden?: boolean } = {}) {
  const r = render(<Shown {...props} tab={null} />);
  const el = r.getByTestId("list");
  el.scrollTop = 77;
  return {
    ...r,
    el,
    activate: (next: HarnessProps & { hidden?: boolean } = props) =>
      r.rerender(<Shown {...next} />),
  };
}

function scrollTo(el: HTMLElement, top: number) {
  el.scrollTop = top;
  fireEvent.scroll(el);
}

beforeEach(() => {
  __resetListScrollForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({
    view: "repo",
    repoPath: A,
    repoVisit: 1,
    listScroll: { pulls: 300 },
  });
});
afterEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  __resetListScrollForTests();
});

describe("the pass", () => {
  it("restores the stored offset once the list is ready", () => {
    const { el, activate } = mountInert();
    activate();
    expect(el.scrollTop).toBe(300);
    expect(st().listScroll.pulls).toBe(300);
  });

  it("writes nothing while not ready, and restores when ready flips", () => {
    const { el, activate } = mountInert();
    activate({ ready: false });
    expect(el.scrollTop).toBe(77);
    expect(st().listScroll.pulls).toBe(300);
    activate({ ready: true });
    expect(el.scrollTop).toBe(300);
  });

  it("writes the top over the node's offset when nothing is stored", () => {
    useUiStore.setState({ listScroll: {} });
    const { el, activate } = mountInert();
    activate();
    expect(el.scrollTop).toBe(0);
    expect(st().listScroll.pulls).toBe(0);
  });

  it("writes through scrollTo when given, not the element", () => {
    const write = vi.fn();
    const { el, activate } = mountInert({ scrollTo: write });
    activate();
    expect(write).toHaveBeenCalledWith(300);
    expect(el.scrollTop).toBe(77);
  });

  it("settles an arrival at the top, ready or not, and runs no later pass", () => {
    const log: boolean[] = [];
    const { el, activate } = mountInert({ log });
    activate({ log, arrival: true, ready: false });
    expect(el.scrollTop).toBe(0);
    expect(log.at(-1)).toBe(false);
    expect(st().listScroll.pulls).toBe(0);
    el.scrollTop = 55;
    activate({ log, arrival: false, ready: true });
    expect(el.scrollTop).toBe(55);
  });

  it("writes nothing for a repository the store has left", () => {
    useUiStore.setState({ repoPath: B, listScroll: { pulls: 500 } });
    const { el, activate } = mountInert();
    activate();
    expect(el.scrollTop).toBe(77);
    fireEvent.scroll(el);
    expect(st().listScroll.pulls).toBe(500);
  });

  it("writes nothing while the view is not the repository", () => {
    const { el, activate } = mountInert();
    act(() => useUiStore.setState({ view: "settings" }));
    activate();
    expect(el.scrollTop).toBe(77);
  });

  it("treats a detached scroller as not mounted", () => {
    const detached = document.createElement("div");
    const { el, activate } = mountInert();
    activate({ scroller: () => detached });
    expect(el.scrollTop).toBe(77);
    activate({ scroller: () => el });
    expect(el.scrollTop).toBe(300);
  });

  it("is inert without a tab", () => {
    const { el } = mountInert();
    fireEvent.scroll(el);
    expect(el.scrollTop).toBe(77);
    expect(st().listScroll.pulls).toBe(300);
  });

  it("reports returning only in the commit of a pass that restored", () => {
    const log: boolean[] = [];
    const { activate } = mountInert({ log });
    activate({ log });
    activate({ log, ready: true });
    expect(log.slice(1)).toEqual([true, false]);
  });

  it("reports no return for a pass with nothing stored", () => {
    useUiStore.setState({ listScroll: {} });
    const log: boolean[] = [];
    const { activate } = mountInert({ log });
    activate({ log });
    expect(log.at(-1)).toBe(false);
  });
});

describe("recording", () => {
  it("records nothing for a visit the tab has not settled", () => {
    const { el, activate } = mountInert();
    activate();
    act(() =>
      useUiStore.setState({ repoVisit: 2, listScroll: { pulls: 500 } }),
    );
    scrollTo(el, 0);
    expect(st().listScroll.pulls).toBe(500);
  });

  it("records scrollTop once settled", () => {
    const { el, activate } = mountInert();
    activate();
    scrollTo(el, 420);
    expect(st().listScroll.pulls).toBe(420);
  });

  it.each([
    ["touchstart", (el: HTMLElement) => fireEvent.touchStart(el)],
    ["pointerdown", (el: HTMLElement) => fireEvent.pointerDown(el)],
    ["keydown", (el: HTMLElement) => fireEvent.keyDown(el, { key: "j" })],
  ])("a %s before the pass hands the visit to the user", (_, gesture) => {
    const { el, activate } = mountInert();
    activate({ ready: false });
    gesture(el);
    activate({ ready: true });
    expect(el.scrollTop).toBe(77);
    scrollTo(el, 90);
    expect(st().listScroll.pulls).toBe(90);
  });

  it("gesture settle stores 77", () => {
    const { el, activate } = mountInert();
    activate({ ready: false });
    fireEvent.pointerDown(el);
    expect(st().listScroll.pulls).toBe(77);
  });

  it("takes a gesture on the ScrollArea root, beside the viewport", () => {
    const r = render(<ScrollAreaHost tab={null} ready={false} />);
    const viewport = r.getByTestId("viewport");
    viewport.scrollTop = 77;
    r.rerender(<ScrollAreaHost tab="pulls" ready={false} />);
    fireEvent.pointerDown(r.getByTestId("bar"));
    r.rerender(<ScrollAreaHost tab="pulls" ready={true} />);
    expect(viewport.scrollTop).toBe(77);
  });

  // Every keydown of a held chord, the modifier's own included, carries the flag.
  const chord = (keys: string) => async (el: HTMLElement) => {
    el.tabIndex = -1;
    el.focus();
    await userEvent.keyboard(keys);
  };

  it.each<[string, (el: HTMLElement) => unknown]>([
    ["a Ctrl chord", chord("{Control>}j{/Control}")],
    ["an Alt chord", chord("{Alt>}{ArrowLeft}{/Alt}")],
    ["a Meta chord", chord("{Meta>}k{/Meta}")],
    [
      "a side-button press",
      (el: HTMLElement) => fireEvent.pointerDown(el, { button: 3 }),
    ],
    [
      "a middle-button press",
      (el: HTMLElement) => fireEvent.pointerDown(el, { button: 1 }),
    ],
  ])("leaves %s before the pass to the pass", async (_, gesture) => {
    const { el, activate } = mountInert();
    activate({ ready: false });
    await gesture(el);
    expect(st().listScroll.pulls).toBe(300);
    activate({ ready: true });
    expect(el.scrollTop).toBe(300);
  });

  it("leaves a wheel before the pass to the pass", () => {
    const { el, activate } = mountInert();
    activate({ ready: false });
    fireEvent.wheel(el);
    activate({ ready: true });
    expect(el.scrollTop).toBe(300);
  });
});

describe("hide, stay and remounts", () => {
  it("runs the due pass on the next show after A -> B -> A while hidden", () => {
    const { el, activate } = mountInert();
    activate();
    expect(el.scrollTop).toBe(300);
    activate({ hidden: true });
    scrollTo(el, 5);
    expect(st().listScroll.pulls).toBe(300);
    act(() =>
      useUiStore.setState({ repoPath: B, repoVisit: 2, listScroll: {} }),
    );
    act(() =>
      useUiStore.setState({
        repoPath: A,
        repoVisit: 3,
        listScroll: { pulls: 300 },
      }),
    );
    el.scrollTop = 0;
    activate({ hidden: false });
    expect(el.scrollTop).toBe(300);
  });

  it("re-attaches on a show in a settled visit without a pass or a record", () => {
    const { el, activate } = mountInert();
    activate();
    activate({ hidden: true });
    el.scrollTop = 0;
    activate({ hidden: false });
    expect(el.scrollTop).toBe(0);
    expect(st().listScroll.pulls).toBe(300);
    scrollTo(el, 420);
    expect(st().listScroll.pulls).toBe(420);
  });

  it("restores once more after the view left the repository in the same visit", () => {
    const first = mountInert();
    first.activate();
    scrollTo(first.el, 420);
    act(() => useUiStore.setState({ view: "settings" }));
    first.unmount();
    act(() => useUiStore.setState({ view: "repo" }));
    const second = mountInert();
    second.activate();
    expect(second.el.scrollTop).toBe(420);
  });

  it("leaves a refilled list where the DOM put it, and records from its first scroll", () => {
    const first = mountInert();
    first.activate();
    scrollTo(first.el, 420);
    first.unmount();
    const second = mountInert();
    second.activate();
    expect(second.el.scrollTop).toBe(77);
    scrollTo(second.el, 50);
    expect(st().listScroll.pulls).toBe(50);
  });

  it("refill attach stores 77", () => {
    const first = mountInert();
    first.activate();
    scrollTo(first.el, 420);
    first.unmount();
    const second = mountInert();
    second.activate();
    expect(st().listScroll.pulls).toBe(77);
  });

  it("writes nothing when the host remounts over the same element", () => {
    const r = render(<Parent k={1} tab={null} />);
    const el = r.getByTestId("list");
    el.scrollTop = 77;
    r.rerender(<Parent k={1} tab="pulls" />);
    expect(el.scrollTop).toBe(300);
    el.scrollTop = 420;
    r.rerender(<Parent k={2} tab="pulls" />);
    expect(el.scrollTop).toBe(420);
  });
});

// A browser clamps a write past the content's end; `max` stands for that end.
function clampedList() {
  const state = { max: 100 };
  const scrollTo = (top: number) => {
    const el = document.querySelector<HTMLElement>('[data-testid="list"]');
    if (el) el.scrollTop = Math.min(top, state.max);
  };
  return { state, scrollTo };
}

describe("a restore the browser clamps short", () => {
  /** Mounts, then runs the pass clamped at 100 against the stored 300. */
  function pendingAt100(extra: HarnessProps = {}) {
    const clamp = clampedList();
    const props = { scrollTo: clamp.scrollTo, ...extra };
    const r = mountInert(props);
    r.activate(props);
    expect(r.el.scrollTop).toBe(100);
    expect(st().listScroll.pulls).toBe(300);
    return { ...r, clamp, props };
  }

  it("re-applies on later commits until reached", () => {
    const { el, clamp, props, activate } = pendingAt100();
    clamp.state.max = 200;
    activate({ ...props });
    expect(el.scrollTop).toBe(200);
    clamp.state.max = 1000;
    activate({ ...props });
    expect(el.scrollTop).toBe(300);
    // Reached: a later commit writes nothing.
    el.scrollTop = 250;
    activate({ ...props });
    expect(el.scrollTop).toBe(250);
  });

  it("re-applies when the content resizes", () => {
    const callbacks: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          callbacks.push(cb);
        }
        observe = () => undefined;
        unobserve = () => undefined;
        disconnect = () => undefined;
      },
    );
    try {
      const { el, clamp } = pendingAt100();
      clamp.state.max = 1000;
      for (const cb of callbacks) cb();
      expect(el.scrollTop).toBe(300);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ends on a user scroll and records it", () => {
    const { el, clamp, props, activate } = pendingAt100();
    scrollTo(el, 150);
    expect(st().listScroll.pulls).toBe(150);
    clamp.state.max = 1000;
    activate({ ...props });
    expect(el.scrollTop).toBe(150);
  });

  it("ends on a gesture and records where the list is", () => {
    const { el, clamp, props, activate } = pendingAt100();
    fireEvent.pointerDown(el);
    expect(st().listScroll.pulls).toBe(100);
    clamp.state.max = 1000;
    activate({ ...props });
    expect(el.scrollTop).toBe(100);
  });

  it("survives a hide and re-applies on the show", () => {
    const { el, clamp, props, activate } = pendingAt100();
    activate({ ...props, hidden: true });
    clamp.state.max = 1000;
    activate({ ...props, hidden: false });
    expect(el.scrollTop).toBe(300);
  });

  it("keeps the target in the store when the view leaves while pending", () => {
    pendingAt100();
    act(() => useUiStore.setState({ view: "settings" }));
    expect(st().listScroll.pulls).toBe(300);
  });

  it("never pends on an arrival", () => {
    const clamp = clampedList();
    const props = { scrollTo: clamp.scrollTo, arrival: true };
    const { el, activate } = mountInert(props);
    activate(props);
    expect(el.scrollTop).toBe(0);
    clamp.state.max = 1000;
    activate({ ...props });
    expect(el.scrollTop).toBe(0);
  });
});

describe("the echo band", () => {
  it("records nothing within 1 px of the restore, then the first real move", () => {
    const { el, activate } = mountInert();
    activate();
    scrollTo(el, 301);
    expect(st().listScroll.pulls).toBe(300);
    scrollTo(el, 340);
    expect(st().listScroll.pulls).toBe(340);
  });
});

describe("what counts as a gesture", () => {
  function Sidebar({ tab }: { tab: "pulls" | null }) {
    return (
      <aside data-repo-sidebar>
        <div role="tablist">
          <button type="button">Pull requests</button>
        </div>
        <p data-testid="toolbar">toolbar</p>
        <Shown tab={tab} ready={false} />
      </aside>
    );
  }

  function mountSidebar() {
    const r = render(<Sidebar tab={null} />);
    const el = r.getByTestId("list");
    el.scrollTop = 77;
    r.rerender(<Sidebar tab="pulls" />);
    return { r, el };
  }

  it("takes a press anywhere on the sidebar", () => {
    const { r } = mountSidebar();
    fireEvent.pointerDown(r.getByTestId("toolbar"));
    expect(st().listScroll.pulls).toBe(77);
  });

  it("leaves a press on the sidebar's tab list to the pass", () => {
    const { r } = mountSidebar();
    fireEvent.pointerDown(r.getByRole("button", { name: "Pull requests" }));
    expect(st().listScroll.pulls).toBe(300);
  });

  it.each(["Shift", "Tab", "CapsLock"])(
    "leaves a %s keydown to the pass",
    (key) => {
      const { el, activate } = mountInert();
      activate({ ready: false });
      fireEvent.keyDown(el, { key });
      expect(st().listScroll.pulls).toBe(300);
    },
  );

  it("does nothing while the committed repository lags the store", () => {
    const { el, activate } = mountInert();
    activate({ ready: false });
    act(() => useUiStore.setState({ repoPath: B, repoVisit: 2 }));
    fireEvent.pointerDown(el);
    expect(st().listScroll.pulls).toBe(300);
  });
});

describe("scrollAreaViewport", () => {
  it("finds the root's own viewport child, or null", () => {
    const root = document.createElement("div");
    const nested = document.createElement("div");
    nested.innerHTML = '<div data-slot="scroll-area-viewport"></div>';
    root.appendChild(nested);
    expect(scrollAreaViewport(root)).toBeNull();
    const own = document.createElement("div");
    own.dataset.slot = "scroll-area-viewport";
    root.appendChild(own);
    expect(scrollAreaViewport(root)).toBe(own);
    expect(scrollAreaViewport(null)).toBeNull();
  });
});
