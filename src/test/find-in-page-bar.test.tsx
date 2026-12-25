import { Menu } from "@base-ui/react/menu";
import { PreviewCard } from "@base-ui/react/preview-card";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { revealRange, searchProse } from "@/features/find/find-dom";
import {
  getSnapshot,
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import {
  createPainter,
  FIND_HIGHLIGHT,
  FIND_HIGHLIGHT_CURRENT,
  highlightsSupported,
} from "@/features/find/highlight-registry";
import {
  type FindScope,
  useFindFromFilter,
  useFindScope,
} from "@/features/find/use-find-scope";
import { TabPanel } from "@/features/repository/TabPanel";
import {
  CommandPalette,
  type PaletteOpener,
  readPaletteOpener,
} from "@/features/shortcuts/CommandPalette";
import { isMac } from "@/lib/hotkeys/binding";
import {
  dispatchAction,
  useEffectiveBindings,
  useHotkeyAction,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

// jsdom has no Highlight API: support is a switch, painting a recording.
vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: vi.fn(() => true),
}));

// jsdom has no layout, so the reveal is recorded rather than measured.
vi.mock("@/features/find/find-dom", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/find/find-dom")>()),
  revealRange: vi.fn(),
}));

interface Paint {
  all: string[];
  current: string | null;
}
const paints: (Paint | "clear")[] = [];
function lastPaint(): Paint | "clear" | undefined {
  return paints.at(-1);
}

const BODIES = {
  three: { __html: "<p>foo one</p><p>foo two</p><p>foo three</p>" },
  two: { __html: "<p>foo one</p><p>foo two</p>" },
  case: { __html: "<p>Foo foo</p>" },
  word: { __html: "<p>foo food foo_bar foo.</p>" },
};

const userAction = vi.fn();
/** Pane-root ref detaches seen, so a re-render case proves it re-ran the ref. */
const refDetaches = { count: 0 };
/** Renders of the host component itself (the hook's own subscription). */
const hostRenders = { count: 0 };
/** Per reveal call: whether the bar's row was in the document at that moment. */
const revealSawBar: boolean[] = [];

/** Holds every animation frame until `flush`, so a test decides when the
 *  re-count frame runs. Restored by `afterEach`. */
let restoreFrames: (() => void) | null = null;
function holdFrames() {
  const real = globalThis.requestAnimationFrame;
  const frames: FrameRequestCallback[] = [];
  globalThis.requestAnimationFrame = (cb) => frames.push(cb);
  restoreFrames = () => {
    globalThis.requestAnimationFrame = real;
  };
  return {
    pending: () => frames.length,
    /** Runs the first `n` frames held, or every frame (queued ones included). */
    flush: (n = Number.POSITIVE_INFINITY) =>
      act(() => {
        for (let i = 0; i < n && frames.length > 0; i++) frames.shift()?.(0);
      }),
  };
}

/** Lets the body's mutation records reach the observer. */
const deliverMutations = () => act(() => Promise.resolve());

function makeScrollable(el: HTMLElement) {
  el.style.overflowY = "auto";
  Object.defineProperties(el, {
    clientHeight: { value: 100 },
    scrollHeight: { value: 400, configurable: true },
  });
  el.getBoundingClientRect = () => new DOMRect(0, -200, 100, 100);
}

function stubBarRow() {
  // Only the bar row should need the asserted scroll delta.
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      return this.firstElementChild?.hasAttribute("data-find-bar")
        ? new DOMRect(0, 44, 100, 32)
        : new DOMRect();
    });
  onTestFinished(() => rect.mockRestore());
}

function ListFilter() {
  const findFromFilter = useFindFromFilter();
  const ref = useRef<HTMLInputElement>(null);
  useHotkeyAction("focus-filter", () => ref.current?.focus());
  return <input ref={ref} aria-label="filter" onKeyDown={findFromFilter} />;
}

function Pane({
  scopeKey = "a",
  available = true,
  revealInScrollHost,
  filter = false,
  body = "three",
  hidden = false,
  tick = 0,
  prose = true,
  floating,
}: {
  scopeKey?: string;
  available?: boolean;
  revealInScrollHost?: boolean;
  filter?: boolean;
  body?: keyof typeof BODIES;
  hidden?: boolean;
  tick?: number;
  prose?: boolean;
  /** A real Base UI floating layer, open from the first render. */
  floating?: "preview" | "menu";
}) {
  hostRenders.count += 1;
  useHotkeysListener();
  useHotkeyAction("next-conflict", userAction);
  const find = useFindScope({
    scopeKey,
    available,
    rowPad: "px-4",
    revealInScrollHost,
  });
  const f3 = useEffectiveBindings().get("next-conflict");
  // Composed the way a host composes its refs, but re-created whenever `tick`
  // changes: the worst case, a detach and re-attach on that re-render.
  return (
    <div style={hidden ? { display: "none" } : undefined}>
      <button type="button">outside</button>
      {filter && <ListFilter />}
      <input aria-label="outside field" />
      <span>{f3 ?? "unbound"}</span>
      <span>{`tick ${tick}`}</span>
      <div
        ref={(node) => {
          if (node === null) refDetaches.count += tick >= 0 ? 1 : 0;
          find.paneRef(node);
        }}
        tabIndex={-1}
        onKeyDown={find.onPaneKeyDown}
        data-testid="pane"
      >
        <header>Head</header>
        {find.bar}
        <div ref={(node) => find.rootRef(tick >= 0 ? node : null)}>
          {prose && (
            <div
              className="markdown-body"
              dangerouslySetInnerHTML={BODIES[body]}
            />
          )}
          <textarea aria-label="reply" />
          {floating === "preview" && (
            <PreviewCard.Root defaultOpen>
              <PreviewCard.Trigger href="#card">a link</PreviewCard.Trigger>
              <PreviewCard.Portal>
                <PreviewCard.Positioner>
                  <PreviewCard.Popup>floating layer</PreviewCard.Popup>
                </PreviewCard.Positioner>
              </PreviewCard.Portal>
            </PreviewCard.Root>
          )}
          {floating === "menu" && (
            <Menu.Root defaultOpen>
              <Menu.Trigger>more</Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner>
                  <Menu.Popup>
                    <Menu.Item>floating layer</Menu.Item>
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          )}
        </div>
      </div>
    </div>
  );
}

function PaletteHost() {
  const [open, setOpen] = useState(false);
  const openerRef = useRef<PaletteOpener | null>(null);
  useHotkeyAction("command-palette", () => {
    openerRef.current = readPaletteOpener();
    setOpen(true);
  });
  return (
    <CommandPalette open={open} onOpenChange={setOpen} openerRef={openerRef} />
  );
}

function renderPane(props: Parameters<typeof Pane>[0] = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <Pane {...props} />
    </QueryClientProvider>,
  );
  return {
    ...view,
    rerenderPane: (next: Parameters<typeof Pane>[0]) =>
      view.rerender(
        <QueryClientProvider client={client}>
          <Pane {...next} />
        </QueryClientProvider>,
      ),
  };
}

function press(target: EventTarget, key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", {
    key,
    code: key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

/** Every match reveal since the last clear showed a Range, bounded by `stop`. */
function expectReveals(stop: Element) {
  const { calls } = vi.mocked(revealRange).mock;
  expect(calls.length).toBeGreaterThan(0);
  for (const [range, bound] of calls) {
    expect(range).toBeInstanceOf(Range);
    expect(bound).toBe(stop);
  }
}

const field = () => screen.getByRole("textbox", { name: "Find" });
const status = () => screen.getByRole("status");

/** Wait one frame so any re-count queued by opening or typing runs before
 *  the test holds frames or starts tracking paints. */
async function openWith(query: string) {
  act(() => {
    dispatchAction("find-in-page");
  });
  const user = userEvent.setup();
  await user.type(field(), query);
  await act(() => new Promise((r) => requestAnimationFrame(() => r(null))));
  return user;
}

beforeEach(() => {
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(highlightsSupported).mockReturnValue(true);
  revealSawBar.length = 0;
  vi.mocked(revealRange).mockImplementation(() => {
    revealSawBar.push(!!document.querySelector("[data-find-bar]"));
  });
  paints.length = 0;
  setPainterForTests(() => ({
    paint: (all, current) =>
      paints.push({
        all: all.map((r) => r.toString()),
        current: current?.toString() ?? null,
      }),
    clear: () => paints.push("clear"),
  }));
});

afterEach(() => {
  restoreFrames?.();
  restoreFrames = null;
  resetFindStoreForTests();
  setPainterForTests(null);
  userAction.mockReset();
  vi.mocked(revealRange).mockClear();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("find bar", () => {
  it("refuses every open route under an inert frame until it clears", async () => {
    const { rerenderPane } = renderPane();
    const pane = screen.getByTestId("pane");
    const user = userEvent.setup();
    const chord = (target: HTMLElement) => {
      act(() => {
        if (target === document.body)
          (document.activeElement as HTMLElement | null)?.blur();
        else target.focus();
      });
      return user.keyboard(isMac ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}");
    };
    const check = async (open: () => void | Promise<void>) => {
      pane.setAttribute("inert", "");
      await open();
      expect(getSnapshot().openOn).toBeNull();
      pane.removeAttribute("inert");
      await open();
      expect(field()).toHaveFocus();
      press(field(), "Escape");
    };
    await check(() => {
      press(document.body, "F3");
    });
    await check(() => chord(document.body));
    await check(() => {
      act(() => {
        dispatchAction("find-in-page");
      });
    });
    rerenderPane({ filter: true });
    await check(() => chord(screen.getByLabelText("reply")));
    const filter = screen.getByLabelText("filter");
    await check(() => chord(filter));

    await openWith("foo");
    const count = status();
    expect(count).toHaveTextContent("1 of 3");
    vi.mocked(revealRange).mockClear();
    pane.setAttribute("inert", "");
    expect(press(document.body, "F3").defaultPrevented).toBe(false);
    expect(count).toHaveTextContent("1 of 3");
    expect(revealRange).not.toHaveBeenCalled();

    // Read the press before the window's registered list filter consumes it.
    const prevented: boolean[] = [];
    const observe = (event: KeyboardEvent) => {
      if (event.key === "f") prevented.push(event.defaultPrevented);
    };
    document.addEventListener("keydown", observe);
    onTestFinished(() => document.removeEventListener("keydown", observe));
    await chord(filter);
    expect(prevented).toEqual([false]);
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(filter).toHaveFocus();

    pane.removeAttribute("inert");
    press(document.body, "F3");
    expect(count).toHaveTextContent("2 of 3");
    expect(revealRange).toHaveBeenCalledTimes(1);
    await chord(filter);
    expect(prevented).toEqual([false, true]);
    expect(field()).toHaveFocus();
    press(field(), "Escape");
  });

  it("refuses find when only the search root is inside an inert wrapper", () => {
    renderPane();
    const root = screen.getByLabelText("reply").parentElement as HTMLElement;
    const wrapper = document.createElement("div");
    wrapper.setAttribute("inert", "");
    root.before(wrapper);
    wrapper.append(root);
    expect(press(document.body, "F3").defaultPrevented).toBe(false);
    expect(getSnapshot().openOn).toBeNull();
    wrapper.replaceWith(root);
    press(document.body, "F3");
    expect(field()).toHaveFocus();
    press(field(), "Escape");
  });

  it("ignores an inert pane after its search root detaches", async () => {
    const { rerenderPane } = renderPane();
    await openWith("foo");
    rerenderPane({ tick: -1 });
    await waitFor(() => expect(status()).toHaveTextContent("No matches"));
    const pane = screen.getByTestId("pane");
    const outside = screen.getByRole("button", { name: "outside" });
    await userEvent.setup().click(outside);
    pane.setAttribute("inert", "");
    expect(press(document.body, "F3").defaultPrevented).toBe(false);
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(outside).toHaveFocus();
    pane.removeAttribute("inert");
    expect(press(document.body, "F3").defaultPrevented).toBe(true);
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(field()).toHaveFocus();
    press(field(), "Escape");
  });

  it("the action opens the bar with focus in the field", () => {
    renderPane();
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(screen.getByRole("search", { name: "Find in page" })).toBeVisible();
    expect(document.activeElement).toBe(field());
    expect(status()).toHaveTextContent("");
  });

  it("paints every match, counts, and wraps with Enter / Shift+Enter", async () => {
    renderPane();
    const user = await openWith("foo");
    const paint = lastPaint() as Paint;
    expect(paint.all).toEqual(["foo", "foo", "foo"]);
    expect(paint.current).toBe("foo");
    expect(status()).toHaveTextContent("1 of 3");
    await user.keyboard("{Enter}");
    expect(status()).toHaveTextContent("2 of 3");
    await user.keyboard("{Shift>}{Enter}{/Shift}{Shift>}{Enter}{/Shift}");
    expect(status()).toHaveTextContent("3 of 3");
    await user.keyboard("{Enter}");
    expect(status()).toHaveTextContent("1 of 3");
  });

  it("a step repaints only the current match; a re-count or a reopen repaints every match", async () => {
    class FakeHighlight extends Set<Range> {
      priority = 0;
      constructor(...ranges: Range[]) {
        super(ranges);
      }
    }
    const registry = { set: vi.fn(), delete: vi.fn() };
    vi.stubGlobal("CSS", { highlights: registry });
    vi.stubGlobal("Highlight", FakeHighlight);
    try {
      setPainterForTests(null);
      let mark = 0;
      const setsSinceMark = () => {
        const names = registry.set.mock.calls.slice(mark).map((c) => c[0]);
        mark = registry.set.mock.calls.length;
        return new Set(names);
      };
      renderPane();
      const user = await openWith("foo");
      setsSinceMark();
      await user.keyboard("{Enter}");
      expect(status()).toHaveTextContent("2 of 3");
      expect(setsSinceMark()).toEqual(new Set([FIND_HIGHLIGHT_CURRENT]));
      // The current highlight holds the second match's own range, not just a
      // count that moved.
      const lastSet = (name: string): Range[] => [
        ...(registry.set.mock.calls.filter((c) => c[0] === name).at(-1)?.[1] ??
          []),
      ];
      const every = lastSet(FIND_HIGHLIGHT);
      expect(every).toHaveLength(3);
      const current = lastSet(FIND_HIGHLIGHT_CURRENT);
      expect(current).toHaveLength(1);
      expect(current[0]).toBe(every[1]);
      await user.keyboard("{Backspace}");
      expect(setsSinceMark()).toEqual(
        new Set([FIND_HIGHLIGHT, FIND_HIGHLIGHT_CURRENT]),
      );
      await user.keyboard("{Escape}");
      act(() => {
        dispatchAction("find-in-page");
      });
      expect(setsSinceMark()).toEqual(
        new Set([FIND_HIGHLIGHT, FIND_HIGHLIGHT_CURRENT]),
      );
      // The same array painted again after a clear repaints every match.
      const painter = createPainter();
      const ranges = [document.createRange()];
      painter?.paint(ranges, ranges[0]);
      painter?.clear();
      setsSinceMark();
      painter?.paint(ranges, ranges[0]);
      expect(setsSinceMark()).toEqual(
        new Set([FIND_HIGHLIGHT, FIND_HIGHLIGHT_CURRENT]),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("no matches and an empty query each disable previous / next with a reason", async () => {
    renderPane();
    const user = await openWith("zzz");
    expect(status()).toHaveTextContent("No matches");
    expect(screen.getByRole("button", { name: "Next match" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.clear(field());
    expect(status()).toHaveTextContent("");
    expect(
      screen.getByRole("button", { name: "Previous match" }),
    ).toHaveAccessibleDescription("Type to search");
  });

  it("Escape closes, clears the highlights and returns focus to the opener", async () => {
    renderPane();
    const outside = screen.getByRole("button", { name: "outside" });
    outside.focus();
    const user = await openWith("foo");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("search")).toBeNull();
    expect(lastPaint()).toBe("clear");
    expect(document.activeElement).toBe(outside);
  });

  it("Escape on a toggle closes the bar", async () => {
    renderPane();
    const user = await openWith("foo");
    screen.getByRole("button", { name: "Match case" }).focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("search")).toBeNull();
  });

  it("Tab visits field, Match case, Match whole word, previous, next, close", async () => {
    renderPane();
    const user = await openWith("foo");
    const order = [];
    for (let i = 0; i < 5; i++) {
      await user.tab();
      order.push(document.activeElement?.getAttribute("aria-label"));
    }
    expect(order).toEqual([
      "Match case",
      "Match whole word",
      "Previous match",
      "Next match",
      "Close find",
    ]);
  });

  it.each([
    ["Match case", "case", 2, 1],
    ["Match whole word", "word", 4, 2],
  ] as const)(
    "%s re-runs the search and keeps focus on itself",
    async (name, body, off, on) => {
      renderPane({ body });
      const user = await openWith("foo");
      expect(status()).toHaveTextContent(`1 of ${off}`);
      const toggle = screen.getByRole("button", { name });
      expect(toggle).toHaveAttribute("aria-pressed", "false");
      await user.click(toggle);
      expect(toggle).toHaveAttribute("aria-pressed", "true");
      expect(status()).toHaveTextContent(`1 of ${on}`);
      expect((lastPaint() as Paint).all).toHaveLength(on);
      expect(document.activeElement).toBe(toggle);
      await user.click(toggle);
      expect(status()).toHaveTextContent(`1 of ${off}`);
    },
  );

  it("the toggles survive a close, a reopen and a scopeKey change", async () => {
    const { rerenderPane } = renderPane({ body: "case" });
    const user = await openWith("foo");
    await user.click(screen.getByRole("button", { name: "Match case" }));
    await user.keyboard("{Escape}");
    rerenderPane({ body: "case", scopeKey: "b" });
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(screen.getByRole("button", { name: "Match case" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(field()).toHaveValue("foo");
    expect(status()).toHaveTextContent("1 of 1");
  });

  it("a scopeKey change while the bar holds focus lands on the pane root", async () => {
    const { rerenderPane } = renderPane();
    await openWith("foo");
    rerenderPane({ scopeKey: "b" });
    expect(screen.queryByRole("search")).toBeNull();
    expect(lastPaint()).toBe("clear");
    expect(document.activeElement).toBe(screen.getByTestId("pane"));
  });

  it("a forced close never moves focus the user put on a rendered element", async () => {
    const { rerenderPane } = renderPane();
    await openWith("foo");
    const outside = screen.getByRole("button", { name: "outside" });
    outside.focus();
    rerenderPane({ scopeKey: "b" });
    expect(screen.queryByRole("search")).toBeNull();
    expect(document.activeElement).toBe(outside);
  });

  it("keeps reveals inside the pane by default", async () => {
    const { container } = renderPane();
    makeScrollable(container);
    await openWith("foo");
    expect(container.scrollTop).toBe(0);
    expect(revealRange).toHaveBeenLastCalledWith(
      expect.any(Range),
      screen.getByTestId("pane"),
    );
    press(field(), "Escape");
  });

  it("reveals the bar before the match through every scrolling host, up to the outermost", () => {
    const { container } = renderPane({ revealInScrollHost: true });
    const host = screen.getByTestId("pane").parentElement as HTMLElement;
    makeScrollable(container);
    makeScrollable(host);
    stubBarRow();
    press(document.body, "F3");
    expect(host.scrollTop).toBe(200);
    expect(container.scrollTop).toBe(200);
    fireEvent.change(field(), { target: { value: "foo" } });
    press(field(), "Escape");

    host.scrollTop = 0;
    container.scrollTop = 0;
    vi.mocked(revealRange).mockClear();
    vi.mocked(revealRange).mockImplementationOnce(() => {
      expect(host.scrollTop).toBe(200);
      expect(container.scrollTop).toBe(200);
    });
    press(document.body, "F3");
    expectReveals(container);
    Object.defineProperty(container, "scrollHeight", {
      value: container.clientHeight,
    });
    vi.mocked(revealRange).mockClear();
    press(field(), "F3");
    expectReveals(container);
    container.style.overflowY = "hidden";
    vi.mocked(revealRange).mockClear();
    press(field(), "F3");
    expectReveals(host);
    press(field(), "Escape");
  });

  it("reveals a match below both folds through both scrolling hosts", async () => {
    const actual = await vi.importActual<
      typeof import("@/features/find/find-dom")
    >("@/features/find/find-dom");
    vi.mocked(revealRange).mockImplementation(actual.revealRange);
    onTestFinished(() => {
      vi.mocked(revealRange).mockReset();
    });
    const { container } = renderPane({ revealInScrollHost: true });
    const host = screen.getByTestId("pane").parentElement as HTMLElement;
    for (const el of [container, host]) {
      el.style.overflowY = "auto";
      let scrolled = 0;
      Object.defineProperties(el, {
        clientHeight: { value: 100 },
        scrollHeight: { value: 1000 },
        scrollTop: {
          get: () => scrolled,
          set: (v: number) => {
            scrolled = Math.max(0, Math.min(900, v));
          },
        },
      });
    }
    // Both client boxes are 100px; the host sits 300px down the container's
    // content, the bar's row at the top of the host's, every match 500px down.
    const hostTop = () => 300 - container.scrollTop;
    const inHost = (offset: number) => hostTop() + offset - host.scrollTop;
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this === container) return new DOMRect(0, 0, 100, 100);
        if (this === host) return new DOMRect(0, hostTop(), 100, 100);
        return this.firstElementChild?.hasAttribute("data-find-bar")
          ? new DOMRect(0, inHost(0), 100, 32)
          : new DOMRect();
      });
    onTestFinished(() => rect.mockRestore());
    const matchRect = () => new DOMRect(0, inHost(500), 30, 20);
    // jsdom has no layout for ranges.
    Range.prototype.getBoundingClientRect = matchRect;
    onTestFinished(() => {
      Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
    });
    await openWith("foo");
    expect(host.scrollTop).toBeGreaterThan(0);
    expect(container.scrollTop).toBeGreaterThan(0);
    const match = matchRect();
    expect(match.top).toBeGreaterThanOrEqual(hostTop());
    expect(match.bottom).toBeLessThanOrEqual(hostTop() + 100);
    expect(match.top).toBeGreaterThanOrEqual(0);
    expect(match.bottom).toBeLessThanOrEqual(100);
    press(field(), "Escape");
  });

  /** Real reveals over one stubbed scrolling column, `height` px tall: the
   *  bar's row 300-332 px down its content, every match 460-480. */
  async function stubColumn(height: number) {
    const actual = await vi.importActual<
      typeof import("@/features/find/find-dom")
    >("@/features/find/find-dom");
    vi.mocked(revealRange).mockImplementation(actual.revealRange);
    const { container } = renderPane({ revealInScrollHost: true });
    container.style.overflowY = "auto";
    let scrolled = 0;
    Object.defineProperties(container, {
      clientHeight: { value: height },
      scrollHeight: { value: 1000 },
      scrollTop: {
        get: () => scrolled,
        set: (v: number) => {
          scrolled = Math.max(0, Math.min(1000 - height, v));
        },
      },
    });
    const rowRect = () => new DOMRect(0, 300 - scrolled, 100, 32);
    const matchRect = () => new DOMRect(0, 460 - scrolled, 30, 20);
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this === container) return new DOMRect(0, 0, 100, height);
        return this.firstElementChild?.hasAttribute("data-find-bar")
          ? rowRect()
          : new DOMRect();
      });
    // jsdom has no layout for ranges.
    Range.prototype.getBoundingClientRect = matchRect;
    onTestFinished(() => {
      rect.mockRestore();
      Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
      vi.mocked(revealRange).mockReset();
    });
    const whole = (box: DOMRect) => box.top >= 0 && box.bottom <= height;
    return {
      container,
      shown: () => ({ row: whole(rowRect()), match: whole(matchRect()) }),
    };
  }

  // 190 px holds the row's top to the match's bottom (180) but not the margin
  // too. Control: drop the try that shows both; red: both cases' row.
  it("typing keeps the row beside a match when both fit without the margin", async () => {
    const { shown } = await stubColumn(190);
    await openWith("foo");
    expect(field()).toHaveFocus();
    expect(shown()).toEqual({ row: true, match: true });
    press(field(), "Escape");
  });

  it("opening shows the row beside a match when both fit without the margin", async () => {
    const { container, shown } = await stubColumn(190);
    await openWith("foo");
    press(field(), "Escape");
    container.scrollTop = 0;
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(status()).toHaveTextContent("1 of 3");
    expect(shown()).toEqual({ row: true, match: true });
    press(field(), "Escape");
  });

  it("a column too short for the row and the match shows the match", async () => {
    const { container, shown } = await stubColumn(100);
    await openWith("foo");
    expect(shown()).toEqual({ row: false, match: true });
    press(field(), "Escape");
    container.scrollTop = 0;
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(shown()).toEqual({ row: false, match: true });
    press(field(), "Escape");
  });

  describe("a row the match scrolled off, once no match is left", () => {
    /** Three substring matches, none of them a whole word, in a column too
     *  short for the row and the match: the match shows, the row doesn't. */
    async function rowOffScreen() {
      const column = await stubColumn(100);
      await openWith("fo");
      expect(status()).toHaveTextContent("1 of 3");
      expect(field()).toHaveFocus();
      expect(column.shown()).toEqual({ row: false, match: true });
      return column;
    }

    /** Re-renders the pane's prose with no match in it and lets the re-count
     *  frame run. */
    async function recountToNone(container: HTMLElement) {
      const body = container.querySelector(".markdown-body") as HTMLElement;
      body.innerHTML = "<p>nothing here</p>";
      await deliverMutations();
      await waitFor(() => expect(status()).toHaveTextContent("No matches"));
    }

    const outside = () => screen.getByRole("button", { name: "outside" });
    const wholeWord = () =>
      screen.getByRole("button", { name: "Match whole word" });

    // Control: return on no match before the row's reveal; red: every case's
    // row. Drop `from` from the in-use test; red: the mouse case's row.
    it.each<[string, () => void, string]>([
      [
        "turning Whole word on from its focused toggle",
        () => {
          wholeWord().focus({ preventScroll: true });
          fireEvent.click(wholeWord());
        },
        "No matches",
      ],
      [
        "a mouse press of Whole word that leaves focus elsewhere",
        () => {
          outside().focus({ preventScroll: true });
          fireEvent.click(wholeWord());
        },
        "No matches",
      ],
      [
        "typing a query that matches nothing",
        () => fireEvent.change(field(), { target: { value: "fox" } }),
        "No matches",
      ],
      [
        "clearing the query",
        () => fireEvent.change(field(), { target: { value: "" } }),
        "",
      ],
    ])("%s shows the row", async (_name, go, said) => {
      const { shown } = await rowOffScreen();
      go();
      expect(status().textContent).toBe(said);
      expect(shown().row).toBe(true);
      press(field(), "Escape");
    });

    // Control: reveal from the re-count; red: the kept offset. Return from the
    // step on no match; red: the row after the key.
    it.each(["Enter", "F3"])(
      "a re-count to no match scrolls nothing; %s in the field then shows the row",
      async (key) => {
        const { container, shown } = await rowOffScreen();
        const at = container.scrollTop;
        await recountToNone(container);
        expect(field()).toHaveFocus();
        expect(container.scrollTop).toBe(at);
        expect(shown().row).toBe(false);
        press(field(), key);
        expect(shown().row).toBe(true);
        press(field(), "Escape");
      },
    );

    // Control: show the row on no match whether or not it is in use; red: the
    // kept offset.
    it("F3 on no match with focus outside the bar scrolls nothing", async () => {
      const { container, shown } = await rowOffScreen();
      const at = container.scrollTop;
      await recountToNone(container);
      outside().focus({ preventScroll: true });
      press(outside(), "F3");
      expect(status()).toHaveTextContent("No matches");
      expect(container.scrollTop).toBe(at);
      expect(shown().row).toBe(false);
      press(field(), "Escape");
    });
  });

  // Control: drop the focus condition of the try; red: the 314.
  it("stepping with focus outside the bar keeps the match's margin", async () => {
    const { container, shown } = await stubColumn(190);
    const user = await openWith("foo");
    await user.click(screen.getByRole("button", { name: "outside" }));
    container.scrollTop = 0;
    press(screen.getByRole("button", { name: "outside" }), "F3");
    expect(status()).toHaveTextContent("2 of 3");
    // The match's bottom, 24 px of margin, less the column's height.
    expect(container.scrollTop).toBe(480 + 24 - 190);
    expect(shown()).toEqual({ row: false, match: true });
    press(field(), "Escape");
  });

  describe("over an inner scroller below the row, as the views have it", () => {
    const THREAD = 256;
    const MATCH = 20;

    /** Real reveals over stubbed geometry (jsdom has no layout): a column
     *  `height` px tall scrolls a 110 px header, the bar's 37 px row, a 45 px
     *  strip and a 256 px thread, which itself scrolls `content` px holding
     *  the paragraphs' matches at `tops`. Offsets read [column, thread]. */
    async function stubThread(height: number, tops: number[], content = 2000) {
      const actual = await vi.importActual<
        typeof import("@/features/find/find-dom")
      >("@/features/find/find-dom");
      vi.mocked(revealRange).mockImplementation(actual.revealRange);
      const { container } = renderPane({ revealInScrollHost: true });
      const thread = container.querySelector(".markdown-body")
        ?.parentElement as HTMLElement;
      for (const [el, client, full] of [
        [container, height, 110 + 37 + 45 + THREAD],
        [thread, THREAD, content],
      ] as const) {
        let scrolled = 0;
        el.style.overflowY = "auto";
        Object.defineProperties(el, {
          clientHeight: { value: client },
          scrollHeight: { value: full },
          scrollTop: {
            get: () => scrolled,
            set: (v: number) => {
              scrolled = Math.max(0, Math.min(full - client, v));
            },
          },
        });
      }
      const rowRect = () => new DOMRect(0, 110 - container.scrollTop, 100, 37);
      const threadTop = () => 192 - container.scrollTop;
      const rect = vi
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          if (this === container) return new DOMRect(0, 0, 100, height);
          if (this === thread) return new DOMRect(0, threadTop(), 100, THREAD);
          return this.firstElementChild?.hasAttribute("data-find-bar")
            ? rowRect()
            : new DOMRect();
        });
      const matchRect = (range: Range) => {
        const p = range.startContainer.parentElement as Element;
        const at = Array.from(p.parentElement?.children ?? []).indexOf(p);
        return new DOMRect(
          0,
          threadTop() + tops[at] - thread.scrollTop,
          30,
          MATCH,
        );
      };
      Range.prototype.getBoundingClientRect = function (this: Range) {
        return matchRect(this);
      };
      onTestFinished(() => {
        rect.mockRestore();
        Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
        vi.mocked(revealRange).mockReset();
      });
      const offsets = () => [container.scrollTop, thread.scrollTop];
      const scrollTo = ([column, inner]: number[]) => {
        container.scrollTop = column;
        thread.scrollTop = inner;
      };
      const matches = () =>
        searchProse(thread, getSnapshot().query, {
          matchCase: false,
          wholeWord: false,
        });
      return {
        offsets,
        scrollTo,
        /** Whether the row and the current match show whole. */
        shown() {
          const m = matchRect(matches()[getSnapshot().current]);
          const row = rowRect();
          const top = Math.max(0, threadTop());
          const bottom = Math.min(height, threadTop() + THREAD);
          return {
            row: row.top >= 0 && row.bottom <= height,
            match: m.top >= top && m.bottom <= bottom,
          };
        },
        /** The offsets the first pass alone (the match with its margin, no
         *  row) leaves after revealing each match of `order` from `from`. */
        firstPass(from: number[], order: number[]) {
          const back = offsets();
          scrollTo(from);
          const after = order.map((i) => {
            actual.revealRange(matches()[i], container);
            return offsets();
          });
          scrollTo(back);
          return after;
        },
      };
    }

    const FAR = [1000, 1400, 600];
    const next = () => screen.getByRole("button", { name: "Next match" });

    // Control: remove the try, or fit the match to each scroller's own box;
    // red: every case's row. Drop the bar's origin; red: the two mouse cases.
    it.each<[string, () => void]>([
      ["Enter in the field", () => press(field(), "Enter")],
      ["F3 in the field", () => press(field(), "F3")],
      [
        "a mouse press of Next that leaves focus elsewhere",
        () => {
          screen.getByRole("button", { name: "outside" }).focus();
          fireEvent.click(next());
        },
      ],
      [
        "a mouse press of Match case that leaves focus elsewhere",
        () => {
          screen.getByRole("button", { name: "outside" }).focus();
          fireEvent.click(screen.getByRole("button", { name: "Match case" }));
        },
      ],
    ])("%s to a far match shows the row and the match", async (_name, go) => {
      const { scrollTo, shown } = await stubThread(298, FAR);
      await openWith("foo");
      scrollTo([0, 0]);
      go();
      expect(shown()).toEqual({ row: true, match: true });
      press(field(), "Escape");
    });

    it("typing and opening to a far match show the row and the match", async () => {
      const { scrollTo, shown } = await stubThread(298, FAR);
      await openWith("foo");
      expect(shown()).toEqual({ row: true, match: true });
      press(field(), "Escape");
      scrollTo([0, 0]);
      act(() => {
        dispatchAction("find-in-page");
      });
      expect(status()).toHaveTextContent("1 of 3");
      expect(shown()).toEqual({ row: true, match: true });
      press(field(), "Escape");
    });

    it("F3 with focus outside the bar moves exactly as the first pass alone", async () => {
      const { offsets, scrollTo, firstPass } = await stubThread(298, FAR);
      await openWith("foo");
      const outside = screen.getByRole("button", { name: "outside" });
      outside.focus();
      scrollTo([0, 0]);
      const expected = firstPass([0, 0], [1, 2, 0]);
      const seen = [0, 1, 2].map(() => {
        press(outside, "F3");
        return offsets();
      });
      expect(seen).toEqual(expected);
      press(field(), "Escape");
    });

    // The thread is at its end, so it can't bring these matches to the row.
    // Control: keep the try without the restore; red: every offset.
    it("stepping through matches on screen that can't show beside the row moves nothing", async () => {
      const start = [198, 544];
      const { offsets, scrollTo, shown, firstPass } = await stubThread(
        250,
        [720, 744, 774],
        800,
      );
      await openWith("foo");
      scrollTo(start);
      const expected = firstPass(start, [1, 2, 0]);
      expect(expected).toEqual([start, start, start]);
      const seen = [0, 1, 2].map(() => {
        press(field(), "Enter");
        expect(shown()).toEqual({ row: false, match: true });
        return offsets();
      });
      expect(seen).toEqual(expected);
      press(field(), "Escape");
    });

    it("in the same column, matches the thread can bring to the row show with it", async () => {
      const { scrollTo, shown } = await stubThread(250, FAR);
      await openWith("foo");
      scrollTo([198, 1200]);
      for (let i = 0; i < 3; i++) {
        press(field(), "Enter");
        expect(shown()).toEqual({ row: true, match: true });
      }
      press(field(), "Escape");
    });

    // Control: keep the try without the restore; red: the offsets.
    it("a match at the thread's end moves exactly as the first pass alone", async () => {
      const { offsets, scrollTo, shown, firstPass } = await stubThread(
        298,
        [1000, 1972, 600],
      );
      await openWith("foo");
      scrollTo([0, 0]);
      const [expected] = firstPass([0, 0], [1]);
      press(field(), "Enter");
      expect(offsets()).toEqual(expected);
      expect(shown()).toEqual({ row: false, match: true });
      press(field(), "Escape");
    });

    it.each([
      { where: "beside the row", top: 1000, row: true },
      { where: "at the thread's end", top: 1972, row: false },
    ])("repeating a match $where moves nothing", async ({ top, row }) => {
      const { offsets, shown } = await stubThread(298, [0, top, 0]);
      await openWith("two");
      expect(status()).toHaveTextContent("1 of 1");
      expect(shown()).toEqual({ row, match: true });
      const settled = offsets();
      for (let i = 0; i < 3; i++) {
        press(field(), "Enter");
        expect(offsets()).toEqual(settled);
      }
      press(field(), "Escape");
    });
  });

  it("reveals the row before refocusing an open field", async () => {
    const { container } = renderPane({ revealInScrollHost: true });
    makeScrollable(container);
    stubBarRow();
    const user = userEvent.setup();
    const chord = isMac
      ? "{Meta>}{Alt>}f{/Alt}{/Meta}"
      : "{Control>}{Alt>}f{/Alt}{/Control}";
    const scrollAtFocus: number[] = [];
    container.addEventListener("focusin", (event) => {
      if (event.target instanceof HTMLInputElement)
        scrollAtFocus.push(container.scrollTop);
    });
    await user.keyboard(chord);
    expect(field()).toHaveFocus();
    expect(scrollAtFocus).toEqual([200]);
    await user.keyboard("foo");
    expect(status()).toHaveTextContent("1 of 3");
    expect(revealRange).toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "outside" }));
    vi.mocked(revealRange).mockClear();
    container.scrollTop = 0;
    await user.keyboard(chord);
    expect(field()).toHaveFocus();
    expect(scrollAtFocus).toEqual([200, 200]);
    expect(revealRange).not.toHaveBeenCalled();
    press(field(), "Escape");
  });

  it("stops at the pane when no ancestor scrolls vertically", async () => {
    const { container } = renderPane({ revealInScrollHost: true });
    makeScrollable(container);
    container.style.overflowY = "hidden";
    await openWith("foo");
    expectReveals(screen.getByTestId("pane"));
    press(field(), "Escape");
  });

  it("a plain open on a remembered query reveals the current match", async () => {
    renderPane();
    const user = await openWith("foo");
    await user.keyboard("{Escape}");
    vi.mocked(revealRange).mockClear();
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(status()).toHaveTextContent("1 of 3");
    expect(revealRange).toHaveBeenCalledTimes(1);
    const [range, pane] = vi.mocked(revealRange).mock.calls[0];
    expect(range.toString()).toBe("foo");
    expect(pane).toBe(screen.getByTestId("pane"));
  });

  it("an open reveals its match only once the bar's row is in the document", async () => {
    renderPane();
    const user = await openWith("foo");
    await user.keyboard("{Escape}");
    revealSawBar.length = 0;
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(status()).toHaveTextContent("1 of 3");
    await user.keyboard("{Escape}");
    press(screen.getByRole("button", { name: "outside" }), "F3", {
      shiftKey: true,
    });
    expect(status()).toHaveTextContent("3 of 3");
    expect(revealSawBar).toEqual([true, true]);
    const ranges = vi.mocked(revealRange).mock.calls.map(([r]) => r);
    expect(ranges.at(-1)?.startContainer.parentElement?.textContent).toBe(
      "foo three",
    );
  });

  it("typing and stepping in the bar never re-render the host", async () => {
    renderPane();
    const user = await openWith("foo");
    await act(() => new Promise((r) => setTimeout(r, 20)));
    const before = hostRenders.count;
    await user.keyboard("{Enter}");
    expect(status()).toHaveTextContent("2 of 3");
    press(field(), "F3");
    expect(status()).toHaveTextContent("3 of 3");
    await user.type(field(), "{Backspace}");
    expect(status()).toHaveTextContent("1 of 3");
    await user.click(screen.getByRole("button", { name: "Match case" }));
    expect(hostRenders.count).toBe(before);
  });

  it("a parent re-render keeps the open bar, its query, the current match and focus", async () => {
    const { rerenderPane } = renderPane();
    const user = await openWith("foo");
    await user.keyboard("{Enter}");
    expect(status()).toHaveTextContent("2 of 3");
    const focused = document.activeElement;
    refDetaches.count = 0;
    rerenderPane({ tick: 1 });
    rerenderPane({ tick: 2 });
    await act(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    expect(refDetaches.count).toBeGreaterThan(0);
    expect(screen.getByRole("search")).toBeVisible();
    expect(field()).toHaveValue("foo");
    expect(status()).toHaveTextContent("2 of 3");
    expect((lastPaint() as Paint).all).toHaveLength(3);
    expect(document.activeElement).toBe(focused);
  });

  it("the pane going unavailable closes the bar", async () => {
    const { rerenderPane } = renderPane();
    await openWith("foo");
    rerenderPane({ available: false });
    expect(screen.queryByRole("search")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("pane"));
  });

  it("a forced close on a hidden or unmounted pane focuses nothing", async () => {
    const { rerenderPane, unmount } = renderPane();
    await openWith("foo");
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    rerenderPane({ scopeKey: "b", hidden: true });
    expect(focus).not.toHaveBeenCalled();
    act(() => {
      dispatchAction("find-in-page");
    });
    focus.mockClear();
    unmount();
    expect(focus).not.toHaveBeenCalled();
    focus.mockRestore();
  });

  it("a body replaced under the open bar re-counts without scrolling", async () => {
    const { rerenderPane } = renderPane();
    const user = await openWith("foo");
    await user.keyboard("{Enter}{Enter}");
    expect(status()).toHaveTextContent("3 of 3");
    vi.mocked(revealRange).mockClear();
    rerenderPane({ body: "two" });
    await waitFor(() => expect(status()).toHaveTextContent("2 of 2"));
    expect(revealRange).not.toHaveBeenCalled();
  });

  it("a frame scheduled by a closed session paints nothing, even after a reopen", async () => {
    const { rerenderPane } = renderPane();
    const user = await openWith("foo");
    const frames = holdFrames();
    rerenderPane({ body: "two" });
    await deliverMutations();
    const stale = frames.pending();
    expect(stale).toBeGreaterThan(0);
    await user.keyboard("{Escape}");
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(status()).toHaveTextContent("1 of 2");
    const after = paints.length;
    // Only the frames the first session queued: the reopen queues its own.
    await frames.flush(stale);
    expect(paints.length).toBe(after);
  });

  it("a close and reopen inside one frame still re-counts the new session's changes", async () => {
    const { rerenderPane } = renderPane();
    const user = await openWith("foo");
    const frames = holdFrames();
    rerenderPane({ body: "two" });
    await deliverMutations();
    await user.keyboard("{Escape}");
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(status()).toHaveTextContent("1 of 2");
    rerenderPane({ body: "three" });
    await deliverMutations();
    await frames.flush();
    expect(status()).toHaveTextContent("1 of 3");
  });

  it("a palette pick ends with the field focused once the palette is gone", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <Pane />
        <PaletteHost />
      </QueryClientProvider>,
    );
    const opener = screen.getByRole("button", { name: "outside" });
    act(() => opener.focus());
    act(() => {
      dispatchAction("command-palette");
    });
    const dialog = await screen.findByRole("dialog");
    const input = within(dialog).getByRole("textbox");
    fireEvent.change(input, { target: { value: "find in page" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(field()));
    // During the opening hold, the field must reclaim focus if the opener
    // steals it.
    act(() => opener.focus());
    await waitFor(() => expect(document.activeElement).toBe(field()));
  });

  it("the field takes focus back on every steal until the user's own press", async () => {
    renderPane();
    act(() => {
      dispatchAction("find-in-page");
    });
    const outside = screen.getByRole("button", { name: "outside" });
    for (let i = 0; i < 2; i++) {
      act(() => outside.focus());
      await waitFor(() => expect(document.activeElement).toBe(field()));
    }
    // Control: after a pointer press of the user's, a move away stays.
    fireEvent.pointerDown(outside);
    act(() => outside.focus());
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(document.activeElement).toBe(outside);
  });

  it("an unsupported webview shows the notice once and opens nothing", () => {
    vi.mocked(highlightsSupported).mockReturnValue(false);
    const info = vi.spyOn(toast, "info").mockImplementation(() => 0);
    renderPane();
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0][0]).toBe(
      "Find in page needs a newer system web view",
    );
    expect(screen.queryByRole("search")).toBeNull();
    info.mockRestore();
  });
});

describe("F3 and Shift+F3", () => {
  it("step from a control outside the pane and from the bar's field", async () => {
    renderPane();
    await openWith("foo");
    const outside = screen.getByRole("button", { name: "outside" });
    expect(press(outside, "F3").defaultPrevented).toBe(true);
    expect(status()).toHaveTextContent("2 of 3");
    press(field(), "F3", { shiftKey: true });
    expect(status()).toHaveTextContent("1 of 3");
    press(field(), "F3", { repeat: true });
    expect(status()).toHaveTextContent("2 of 3");
  });

  it("do nothing in a text field other than the bar's own", async () => {
    renderPane();
    await openWith("foo");
    for (const label of ["reply", "outside field"]) {
      const el = screen.getByLabelText(label);
      expect(press(el, "F3").defaultPrevented).toBe(false);
      expect(press(el, "F3", { shiftKey: true }).defaultPrevented).toBe(false);
    }
    expect(status()).toHaveTextContent("1 of 3");
  });

  it("step from a radio or a checkbox, which take no typed text", async () => {
    renderPane();
    await openWith("foo");
    const pane = screen.getByTestId("pane");
    for (const type of ["radio", "checkbox"]) {
      const input = document.createElement("input");
      input.type = type;
      pane.append(input);
      expect(press(input, "F3").defaultPrevented).toBe(true);
      input.remove();
    }
    expect(status()).toHaveTextContent("3 of 3");
  });

  it("step from a select, which takes no typed text", async () => {
    renderPane();
    await openWith("foo");
    const select = document.createElement("select");
    select.append(new Option("one"));
    screen.getByTestId("pane").append(select);
    expect(press(select, "F3").defaultPrevented).toBe(true);
    expect(status()).toHaveTextContent("2 of 3");
    select.remove();
  });

  it("with the bar closed open it on the last query at the first or last match", async () => {
    renderPane();
    const user = await openWith("foo");
    await user.keyboard("{Escape}");
    const outside = screen.getByRole("button", { name: "outside" });
    expect(press(outside, "F3").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(field());
    expect(field()).toHaveValue("foo");
    expect(status()).toHaveTextContent("1 of 3");
    await user.keyboard("{Escape}");
    press(outside, "F3", { shiftKey: true });
    expect(status()).toHaveTextContent("3 of 3");
  });

  it("with an empty last query open the bar with no count", () => {
    renderPane();
    press(document.body, "F3");
    expect(document.activeElement).toBe(field());
    expect(status()).toHaveTextContent("");
  });

  it("with the bar closed open nothing from a text field or on a repeat", () => {
    renderPane();
    expect(press(screen.getByLabelText("reply"), "F3").defaultPrevented).toBe(
      false,
    );
    press(document.body, "F3", { repeat: true });
    expect(screen.queryByRole("search")).toBeNull();
  });

  it("yield to a user binding: the action runs and find neither opens nor steps", async () => {
    vi.mocked(loadSettings).mockImplementation(async () => ({
      ...structuredClone(DEFAULT_SETTINGS),
      hotkeys: { "next-conflict": "f3" },
    }));
    renderPane();
    await screen.findByText("f3");
    const event = press(document.body, "F3");
    expect(userAction).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("search")).toBeNull();
    // The window listener consumes a registered chord; find never did.
    expect(event.defaultPrevented).toBe(true);
    // With the bar open the key still runs the action and never steps.
    await openWith("foo");
    expect(status()).toHaveTextContent("1 of 3");
    press(screen.getByRole("button", { name: "outside" }), "F3");
    expect(userAction).toHaveBeenCalledTimes(2);
    expect(status()).toHaveTextContent("1 of 3");
  });

  it("do nothing under a modal, on an unavailable pane or as an IME key", () => {
    const { rerenderPane } = renderPane();
    const modal = document.createElement("div");
    modal.setAttribute("data-slot", "dialog-content");
    modal.setAttribute("data-open", "");
    document.body.append(modal);
    expect(press(document.body, "F3").defaultPrevented).toBe(false);
    modal.remove();
    expect(press(document.body, "F3", { keyCode: 229 }).defaultPrevented).toBe(
      false,
    );
    rerenderPane({ available: false });
    expect(press(document.body, "F3").defaultPrevented).toBe(false);
    expect(screen.queryByRole("search")).toBeNull();
  });

  it("show the notice on an unsupported webview and open nothing", () => {
    vi.mocked(highlightsSupported).mockReturnValue(false);
    const info = vi.spyOn(toast, "info").mockImplementation(() => 0);
    renderPane();
    press(document.body, "F3");
    expect(info).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("search")).toBeNull();
    info.mockRestore();
  });
});

describe("a scope whose root holds no Markdown body", () => {
  it("answers no route: F3 and the action open nothing and leave the key alone", () => {
    renderPane({ prose: false });
    expect(press(document.body, "F3").defaultPrevented).toBe(false);
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(screen.queryByRole("search")).toBeNull();
  });

  it("keeps an open bar on no matches while its body is gone, and counts again when one returns", async () => {
    const { rerenderPane } = renderPane();
    await openWith("foo");
    const frames = holdFrames();
    rerenderPane({ prose: false });
    await deliverMutations();
    await frames.flush();
    expect(screen.queryByRole("search")).not.toBeNull();
    expect(status()).toHaveTextContent("No matches");
    expect(document.activeElement).toBe(field());
    // F3 and Enter step nothing and keep the key from the page.
    expect(press(field(), "F3").defaultPrevented).toBe(true);
    press(field(), "Enter");
    expect(field()).toHaveValue("foo");
    rerenderPane({});
    await deliverMutations();
    await frames.flush();
    expect(status()).toHaveTextContent("1 of 3");
  });

  it("a body that is hidden counts as none: F3 and the action open nothing", () => {
    const { container } = renderPane();
    act(() =>
      container.querySelector(".markdown-body")?.setAttribute("hidden", ""),
    );
    expect(press(document.body, "F3").defaultPrevented).toBe(false);
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(screen.queryByRole("search")).toBeNull();
    // Control: the body shown again, the same press opens the bar.
    act(() =>
      container.querySelector(".markdown-body")?.removeAttribute("hidden"),
    );
    expect(press(document.body, "F3").defaultPrevented).toBe(true);
    expect(screen.queryByRole("search")).not.toBeNull();
  });

  it("an open checks for a second usable scope, even one whose body arrived without an availability change", () => {
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <Pane />
        <SecondScope />
      </QueryClientProvider>,
    );
    expect(error).not.toHaveBeenCalled();
    const body = document.createElement("div");
    body.className = "markdown-body";
    body.textContent = "foo second";
    act(() => screen.getByTestId("second-root").append(body));
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("are both available"),
    );
    error.mockRestore();
  });
});

function SecondScope() {
  const find = useFindScope({ scopeKey: "s", available: true, rowPad: "px-3" });
  return (
    <div ref={find.paneRef} tabIndex={-1} onKeyDown={find.onPaneKeyDown}>
      {find.bar}
      <div ref={find.rootRef} data-testid="second-root" />
    </div>
  );
}

describe("attribute changes re-count only where the collector reads them", () => {
  it("a hidden toggle in the prose re-counts; typing and style churn elsewhere do not", async () => {
    renderPane();
    const user = await openWith("foo");
    const frames = holdFrames();
    await user.type(field(), "{Backspace}o");
    act(() =>
      screen.getByLabelText("reply").setAttribute("style", "height: 40px"),
    );
    await deliverMutations();
    expect(frames.pending()).toBe(0);
    const first = document.querySelector(".markdown-body p") as HTMLElement;
    act(() => first.setAttribute("hidden", ""));
    await deliverMutations();
    expect(frames.pending()).toBe(1);
    await frames.flush();
    expect(status()).toHaveTextContent("1 of 2");
  });

  it("a style change in the prose re-counts only when it changes what is drawn", async () => {
    renderPane();
    await openWith("foo");
    const frames = holdFrames();
    const first = document.querySelector(".markdown-body p") as HTMLElement;
    act(() => first.setAttribute("style", "opacity: 0.5"));
    act(() => first.setAttribute("style", "opacity: 0.4; transform: scale(1)"));
    await deliverMutations();
    expect(frames.pending()).toBe(0);
    act(() => first.setAttribute("style", "opacity: 0.4; display: none"));
    await deliverMutations();
    expect(frames.pending()).toBe(1);
    await frames.flush();
    expect(status()).toHaveTextContent("1 of 2");
  });

  it("a priority change or anything naming a custom property re-counts", async () => {
    renderPane();
    await openWith("foo");
    const frames = holdFrames();
    const first = document.querySelector(".markdown-body p") as HTMLElement;
    act(() => first.setAttribute("style", "display: block"));
    await deliverMutations();
    await frames.flush();
    act(() => first.setAttribute("style", "display: block !important"));
    await deliverMutations();
    expect(frames.pending()).toBe(1);
    await frames.flush();
    act(() => first.setAttribute("style", "opacity: 0.5; --d: none"));
    await deliverMutations();
    expect(frames.pending()).toBe(1);
    await frames.flush();
    act(() => first.setAttribute("style", "opacity: var(--o)"));
    await deliverMutations();
    expect(frames.pending()).toBe(1);
    await frames.flush();
    act(() => first.setAttribute("style", "opacity: 0.3"));
    await deliverMutations();
    // Only the old value names a variable here.
    expect(frames.pending()).toBe(1);
    await frames.flush();
    // Control: a plain opacity change on both sides still re-counts nothing.
    act(() => first.setAttribute("style", "opacity: 0.2"));
    await deliverMutations();
    expect(frames.pending()).toBe(0);
  });

  it("an image's source arriving in the prose re-counts; one outside it does not", async () => {
    renderPane();
    await openWith("foo");
    const first = document.querySelector(".markdown-body p") as HTMLElement;
    const inside = document.createElement("img");
    const outside = document.createElement("img");
    const plain = document.createElement("span");
    const frames = holdFrames();
    act(() => {
      first.append(inside, plain);
      screen.getByLabelText("reply").before(outside);
    });
    await deliverMutations();
    await frames.flush();
    act(() => {
      outside.setAttribute("src", "b.svg");
      outside.setAttribute("srcset", "b.svg 2x");
      plain.setAttribute("src", "b.svg");
    });
    await deliverMutations();
    expect(frames.pending()).toBe(0);
    act(() => inside.setAttribute("src", "b.svg"));
    await deliverMutations();
    expect(frames.pending()).toBe(1);
    await frames.flush();
    act(() => inside.setAttribute("srcset", "b.svg 2x"));
    await deliverMutations();
    expect(frames.pending()).toBe(1);
  });
});

describe("Escape in the pane with the bar open", () => {
  const passed: KeyboardEvent[] = [];
  const onWindow = (e: KeyboardEvent) => {
    passed.push(e);
  };
  beforeEach(() => {
    passed.length = 0;
    window.addEventListener("keydown", onWindow);
  });
  afterEach(() => window.removeEventListener("keydown", onWindow));

  it("closes the bar and stops there", async () => {
    renderPane();
    await openWith("foo");
    passed.length = 0;
    const event = press(screen.getByLabelText("reply"), "Escape");
    expect(screen.queryByRole("search")).toBeNull();
    expect(event.defaultPrevented).toBe(true);
    expect(passed).toEqual([]);
    expect(document.activeElement).toBe(screen.getByTestId("pane"));
  });

  it("is left to a control that prevented it", async () => {
    renderPane();
    await openWith("foo");
    const reply = screen.getByLabelText("reply");
    const own = (e: KeyboardEvent) => e.preventDefault();
    reply.addEventListener("keydown", own);
    press(reply, "Escape");
    expect(screen.queryByRole("search")).not.toBeNull();
    reply.removeEventListener("keydown", own);
    // Control: unprevented, the same press closes the bar.
    press(reply, "Escape");
    expect(screen.queryByRole("search")).toBeNull();
  });

  it("closes the bar from a control with a persistent hint or a tab panel outside the pane", async () => {
    renderPane();
    const hint = document.createElement("p");
    hint.id = "find-test-hint";
    hint.textContent = "Saved drafts stay on this device.";
    document.body.append(hint);
    const reply = screen.getByLabelText("reply");
    for (const attr of ["aria-describedby", "aria-controls"]) {
      if (attr === "aria-controls") reply.setAttribute("role", "tab");
      reply.setAttribute(attr, "find-test-hint");
      await openWith("foo");
      act(() => reply.focus());
      expect(press(reply, "Escape").defaultPrevented).toBe(true);
      expect(screen.queryByRole("search")).toBeNull();
      reply.removeAttribute(attr);
    }
    reply.removeAttribute("role");
    hint.remove();
  });

  it.each([
    ["a preview card opened by hover", "preview"],
    ["a menu", "menu"],
  ] as const)(
    "is left to %s open anywhere, focus elsewhere in the pane",
    async (_, kind) => {
      const { rerenderPane } = renderPane();
      await openWith("foo");
      const reply = screen.getByLabelText("reply");
      act(() => reply.focus());
      // Opened after the bar took focus: an outside press would dismiss it.
      rerenderPane({ floating: kind });
      await screen.findByText("floating layer");
      // The layer's own dismissal may prevent the key; the bar stays either way.
      press(reply, "Escape");
      expect(screen.queryByRole("search")).not.toBeNull();
      // Control: once the layer has dismissed itself, Escape closes the bar.
      await waitFor(() =>
        expect(screen.queryByText("floating layer")).toBeNull(),
      );
      press(reply, "Escape");
      expect(screen.queryByRole("search")).toBeNull();
    },
  );

  it("is not left to a menu kept open in a hidden tab", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const tree = (mode: "visible" | "hidden") => (
      <QueryClientProvider client={client}>
        <Pane />
        <TabPanel active={mode === "visible"}>
          <Menu.Root defaultOpen>
            <Menu.Trigger>tab menu</Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner>
                <Menu.Popup>
                  <Menu.Item>hidden tab layer</Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        </TabPanel>
      </QueryClientProvider>
    );
    const { rerender } = render(tree("visible"));
    await screen.findByText("hidden tab layer");
    rerender(tree("hidden"));
    await openWith("foo");
    const reply = screen.getByLabelText("reply");
    act(() => reply.focus());
    // The hidden tab keeps its layer, open marks and all.
    expect(
      document.querySelector("[data-base-ui-portal] [data-open]"),
    ).not.toBeNull();
    expect(press(reply, "Escape").defaultPrevented).toBe(true);
    expect(screen.queryByRole("search")).toBeNull();
  });

  it("in the field is left to a preview card open anywhere", async () => {
    const { rerenderPane } = renderPane();
    await openWith("foo");
    rerenderPane({ floating: "preview" });
    await screen.findByText("floating layer");
    act(() => field().focus());
    press(field(), "Escape");
    expect(screen.queryByRole("search")).not.toBeNull();
    // Control: once the card has dismissed itself, Escape closes the bar.
    await waitFor(() =>
      expect(screen.queryByText("floating layer")).toBeNull(),
    );
    press(field(), "Escape");
    expect(screen.queryByRole("search")).toBeNull();
  });

  it("closes the bar from an expanded menu trigger whose popup is closed", async () => {
    renderPane();
    await openWith("foo");
    const reply = screen.getByLabelText("reply");
    reply.setAttribute("aria-haspopup", "menu");
    reply.setAttribute("aria-expanded", "true");
    expect(press(reply, "Escape").defaultPrevented).toBe(true);
    expect(screen.queryByRole("search")).toBeNull();
  });

  it("closes the bar from an expanded disclosure, which has no Escape of its own", async () => {
    renderPane();
    await openWith("foo");
    const reply = screen.getByLabelText("reply");
    reply.setAttribute("aria-expanded", "true");
    expect(press(reply, "Escape").defaultPrevented).toBe(true);
    expect(screen.queryByRole("search")).toBeNull();
  });

  it("does nothing with the bar closed", () => {
    renderPane();
    const event = press(screen.getByLabelText("reply"), "Escape");
    expect(event.defaultPrevented).toBe(false);
    expect(passed).toHaveLength(1);
  });
});

describe("a host's own reveal of the current match", () => {
  const finds: Partial<Record<"left" | "right", FindScope>> = {};

  function Half({
    name,
    revealInScrollHost,
  }: {
    name: "left" | "right";
    revealInScrollHost?: boolean;
  }) {
    const find = useFindScope({
      scopeKey: name,
      available: true,
      rowPad: "px-4",
      besideAnother: name === "right",
      revealInScrollHost,
    });
    finds[name] = find;
    return (
      <div
        ref={find.paneRef}
        onKeyDown={find.onPaneKeyDown}
        data-testid={name}
        tabIndex={-1}
      >
        {find.bar}
        <div ref={find.rootRef}>
          <div
            className="markdown-body"
            dangerouslySetInnerHTML={BODIES.three}
          />
        </div>
      </div>
    );
  }

  async function openLeft(query: string) {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Half name="left" />
        <Half name="right" />
      </QueryClientProvider>,
    );
    const before = finds.left?.revealCurrent;
    act(() => screen.getByTestId("left").focus());
    const user = await openWith(query);
    expect(finds.left?.open).toBe(true);
    expect(finds.left?.revealCurrent).toBe(before);
    return user;
  }

  /** The matches revealed by the scope's own call, and the state it leaves. */
  function revealed(name: "left" | "right") {
    vi.mocked(revealRange).mockClear();
    const before = getSnapshot();
    const focused = document.activeElement;
    act(() => finds[name]?.revealCurrent());
    expect(getSnapshot()).toBe(before);
    expect(document.activeElement).toBe(focused);
    return vi
      .mocked(revealRange)
      .mock.calls.map(([r]) => r.startContainer.textContent);
  }

  it("shows the match the bar is on, without a step, a re-count or a focus move", async () => {
    const user = await openLeft("foo");
    await user.keyboard("{Enter}");
    expect(status()).toHaveTextContent("2 of 3");
    expect(revealed("left")).toEqual(["foo two"]);
    expectReveals(screen.getByTestId("left"));
    expect(status()).toHaveTextContent("2 of 3");
  });

  it("does nothing for another scope, with no match, and with the bar closed", async () => {
    const user = await openLeft("foo");
    expect(revealed("right")).toEqual([]);
    // Control: the same moment on the scope that has the bar.
    expect(revealed("left")).toEqual(["foo one"]);
    await user.type(field(), " absent");
    expect(status()).toHaveTextContent("No matches");
    expect(revealed("left")).toEqual([]);
    await user.keyboard("{Escape}");
    expect(revealed("left")).toEqual([]);
  });

  it("with no match leaves the bar's row where it is, unlike Next", async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Half name="left" revealInScrollHost />
      </QueryClientProvider>,
    );
    const user = await openWith("absent");
    const host = screen.getByTestId("left").parentElement as HTMLElement;
    makeScrollable(host);
    stubBarRow();
    act(() => finds.left?.revealCurrent());
    expect(host.scrollTop).toBe(0);
    // Control: Next with nothing to step to still shows a row in use.
    await user.keyboard("{Enter}");
    expect(host.scrollTop).not.toBe(0);
  });
});

describe("the close's focus return", () => {
  it("an opener that stopped being focusable hands focus to the pane", async () => {
    renderPane();
    const prose = document.querySelector(".markdown-body") as HTMLElement;
    // As markdown.tsx's rescue does: a tabindex taken off again on blur.
    prose.tabIndex = -1;
    act(() => prose.focus());
    prose.addEventListener("blur", () => prose.removeAttribute("tabindex"), {
      once: true,
    });
    const user = await openWith("foo");
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(screen.getByTestId("pane"));
  });

  it("control: an opener still focusable gets focus back", async () => {
    renderPane();
    const prose = document.querySelector(".markdown-body") as HTMLElement;
    prose.tabIndex = -1;
    act(() => prose.focus());
    const user = await openWith("foo");
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(prose);
  });

  // The next two hold for every pane that names no landing on the match: only
  // such a landing re-counts at the close, or keeps focus in a pressed field.
  it("Escape in a field of the pane hands focus to the opener", async () => {
    renderPane();
    const opener = screen.getByRole("button", { name: "outside" });
    act(() => opener.focus());
    const user = await openWith("foo");
    expect(status()).toHaveTextContent("1 of 3");
    act(() => screen.getByLabelText("reply").focus());
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(opener);
  });

  it("a close with a re-count queued drops it: nothing is painted again", async () => {
    const { rerenderPane } = renderPane();
    await openWith("foo");
    const frames = holdFrames();
    rerenderPane({ body: "two" });
    await deliverMutations();
    expect(frames.pending()).toBe(1);
    paints.length = 0;
    press(field(), "Escape");
    frames.flush();
    expect(paints).toEqual(["clear"]);
  });

  /** Makes the pane's parent a 100px vertical scroller with `opener` drawn at
   *  `top` inside its coordinates; its scrollTop is recorded, not laid out. */
  function clipOpener(opener: HTMLElement, top: number) {
    const host = screen.getByTestId("pane").parentElement as HTMLElement;
    host.style.overflowY = "auto";
    let scrolled = 40;
    Object.defineProperties(host, {
      clientHeight: { value: 100, configurable: true },
      scrollTop: {
        get: () => scrolled,
        set: (v: number) => {
          scrolled = v;
        },
        configurable: true,
      },
    });
    host.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
    opener.getBoundingClientRect = () => new DOMRect(0, top, 50, 20);
    return host;
  }

  it("an opener in view inside a scrolling ancestor gets focus back", async () => {
    renderPane();
    const opener = screen.getByRole("button", { name: "outside" });
    clipOpener(opener, 10);
    act(() => opener.focus());
    const user = await openWith("foo");
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(opener);
  });

  it("an opener scrolled out of view leaves focus on the pane, nothing scrolled", async () => {
    renderPane();
    const opener = screen.getByRole("button", { name: "outside" });
    const host = clipOpener(opener, 300);
    act(() => opener.focus());
    const user = await openWith("foo");
    // jsdom's focus ignores its options, so the call itself is the evidence.
    const pane = screen.getByTestId("pane");
    const focus = vi.spyOn(pane, "focus");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("search")).toBeNull();
    expect(document.activeElement).toBe(pane);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(focus.mock.calls.every(([o]) => o?.preventScroll === true)).toBe(
      true,
    );
    expect(host.scrollTop).toBe(40);
  });

  it("the close button with an opener out of view also lands on the pane", async () => {
    renderPane();
    const opener = screen.getByRole("button", { name: "outside" });
    clipOpener(opener, 300);
    act(() => opener.focus());
    const user = await openWith("foo");
    await user.click(screen.getByRole("button", { name: "Close find" }));
    expect(document.activeElement).toBe(screen.getByTestId("pane"));
  });

  it("a forced close ignores the opener's place: focus held in the bar lands on the pane", async () => {
    const { rerenderPane } = renderPane();
    const opener = screen.getByRole("button", { name: "outside" });
    clipOpener(opener, 10);
    act(() => opener.focus());
    await openWith("foo");
    expect(document.activeElement).toBe(field());
    rerenderPane({ scopeKey: "b" });
    expect(document.activeElement).toBe(screen.getByTestId("pane"));
  });

  /** Opens find from an opener drawn below the 100px scrolling host, with the
   *  host focusable as its component declares it, then draws the pane below
   *  the host's box too when `paneOut`. */
  async function openWithBothOut(
    props: Parameters<typeof Pane>[0],
    { paneOut = true, focusable = true } = {},
  ) {
    const view = renderPane(props);
    const opener = screen.getByRole("button", { name: "outside" });
    const host = clipOpener(opener, 300);
    if (focusable) host.tabIndex = -1;
    act(() => opener.focus());
    const user = await openWith("foo");
    const pane = screen.getByTestId("pane");
    if (paneOut)
      pane.getBoundingClientRect = () => new DOMRect(0, 300, 100, 200);
    return { ...view, user, host, pane, opener };
  }

  it.each([
    ["Escape", false],
    ["the close button", true],
  ])(
    "with the opener and the pane scrolled out of the host, %s lands on the host, nothing scrolled",
    async (_, button) => {
      const { user, host } = await openWithBothOut({
        revealInScrollHost: true,
      });
      const scrolled = host.scrollTop;
      // jsdom's focus ignores its options, so the call itself is the evidence.
      const focus = vi.spyOn(host, "focus");
      if (button)
        await user.click(screen.getByRole("button", { name: "Close find" }));
      else await user.keyboard("{Escape}");
      expect(screen.queryByRole("search")).toBeNull();
      expect(document.activeElement).toBe(host);
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
      expect(focus.mock.calls.every(([o]) => o?.preventScroll === true)).toBe(
        true,
      );
      expect(host.scrollTop).toBe(scrolled);
    },
  );

  it("control: a pane in view still takes focus over the host", async () => {
    const { user, pane } = await openWithBothOut(
      { revealInScrollHost: true },
      { paneOut: false },
    );
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(pane);
  });

  it("with two scrolling hosts in view and focusable, the nearer one takes the landing", async () => {
    const { user, host } = await openWithBothOut({ revealInScrollHost: true });
    const outer = host.parentElement as HTMLElement;
    outer.style.overflowY = "auto";
    outer.tabIndex = -1;
    Object.defineProperty(outer, "clientHeight", { value: 1000 });
    outer.getBoundingClientRect = () => new DOMRect(0, 0, 100, 1000);
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(host);
  });

  it("control: an opener in view still gets focus back", async () => {
    renderPane({ revealInScrollHost: true });
    const opener = screen.getByRole("button", { name: "outside" });
    clipOpener(opener, 10).tabIndex = -1;
    act(() => opener.focus());
    const user = await openWith("foo");
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(opener);
  });

  it("a scope that reveals inside its pane lands on the pane, out of view or not", async () => {
    const { user, pane } = await openWithBothOut({});
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(pane);
  });

  it("a forced close with focus in the bar lands on the host; with focus elsewhere it moves nothing", async () => {
    const first = await openWithBothOut({ revealInScrollHost: true });
    expect(document.activeElement).toBe(field());
    first.rerenderPane({ scopeKey: "b", revealInScrollHost: true });
    expect(document.activeElement).toBe(first.host);
    first.unmount();
    resetFindStoreForTests();

    const second = await openWithBothOut({ revealInScrollHost: true });
    const elsewhere = screen.getByRole("textbox", { name: "outside field" });
    act(() => elsewhere.focus());
    second.rerenderPane({ scopeKey: "b", revealInScrollHost: true });
    expect(screen.queryByRole("search")).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });

  it.each([
    ["the host refuses focus", false, false],
    ["the host is out of view", true, true],
  ])("falls back to the pane when %s", async (_, focusable, hostOut) => {
    const { user, host, pane } = await openWithBothOut(
      { revealInScrollHost: true },
      { focusable },
    );
    if (hostOut)
      host.getBoundingClientRect = () => new DOMRect(0, 2000, 100, 100);
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(pane);
  });

  it("never lands inside an inert subtree", async () => {
    const { rerenderPane, host } = await openWithBothOut({
      revealInScrollHost: true,
    });
    // jsdom still focuses an inert element, so only the guard keeps it off.
    act(() => host.setAttribute("inert", ""));
    rerenderPane({ scopeKey: "b", revealInScrollHost: true });
    expect(host.contains(document.activeElement)).toBe(false);
  });

  it("from the host, find opens again and Tab moves into its content in order", async () => {
    const { user, host } = await openWithBothOut({ revealInScrollHost: true });
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(host);
    act(() => {
      dispatchAction("find-in-page");
    });
    expect(screen.getByRole("search")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(host);
    await user.tab();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "outside" }),
    );
  });
});
