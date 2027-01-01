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
import { type ReactElement, useLayoutEffect, useRef, useState } from "react";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { closeDialogFindOnEscape } from "@/features/find/dialog-find-escape";
import {
  hasSearchableProse,
  revealRange,
  revealRangeBeside,
  searchProse,
} from "@/features/find/find-dom";
import {
  close,
  closeBeside,
  type FindSource,
  getSnapshot,
  type LandOnMatch,
  resetFindStoreForTests,
  revealCurrent,
  setPainterForTests,
  setQuery,
  step,
} from "@/features/find/find-store";
import { findInLines } from "@/features/find/find-text";
import { highlightsSupported } from "@/features/find/highlight-registry";
import { useFindScope } from "@/features/find/use-find-scope";
import { TabPanel } from "@/features/repository/TabPanel";
import { dispatchShortcut } from "@/lib/hotkeys/dispatch-shortcut";
import {
  dispatchAction,
  useEffectiveBindings,
  useHotkeysListener,
} from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { unmockedCommands } from "./setup";

// jsdom is not macOS: mod is Ctrl.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isMac() {
    return false;
  },
}));

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: vi.fn(() => true),
}));

// The DOM walk, spied over the real one; jsdom has no layout, so the reveals
// only record.
vi.mock("@/features/find/find-dom", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/features/find/find-dom")>();
  return {
    ...real,
    hasSearchableProse: vi.fn(real.hasSearchableProse),
    searchProse: vi.fn(real.searchProse),
    revealRange: vi.fn(),
    revealRangeBeside: vi.fn(),
  };
});

/** Two hundred lines, `needle` on `matches` of them, none of the first three:
 *  the host draws three rows, so a count can only come from the text. */
const textOf = (matches: number) =>
  Array.from({ length: 200 }, (_, i) =>
    i >= 200 - matches ? `line ${i} needle` : `line ${i}`,
  );

interface LoggedSource extends FindSource {
  lines: readonly string[];
  /** This object's own calls, in order. */
  log: string[];
}

/** Per revealing `show`: whether the bar's row was in the document. */
const revealSawBar: boolean[] = [];

function sourceOver(lines: readonly string[], log: string[] = []) {
  const source: LoggedSource = {
    lines,
    log,
    search(query, options) {
      log.push(`search ${query}`);
      return findInLines(lines, query, options).count;
    },
    show(current, reveal) {
      if (reveal)
        revealSawBar.push(!!document.querySelector("[data-find-bar]"));
      log.push(`show ${current}${reveal ? " reveal" : ""}`);
    },
    clear() {
      log.push("clear");
    },
  };
  return source;
}

const clears = (source: LoggedSource) =>
  source.log.filter((call) => call === "clear").length;
const searches = (source: LoggedSource) =>
  source.log.filter((call) => call.startsWith("search")).length;

interface HostProps {
  name?: string;
  scopeKey?: string;
  available?: boolean;
  source?: LoggedSource | null;
  /** Builds the source in render in place of `source`. */
  makeSource?: () => LoggedSource;
  /** Prose under the root, as a DOM scope's host draws. */
  prose?: string;
  noPane?: boolean;
  noRoot?: boolean;
  hiddenPane?: boolean;
  landOnMatch?: LandOnMatch;
  watchProse?: boolean;
  revealInScrollHost?: boolean;
  diffPane?: boolean;
  /** Calls `recount` from a layout effect whenever the source changes. */
  follows?: boolean;
  tick?: number;
}

/** A pane that draws the first three lines, with a control of its half (`beside`)
 *  outside it. */
function Host({
  name = "file",
  scopeKey = "a",
  available = true,
  source: given = null,
  makeSource,
  prose,
  noPane = false,
  noRoot = false,
  hiddenPane = false,
  landOnMatch,
  watchProse,
  revealInScrollHost,
  diffPane,
  follows = false,
  tick = 0,
}: HostProps) {
  const halfRef = useRef<HTMLElement>(null);
  const source = makeSource ? makeSource() : given;
  const find = useFindScope({
    scopeKey,
    available,
    rowPad: "px-3",
    half: () => halfRef.current,
    source,
    landOnMatch,
    watchProse,
    revealInScrollHost,
    diffPane,
  });
  const { recount } = find;
  useLayoutEffect(() => {
    if (follows && source) recount();
  }, [follows, source, recount]);
  return (
    <section
      ref={halfRef}
      onKeyDown={(e) => {
        closeDialogFindOnEscape(e);
      }}
    >
      <button type="button">{`beside ${name}`}</button>
      <button type="button" onClick={recount}>{`recount ${name}`}</button>
      <span>{`tick ${tick}`}</span>
      {!noPane && (
        <div
          ref={find.paneRef}
          tabIndex={-1}
          onKeyDown={find.onPaneKeyDown}
          data-testid={`${name} pane`}
          style={hiddenPane ? { display: "none" } : undefined}
        >
          {find.bar}
          <div
            ref={noRoot ? undefined : find.rootRef}
            data-testid={`${name} rows`}
          >
            {source?.lines.slice(0, 3).map((line) => (
              <div key={line}>{line}</div>
            ))}
            {prose !== undefined && (
              <div className="markdown-body">
                <p>{prose}</p>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

function Shell({ children }: { children: ReactElement | null }) {
  useHotkeysListener();
  const binding = useEffectiveBindings().get("focus-filter");
  return (
    <>
      <span>{binding ?? "unbound"}</span>
      <button type="button">outside</button>
      {children}
    </>
  );
}

function show(children: ReactElement | null) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrap = (node: ReactElement | null) => (
    <QueryClientProvider client={client}>
      <Shell>{node}</Shell>
    </QueryClientProvider>
  );
  const view = render(wrap(children));
  return {
    rerender: (next: ReactElement | null) => view.rerender(wrap(next)),
  };
}

const field = () => screen.getByRole("textbox", { name: "Find" });
const status = () => screen.getByRole("status");
const pane = (name = "file") => screen.getByTestId(`${name} pane`);
const button = (name: string) => screen.getByRole("button", { name });
const bar = () => document.querySelector("[data-find-bar]");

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

const findInPage = () =>
  act(() => {
    dispatchAction("find-in-page");
  });
const type = (value: string) =>
  fireEvent.change(field(), { target: { value } });
const focusOn = (el: HTMLElement) => act(() => el.focus());

/** Opens the bar on the one pane there is, searches `needle`, and forgets the
 *  calls so far. */
function openOn(source: LoggedSource | null) {
  findInPage();
  type("needle");
  if (source) source.log.length = 0;
}

/** Holds every animation frame until `flush`, so a test decides when the
 *  re-count frame runs. */
function holdFrames() {
  const real = globalThis.requestAnimationFrame;
  const frames: FrameRequestCallback[] = [];
  globalThis.requestAnimationFrame = (cb) => frames.push(cb);
  onTestFinished(() => {
    globalThis.requestAnimationFrame = real;
  });
  return {
    pending: () => frames.length,
    flush: () =>
      act(() => {
        while (frames.length > 0) frames.shift()?.(0);
      }),
  };
}

/** Lets the body's mutation records reach an observer. */
const deliverMutations = () => act(() => Promise.resolve());

const paint = vi.fn();

beforeEach(() => {
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(highlightsSupported).mockReturnValue(true);
  setPainterForTests(() => ({ paint, clear: vi.fn() }));
  revealSawBar.length = 0;
});

afterEach(() => {
  resetFindStoreForTests();
  setPainterForTests(null);
  paint.mockClear();
  vi.mocked(searchProse).mockClear();
  vi.mocked(hasSearchableProse).mockClear();
  vi.mocked(revealRange).mockClear();
  vi.mocked(revealRangeBeside).mockClear();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

/** Every route that opens find at page level; each says whether the key was
 *  taken (the action has no key). */
const ROUTES: [string, () => boolean | null | Promise<boolean>][] = [
  [
    "the find-in-page action",
    () => {
      findInPage();
      return null;
    },
  ],
  [
    "the filter chord",
    async () => {
      let taken = false;
      const read = (e: KeyboardEvent) => {
        if (e.key === "f") taken = e.defaultPrevented;
      };
      window.addEventListener("keydown", read);
      await userEvent.setup().keyboard("{Control>}f{/Control}");
      window.removeEventListener("keydown", read);
      return taken;
    },
  ],
  ["F3", () => press(document.body, "F3").defaultPrevented],
  [
    "Shift+F3",
    () => press(document.body, "F3", { shiftKey: true }).defaultPrevented,
  ],
];

describe("routes to a scope with a source", () => {
  it.each(ROUTES)("%s opens it with no prose and no root", async (_, go) => {
    const source = sourceOver(textOf(20));
    show(<Host source={source} noRoot />);
    await screen.findByText("mod+f");
    expect(await go()).not.toBe(false);
    expect(field()).toHaveFocus();
    type("needle");
    expect(status()).toHaveTextContent("1 of 20");
  });

  it.each(ROUTES)("%s opens nothing without the source", async (_, go) => {
    show(<Host />);
    await screen.findByText("mod+f");
    expect(await go()).not.toBe(true);
    expect(getSnapshot().openOn).toBeNull();
  });

  it.each(ROUTES)(
    "%s opens nothing with no pane or a hidden one",
    async (_, go) => {
      const source = sourceOver(textOf(20));
      const { rerender } = show(<Host source={source} noPane />);
      await screen.findByText("mod+f");
      expect(await go()).not.toBe(true);
      expect(getSnapshot().openOn).toBeNull();
      rerender(<Host source={source} hiddenPane />);
      expect(await go()).not.toBe(true);
      expect(getSnapshot().openOn).toBeNull();
      expect(source.log).toEqual([]);
      rerender(<Host source={source} />);
      expect(await go()).not.toBe(false);
      expect(bar()).not.toBeNull();
    },
  );

  it("an inert pane or an unavailable one refuses", () => {
    const source = sourceOver(textOf(20));
    const { rerender } = show(<Host source={source} />);
    pane().setAttribute("inert", "");
    findInPage();
    expect(getSnapshot().openOn).toBeNull();
    pane().removeAttribute("inert");
    rerender(<Host source={source} available={false} />);
    expect(press(document.body, "F3").defaultPrevented).toBe(false);
    expect(getSnapshot().openOn).toBeNull();
  });

  it("opens where the Highlight API is missing; a DOM scope shows the notice", () => {
    vi.mocked(highlightsSupported).mockReturnValue(false);
    setPainterForTests(() => null);
    const info = vi.spyOn(toast, "info").mockImplementation(() => 0);
    onTestFinished(() => info.mockRestore());
    const source = sourceOver(textOf(20));
    const { rerender } = show(<Host source={source} />);
    openOn(source);
    expect(status()).toHaveTextContent("1 of 20");
    press(field(), "Escape");
    expect(info).not.toHaveBeenCalled();
    rerender(<Host prose="needle" />);
    findInPage();
    expect(info).toHaveBeenCalledTimes(1);
    expect(getSnapshot().openOn).toBeNull();
  });

  it("the notice is decided by the scope that opens, not the one asked", () => {
    vi.mocked(highlightsSupported).mockReturnValue(false);
    const info = vi.spyOn(toast, "info").mockImplementation(() => 0);
    onTestFinished(() => info.mockRestore());
    const source = sourceOver(textOf(20));
    show(
      <>
        <Host source={source} diffPane />
        <Host name="page" prose="needle" />
      </>,
    );
    // The page's registration is the newest, so its handler runs either press.
    focusOn(pane("page"));
    findInPage();
    expect(info).toHaveBeenCalledTimes(1);
    focusOn(pane());
    findInPage();
    expect(info).toHaveBeenCalledTimes(1);
    expect(pane().contains(bar())).toBe(true);
  });
});

describe("what a scope with a source is asked", () => {
  it("search then show for a query and an option, show alone for a step", () => {
    const source = sourceOver(textOf(20));
    show(<Host source={source} />);
    findInPage();
    expect(source.log).toEqual(["search ", "show -1"]);
    source.log.length = 0;

    type("needle");
    expect(source.log).toEqual(["search needle", "show 0", "show 0 reveal"]);
    expect(status()).toHaveTextContent("1 of 20");
    source.log.length = 0;

    press(field(), "Enter");
    expect(source.log).toEqual(["show 1", "show 1 reveal"]);
    expect(status()).toHaveTextContent("2 of 20");
    press(field(), "Enter", { shiftKey: true });
    press(document.body, "F3", { shiftKey: true });
    expect(status()).toHaveTextContent("20 of 20");
    fireEvent.click(button("Next match"));
    expect(status()).toHaveTextContent("1 of 20");
    expect(searches(source)).toBe(0);
    source.log.length = 0;

    fireEvent.click(button("Match case"));
    expect(source.log).toEqual(["search needle", "show 0", "show 0 reveal"]);
    source.log.length = 0;

    type("absent");
    expect(source.log).toEqual(["search absent", "show -1"]);
    expect(status()).toHaveTextContent("No matches");
    source.log.length = 0;
    act(() => step(1));
    expect(source.log).toEqual([]);
  });

  it("a blank query counts as no match whatever the source answers", () => {
    const log: string[] = [];
    const source = { ...sourceOver(textOf(20), log), search: () => 7 };
    show(<Host source={source} />);
    findInPage();
    type("  ");
    expect(getSnapshot()).toMatchObject({ count: 0, current: -1 });
    expect(log).toEqual(["show -1", "show -1"]);
  });

  it("the reveal of an open waits for the bar's row", () => {
    const source = sourceOver(textOf(20));
    show(<Host source={source} />);
    openOn(source);
    press(field(), "Escape");
    source.log.length = 0;
    revealSawBar.length = 0;
    press(document.body, "F3", { shiftKey: true });
    expect(source.log).toEqual(["search needle", "show 19", "show 19 reveal"]);
    expect(revealSawBar).toEqual([true]);
  });

  it("the host's revealCurrent shows the current match again", () => {
    const source = sourceOver(textOf(20));
    show(<Host source={source} />);
    openOn(source);
    act(() => revealCurrent(getSnapshot().openOn ?? ""));
    expect(source.log).toEqual(["show 0 reveal"]);
  });

  it("its DOM is never walked, observed or painted", async () => {
    const source = sourceOver(textOf(20));
    const { rerender } = show(
      <Host source={source} prose="needle" watchProse revealInScrollHost />,
    );
    openOn(source);
    const frames = holdFrames();
    const change = async () => {
      screen.getByTestId("file rows").append(document.createElement("p"));
      const body = document.querySelector(".markdown-body");
      body?.append(document.createElement("p"));
      await deliverMutations();
    };
    await change();
    act(() => step(1));
    expect(frames.pending()).toBe(0);
    expect(source.log).toEqual(["show 1", "show 1 reveal"]);
    expect(searchProse).not.toHaveBeenCalled();
    expect(hasSearchableProse).not.toHaveBeenCalled();
    expect(paint).not.toHaveBeenCalled();
    expect(revealRange).not.toHaveBeenCalled();
    expect(revealRangeBeside).not.toHaveBeenCalled();

    // The same host as a DOM scope walks, paints and re-counts.
    rerender(<Host prose="needle" />);
    openOn(null);
    expect(hasSearchableProse).toHaveBeenCalled();
    expect(paint).toHaveBeenCalled();
    expect(revealRange).toHaveBeenCalled();
    vi.mocked(searchProse).mockClear();
    await change();
    expect(frames.pending()).toBe(1);
    frames.flush();
    expect(searchProse).toHaveBeenCalledTimes(1);
  });

  it("a root that comes and goes under an open bar searches nothing", () => {
    const frames = holdFrames();
    const source = sourceOver(textOf(20));
    const { rerender } = show(<Host source={source} noRoot />);
    openOn(source);
    frames.flush();
    source.log.length = 0;
    rerender(<Host source={source} />);
    rerender(<Host source={source} noRoot />);
    expect(frames.pending()).toBe(0);
    expect(source.log).toEqual([]);
    expect(status()).toHaveTextContent("1 of 20");
  });

  it("a new object every render searches nothing again", () => {
    const log: string[] = [];
    const lines = textOf(20);
    let made = 0;
    const makeSource = () => {
      made += 1;
      return sourceOver(lines, log);
    };
    const { rerender } = show(<Host makeSource={makeSource} />);
    findInPage();
    type("needle");
    log.length = 0;
    const before = made;
    rerender(<Host makeSource={makeSource} tick={1} />);
    rerender(<Host makeSource={makeSource} tick={2} />);
    expect(made).toBeGreaterThan(before);
    expect(log).toEqual([]);
    expect(status()).toHaveTextContent("1 of 20");
  });
});

describe("where a search starts", () => {
  /** A source over twenty matches that answers `next` forward and `before` backward. */
  const answering = (next: number, before: number) => {
    const source = sourceOver(textOf(20));
    source.start = (dir) => {
      source.log.push(`start ${dir}`);
      return dir === 1 ? next : before;
    };
    return source;
  };
  /** Opens the bar again on the last query, forward or backward. */
  const reopen = (shiftKey: boolean) => {
    press(field(), "Escape");
    press(document.body, "F3", { shiftKey });
    return getSnapshot().current;
  };

  it.each([
    ["in the middle", [7, 6], 7, 6],
    ["at the first match", [0, -1], 0, 19],
    ["at the last", [19, 18], 19, 18],
    ["past the last", [20, 19], 0, 19],
    ["before the range", [-3, -4], 0, 19],
    ["behind it", [50, 50], 0, 19],
    ["nowhere", [Number.NaN, Number.NaN], 0, 19],
  ])("%s, both ways round", (_, [next, before], forward, backward) => {
    const source = answering(next, before);
    show(<Host source={source} />);
    openOn(source);
    expect(getSnapshot().current).toBe(forward);
    fireEvent.click(button("Match case"));
    expect(source.log).toEqual([
      "search needle",
      "start 1",
      `show ${forward}`,
      `show ${forward} reveal`,
    ]);
    expect(reopen(false)).toBe(forward);
    source.log.length = 0;
    expect(reopen(true)).toBe(backward);
    expect(source.log).toContain("start -1");
  });

  it("is the first match, or the last, without an answer", () => {
    const source = sourceOver(textOf(20));
    show(<Host source={source} />);
    openOn(source);
    expect(getSnapshot().current).toBe(0);
    expect(reopen(true)).toBe(19);
  });

  it("isn't asked for a step, for a re-count or without a match", () => {
    const frames = holdFrames();
    const source = answering(7, 6);
    show(<Host source={source} />);
    openOn(source);
    frames.flush();
    act(() => step(1));
    fireEvent.click(button("recount file"));
    frames.flush();
    expect(getSnapshot().current).toBe(8);
    type("absent");
    type(" ");
    expect(searches(source)).toBe(3);
    expect(source.log.filter((call) => call.startsWith("start"))).toEqual([]);
  });

  it("is never asked for a scope that searches its DOM", () => {
    const start = vi.fn(() => 1);
    const source = { ...sourceOver(textOf(20)), start };
    const { rerender } = show(<Host source={source} prose="needle needle" />);
    rerender(<Host prose="needle needle" />);
    openOn(null);
    expect(status()).toHaveTextContent("1 of 2");
    expect(start).not.toHaveBeenCalled();
  });
});

describe("a re-count of a source", () => {
  it.each([
    ["fewer matches", 5, 4, "5 of 5"],
    ["none", 0, -1, "No matches"],
    ["as many", 20, 19, "20 of 20"],
  ])(
    "carries the last match to a text with %s",
    (_, matches, carried, label) => {
      const frames = holdFrames();
      const first = sourceOver(textOf(20));
      const { rerender } = show(<Host source={first} follows />);
      openOn(first);
      act(() => step(-1));
      frames.flush();
      first.log.length = 0;
      const next = sourceOver(textOf(matches));
      rerender(<Host source={next} follows />);
      fireEvent.click(button("recount file"));
      expect(next.log).toEqual([]);
      expect(frames.pending()).toBe(1);
      frames.flush();
      expect(next.log).toEqual(["search needle", `show ${carried}`]);
      expect(first.log).toEqual([]);
      expect(status()).toHaveTextContent(label);
    },
  );

  it.each([
    ["the match it names", 12, 12],
    ["the first", 0, 0],
    ["the last for one past the end", 30, 29],
  ])("asks the source where the match is now: %s", (_, answer, current) => {
    const frames = holdFrames();
    const first = sourceOver(textOf(20));
    const { rerender } = show(<Host source={first} follows />);
    openOn(first);
    act(() => step(1));
    frames.flush();
    const next = sourceOver(textOf(30));
    next.carry = (was) => {
      next.log.push(`carry ${was}`);
      return answer;
    };
    rerender(<Host source={next} follows />);
    frames.flush();
    expect(next.log).toEqual(["search needle", "carry 1", `show ${current}`]);
    expect(getSnapshot().current).toBe(current);
  });

  it("asks it nothing without a match before or after, or for a search", () => {
    const frames = holdFrames();
    const carry = vi.fn(() => 3);
    const some = { ...sourceOver(textOf(20)), carry };
    const none = { ...sourceOver(textOf(0)), carry };
    const { rerender } = show(<Host source={some} follows />);
    openOn(null);
    act(() => step(1));
    frames.flush();
    carry.mockClear();
    rerender(<Host source={none} follows />);
    frames.flush();
    expect(getSnapshot().current).toBe(-1);
    rerender(<Host source={some} follows />);
    frames.flush();
    expect(getSnapshot().current).toBe(0);
    type("needl");
    act(() => step(1));
    expect(carry).not.toHaveBeenCalled();
  });

  it("asks nothing for a scope that searches its DOM", () => {
    const frames = holdFrames();
    const carry = vi.fn(() => 0);
    const source = { ...sourceOver(textOf(20)), carry };
    const { rerender } = show(<Host source={source} prose="needle needle" />);
    rerender(<Host prose="needle needle" />);
    openOn(null);
    act(() => step(1));
    fireEvent.click(button("recount file"));
    frames.flush();
    expect(status()).toHaveTextContent("2 of 2");
    expect(carry).not.toHaveBeenCalled();
  });

  it("a step before the frame re-counts first, and the frame still runs", () => {
    const frames = holdFrames();
    const first = sourceOver(textOf(20));
    const { rerender } = show(<Host source={first} follows />);
    openOn(first);
    frames.flush();
    const next = sourceOver(textOf(5));
    rerender(<Host source={next} follows />);
    act(() => step(1));
    expect(next.log).toEqual([
      "search needle",
      "show 0",
      "show 1",
      "show 1 reveal",
    ]);
    next.log.length = 0;
    frames.flush();
    expect(next.log).toEqual(["search needle", "show 1"]);
  });

  it("is dropped once the bar closed, and does nothing with none open", () => {
    const frames = holdFrames();
    const source = sourceOver(textOf(20));
    show(<Host source={source} />);
    fireEvent.click(button("recount file"));
    expect(frames.pending()).toBe(0);
    openOn(source);
    fireEvent.click(button("recount file"));
    expect(frames.pending()).toBe(1);
    act(() => close("escape"));
    source.log.length = 0;
    frames.flush();
    expect(source.log).toEqual([]);
  });

  it("does nothing on a scope whose bar isn't the open one", () => {
    const frames = holdFrames();
    const source = sourceOver(textOf(20));
    show(
      <>
        <Host source={source} />
        <Host name="page" prose="needle" diffPane />
      </>,
    );
    focusOn(pane("page"));
    findInPage();
    expect(pane("page").contains(bar())).toBe(true);
    fireEvent.click(button("recount file"));
    expect(frames.pending()).toBe(0);
    expect(source.log).toEqual([]);
  });
});

/** Each way the bar closes on the open source `a`, with `b` the source a
 *  commit may bring. */
type Rerender = (node: ReactElement | null) => void;
const CLOSES: [
  string,
  (a: LoggedSource, b: LoggedSource, rerender: Rerender) => void,
][] = [
  ["Escape in the bar", () => press(field(), "Escape")],
  ["the close button", () => fireEvent.click(button("Close find"))],
  [
    "Escape in the pane",
    () => {
      focusOn(pane());
      press(pane(), "Escape");
    },
  ],
  [
    "Escape beside the pane",
    () => {
      focusOn(button("beside file"));
      expect(press(button("beside file"), "Escape").defaultPrevented).toBe(
        true,
      );
      expect(button("beside file")).toHaveFocus();
    },
  ],
  [
    "closeBeside",
    () => act(() => expect(closeBeside(button("beside file"))).toBe(true)),
  ],
  [
    "a scope-key change",
    (a, _b, rerender) => rerender(<Host source={a} scopeKey="b" />),
  ],
  [
    "a scope-key change with a new source",
    (_a, b, rerender) => rerender(<Host source={b} scopeKey="b" />),
  ],
  [
    "available going false",
    (a, _b, rerender) => rerender(<Host source={a} available={false} />),
  ],
  [
    "available going false with a new source",
    (_a, b, rerender) => rerender(<Host source={b} available={false} />),
  ],
  [
    "available going false with the source gone",
    (_a, _b, rerender) => rerender(<Host source={null} available={false} />),
  ],
  [
    "the source going null",
    (_a, _b, rerender) => rerender(<Host source={null} />),
  ],
  ["an unmount", (_a, _b, rerender) => rerender(null)],
];

describe("clear", () => {
  it.each(CLOSES)("%s clears the source that drew, once", (_, go) => {
    const a = sourceOver(textOf(20));
    const b = sourceOver(textOf(5));
    const { rerender } = show(<Host source={a} />);
    openOn(a);
    go(a, b, rerender);
    expect(getSnapshot().openOn).toBeNull();
    expect(bar()).toBeNull();
    expect(a.log).toEqual(["clear"]);
    expect(b.log).toEqual([]);
    rerender(null);
    expect(clears(a) + clears(b)).toBe(1);
  });

  it("a hidden tab panel clears it, once", () => {
    const source = sourceOver(textOf(20));
    const at = (active: boolean) => (
      <TabPanel active={active}>
        <Host source={source} />
      </TabPanel>
    );
    const { rerender } = show(at(true));
    openOn(source);
    rerender(at(false));
    expect(getSnapshot().openOn).toBeNull();
    expect(source.log).toEqual(["clear"]);
    rerender(at(true));
    expect(source.log).toEqual(["clear"]);
  });

  it("another scope's open clears it, once, and moves no focus back", () => {
    const source = sourceOver(textOf(20));
    show(
      <>
        <Host source={source} />
        <Host name="page" prose="needle" diffPane />
      </>,
    );
    focusOn(pane());
    openOn(source);
    focusOn(pane("page"));
    findInPage();
    expect(pane("page").contains(bar())).toBe(true);
    expect(source.log).toEqual(["clear"]);
    expect(field()).toHaveFocus();
  });

  it("a new text that never re-counted takes the one clear", () => {
    const frames = holdFrames();
    const a = sourceOver(textOf(20));
    const b = sourceOver(textOf(5));
    const { rerender } = show(<Host source={a} follows />);
    openOn(a);
    frames.flush();
    a.log.length = 0;
    rerender(<Host source={b} follows />);
    rerender(null);
    frames.flush();
    expect(a.log).toEqual([]);
    expect(b.log).toEqual(["clear"]);
  });

  it("never comes without an open", () => {
    const source = sourceOver(textOf(20));
    const { rerender } = show(<Host source={source} />);
    rerender(<Host source={source} scopeKey="b" />);
    rerender(<Host source={source} scopeKey="b" available={false} />);
    act(() => close("escape"));
    rerender(<Host source={null} scopeKey="b" />);
    rerender(null);
    expect(source.log).toEqual([]);
  });
});

describe("a source that comes or goes", () => {
  it("one that appears closes the bar and is asked nothing", () => {
    const source = sourceOver(textOf(20));
    const { rerender } = show(<Host prose="needle" />);
    openOn(null);
    expect(status()).toHaveTextContent("1 of 1");
    rerender(<Host prose="needle" source={source} />);
    expect(getSnapshot().openOn).toBeNull();
    expect(source.log).toEqual([]);
    expect(pane()).toHaveFocus();
    openOn(null);
    expect(status()).toHaveTextContent("1 of 20");
  });

  it("one that goes lands the bar's focus on the pane, no other", () => {
    const source = sourceOver(textOf(20));
    const { rerender } = show(<Host source={source} />);
    openOn(source);
    rerender(<Host />);
    expect(pane()).toHaveFocus();
    rerender(<Host source={source} />);
    openOn(source);
    // The user's key ends the bar's hold on its opening focus.
    press(field(), "Shift");
    focusOn(button("outside"));
    rerender(<Host />);
    expect(getSnapshot().openOn).toBeNull();
    expect(button("outside")).toHaveFocus();
  });
});

describe("options that read the DOM", () => {
  it("landOnMatch does nothing beside a source: Escape returns to the opener", () => {
    const landOnMatch = vi.fn(() => true);
    const source = sourceOver(textOf(20));
    const { rerender } = show(
      <Host source={source} landOnMatch={landOnMatch} />,
    );
    focusOn(button("outside"));
    openOn(source);
    press(field(), "Escape");
    expect(landOnMatch).not.toHaveBeenCalled();
    expect(button("outside")).toHaveFocus();

    // With one, Escape in the pane outside the bar would keep focus there.
    openOn(source);
    press(field(), "Shift");
    focusOn(pane());
    press(pane(), "Escape");
    expect(landOnMatch).not.toHaveBeenCalled();
    expect(button("outside")).toHaveFocus();

    rerender(<Host prose="needle" landOnMatch={landOnMatch} />);
    openOn(null);
    press(field(), "Escape");
    expect(landOnMatch).toHaveBeenCalledTimes(1);
  });

  it("watchProse asks a source scope for no prose", () => {
    const source = sourceOver(textOf(20));
    const { rerender } = show(<Host source={source} watchProse />);
    openOn(source);
    expect(status()).toHaveTextContent("1 of 20");
    press(field(), "Escape");
    rerender(<Host watchProse />);
    findInPage();
    expect(getSnapshot().openOn).toBeNull();
  });
});

function FileDialog({ source }: { source: LoggedSource }) {
  const [open, setOpen] = useState(true);
  const popup = useRef<HTMLDivElement>(null);
  return (
    <>
      <Host name="page" prose="needle page" />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          ref={popup}
          onKeyDown={(e) => {
            closeDialogFindOnEscape(e);
          }}
        >
          <DialogTitle className="pr-8">cap-diff.ts</DialogTitle>
          <DialogDescription>The whole file</DialogDescription>
          <DialogFile open={open} source={source} half={() => popup.current} />
        </DialogContent>
      </Dialog>
    </>
  );
}

function DialogFile({
  open,
  source,
  half,
}: {
  open: boolean;
  source: LoggedSource;
  half: () => HTMLElement | null;
}) {
  const find = useFindScope({
    scopeKey: "cap-diff.ts",
    available: open,
    rowPad: "px-4",
    half,
    source,
  });
  return (
    <>
      <button type="button">Copy file</button>
      <div
        ref={find.paneRef}
        tabIndex={-1}
        onKeyDown={find.onPaneKeyDown}
        data-testid="dialog pane"
      >
        {find.bar}
        <div ref={find.rootRef}>{source.lines[0]}</div>
      </div>
    </>
  );
}

describe("inside a dialog", () => {
  const dialog = () => screen.queryByRole("dialog", { name: "cap-diff.ts" });

  async function openDialog(source: LoggedSource) {
    show(<FileDialog source={source} />);
    await screen.findByText("mod+f");
    await waitFor(() =>
      expect(dialog()?.contains(document.activeElement)).toBe(true),
    );
  }

  it("answers at the dialog's level; Escape in the bar closes it, then the dialog", async () => {
    const source = sourceOver(textOf(20));
    await openDialog(source);
    act(() => {
      dispatchShortcut("find-in-page");
    });
    expect(pane("dialog").contains(bar())).toBe(true);
    await waitFor(() => expect(field()).toHaveFocus());
    type("needle");
    expect(
      within(pane("dialog")).getByRole("status", { hidden: true }),
    ).toHaveTextContent("1 of 20");
    expect(searchProse).not.toHaveBeenCalled();
    source.log.length = 0;

    const user = userEvent.setup();
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    expect(source.log).toEqual(["clear"]);
    expect(dialog()).not.toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(clears(source)).toBe(1);
  });

  it("the filter chord and F3 reach it, and Escape outside its pane closes the bar first", async () => {
    const source = sourceOver(textOf(20));
    await openDialog(source);
    const user = userEvent.setup();
    await user.keyboard("{Control>}f{/Control}");
    expect(pane("dialog").contains(bar())).toBe(true);
    act(() => setQuery("needle"));
    await user.keyboard("{F3}");
    expect(getSnapshot()).toMatchObject({ count: 20, current: 1 });
    focusOn(button("Copy file"));
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    expect(dialog()).not.toBeNull();
    expect(button("Copy file")).toHaveFocus();
  });
});
