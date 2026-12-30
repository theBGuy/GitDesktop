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
import { StrictMode } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import { GUIDE_SECTIONS } from "@/features/help/content";
import { GUIDE_GROUPS } from "@/features/help/guide-groups";
import { ORIGIN_PAGE } from "@/features/help/guide-origin";
import {
  GUIDE_BLOCK_SELECTOR,
  GUIDE_HEADING_SELECTOR,
} from "@/features/help/guide-outline";
import { HelpScreen } from "@/features/help/HelpScreen";
import { installFocusRescue } from "@/lib/focus-rescue";
import { dispatchAction, useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { type RepoTab, useUiStore } from "@/lib/stores/ui";
import { holdExitAnimations } from "./hold-exit-animations";
import { RecordingResizeObserver } from "./narrow-layout";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));

vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: () => true,
}));

// Windows off, so the native find-key guard never prevents a watched chord.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return false;
  },
}));

// ---- The guide's pages. The shipped bodies change, so what a case counts on is
// written here.

const OUTLINE = [
  { text: "First", level: 2 },
  { text: "Second", level: 2 },
  { text: "Second child", level: 3 },
  { text: "Third", level: 2 },
];
const CHANGES = `# Alpha title

Intro words above.

## First

**Lead one.** alpha body

## Second

quokka once

### Second child

child text

## Third

numbat text`;
const HISTORY = "# Beta title\n\n## Only\n\nbeta body";
const NO_HEADINGS = "# Gamma title\n\nJust text.";

const CHANGES_LABEL = "Changes, diffs & commits";
const HISTORY_LABEL = "History & git operations";

const shipped = GUIDE_SECTIONS.map((s) => s.body);
function setBody(id: string, body: string) {
  const section = GUIDE_SECTIONS.find((s) => s.id === id);
  if (!section) throw new Error(`no page ${id}`);
  section.body = body;
}

// ---- Layout, which jsdom does not do. Offsets follow each scroller's own
// `scrollTop`, and a detached scroller answers 0 as a browser's does.

const PANE = { top: 100, height: 500 };
const HEADING_AT = (i: number) => 200 + i * 400;
const BLOCK_AT = (i: number) => 60 + i * 130;
/** Every other scroller holds rows of this height. */
const ROW = 40;
const LIST = { top: 50, height: 200 };
/** How far the menu's opening zoom has got: 1 once it is over. */
let menuZoom = 1;

let width = 0;
let maxTop = Number.POSITIVE_INFINITY;
const tops = new WeakMap<Element, number>();
const scrollTopOf = Object.getOwnPropertyDescriptor(
  Element.prototype,
  "scrollTop",
) as PropertyDescriptor;

const inner = (at: number, height: number, from: Element | null) => {
  const box = from === reader() ? PANE : LIST;
  return new DOMRect(0, box.top + at - (from?.scrollTop ?? 0), 600, height);
};

function rectOf(el: Element): DOMRect {
  if (el === columns()) return new DOMRect(0, 40, width, 600);
  const main = el.closest("main");
  const page = main?.closest('[data-slot="scroll-area-viewport"]') ?? null;
  if (page && el !== main) {
    const at = (selector: string) =>
      Array.from(page.querySelectorAll(selector)).indexOf(el);
    if (el.tagName === "H1") return inner(24, 30, page);
    if (el.matches(GUIDE_HEADING_SELECTOR))
      return inner(HEADING_AT(at(GUIDE_HEADING_SELECTOR)), 20, page);
    if (el.matches(GUIDE_BLOCK_SELECTOR))
      return inner(BLOCK_AT(at(GUIDE_BLOCK_SELECTOR)), 20, page);
  }
  if (el === reader()) return new DOMRect(0, PANE.top, 600, PANE.height);
  const menu = el.closest("[role=menu]");
  if (menu) {
    const { top, height } = LIST;
    if (el === menu) return new DOMRect(0, top, 200, height * menuZoom);
    const i = Array.from(menu.children).indexOf(el);
    const from = i * ROW - menu.scrollTop;
    return new DOMRect(0, top + from * menuZoom, 200, ROW * menuZoom);
  }
  const list = el.closest("[role=listbox], nav[aria-labelledby]") ?? railList();
  if (el === list) return new DOMRect(0, LIST.top, 200, LIST.height);
  if (list?.contains(el) && el.tagName === "BUTTON") {
    const i = Array.from(list.querySelectorAll("button")).indexOf(
      el as HTMLButtonElement,
    );
    return inner(i * ROW, ROW, list);
  }
  return new DOMRect(0, 0, 0, 0);
}

/** Whether a row of a list scroller is wholly inside its box. */
function shown(row: Element, list: Element) {
  const at = row.getBoundingClientRect();
  const box = list.getBoundingClientRect();
  return at.top >= box.top && at.bottom <= box.bottom;
}

// ---- What is on screen.

const columns = () => document.querySelector("[data-focus-rescue]");
const reader = () =>
  document.querySelector<HTMLElement>("main:not([hidden])")?.parentElement ??
  null;
const rail = () => screen.getByRole("navigation", { name: "Guide sections" });
const railList = () =>
  document.querySelector('nav[aria-label="Guide sections"]')?.parentElement ??
  null;
const page = () => within(rail()).getByRole("button", { current: "page" });
const pick = (label: string) =>
  within(rail()).getByRole("button", { name: label });
const search = () =>
  screen.getByRole<HTMLInputElement>("combobox", { name: "Search the guide" });
const outline = () =>
  screen.queryByRole("navigation", { name: "On this page" });
const entries = () =>
  within(outline() as HTMLElement).getAllByRole<HTMLButtonElement>("button");
const row = () => screen.queryByRole("button", { name: /^On this page/ });
const bar = () => screen.queryByRole("search", { name: "Find in page" });
const options = () => screen.queryAllByRole("option");
const marked = () =>
  options().filter((o) => o.getAttribute("aria-selected") === "true");
const heading = (name: string) =>
  screen.getByRole("heading", { name, level: name.includes("child") ? 3 : 2 });
/** A page body of `n` level 2 headings, "H0" on. */
const many = (n: number) =>
  ["# Many", ...Array.from({ length: n }, (_, i) => `## H${i}`)].join("\n\n");
const topIn = (el: Element) => el.getBoundingClientRect().top - PANE.top;
const at = () => (reader() as HTMLElement).scrollTop;
const help = () => useUiStore.getState().view === "help";

/** The user's own scroll. */
function scrollTo(top: number) {
  const el = reader() as HTMLElement;
  act(() => {
    el.scrollTop = top;
    fireEvent.scroll(el);
  });
}
/** The event the browser sends, a frame later, for a scroll of ours. */
const echo = () => act(() => void fireEvent.scroll(reader() as HTMLElement));

function resize(to: number) {
  width = to;
  const target = columns() as Element;
  act(() => {
    for (const o of RecordingResizeObserver.made)
      if (!o.disconnected && o.observed.includes(target))
        o.callback(
          [
            {
              target,
              borderBoxSize: [{ inlineSize: to, blockSize: 600 }],
            } as unknown as ResizeObserverEntry,
          ],
          o as unknown as ResizeObserver,
        );
  });
}

const settle = (ms: number) =>
  act(() => new Promise<void>((done) => setTimeout(done, ms)));

// ---- The host: the app's own switch between the guide and the rest.

let settings = structuredClone(DEFAULT_SETTINGS);
let client: QueryClient;

function Host() {
  useHotkeysListener();
  const view = useUiStore((s) => s.view);
  return view === "help" ? <HelpScreen /> : <button type="button">Away</button>;
}

/** Another window's save. The query cache tells its observers a task later. */
async function setSettings(patch: Partial<typeof settings>) {
  settings = { ...settings, ...patch };
  client.setQueryData(settingsKeys.settings, settings);
  await settle(0);
}

const openGuide = () => act(() => useUiStore.getState().openHelp());
const leave = (patch: { repoTab?: RepoTab } = {}) =>
  act(() => useUiStore.setState({ view: "repo", ...patch }));

function draw({ from = "changes" as RepoTab, strict = false } = {}) {
  useUiStore.setState({ view: "repo", repoTab: from });
  useUiStore.getState().openHelp();
  const host = (
    <QueryClientProvider client={client}>
      <Host />
    </QueryClientProvider>
  );
  render(strict ? <StrictMode>{host}</StrictMode> : host);
  return userEvent.setup();
}

const toBody = () =>
  act(() => (document.activeElement as HTMLElement | null)?.blur());

let stopRescue = () => undefined as void;

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  setBody("changes", CHANGES);
  setBody("history", HISTORY);
  setBody("tasks", NO_HEADINGS);
  settings = structuredClone(DEFAULT_SETTINGS);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(settingsKeys.settings, settings);
  vi.mocked(loadSettings).mockImplementation(async () => settings);
  setPainterForTests(() => ({ paint: vi.fn(), clear: vi.fn() }));
  stopRescue = installFocusRescue();

  width = 0;
  maxTop = Number.POSITIVE_INFINITY;
  menuZoom = 1;
  RecordingResizeObserver.made = [];
  vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      return rectOf(this);
    },
  );
  Object.defineProperty(Element.prototype, "scrollTop", {
    configurable: true,
    get(this: Element) {
      return this.isConnected ? (tops.get(this) ?? 0) : 0;
    },
    set(this: Element, to: number) {
      tops.set(this, Math.min(Math.max(to, 0), maxTop));
    },
  });
});

afterEach(() => {
  stopRescue();
  resetFindStoreForTests();
  setPainterForTests(null);
  for (const [i, body] of shipped.entries()) GUIDE_SECTIONS[i].body = body;
  Object.defineProperty(Element.prototype, "scrollTop", scrollTopOf);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("the layout", () => {
  it.each([
    [959, "w-44", false],
    [960, "w-54", true],
    [1280, "w-54", true],
  ])(
    "at %i the page list is %s, the outline a column: %s",
    (w, list, column) => {
      width = w;
      draw();
      expect(railList()?.parentElement).toHaveClass(list);
      expect(outline() !== null).toBe(column);
      expect(row() !== null).toBe(!column);
      if (column) expect(outline()).toHaveClass("w-54");
    },
  );

  it("measures the box around all the columns", () => {
    width = 1000;
    draw();
    const box = columns() as Element;
    expect(box.contains(rail())).toBe(true);
    expect(box.contains(outline())).toBe(true);
    expect(box.contains(reader())).toBe(true);
    resize(959);
    expect(outline()).toBeNull();
    expect(row()).not.toBeNull();
    resize(960);
    expect(outline()).not.toBeNull();
    expect(row()).toBeNull();
  });

  it("keeps the search field out of the page list's scroller", () => {
    draw();
    expect(railList()).toHaveClass("overflow-y-auto");
    expect(railList()?.contains(search())).toBe(false);
    expect(rail()).not.toHaveClass("overflow-y-auto");
    expect(
      search().compareDocumentPosition(rail()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it.each([800, 1280])("a page with no heading has no outline at %i", (w) => {
    width = w;
    draw({ from: "tasks" });
    expect(screen.getByRole("main")).toHaveTextContent("Just text.");
    expect(outline()).toBeNull();
    expect(row()).toBeNull();
  });

  it.each([800, 1280])("a search has no outline at %i", async (w) => {
    width = w;
    const user = draw();
    await user.type(search(), "alpha");
    expect(outline()).toBeNull();
    expect(row()).toBeNull();
  });
});

describe("the page list", () => {
  it("names its five groups, and four with AI hidden", async () => {
    draw();
    const labels = () =>
      Array.from(rail().querySelectorAll("p"), (p) => p.textContent);
    expect(labels()).toEqual(GUIDE_GROUPS.map((g) => g.label));
    await setSettings({ hideAi: true });
    expect(labels()).toEqual(
      GUIDE_GROUPS.filter((g) => g.id !== "ai").map((g) => g.label),
    );
  });

  it("shows its open entry as the guide opens and after a result moves on", async () => {
    setBody("settings", "# Delta title\n\nwombat here");
    setBody("getting-started", "# Start\n\nbilby here");
    const user = draw({ from: "actions" });
    const list = railList() as HTMLElement;
    expect(page()).toHaveTextContent("Actions");
    expect(list.scrollTop).toBeGreaterThan(0);
    expect(shown(page(), list)).toBe(true);
    for (const [word, label] of [
      ["wombat", "Settings"],
      ["bilby", "Getting started"],
    ]) {
      await user.type(search(), `${word}{Enter}`);
      expect(page()).toHaveTextContent(label);
      expect(shown(page(), list)).toBe(true);
    }
  });

  it("a pick during a search clears it and shows the page at the top", async () => {
    const user = draw();
    scrollTo(300);
    await user.type(search(), "alpha");
    await user.click(pick(HISTORY_LABEL));
    expect(search()).toHaveValue("");
    expect(options()).toEqual([]);
    expect(page()).toHaveTextContent("History");
    expect(at()).toBe(0);
  });
});

describe("the outline", () => {
  beforeEach(() => {
    width = 1280;
  });

  it("lists the headings, level 3 indented, one of them a Tab stop", () => {
    draw();
    expect(entries().map((e) => e.textContent)).toEqual(
      OUTLINE.map((h) => h.text),
    );
    expect(entries().map((e) => e.classList.contains("pl-6"))).toEqual(
      OUTLINE.map((h) => h.level === 3),
    );
    expect(entries().map((e) => e.tabIndex)).toEqual([0, -1, -1, -1]);
    expect(within(outline() as HTMLElement).getByText("On this page")).toBe(
      outline()?.firstElementChild,
    );
  });

  it("arrows move focus alone, and Enter jumps", async () => {
    const user = draw();
    act(() => entries()[0].focus());
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(entries()[2]).toHaveFocus();
    expect(at()).toBe(0);
    await user.keyboard("{Enter}");
    expect(heading("Second child")).toHaveFocus();
    expect(heading("Second child")).toHaveAttribute("tabindex", "-1");
    expect(topIn(heading("Second child"))).toBe(16);
  });

  it.each(["press", "Space"])("a %s jumps", async (how) => {
    const user = draw();
    if (how === "press") await user.click(entries()[1]);
    else {
      act(() => entries()[1].focus());
      await user.keyboard(" ");
    }
    expect(heading("Second")).toHaveFocus();
    expect(topIn(heading("Second"))).toBe(16);
  });

  const current = () =>
    entries().flatMap((e) =>
      e.getAttribute("aria-current") === "location" ? [e.textContent] : [],
    );

  it("marks the heading being read, and none above the first", () => {
    draw();
    expect(current()).toEqual([]);
    scrollTo(HEADING_AT(0) - 33);
    expect(current()).toEqual([]);
    scrollTo(HEADING_AT(0) - 32);
    expect(current()).toEqual(["First"]);
    expect(entries()[0]).toHaveClass("border-primary", "font-medium");
    scrollTo(HEADING_AT(2) + 90);
    expect(current()).toEqual(["Second child"]);
  });

  it("keeps the current entry in view in its own scroller", () => {
    setBody("changes", many(12));
    draw();
    const nav = outline() as HTMLElement;
    scrollTo(HEADING_AT(11));
    expect(current()).toEqual(["H11"]);
    expect(nav.scrollTop).toBeGreaterThan(0);
    expect(shown(entries()[11], nav)).toBe(true);
    scrollTo(HEADING_AT(0));
    expect(shown(entries()[0], nav)).toBe(true);
  });

  it("goes back to its top above the first heading", () => {
    setBody("changes", many(12));
    draw();
    const nav = outline() as HTMLElement;
    scrollTo(HEADING_AT(11));
    expect(nav.scrollTop).toBeGreaterThan(0);
    scrollTo(0);
    expect(current()).toEqual([]);
    expect(nav.scrollTop).toBe(0);
  });

  it("is at its top on a page picked while a late heading was current", async () => {
    setBody("changes", many(12));
    setBody("history", many(12));
    const user = draw();
    scrollTo(HEADING_AT(11));
    expect(current()).toEqual(["H11"]);
    await user.click(pick(HISTORY_LABEL));
    expect(entries()).toHaveLength(12);
    expect(current()).toEqual([]);
    expect(outline()?.scrollTop).toBe(0);
  });

  it("holds a jump the page's end cut short until the user scrolls", async () => {
    maxTop = HEADING_AT(2);
    const user = draw();
    await user.click(entries()[3]);
    expect(at()).toBe(maxTop);
    expect(topIn(heading("Third"))).toBeGreaterThan(32);
    expect(heading("Third")).toHaveFocus();
    expect(current()).toEqual(["Third"]);
    echo();
    expect(current()).toEqual(["Third"]);
    // A new layout moves the offset without the user.
    maxTop -= 100;
    act(() => {
      const el = reader() as HTMLElement;
      el.scrollTop = maxTop;
      for (const o of RecordingResizeObserver.made)
        if (o.observed.includes(el)) o.fire(el);
    });
    echo();
    expect(current()).toEqual(["Third"]);
    scrollTo(maxTop - 2);
    expect(current()).toEqual(["Second"]);
  });

  it.each(["clientWidth", "clientHeight", "scrollHeight"] as const)(
    "keeps the hold through a scroll that a new %s brings, before its observer",
    async (size) => {
      maxTop = HEADING_AT(2);
      const user = draw();
      const el = reader() as HTMLElement;
      const sized = vi.spyOn(el, size, "get").mockReturnValue(700);
      await user.click(entries()[3]);
      sized.mockReturnValue(640);
      maxTop -= 100;
      scrollTo(maxTop);
      expect(current()).toEqual(["Third"]);
      act(() => {
        for (const o of RecordingResizeObserver.made)
          if (o.observed.includes(el)) o.fire(el);
      });
      expect(current()).toEqual(["Third"]);
      // The same event in the same layout is the user's.
      scrollTo(maxTop - 100);
      expect(current()).toEqual(["Second"]);
    },
  );

  it("drops the hold when the headings change", async () => {
    setBody(
      "changes",
      "# T\n\n{{ai}}\n## Gone\n{{/ai}}\n\n## Stays\n\ntext\n\n## Last\n\ntext",
    );
    maxTop = 0;
    const user = draw();
    // An entry that is still there afterwards, at another index.
    await user.click(entries()[1]);
    expect(current()).toEqual(["Stays"]);
    await setSettings({ hideAi: true });
    expect(entries().map((e) => e.textContent)).toEqual(["Stays", "Last"]);
    expect(current()).toEqual([]);
  });

  it("starts over on another page", async () => {
    const user = draw();
    act(() => entries()[0].focus());
    await user.keyboard("{ArrowDown}");
    scrollTo(HEADING_AT(3));
    await user.click(pick(HISTORY_LABEL));
    expect(entries().map((e) => [e.textContent, e.tabIndex])).toEqual([
      ["Only", 0],
    ]);
    expect(current()).toEqual([]);
  });
});

describe("the row under 960 px", () => {
  const items = () => screen.queryAllByRole("menuitem");
  const openMenu = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(row() as HTMLElement);
    await waitFor(() =>
      expect(screen.getByRole("menu").contains(document.activeElement)).toBe(
        true,
      ),
    );
  };

  it("sits below the find bar and above the text, naming the current heading", () => {
    draw();
    expect(row()).toHaveAccessibleName("On this page");
    scrollTo(HEADING_AT(1));
    expect(row()).toHaveAccessibleName("On this page Second");
    act(() => dispatchAction("find-in-page"));
    const parts = [bar(), row(), reader()] as Element[];
    const pane = rail().closest("[data-focus-rescue]")?.children[1] as Element;
    const order = parts.map((el) =>
      Array.from(pane.children).findIndex((c) => c.contains(el)),
    );
    expect(order).toEqual([0, 1, 2]);
  });

  it("shows the whole heading on hover only where it is cut", () => {
    draw();
    scrollTo(HEADING_AT(1));
    const label = within(row() as HTMLElement).getByText("Second");
    expect(label).toHaveClass("truncate");
    fireEvent.mouseOver(label);
    expect(label).not.toHaveAttribute("title");
    vi.spyOn(label, "scrollWidth", "get").mockReturnValue(400);
    fireEvent.mouseOut(label);
    fireEvent.mouseOver(label);
    expect(label).toHaveAttribute("title", "Second");
  });

  it("offers the same entries, the current one marked", async () => {
    const user = draw();
    scrollTo(HEADING_AT(1));
    await openMenu(user);
    expect(items().map((i) => i.textContent)).toEqual(
      OUTLINE.map((h) => h.text),
    );
    // The style keys on the attribute, whatever its value.
    expect(items().map((i) => i.hasAttribute("data-inset"))).toEqual(
      OUTLINE.map((h) => h.level === 3),
    );
    expect(items().map((i) => i.getAttribute("aria-current"))).toEqual([
      null,
      "location",
      null,
      null,
    ]);
  });

  it("opens scrolled to the current entry, moving nothing else, and only then", async () => {
    setBody("changes", many(12));
    const user = draw();
    scrollTo(HEADING_AT(11));
    const top = at();
    await openMenu(user);
    const menu = screen.getByRole("menu");
    const focused = document.activeElement;
    const laidOut = () =>
      act(() => {
        for (const o of RecordingResizeObserver.made)
          if (!o.disconnected && o.observed.includes(menu)) o.fire(menu);
      });
    expect(menu.scrollTop).toBe(0);
    menuZoom = 0.95;
    laidOut();
    // The last row's bottom on the menu's, once the zoom is over.
    expect(menu.scrollTop).toBeCloseTo(12 * ROW - LIST.height, 0);
    expect(document.activeElement).toBe(focused);
    expect(menu.querySelector("[data-highlighted]")).toBeNull();
    expect(at()).toBe(top);
    // A later layout, a window resize for one, leaves the user's scroll alone.
    menu.scrollTop = 0;
    laidOut();
    expect(menu.scrollTop).toBe(0);
  });

  it.each(["{Enter}", " ", "{ArrowDown}", "{ArrowUp}"])(
    "opened with %j it starts on the current entry",
    async (key) => {
      const user = draw();
      scrollTo(HEADING_AT(1));
      act(() => row()?.focus());
      await user.keyboard(key);
      await waitFor(() => expect(items()[1]).toHaveFocus());
      await settle(50);
      expect(items()[1]).toHaveFocus();
      expect(items().map((i) => i.hasAttribute("data-highlighted"))).toEqual([
        false,
        true,
        false,
        false,
      ]);
      await user.keyboard("{ArrowDown}");
      expect(items()[2]).toHaveFocus();
      // Only the opening's own focus is moved.
      await user.keyboard("{Home}");
      expect(items()[0]).toHaveFocus();
    },
  );

  it("opened from the keyboard with no current heading it starts on the first", async () => {
    const user = draw();
    act(() => row()?.focus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(items()[0]).toHaveFocus());
    await settle(50);
    expect(items()[0]).toHaveFocus();
  });

  it("opened by a press it keeps focus on itself, then on a hovered entry", async () => {
    const user = draw();
    scrollTo(HEADING_AT(1));
    await openMenu(user);
    await settle(50);
    expect(screen.getByRole("menu")).toHaveFocus();
    await user.hover(items()[3]);
    expect(items()[3]).toHaveFocus();
  });

  it("a pick lands on its heading, and focus is still there without the menu", async () => {
    const user = draw();
    await openMenu(user);
    await user.click(items()[2]);
    expect(topIn(heading("Second child"))).toBe(16);
    expect(heading("Second child")).toHaveFocus();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settle(50);
    expect(heading("Second child")).toHaveFocus();
    expect(row()).toHaveAccessibleName("On this page Second child");
  });

  it("Escape closes the menu alone, back on the row, after a pick as well", async () => {
    const user = draw();
    for (const before of ["nothing", "a pick"]) {
      if (before === "a pick") {
        await openMenu(user);
        await user.click(items()[0]);
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      }
      await openMenu(user);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      await waitFor(() => expect(row()).toHaveFocus());
      expect(help()).toBe(true);
    }
  });

  it("a key still held from opening the menu picks nothing", async () => {
    const user = draw();
    act(() => row()?.focus());
    await user.keyboard("{Enter>}");
    await waitFor(() => expect(items()[0]).toHaveFocus());
    fireEvent.keyDown(items()[0], { key: "Enter", repeat: true });
    expect(screen.queryByRole("menu")).not.toBeNull();
    expect(at()).toBe(0);
  });

  it("nor does it where the menu starts on the current entry", async () => {
    const user = draw();
    scrollTo(HEADING_AT(1));
    act(() => row()?.focus());
    await user.keyboard("{Enter>}");
    await waitFor(() => expect(items()[1]).toHaveFocus());
    fireEvent.keyDown(items()[1], { key: "Enter", repeat: true });
    expect(screen.queryByRole("menu")).not.toBeNull();
    expect(items()[1]).toHaveFocus();
    expect(at()).toBe(HEADING_AT(1));
  });

  it("an outside press keeps what was pressed", async () => {
    const user = draw();
    await openMenu(user);
    await user.click(search());
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await settle(50);
    expect(search()).toHaveFocus();
  });
});

describe("focus when the width moves the outline", () => {
  it("goes from a column entry to the box around the columns", async () => {
    width = 1280;
    draw();
    act(() => entries()[1].focus());
    resize(900);
    await waitFor(() => expect(columns()).toHaveFocus());
  });

  it("goes from the closed row there too", async () => {
    width = 900;
    draw();
    act(() => row()?.focus());
    resize(1280);
    await waitFor(() => expect(columns()).toHaveFocus());
  });

  it.each([
    ["the window widens", "changes", () => resize(1280)],
    ["Hide AI takes the page", "agent", () => setSettings({ hideAi: true })],
  ] as const)(
    "goes from the row's open menu there when %s",
    async (_, from, go) => {
      setBody("agent", "# Agent\n\n## One\n\ntext");
      setBody("getting-started", "# Start\n\n## Two\n\ntext");
      width = 900;
      const user = draw({ from });
      await user.click(row() as HTMLElement);
      await waitFor(() =>
        expect(screen.getByRole("menu").contains(document.activeElement)).toBe(
          true,
        ),
      );
      await go();
      expect(columns()).toHaveFocus();
      expect(screen.queryByRole("menu")).toBeNull();
      await settle(250);
      expect(columns()).toHaveFocus();
    },
  );

  it("leaves a picked heading its focus when the window widens at once", async () => {
    width = 900;
    const user = draw();
    await user.click(row() as HTMLElement);
    const third = await screen.findByRole("menuitem", { name: "Third" });
    // Its exit animation keeps the menu, and the row's hold on focus, in place.
    holdExitAnimations();
    await user.click(third);
    expect(screen.queryByRole("menu")).not.toBeNull();
    resize(1280);
    expect(row()).toBeNull();
    expect(heading("Third")).toHaveFocus();
    await settle(250);
    expect(heading("Third")).toHaveFocus();
  });
});

describe("the search", () => {
  /** `n` paragraphs that hold a word no page has. */
  const quolls = (n: number) =>
    ["# Many", ...Array.from({ length: n }, (_, i) => `quoll ${i}`)].join(
      "\n\n",
    );

  it("replaces the page and keeps focus and text in the field", async () => {
    const user = draw();
    expect(search()).toHaveAttribute("aria-expanded", "false");
    expect(search()).not.toHaveAttribute("aria-controls");
    expect(search()).toHaveAttribute("aria-autocomplete", "list");
    await user.type(search(), "alpha");
    expect(screen.queryByRole("main")).toBeNull();
    expect(search()).toHaveFocus();
    expect(search()).toHaveValue("alpha");
    const list = screen.getByRole("listbox", { name: "Search results" });
    expect(search()).toHaveAttribute("aria-expanded", "true");
    expect(search()).toHaveAttribute("aria-controls", list.id);
    expect(search()).toHaveAttribute("aria-activedescendant", options()[0].id);
    expect(options()[0]).toHaveAttribute("aria-selected", "true");
  });

  it.each([
    [1, "1 match", 1],
    [2, "2 matches", 2],
    [50, "50 matches", 50],
    [51, "Best 50 of 51 matches", 50],
    [400, "Best 50 of 400 matches", 50],
  ])("%i matches read %j, on screen and spoken", async (n, line, rows) => {
    setBody("changes", quolls(n));
    draw();
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(/^$/);
    fireEvent.change(search(), { target: { value: "quoll" } });
    expect(screen.getAllByText(line)).toHaveLength(2);
    expect(status).toHaveTextContent(line);
    expect(options()).toHaveLength(rows);
  });

  it.each(["zebrafish", "zebra.*", "zebra["])(
    "%j says nothing matches",
    async (query) => {
      draw();
      fireEvent.change(search(), { target: { value: query } });
      const line = "Nothing in the guide matches. Try fewer words.";
      expect(screen.getAllByText(line)).toHaveLength(2);
      expect(screen.getByRole("status")).toHaveTextContent(line);
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(search()).toHaveAttribute("aria-expanded", "false");
      expect(search()).not.toHaveAttribute("aria-activedescendant");
      fireEvent.keyDown(search(), { key: "Enter" });
      expect(search()).toHaveValue(query);
    },
  );

  it.each(["   ", " - "])("%j searches for nothing", (query) => {
    draw();
    fireEvent.change(search(), { target: { value: query } });
    expect(screen.getByRole("main")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/^$/);
  });

  it("marks the matched words by weight", () => {
    draw();
    fireEvent.change(search(), { target: { value: "QUOKKA" } });
    const mark = within(options()[0]).getByText("quokka");
    expect(mark.tagName).toBe("MARK");
    expect(mark).toHaveClass("font-semibold");
    expect(options()[0]).toHaveTextContent(`Second${CHANGES_LABEL}quokka once`);
  });

  it("the arrows move one marked row, stopping at both ends", async () => {
    setBody("changes", quolls(8));
    const user = draw();
    await user.type(search(), "quoll");
    const list = screen.getByRole("listbox");
    const index = () => options().indexOf(marked()[0]);
    await user.keyboard("{ArrowUp}");
    expect(index()).toBe(0);
    await user.keyboard("{ArrowDown}".repeat(12));
    expect(marked()).toHaveLength(1);
    expect(index()).toBe(7);
    expect(search()).toHaveAttribute("aria-activedescendant", marked()[0].id);
    expect(search()).toHaveFocus();
    expect(list.scrollTop).toBeGreaterThan(0);
    expect(shown(marked()[0], list)).toBe(true);
    await user.keyboard("{ArrowUp}");
    expect(index()).toBe(6);
    // A new query starts over.
    await user.type(search(), " 3");
    expect(index()).toBe(0);
  });

  it("reads one clamped cursor when the list shrinks under it", async () => {
    setBody("changes", "# T\n\nquoll one\n\nquoll two");
    setBody("agent", quolls(4));
    const user = draw();
    await user.type(search(), "quoll");
    await user.keyboard("{ArrowDown}".repeat(9));
    expect(options()).toHaveLength(6);
    expect(options().indexOf(marked()[0])).toBe(5);
    await setSettings({ hideAi: true });
    expect(options()).toHaveLength(2);
    expect(marked()).toEqual([options()[1]]);
    expect(search()).toHaveAttribute("aria-activedescendant", options()[1].id);
    await user.keyboard("{Enter}");
    expect(screen.getByText("quoll two")).toHaveFocus();
  });

  it("a press off the rows leaves focus in the field", async () => {
    const user = draw();
    await user.type(search(), "alpha");
    await user.pointer({
      target: screen.getByRole("listbox"),
      keys: "[MouseLeft]",
    });
    expect(search()).toHaveFocus();
    expect(options()[0].tabIndex).toBe(-1);
  });

  it.each([
    ["the count", "alpha", /^\d+ matches$/],
    ["the no-match line", "zebrafish", /^Nothing in the guide matches/],
  ])("a press on %s leaves focus in the field", async (_, query, line) => {
    const user = draw();
    await user.type(search(), query);
    const drawn = screen
      .getAllByText(line)
      .filter((el) => el.getAttribute("role") !== "status");
    expect(drawn).toHaveLength(1);
    await user.click(drawn[0]);
    expect(search()).toHaveFocus();
  });

  it("has a Clear button while it holds text, which hands focus to the field", async () => {
    const user = draw();
    const clear = () => screen.queryByRole("button", { name: "Clear search" });
    expect(clear()).toBeNull();
    await user.type(search(), "alpha");
    await user.click(clear() as HTMLElement);
    expect(search()).toHaveValue("");
    expect(search()).toHaveFocus();
    expect(clear()).toBeNull();
    expect(screen.getByRole("main")).toBeInTheDocument();
  });

  it("finds a shortcut by the keys it is bound to now", async () => {
    setBody("changes", "# T\n\nPress {{kbd:command-palette}} for a bilby.");
    draw();
    act(() => search().focus());
    await setSettings({ hotkeys: { "command-palette": "f8" } });
    fireEvent.change(search(), { target: { value: "f8 bilby" } });
    expect(options()).toHaveLength(1);
    expect(options()[0]).toHaveTextContent("Press F8 for a bilby.");
  });
});

describe("opening a result", () => {
  it.each(["Enter", "a press"])("with %s lands on a block", async (how) => {
    const user = draw({ from: "history" });
    scrollTo(100);
    await user.type(search(), "quokka");
    if (how === "Enter") await user.keyboard("{Enter}");
    else await user.click(options()[0]);
    expect(search()).toHaveValue("");
    expect(page()).toHaveTextContent("Changes");
    const block = screen.getByText("quokka once");
    expect(block).toHaveFocus();
    expect(block).toHaveAttribute("tabindex", "-1");
    expect(topIn(block)).toBe(16);
  });

  it("on the open page lands there too, its heading current", async () => {
    width = 1280;
    const user = draw();
    scrollTo(900);
    await user.type(search(), "quokka{Enter}");
    const block = screen.getByText("quokka once");
    expect(block).toHaveFocus();
    expect(topIn(block)).toBe(16);
    expect(entries()[1]).toHaveAttribute("aria-current", "location");
    echo();
    expect(entries()[1]).toHaveAttribute("aria-current", "location");
  });

  it("lands on a heading, and on a page's own title", async () => {
    const user = draw({ from: "tasks" });
    await user.type(search(), "second child{Enter}");
    expect(heading("Second child")).toHaveFocus();
    expect(topIn(heading("Second child"))).toBe(16);
    await user.type(search(), "beta title{Enter}");
    const title = screen.getByRole("heading", { level: 1 });
    expect(title).toHaveTextContent("Beta title");
    expect(title).toHaveFocus();
    expect(at()).toBe(0);
  });

  it("lands once: a later search closed returns to the reader's offset", async () => {
    const user = draw();
    await user.type(search(), "quokka{Enter}");
    expect(screen.getByText("quokka once")).toHaveFocus();
    scrollTo(5);
    await user.type(search(), "beta");
    await user.keyboard("{Escape}");
    expect(at()).toBe(5);
    expect(search()).toHaveFocus();
  });

  it("goes as near as the page's end allows", async () => {
    maxTop = 300;
    const user = draw({ from: "history" });
    await user.type(search(), "numbat text{Enter}");
    expect(at()).toBe(300);
    expect(screen.getByText("numbat text")).toHaveFocus();
  });

  it("a block above the first heading leaves no heading current", async () => {
    width = 1280;
    const user = draw({ from: "history" });
    await user.type(search(), "intro words{Enter}");
    expect(screen.getByText("Intro words above.")).toHaveFocus();
    expect(outline()?.querySelector("[aria-current]")).toBeNull();
  });

  it("takes no held, chorded or composing Enter", async () => {
    const user = draw();
    fireEvent.change(search(), { target: { value: "quokka" } });
    for (const init of [
      { repeat: true },
      { isComposing: true },
      { keyCode: 229 },
    ])
      expect(fireEvent.keyDown(search(), { key: "Enter", ...init })).toBe(true);
    act(() => search().focus());
    await user.keyboard("{Control>}{Enter}{/Control}{Alt>}{Enter}{/Alt}");
    expect(search()).toHaveValue("quokka");
    expect(options()).toHaveLength(1);
  });
});

describe("the place", () => {
  it.each(Object.entries(ORIGIN_PAGE))(
    "from %s the guide opens on %s",
    (origin, id) => {
      const view = ["welcome", "settings", "explore", "mywork"].includes(origin)
        ? { view: origin as "welcome" }
        : { view: "repo" as const, repoTab: origin as RepoTab };
      draw();
      act(() => useUiStore.setState(view));
      openGuide();
      const label = GUIDE_SECTIONS.find((s) => s.id === id)?.label ?? "";
      expect(page()).toHaveTextContent(label);
      expect(at()).toBe(0);
    },
  );

  it.each([
    ["Back", () => screen.getByRole("button", { name: "Back" }).click()],
    ["Escape", () => void fireEvent.keyDown(document.body, { key: "Escape" })],
    ["Settings", () => useUiStore.getState().openSettings()],
    ["a repository view", () => useUiStore.setState({ view: "repo" })],
  ])("left by %s, it comes back as it was", (_, go) => {
    draw();
    act(() => pick(HISTORY_LABEL).click());
    scrollTo(240);
    act(go);
    expect(screen.queryByRole("main")).toBeNull();
    leave();
    openGuide();
    expect(page()).toHaveTextContent("History");
    expect(at()).toBe(240);
  });

  it.each([
    ["row", 900],
    ["column", 1280],
  ])("is restored with the outline's %s in place", (_, w) => {
    width = w;
    draw();
    scrollTo(240);
    leave();
    const written: boolean[] = [];
    const { get, set } = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "scrollTop",
    ) as Required<PropertyDescriptor>;
    Object.defineProperty(Element.prototype, "scrollTop", {
      configurable: true,
      get,
      set(this: Element, to: number) {
        if (this === reader()) written.push((row() ?? outline()) !== null);
        set.call(this, to);
      },
    });
    openGuide();
    expect(at()).toBe(240);
    expect(written).toEqual([true]);
  });

  it("another origin opens its own page at the top, even the one last read", () => {
    draw();
    act(() => pick(HISTORY_LABEL).click());
    scrollTo(240);
    leave({ repoTab: "history" });
    openGuide();
    expect(page()).toHaveTextContent("History");
    expect(at()).toBe(0);
  });

  it("left during a search, it comes back without the query", async () => {
    const user = draw();
    scrollTo(333);
    await user.type(search(), "beta");
    leave();
    openGuide();
    expect(search()).toHaveValue("");
    expect(page()).toHaveTextContent("Changes");
    expect(at()).toBe(333);
  });

  it("Escape out of a search returns to the offset", async () => {
    const user = draw();
    scrollTo(333);
    await user.type(search(), "beta");
    await user.keyboard("{Escape}");
    expect(at()).toBe(333);
  });

  it("another page starts at the top, and so does the way back to it", async () => {
    const user = draw();
    scrollTo(333);
    await user.click(pick(HISTORY_LABEL));
    expect(at()).toBe(0);
    scrollTo(80);
    await user.click(pick(CHANGES_LABEL));
    expect(at()).toBe(0);
  });

  it("an AI page hidden since opens the origin's page at the top", async () => {
    draw();
    act(() => pick("Agent sessions").click());
    scrollTo(200);
    leave();
    await setSettings({ hideAi: true });
    openGuide();
    expect(page()).toHaveTextContent("Changes");
    expect(at()).toBe(0);
  });

  it("an AI page hidden while open gives way to the origin's", async () => {
    draw();
    act(() => pick("Agent sessions").click());
    scrollTo(200);
    await setSettings({ hideAi: true });
    expect(page()).toHaveTextContent("Changes");
    expect(at()).toBe(0);
  });

  it("the page that took over stays when AI is shown again", async () => {
    draw();
    act(() => pick("Agent sessions").click());
    await setSettings({ hideAi: true });
    scrollTo(120);
    await setSettings({ hideAi: false });
    expect(pick("Agent sessions")).toBeInTheDocument();
    expect(page()).toHaveTextContent("Changes");
    expect(at()).toBe(120);
  });

  it("survives StrictMode's second mount", () => {
    useUiStore.setState({
      guideOrigin: "changes",
      guidePlace: { page: "history", scrollTop: 77 },
    });
    draw({ strict: true });
    expect(page()).toHaveTextContent("History");
    expect(at()).toBe(77);
    leave();
    expect(useUiStore.getState().guidePlace).toEqual({
      page: "history",
      scrollTop: 77,
    });
  });
});

describe("the filter chord", () => {
  const chord = "{Control>}f{/Control}";

  it.each([
    ["the page list", () => page()],
    ["the outline", () => entries()[1]],
    ["the header", () => screen.getByRole("button", { name: "Back" })],
    ["the page's body", () => document.body],
  ])("from %s focuses the field and selects its text", async (_, from) => {
    width = 1280;
    const user = draw();
    fireEvent.change(search(), { target: { value: " -  " } });
    if (from() === document.body) toBody();
    else act(() => from().focus());
    await user.keyboard(chord);
    expect(search()).toHaveFocus();
    expect([search().selectionStart, search().selectionEnd]).toEqual([0, 4]);
    expect(bar()).toBeNull();
  });

  it.each([
    ["the text", () => reader()],
    ["the row", () => row()],
  ])("from %s opens Find", async (_, from) => {
    const user = draw();
    const el = from() as HTMLElement;
    el.tabIndex = 0;
    act(() => el.focus());
    await user.keyboard(chord);
    expect(bar()).not.toBeNull();
  });

  it.each(["", "  ", " - "])(
    "in the field holding %j opens Find",
    async (text) => {
      const user = draw();
      fireEvent.change(search(), { target: { value: text } });
      act(() => search().focus());
      await user.keyboard(chord);
      expect(bar()).not.toBeNull();
    },
  );

  it("in the field during a search selects its text, and Find stays shut", async () => {
    const user = draw();
    await user.type(search(), "alpha");
    await user.keyboard(chord);
    expect(bar()).toBeNull();
    expect([search().selectionStart, search().selectionEnd]).toEqual([0, 5]);
    act(() => void dispatchAction("find-in-page"));
    expect(bar()).toBeNull();
    toBody();
    await user.keyboard("{F3}");
    expect(bar()).toBeNull();
  });

  it("unbound does nothing, and a bare key types in the field", async () => {
    await setSettings({ hotkeys: { "focus-filter": null } });
    const user = draw();
    toBody();
    await user.keyboard(chord);
    expect(search()).not.toHaveFocus();
    expect(bar()).toBeNull();
    await setSettings({ hotkeys: { "focus-filter": "j" } });
    await user.keyboard("j");
    expect(search()).toHaveFocus();
    await user.keyboard("j");
    expect(search()).toHaveValue("j");
    expect(bar()).toBeNull();
  });

  it("an open find bar closes as a search starts, focus still in the field", async () => {
    const user = draw();
    act(() => void dispatchAction("find-in-page"));
    expect(bar()).not.toBeNull();
    await user.click(search());
    await user.keyboard("a");
    expect(bar()).toBeNull();
    expect(search()).toHaveFocus();
    expect(search()).toHaveValue("a");
  });
});

describe("Escape", () => {
  it.each(["alpha", "  "])(
    "in the field holding %j clears it, then closes",
    async (text) => {
      const user = draw();
      fireEvent.change(search(), { target: { value: text } });
      act(() => search().focus());
      await user.keyboard("{Escape}");
      expect(search()).toHaveValue("");
      expect(search()).toHaveFocus();
      expect(help()).toBe(true);
      await user.keyboard("{Escape}");
      expect(help()).toBe(false);
    },
  );

  it.each([
    ["the page list", () => page()],
    ["the header", () => screen.getByRole("button", { name: "Back" })],
    ["the page's body", () => document.body],
  ])("from %s clears a search and leaves focus there", async (_, from) => {
    const user = draw();
    await user.type(search(), "alpha");
    if (from() === document.body) toBody();
    else act(() => from().focus());
    await user.keyboard("{Escape}");
    expect(search()).toHaveValue("");
    expect(from()).toHaveFocus();
    expect(help()).toBe(true);
    await user.keyboard("{Escape}");
    expect(help()).toBe(false);
  });

  const inert = [
    ["held", { repeat: true }],
    ["composing", { isComposing: true }],
    ["the input method's", { keyCode: 229 }],
  ] as const;

  it.each(inert)("%s does nothing, in the field and out of it", (_, init) => {
    draw();
    for (const text of ["alpha", ""]) {
      fireEvent.change(search(), { target: { value: text } });
      for (const el of [search(), document.body]) {
        act(() => el.focus());
        fireEvent.keyDown(el, { key: "Escape", ...init });
        expect(help()).toBe(true);
        expect(search()).toHaveValue(text);
      }
    }
  });

  it("on the Clear button clears and hands the field the focus", async () => {
    const user = draw();
    await user.type(search(), "alpha");
    await user.tab();
    const clear = screen.getByRole("button", { name: "Clear search" });
    expect(clear).toHaveFocus();
    for (const [, init] of inert) {
      fireEvent.keyDown(clear, { key: "Escape", ...init });
      expect(search()).toHaveValue("alpha");
      expect(clear).toHaveFocus();
    }
    await user.keyboard("{Escape}");
    expect(search()).toHaveValue("");
    expect(search()).toHaveFocus();
    expect(help()).toBe(true);
  });

  it("with a find bar open closes the guide from the empty field", async () => {
    const user = draw();
    act(() => void dispatchAction("find-in-page"));
    await user.click(search());
    expect(bar()).not.toBeNull();
    await user.keyboard("{Escape}");
    expect(help()).toBe(false);
  });

  it("on the row closes an open find bar, not the guide", async () => {
    const user = draw();
    act(() => void dispatchAction("find-in-page"));
    act(() => row()?.focus());
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
    expect(help()).toBe(true);
  });
});
