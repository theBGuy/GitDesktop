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
import { useState } from "react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { revealRange } from "@/features/find/find-dom";
import {
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { highlightsSupported } from "@/features/find/highlight-registry";
import { useFindScope } from "@/features/find/use-find-scope";
import { CommandPalette } from "@/features/shortcuts/CommandPalette";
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

function Pane({
  scopeKey = "a",
  available = true,
  body = "three",
  hidden = false,
  tick = 0,
}: {
  scopeKey?: string;
  available?: boolean;
  body?: keyof typeof BODIES;
  hidden?: boolean;
  tick?: number;
}) {
  hostRenders.count += 1;
  useHotkeysListener();
  useHotkeyAction("next-conflict", userAction);
  const find = useFindScope({ scopeKey, available, rowPad: "px-4" });
  const f3 = useEffectiveBindings().get("next-conflict");
  // Composed the way a host composes its refs, but re-created whenever `tick`
  // changes: the worst case, a detach and re-attach on that re-render.
  return (
    <div style={hidden ? { display: "none" } : undefined}>
      <button type="button">outside</button>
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
          <div
            className="markdown-body"
            dangerouslySetInnerHTML={BODIES[body]}
          />
          <textarea aria-label="reply" />
        </div>
      </div>
    </div>
  );
}

function PaletteHost() {
  const [open, setOpen] = useState(false);
  useHotkeyAction("command-palette", () => setOpen(true));
  return <CommandPalette open={open} onOpenChange={setOpen} />;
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

const field = () => screen.getByRole("textbox", { name: "Find" });
const status = () => screen.getByRole("status");

async function openWith(query: string) {
  act(() => {
    dispatchAction("find-in-page");
  });
  const user = userEvent.setup();
  await user.type(field(), query);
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
