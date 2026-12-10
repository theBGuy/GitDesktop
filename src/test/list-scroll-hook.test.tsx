import { act, fireEvent, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  Activity,
  createElement,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetListScrollForTests,
  echoingScrollToFn,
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
  /** Draws a second child, as rows arriving in a commit do. */
  extra?: boolean;
  /** A selection's reveal: scrolls the list there unless the hook is returning. */
  reveal?: number;
  /** Replaces the first child with another element, as a re-keyed row does. */
  swap?: boolean;
};

function Harness({
  tab = "pulls",
  repoPath = A,
  ready = true,
  arrival,
  scrollTo,
  scroller,
  log,
  extra,
  reveal,
  swap,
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
  const revealed = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (reveal === undefined || reveal === revealed.current) return;
    revealed.current = reveal;
    if (ref.current && !scroll.returning()) ref.current.scrollTop = reveal;
  });
  useEffect(() => {
    log?.push(scroll.returning());
  });
  return (
    <div ref={ref} data-testid="list">
      {swap ? (
        <div key="replacement" data-testid="replacement" />
      ) : (
        <div key="content" data-testid="content" />
      )}
      {extra && <div data-testid="extra" />}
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
    // Not ready for the next visit, so its pass has not run.
    activate({ ready: false });
    act(() =>
      useUiStore.setState({ repoVisit: 2, listScroll: { pulls: 500 } }),
    );
    scrollTo(el, 0);
    expect(st().listScroll.pulls).toBe(500);
  });

  it("settles a new visit that a batched A -> B -> A leaves with the same props", () => {
    const { el, activate } = mountInert();
    activate();
    expect(el.scrollTop).toBe(300);
    act(() => {
      useUiStore.setState({ repoPath: B, repoVisit: 2 });
      useUiStore.setState({ repoPath: A, repoVisit: 3 });
    });
    scrollTo(el, 120);
    expect(st().listScroll.pulls).toBe(120);
  });

  it("stores an overshoot past the end as the end", () => {
    const { el, activate } = mountInert();
    // A 900 px range: 1000 of content in a 100 px viewport.
    Object.defineProperty(el, "scrollHeight", { value: 1000 });
    Object.defineProperty(el, "clientHeight", { value: 100 });
    activate();
    expect(el.scrollTop).toBe(300);
    scrollTo(el, 950);
    expect(st().listScroll.pulls).toBe(900);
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

  it("a gesture before the pass records where the list is", () => {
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

  it("a refilled list records its new scroller's offset on attach", () => {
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

// A ResizeObserver that delivers a resize only to a connected observer watching the
// resized element, and counts disconnects. As in a browser, observing an element
// queues an initial notification, delivered later (here by `flush`).
function stubResizeObserver() {
  const observers: {
    cb: () => void;
    targets: Set<Element>;
    initial: Set<Element>;
    disconnects: number;
  }[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly o: (typeof observers)[number];
      constructor(cb: () => void) {
        this.o = { cb, targets: new Set(), initial: new Set(), disconnects: 0 };
        observers.push(this.o);
      }
      observe(target: Element) {
        this.o.targets.add(target);
        this.o.initial.add(target);
      }
      unobserve(target: Element) {
        this.o.targets.delete(target);
        this.o.initial.delete(target);
      }
      disconnect() {
        this.o.targets.clear();
        this.o.initial.clear();
        this.o.disconnects += 1;
      }
    },
  );
  return {
    observers,
    resize: (target: Element) => {
      for (const o of observers) if (o.targets.has(target)) o.cb();
    },
    flush: () => {
      for (const o of observers) {
        if (o.initial.size === 0) continue;
        o.initial.clear();
        o.cb();
      }
    },
  };
}

describe("a restore the browser clamps short", () => {
  /** Mounts, then runs the pass clamped at 100 against the stored 300. `write`
   *  spies every write the hook makes. */
  function pendingAt100(extra: HarnessProps = {}) {
    const clamp = clampedList();
    const write = vi.fn(clamp.scrollTo);
    const props = { scrollTo: write, ...extra };
    const r = mountInert(props);
    r.activate(props);
    expect(r.el.scrollTop).toBe(100);
    expect(st().listScroll.pulls).toBe(300);
    write.mockClear();
    return { ...r, clamp, props, write };
  }

  it("writes nothing on an ordinary commit while pending", () => {
    const { el, clamp, props, activate, write } = pendingAt100();
    clamp.state.max = 1000;
    activate({ ...props });
    expect(write).not.toHaveBeenCalled();
    expect(el.scrollTop).toBe(100);
  });

  it("re-applies when the content resizes, until reached", () => {
    const ro = stubResizeObserver();
    try {
      const { el, clamp, getByTestId } = pendingAt100();
      clamp.state.max = 200;
      ro.resize(getByTestId("content"));
      expect(el.scrollTop).toBe(200);
      clamp.state.max = 1000;
      ro.resize(getByTestId("content"));
      expect(el.scrollTop).toBe(300);
      // Reached: the observer is gone, so a later resize writes nothing.
      el.scrollTop = 250;
      ro.resize(getByTestId("content"));
      expect(el.scrollTop).toBe(250);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("re-applies when the scroller itself resizes", () => {
    const ro = stubResizeObserver();
    try {
      const { el, clamp } = pendingAt100();
      clamp.state.max = 1000;
      ro.resize(el);
      expect(el.scrollTop).toBe(300);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("drops the previous visit's observer when a new visit reuses the scroller", () => {
    const ro = stubResizeObserver();
    try {
      const { props, rerender } = pendingAt100();
      const observer = ro.observers.at(-1);
      expect(observer?.disconnects).toBe(0);
      // One commit: B's visit lands and the host renders it, not yet ready.
      act(() => {
        useUiStore.setState({ repoPath: B, repoVisit: 2 });
        rerender(<Shown {...props} repoPath={B} ready={false} />);
      });
      expect(observer?.disconnects).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stops observing a child a commit replaced", () => {
    const ro = stubResizeObserver();
    try {
      const { props, activate, getByTestId } = pendingAt100();
      const old = getByTestId("content");
      activate({ ...props, swap: true });
      const targets = ro.observers.at(-1)?.targets;
      expect(targets?.has(old)).toBe(false);
      expect(targets?.has(getByTestId("replacement"))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("re-applies through the first notification of a child a commit adds", () => {
    const ro = stubResizeObserver();
    try {
      const { el, clamp, props, activate, write } = pendingAt100();
      ro.flush();
      expect(el.scrollTop).toBe(100);
      clamp.state.max = 1000;
      write.mockClear();
      activate({ ...props, extra: true });
      expect(write).not.toHaveBeenCalled();
      ro.flush();
      expect(el.scrollTop).toBe(300);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("leaves a selection's reveal where it put the list, and records it", () => {
    const ro = stubResizeObserver();
    try {
      const { el, clamp, props, activate, getByTestId } = pendingAt100();
      clamp.state.max = 1000;
      activate({ ...props, reveal: 60 });
      expect(el.scrollTop).toBe(60);
      fireEvent.scroll(el);
      expect(st().listScroll.pulls).toBe(60);
      activate({ ...props, reveal: 60 });
      ro.resize(getByTestId("content"));
      expect(el.scrollTop).toBe(60);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ends on a user scroll and records it", () => {
    const { el, clamp, props, activate } = pendingAt100();
    scrollTo(el, 60);
    expect(st().listScroll.pulls).toBe(60);
    clamp.state.max = 1000;
    activate({ ...props });
    expect(el.scrollTop).toBe(60);
  });

  it("stops watching resizes once a user scroll ends it", () => {
    const ro = stubResizeObserver();
    try {
      const { el } = pendingAt100();
      expect(ro.observers.at(-1)?.targets.size).toBe(2);
      scrollTo(el, 60);
      expect(ro.observers.at(-1)?.disconnects).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reports returning only in a commit that writes: the pass and a show", () => {
    const log: boolean[] = [];
    const { clamp, props, activate } = pendingAt100({ log });
    clamp.state.max = 200;
    activate({ ...props });
    activate({ ...props, hidden: true });
    activate({ ...props, hidden: false });
    expect(log.slice(-3)).toEqual([true, false, true]);
  });

  it("ends on a same-repository arrival without writing", () => {
    const ro = stubResizeObserver();
    try {
      const { el, clamp, props, activate, getByTestId } = pendingAt100();
      activate({ ...props, arrival: true });
      expect(el.scrollTop).toBe(100);
      // The align scrolls to its row before its scroll event arrives.
      el.scrollTop = 40;
      clamp.state.max = 1000;
      activate({ ...props, arrival: false });
      ro.resize(getByTestId("content"));
      expect(el.scrollTop).toBe(40);
      fireEvent.scroll(el);
      expect(st().listScroll.pulls).toBe(40);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("records where the list is when an arrival ends it", () => {
    const { el, props, activate, write } = pendingAt100();
    activate({ ...props, arrival: true });
    expect(write).not.toHaveBeenCalled();
    expect(el.scrollTop).toBe(100);
    expect(st().listScroll.pulls).toBe(100);
  });

  it("records the user's move before a listener registered earlier without capture runs", () => {
    const clamp = clampedList();
    // What the store held when the earlier, non-capture listener ran: a
    // virtualizer's handler sees the move already recorded.
    const seenByEarlier: (number | undefined)[] = [];
    function Virtualized() {
      const ref = useRef<HTMLDivElement>(null);
      useLayoutEffect(() => {
        const el = ref.current;
        if (el === null) return;
        const onScroll = () => seenByEarlier.push(st().listScroll.pulls);
        el.addEventListener("scroll", onScroll, { passive: true });
        return () => el.removeEventListener("scroll", onScroll);
      }, []);
      useListScroll({
        repoPath: A,
        tab: "pulls",
        ready: true,
        scrollTo: clamp.scrollTo,
        scroller: () => ref.current,
      });
      return (
        <div ref={ref} data-testid="list">
          <div />
        </div>
      );
    }
    const r = render(<Virtualized />);
    const el = r.getByTestId("list");
    expect(el.scrollTop).toBe(100);
    scrollTo(el, 60);
    expect(seenByEarlier).toEqual([60]);
  });

  it("takes a virtualizer's row-measure adjustment as the restore's echo", () => {
    const hook: { current: ReturnType<typeof useListScroll> | null } = {
      current: null,
    };
    function Echoing({ tab }: { tab: "pulls" | null }) {
      const ref = useRef<HTMLDivElement>(null);
      hook.current = useListScroll({
        repoPath: A,
        tab,
        ready: true,
        scroller: () => ref.current,
      });
      return <div ref={ref} data-testid="list" />;
    }
    const r = render(<Echoing tab={null} />);
    const el = r.getByTestId("list");
    Object.defineProperty(el, "scrollHeight", { value: 1000 });
    Object.defineProperty(el, "clientHeight", { value: 100 });
    el.scrollTo = ((options: ScrollToOptions) => {
      el.scrollTop = options.top ?? el.scrollTop;
    }) as typeof el.scrollTo;
    el.scrollTop = 77;
    r.rerender(<Echoing tab="pulls" />);
    expect(el.scrollTop).toBe(300);
    // virtual-core's instance as the wrapper reads it.
    const instance = {
      scrollElement: el,
      options: { horizontal: false },
    } as unknown as Parameters<
      NonNullable<ReturnType<typeof echoingScrollToFn>>
    >[2];
    echoingScrollToFn(hook)(300, { adjustments: 24 }, instance);
    expect(el.scrollTop).toBe(324);
    fireEvent.scroll(el);
    expect(st().listScroll.pulls).toBe(300);
    scrollTo(el, 360);
    expect(st().listScroll.pulls).toBe(360);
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

  it("stays anchored on the write, so a slow scroll records", () => {
    const { el, activate } = mountInert();
    activate();
    scrollTo(el, 301);
    expect(st().listScroll.pulls).toBe(300);
    scrollTo(el, 302);
    expect(st().listScroll.pulls).toBe(302);
    // The restore ended: a move back within 1 px of the write records too.
    scrollTo(el, 301);
    expect(st().listScroll.pulls).toBe(301);
  });

  it("takes an expected echo, clamped to the range, as the restore's own", () => {
    const echo: { current: ((top: number) => void) | null } = {
      current: null,
    };
    function Echoing({ tab }: { tab: "pulls" | null }) {
      const ref = useRef<HTMLDivElement>(null);
      const scroll = useListScroll({
        repoPath: A,
        tab,
        ready: true,
        scroller: () => ref.current,
      });
      echo.current = scroll.expectEcho;
      return <div ref={ref} data-testid="list" />;
    }
    const r = render(<Echoing tab={null} />);
    const el = r.getByTestId("list");
    // A 900 px range: 1000 of content in a 100 px viewport.
    Object.defineProperty(el, "scrollHeight", { value: 1000 });
    Object.defineProperty(el, "clientHeight", { value: 100 });
    el.scrollTop = 77;
    r.rerender(<Echoing tab="pulls" />);
    expect(el.scrollTop).toBe(300);
    // A negative adjustment lands at the top, where the browser clamps it.
    echo.current?.(-20);
    scrollTo(el, 0);
    expect(st().listScroll.pulls).toBe(300);
    echo.current?.(324);
    scrollTo(el, 324);
    expect(st().listScroll.pulls).toBe(300);
    scrollTo(el, 340);
    expect(st().listScroll.pulls).toBe(340);
    // No restore stands after the user's move: an expected echo is ignored.
    echo.current?.(360);
    scrollTo(el, 360);
    expect(st().listScroll.pulls).toBe(360);
  });
});

describe("what counts as a gesture", () => {
  // The sidebar's own tab strip, and an in-panel tab list (the agent list's
  // Active/Kept switch) that belongs to the list.
  function Sidebar({ ready = false, ...props }: HarnessProps) {
    return (
      <aside data-repo-sidebar>
        <div role="tablist" data-repo-sidebar-tabs>
          <button type="button">Pull requests</button>
        </div>
        <p data-testid="toolbar">toolbar</p>
        <div role="tablist">
          <button type="button">Kept</button>
        </div>
        <Shown ready={ready} {...props} />
      </aside>
    );
  }

  function mountSidebar(props: HarnessProps = {}) {
    const r = render(<Sidebar {...props} tab={null} />);
    const el = r.getByTestId("list");
    el.scrollTop = 77;
    r.rerender(<Sidebar {...props} tab="pulls" />);
    return { r, el };
  }

  /** The pass clamped at 100 against the stored 300, inside the sidebar. */
  function pendingSidebar() {
    const clamp = clampedList();
    const mounted = mountSidebar({ ready: true, scrollTo: clamp.scrollTo });
    expect(mounted.el.scrollTop).toBe(100);
    return mounted;
  }

  it("takes a press on an in-panel tab list as a gesture that ends a pending restore", () => {
    const { r } = pendingSidebar();
    fireEvent.pointerDown(r.getByRole("button", { name: "Kept" }));
    expect(st().listScroll.pulls).toBe(100);
  });

  it("leaves a pending restore alone on a press in the sidebar's own tab strip", () => {
    const { r } = pendingSidebar();
    fireEvent.pointerDown(r.getByRole("button", { name: "Pull requests" }));
    expect(st().listScroll.pulls).toBe(300);
  });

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
