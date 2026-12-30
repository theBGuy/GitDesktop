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
/** From one heading to the next: what another width changes. */
let gapOf = () => 400;
const HEADING_AT = (i: number) => 200 + i * gapOf();
const BLOCK_AT = (i: number) => 60 + i * 130;
/** Every other scroller holds rows of this height. */
const ROW = 40;
const LIST = { top: 50, height: 200 };
/** How far each letter of a block pushes the next one down; 0 is one line. */
let perLetter = 0;
/** How far the menu's opening zoom has got: 1 once it is over. */
let menuZoom = 1;

let width = 0;
let maxTop = Number.POSITIVE_INFINITY;
/** Whether the page ends with its last stretch, in place of at `maxTop`. */
let pageEnds = false;
/** The page zoom of a WebKit that cuts what it is told to scroll to: to a whole
 *  number, and once zoomed to a whole number again. Null cuts nothing. */
let cutZoom: number | null = null;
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
  if (page && el === main) {
    const n = page.querySelectorAll(GUIDE_HEADING_SELECTOR).length;
    return inner(0, n > 0 ? HEADING_AT(n) : gapOf(), page);
  }
  if (page) {
    const at = (selector: string) =>
      Array.from(page.querySelectorAll(selector)).indexOf(el);
    if (el.tagName === "H1") return inner(24, 30, page);
    if (el.matches(GUIDE_HEADING_SELECTOR))
      return inner(HEADING_AT(at(GUIDE_HEADING_SELECTOR)), 20, page);
    if (el.matches(GUIDE_BLOCK_SELECTOR)) {
      const height = 20 + (el.textContent ?? "").length * perLetter;
      return inner(BLOCK_AT(at(GUIDE_BLOCK_SELECTOR)), height, page);
    }
  }
  if (el === reader()) return new DOMRect(0, PANE.top, 600, PANE.height);
  const menu = el.closest("[role=menu]");
  if (menu) {
    const { top, height } = LIST;
    if (el === menu) return new DOMRect(0, top, 200, height * menuZoom);
    const i = Array.from(menu.querySelectorAll("[role=menuitem]")).indexOf(el);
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

/** The line of a match, as far down its block as the text before it. */
function lineOf(match: Range): DOMRect {
  // What it was in has been replaced; both engines answer zeros.
  if (match.collapsed) return new DOMRect(0, 0, 0, 0);
  const block = match.startContainer.parentElement?.closest(
    GUIDE_BLOCK_SELECTOR,
  ) as Element;
  const before = document.createRange();
  before.setStart(block, 0);
  before.setEnd(match.startContainer, match.startOffset);
  const { top } = block.getBoundingClientRect();
  return new DOMRect(0, top + before.toString().length * perLetter, 50, 20);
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
/** A pane of this height, whose page ends with its last stretch. */
function setPane(height: number) {
  PANE.height = height;
  pageEnds = true;
}
/** How far `el` scrolls, by the headings drawn in it now. */
function endOf(el: Element) {
  if (!pageEnds || el !== reader()) return maxTop;
  const n = el.querySelectorAll(GUIDE_HEADING_SELECTOR).length;
  return Math.max(HEADING_AT(n) - PANE.height, 0);
}
/** What the browser delivers once `el` has a new layout. */
const relaid = (el: Element) =>
  act(() => {
    for (const o of RecordingResizeObserver.made)
      if (!o.disconnected && o.observed.includes(el)) o.fire(el);
  });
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

/** A window of another height, the width as it was. */
function setListHeight(list: Element, height: number) {
  LIST.height = height;
  relaid(list);
}
const watching = (el: Element) =>
  RecordingResizeObserver.made.filter(
    (o) => !o.disconnected && o.observed.includes(el),
  );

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
  PANE.height = 500;
  maxTop = Number.POSITIVE_INFINITY;
  pageEnds = false;
  cutZoom = null;
  LIST.height = 200;
  menuZoom = 1;
  perLetter = 0;
  gapOf = () => 400;
  RecordingResizeObserver.made = [];
  vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      return rectOf(this);
    },
  );
  // jsdom has none.
  Range.prototype.getBoundingClientRect = function () {
    return lineOf(this);
  };
  Object.defineProperty(Element.prototype, "scrollTop", {
    configurable: true,
    get(this: Element) {
      return this.isConnected ? (tops.get(this) ?? 0) : 0;
    },
    set(this: Element, to: number) {
      const cut = cutZoom ? Math.trunc(Math.trunc(to) * cutZoom) / cutZoom : to;
      tops.set(this, Math.min(Math.max(cut, 0), endOf(this)));
    },
  });
});

afterEach(() => {
  stopRescue();
  resetFindStoreForTests();
  setPainterForTests(null);
  for (const [i, body] of shipped.entries()) GUIDE_SECTIONS[i].body = body;
  Object.defineProperty(Element.prototype, "scrollTop", scrollTopOf);
  Reflect.deleteProperty(Range.prototype, "getBoundingClientRect");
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

  it("keeps its open entry in view when the width folds the outline", () => {
    width = 900;
    draw({ from: "tasks" });
    const list = railList() as HTMLElement;
    for (const to of [1280, 900]) {
      list.scrollTop = 0;
      expect(shown(page(), list)).toBe(false);
      resize(to);
      expect(shown(page(), list)).toBe(true);
    }
  });

  it("keeps its open entry in view in a lower window", () => {
    draw({ from: "actions" });
    const list = railList() as HTMLElement;
    expect(list.scrollTop).toBeGreaterThan(0);
    setListHeight(list, 120);
    expect(shown(page(), list)).toBe(true);
    leave();
    expect(watching(list)).toEqual([]);
  });

  it("keeps the entry in focus in view there, before the open one", () => {
    draw({ from: "actions" });
    const list = railList() as HTMLElement;
    const last = within(rail()).getAllByRole("button").at(-1) as HTMLElement;
    act(() => last.focus());
    list.scrollTop += last.getBoundingClientRect().bottom - LIST.top - 200;
    setListHeight(list, 120);
    expect(shown(last, list)).toBe(true);
    expect(shown(page(), list)).toBe(false);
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

  it("nests the level 3 headings in a list inside their level 2 one's item", () => {
    setBody("changes", `# T\n\n### Early\n\n${CHANGES}`);
    draw();
    const nav = within(outline() as HTMLElement);
    const itemOf = (name: string) =>
      nav.getByRole("button", { name }).closest("li") as HTMLElement;
    const [top, nested, ...more] = nav.getAllByRole("list");
    expect(more).toEqual([]);
    expect(Array.from(top.children)).toEqual(
      ["Early", "First", "Second", "Third"].map(itemOf),
    );
    expect(Array.from(nested.children)).toEqual([itemOf("Second child")]);
    expect(nested.parentElement).toBe(itemOf("Second"));
  });

  it("arrows go from an entry into its nested ones and out again", async () => {
    const user = draw();
    act(() => entries()[1].focus());
    for (const [key, i] of [
      ["Down", 2],
      ["Down", 3],
      ["Up", 2],
      ["Up", 1],
    ] as const) {
      await user.keyboard(`{Arrow${key}}`);
      expect(entries()[i]).toHaveFocus();
      expect(entries().filter((e) => e.tabIndex === 0)).toEqual([entries()[i]]);
    }
  });

  describe("when Hide AI takes an entry out", () => {
    const later = Array.from({ length: 12 }, (_, i) => `## H${i}`);
    const entry = (name: string) =>
      within(outline() as HTMLElement).getByRole("button", { name });
    beforeEach(() => {
      const parts = ["# T", "## One", "{{ai}}\n## Gone\n{{/ai}}", ...later];
      setBody("changes", parts.join("\n\n"));
    });

    it("a later one in focus keeps the focus, its text and the Tab stop", async () => {
      const user = draw();
      act(() => entry("H0").focus());
      await setSettings({ hideAi: true });
      expect(entries()).toHaveLength(13);
      expect(entry("H0")).toHaveFocus();
      expect(entry("H0").tabIndex).toBe(0);
      await user.keyboard("{Enter}");
      expect(heading("H0")).toHaveFocus();
    });

    it("its own focus goes to the box around the columns, and the outline follows the text again", async () => {
      draw();
      act(() => entry("Gone").focus());
      await setSettings({ hideAi: true });
      await waitFor(() => expect(columns()).toHaveFocus());
      scrollTo(HEADING_AT(12));
      expect(current()).toEqual(["H11"]);
      expect(shown(entry("H11"), outline() as HTMLElement)).toBe(true);
    });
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

  it.each([
    ["to the text", () => heading("H11").focus()],
    ["to the page", () => (document.activeElement as HTMLElement).blur()],
  ])("shows the current entry once focus leaves it %s", (_, go) => {
    setBody("changes", many(12));
    draw();
    const nav = outline() as HTMLElement;
    act(() => entries()[0].focus());
    scrollTo(HEADING_AT(11));
    heading("H11").tabIndex = -1;
    expect(shown(entries()[11], nav)).toBe(false);
    act(go);
    expect(current()).toEqual(["H11"]);
    expect(shown(entries()[11], nav)).toBe(true);
  });

  it("stays put when the window loses focus with an entry in it", () => {
    setBody("changes", many(12));
    draw();
    act(() => entries()[0].focus());
    scrollTo(HEADING_AT(11));
    fireEvent.blur(entries()[0]);
    expect(entries()[0]).toHaveFocus();
    expect(outline()?.scrollTop).toBe(0);
  });

  it.each(["press", "Enter"])(
    "a jump by %s never shows the old entry on its way",
    async (how) => {
      setBody("changes", many(12));
      const user = draw();
      const nav = outline() as HTMLElement;
      act(() => entries()[1].focus());
      scrollTo(HEADING_AT(11));
      expect(shown(entries()[11], nav)).toBe(false);
      const written: number[] = [];
      const { get, set } = Object.getOwnPropertyDescriptor(
        Element.prototype,
        "scrollTop",
      ) as Required<PropertyDescriptor>;
      Object.defineProperty(nav, "scrollTop", {
        configurable: true,
        get,
        set(this: Element, to: number) {
          written.push(to);
          set.call(this, to);
        },
      });
      // The new entry is in view already, so the outline has nowhere to go.
      if (how === "press") await user.click(entries()[1]);
      else await user.keyboard("{Enter}");
      expect(heading("H1")).toHaveFocus();
      expect(current()).toEqual(["H1"]);
      expect(written).toEqual([]);
    },
  );

  it("stays put while one of its entries has focus", () => {
    setBody("changes", many(12));
    draw();
    const nav = outline() as HTMLElement;
    act(() => entries()[0].focus());
    scrollTo(HEADING_AT(11));
    expect(current()).toEqual(["H11"]);
    expect(nav.scrollTop).toBe(0);
    expect(shown(entries()[0], nav)).toBe(true);
    act(() => entries()[11].focus());
    nav.scrollTop = 280;
    scrollTo(0);
    expect(current()).toEqual([]);
    expect(nav.scrollTop).toBe(280);
  });

  it("keeps the current entry in view in a lower window", () => {
    setBody("changes", many(12));
    draw();
    const nav = outline() as HTMLElement;
    scrollTo(HEADING_AT(4));
    expect(nav.scrollTop).toBe(0);
    setListHeight(nav, 120);
    expect(shown(entries()[4], nav)).toBe(true);
    leave();
    expect(watching(nav)).toEqual([]);
  });

  it("keeps the entry in focus in view there, before the current one", () => {
    setBody("changes", many(12));
    draw();
    const nav = outline() as HTMLElement;
    scrollTo(HEADING_AT(0));
    act(() => entries()[4].focus());
    setListHeight(nav, 120);
    expect(current()).toEqual(["H0"]);
    expect(shown(entries()[4], nav)).toBe(true);
    expect(shown(entries()[0], nav)).toBe(false);
  });

  it("shows the entry a jump from the keyboard took", async () => {
    setBody("changes", many(12));
    const user = draw();
    const nav = outline() as HTMLElement;
    act(() => entries()[11].focus());
    expect(shown(entries()[11], nav)).toBe(false);
    await user.keyboard("{Enter}");
    expect(heading("H11")).toHaveFocus();
    expect(current()).toEqual(["H11"]);
    expect(shown(entries()[11], nav)).toBe(true);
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
    maxTop -= 50;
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
      maxTop -= 50;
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

  it.each([
    ["out of view marks the heading being read", 3, ["Third"]],
    ["on the pane's edge does too", -0.25, []],
    ["still in view keeps it", 0.75, ["Second"]],
  ])(
    "a scroll in a new layout that leaves the held heading %s",
    async (_, to, marks) => {
      const user = draw();
      const el = reader() as HTMLElement;
      const height = vi.spyOn(el, "clientHeight", "get").mockReturnValue(500);
      await user.click(entries()[1]);
      height.mockReturnValue(460);
      scrollTo(HEADING_AT(to));
      expect(current()).toEqual(marks);
      relaid(el);
      expect(current()).toEqual(marks);
    },
  );

  it("marks a jumped heading again when a second layout brings it back", async () => {
    // Cut short by the page's end, so its place alone never marks it.
    maxTop = HEADING_AT(2);
    const user = draw();
    const el = reader() as HTMLElement;
    await user.click(entries()[3]);
    gapOf = () => 600;
    relaid(el);
    expect(current()).toEqual(["Second"]);
    echo();
    expect(current()).toEqual(["Second"]);
    gapOf = () => 400;
    relaid(el);
    expect(current()).toEqual(["Third"]);
  });

  it("a scroll while its heading is out of view ends the hold for good", async () => {
    const user = draw();
    const el = reader() as HTMLElement;
    await user.click(entries()[3]);
    gapOf = () => 600;
    relaid(el);
    scrollTo(1000);
    gapOf = () => 400;
    relaid(el);
    expect(topIn(heading("Third"))).toBeLessThan(PANE.height);
    expect(current()).toEqual(["Second child"]);
  });

  it("a new layout keeps the heading of a block landed on far below it", async () => {
    setBody(
      "changes",
      `# T\n\n## Far\n\n${"filler\n\n".repeat(9)}quokka\n\n## Next\n\ntext`,
    );
    const user = draw();
    await user.type(search(), "quokka{Enter}");
    expect(topIn(heading("Far"))).toBeLessThan(-PANE.height);
    // Read by its headings alone, this place would be under the other one.
    expect(topIn(heading("Next"))).toBeLessThan(0);
    relaid(reader() as HTMLElement);
    expect(current()).toEqual(["Far"]);
  });

  it("follows the text when it wraps anew in a pane that keeps its size", () => {
    draw();
    scrollTo(HEADING_AT(1));
    expect(current()).toEqual(["Second"]);
    gapOf = () => 200;
    relaid(screen.getByRole("main"));
    expect(current()).toEqual(["Second child"]);
  });

  it("drops the hold when the headings change", async () => {
    setBody(
      "changes",
      "# T\n\n{{ai}}\n## Gone\n{{/ai}}\n\n## Stays\n\ntext\n\n## Last\n\ntext",
    );
    maxTop = 150;
    const user = draw();
    // An entry that is still there afterwards, at another index.
    await user.click(entries()[1]);
    expect(current()).toEqual(["Stays"]);
    await setSettings({ hideAi: true });
    expect(entries().map((e) => e.textContent)).toEqual(["Stays", "Last"]);
    expect(current()).toEqual([]);
  });

  it("drops the hold on a block's match when the text changes", async () => {
    const ai = "{{ai}}\n## Gone\n{{/ai}}";
    const parts = ["# T", ai, "## Stays", "quokka", "## Last"];
    setBody("changes", parts.join("\n\n"));
    const user = draw();
    await user.type(search(), "quokka{Enter}");
    expect(current()).toEqual(["Stays"]);
    await setSettings({ hideAi: true });
    expect(entries().map((e) => e.textContent)).toEqual(["Stays", "Last"]);
    expect(current()).toEqual([]);
  });

  it("starts over on another page", async () => {
    setBody("history", many(4));
    const user = draw();
    act(() => entries()[0].focus());
    await user.keyboard("{ArrowDown}");
    scrollTo(HEADING_AT(3));
    await user.click(pick(HISTORY_LABEL));
    expect(entries().map((e) => [e.textContent, e.tabIndex])).toEqual([
      ["H0", 0],
      ["H1", -1],
      ["H2", -1],
      ["H3", -1],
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

  it("holds the level 3 entries in a group named after their level 2 one", async () => {
    setBody("changes", `# T\n\n### Early\n\n${CHANGES}`);
    const user = draw();
    act(() => row()?.focus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(items()[0]).toHaveFocus());
    const [group, ...more] = within(screen.getByRole("menu")).getAllByRole(
      "group",
    );
    expect(more).toEqual([]);
    expect(group).toHaveAccessibleName("Second");
    expect(within(group).getAllByRole("menuitem")).toEqual([items()[3]]);
    expect(items()[3]).toHaveTextContent("Second child");
    for (const i of [1, 2, 3, 4]) {
      await user.keyboard("{ArrowDown}");
      expect(items()[i]).toHaveFocus();
    }
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(items()[2]).toHaveFocus();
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

  it("takes a huge paste, and searches on afterwards", () => {
    draw();
    expect(search()).toHaveAttribute("maxlength", "200");
    fireEvent.change(search(), { target: { value: "git ".repeat(2000) } });
    expect(options().length).toBeGreaterThan(0);
    fireEvent.change(search(), { target: { value: "quokka" } });
    expect(options()).toHaveLength(1);
  });

  it("marks no word that the cut left out", () => {
    draw();
    const value = `${"quokka".padEnd(200)}once`;
    fireEvent.change(search(), { target: { value } });
    expect(options()).toHaveLength(1);
    expect(options()[0]).toHaveTextContent("quokka once");
    const marks = options()[0].querySelectorAll("mark");
    expect(Array.from(marks, (m) => m.textContent)).toEqual(["quokka"]);
  });

  it("rings the active row, and no other", async () => {
    setBody("changes", quolls(3));
    const user = draw();
    await user.type(search(), "quoll{ArrowDown}");
    const ringed = options().filter((o) => o.classList.contains("ring-2"));
    expect(ringed).toEqual([options()[1]]);
    expect(ringed[0]).toHaveClass("ring-ring", "ring-inset");
  });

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
    // A new query starts over, though as many rows are left.
    await user.keyboard("{Backspace}");
    expect(options()).toHaveLength(8);
    expect(index()).toBe(0);
  });

  it("keeps the marked row in view in a lower window", async () => {
    setBody("changes", quolls(8));
    const user = draw();
    // The list comes only with the second query.
    fireEvent.change(search(), { target: { value: "zebrafish" } });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.change(search(), { target: { value: "quoll" } });
    act(() => search().focus());
    await user.keyboard("{ArrowDown}".repeat(4));
    const list = screen.getByRole("listbox");
    expect(list.scrollTop).toBe(0);
    setListHeight(list, 120);
    expect(marked()).toEqual([options()[4]]);
    expect(shown(marked()[0], list)).toBe(true);
    fireEvent.change(search(), { target: { value: "zebrafish" } });
    expect(watching(list)).toEqual([]);
  });

  it.each(["ArrowDown", "ArrowUp"])("Shift+%s is the field's own", (key) => {
    setBody("changes", quolls(3));
    draw();
    fireEvent.change(search(), { target: { value: "quoll" } });
    fireEvent.keyDown(search(), { key: "ArrowDown" });
    expect(marked()).toEqual([options()[1]]);
    expect(fireEvent.keyDown(search(), { key, shiftKey: true })).toBe(true);
    expect(marked()).toEqual([options()[1]]);
  });

  it("shows the first row again when another letter brings new rows", async () => {
    setBody("changes", quolls(8));
    const user = draw();
    await user.type(search(), "quol");
    const list = screen.getByRole("listbox");
    list.scrollTop = 120;
    expect(shown(options()[0], list)).toBe(false);
    await user.keyboard("l");
    expect(marked()).toEqual([options()[0]]);
    expect(shown(options()[0], list)).toBe(true);
  });

  it("a press on a row leaves focus in the field until it opens", async () => {
    const user = draw();
    await user.type(search(), "alpha");
    await user.pointer({ target: options()[0], keys: "[MouseLeft>]" });
    expect(search()).toHaveFocus();
    expect(options()).not.toEqual([]);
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

  describe("in a long block", () => {
    const FILLER = "filler ".repeat(30);
    const third = PANE.height / 3;
    beforeEach(() => {
      width = 1280;
      perLetter = 5;
      setBody(
        "changes",
        `# T

## Quokka

Start **wom**bat ${FILLER}re-run a num**bat**, then a wombat.

## Bilby

- outer
  - ${FILLER}bilby`,
      );
    });

    it.each([
      ["RERUN wombat", "re-run"],
      ["numbat", "numbat"],
      ["wombat numbat", "numbat"],
    ])(
      "%j brings its furthest word to a third of the pane",
      async (q, word) => {
        const user = draw({ from: "history" });
        await user.type(search(), `${q}{Enter}`);
        const block = screen.getByText(/^Start .*filler/);
        const before = (block.textContent as string).indexOf(word);
        expect(topIn(block) + before * perLetter).toBeCloseTo(third);
        expect(block).toHaveFocus();
        echo();
        expect(entries()[0]).toHaveAttribute("aria-current", "location");
      },
    );

    it("goes to the phrase, where its words come first apart from each other", async () => {
      setBody(
        "changes",
        `# T\n\nStart zorilla, then a quagga. ${FILLER}a zorilla-**qua**gga.`,
      );
      const user = draw({ from: "history" });
      await user.type(search(), "zorilla quagga{Enter}");
      const block = screen.getByText(/^Start .*filler/);
      const text = block.textContent as string;
      const before = text.indexOf("zorilla-quagga");
      expect(before).toBeGreaterThan(200);
      expect(topIn(block) + before * perLetter).toBeCloseTo(third);
    });

    it.each([
      ["wombat", "a first match in view", /^Start .*filler/],
      ["quokka wombat", "a word only its heading has", /^Start .*filler/],
      ["bilby outer", "a word only a nested block has", /^outer/],
    ])("%j leaves the block's top there: %s", async (q, _, text) => {
      const user = draw({ from: "history" });
      await user.type(search(), `${q}{Enter}`);
      expect(topIn(screen.getByText(text))).toBe(16);
    });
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

  it.each([
    ["inside a stretch", "changes", 2, 0.25],
    ["in the last stretch", "changes", 3, 0.5],
    ["on a heading just jumped to", "changes", 1, -0.04],
    ["on a page without headings", "tasks", -1, 0.75],
  ] as const)(
    "%s, it comes back to the same text in another layout",
    (_, from, i, through) => {
      width = 1280;
      const spot = () => (i < 0 ? 0 : HEADING_AT(i)) + through * gapOf();
      draw({ from });
      scrollTo(spot());
      leave();
      openGuide();
      expect(at()).toBe(spot());
      leave();
      gapOf = () => 800;
      openGuide();
      expect(at()).toBeCloseTo(spot());
      expect(
        outline()?.querySelector("[aria-current]")?.textContent ?? null,
      ).toBe(from === "tasks" ? null : OUTLINE[i].text);
    },
  );

  describe("after a jump the page's end kept from the top", () => {
    const marks = () =>
      entries().flatMap((e) =>
        e.hasAttribute("aria-current") ? [e.textContent] : [],
      );
    const jump = async (user: ReturnType<typeof draw>, name: string) => {
      await user.click(
        within(outline() as HTMLElement).getByRole("button", { name }),
      );
      expect(marks()).toEqual([name]);
    };
    beforeEach(() => {
      width = 1280;
      setPane(1000);
    });

    it.each([
      ["a lower window goes to the heading", 1000, 500, 1300, "Second child"],
      ["one that cuts it goes there too", 1000, 610, 1190, "Second child"],
      ["a higher one shows it where it was", 500, 1000, 800, "Second"],
      ["the same one is as it was left", 1000, 1000, 800, "Second"],
    ])("%s, marked and without the focus", async (_, from, to, top, above) => {
      setPane(from);
      await jump(draw(), "Third");
      leave();
      setPane(to);
      openGuide();
      expect(at()).toBe(top);
      expect(marks()).toEqual(["Third"]);
      expect(document.body).toHaveFocus();
      echo();
      expect(marks()).toEqual(["Third"]);
      // The user's own scroll ends it, for the next opening too.
      scrollTo(top - 100);
      expect(marks()).toEqual([above]);
      leave();
      openGuide();
      expect(at()).toBeCloseTo(top - 100);
      expect(marks()).toEqual([above]);
    });

    it("a second jump that has nowhere to go is the one it keeps", async () => {
      const user = draw();
      await jump(user, "Third");
      await jump(user, "Second child");
      expect(at()).toBe(800);
      leave();
      openGuide();
      expect(marks()).toEqual(["Second child"]);
    });

    it("Escape out of a search marks it again", async () => {
      const user = draw();
      await jump(user, "Third");
      await user.type(search(), "beta");
      await user.keyboard("{Escape}");
      expect(at()).toBe(800);
      expect(marks()).toEqual(["Third"]);
      expect(search()).toHaveFocus();
    });

    it("find scrolling elsewhere as its bar opens stays there", async () => {
      await jump(draw(), "Third");
      const el = reader() as HTMLElement;
      vi.spyOn(el, "clientHeight", "get").mockReturnValue(960);
      scrollTo(210);
      relaid(el);
      expect(marks()).toEqual(["First"]);
      leave();
      openGuide();
      expect(at()).toBeCloseTo(210);
      expect(marks()).toEqual(["First"]);
    });

    it.each([
      ["it", 3, "Gone", 400, "H0"],
      ["the one being read", 1, "H2", 0, "H2"],
    ])("Hide AI taking %s", async (_, ai, to, top, mark) => {
      const texts = [0, 1, 2, 3].map((i) =>
        i === ai ? "{{ai}}\n## Gone\n{{/ai}}" : `## H${i}`,
      );
      setBody("changes", ["# T", ...texts].join("\n\n"));
      await jump(draw(), to);
      leave();
      await setSettings({ hideAi: true });
      openGuide();
      expect(at()).toBe(top);
      expect(marks()).toEqual([mark]);
    });
  });

  describe("reopened without a move", () => {
    const place = () => useUiStore.getState().guidePlace;
    /** The offsets ten openings show, none of which touches the place. */
    const reopenTen = () => {
      const kept = place();
      const shownAt = Array.from({ length: 10 }, () => {
        openGuide();
        echo();
        relaid(reader() as HTMLElement);
        const top = at();
        leave();
        expect(place()).toBe(kept);
        return top;
      });
      return Array.from(new Set(shownAt));
    };
    /** The user's own scroll, which nothing cuts. */
    const wheelTo = (top: number) => {
      tops.set(reader() as HTMLElement, top);
      fireEvent.scroll(reader() as HTMLElement);
    };
    beforeEach(() => {
      width = 1280;
    });

    it.each([
      ["a heading jumped to", 0.85, () => entries()[2].click()],
      ["a plain scroll", 0.85, () => scrollTo(1037)],
      // The screen's pixel 1299: whole numbers give 1298 and 1300.
      ["an offset no write gives", 1.25, () => wheelTo(1299 / 1.25)],
    ])(
      "ten times after %s, a zoomed WebKit loses one step at most",
      (_, zoom, go) => {
        cutZoom = zoom;
        draw();
        act(go);
        const top = at();
        leave();
        const [first, ...more] = reopenTen();
        expect(more).toEqual([]);
        expect(top - first).toBeGreaterThanOrEqual(0);
        expect(top - first).toBeLessThan(1 / zoom + 0.001);
      },
    );

    it("a higher window that can't show the place leaves it for a lower one", () => {
      setPane(500);
      draw();
      scrollTo(1300);
      leave();
      const kept = place();
      setPane(1000);
      openGuide();
      expect(at()).toBe(800);
      leave();
      expect(place()).toBe(kept);
      setPane(500);
      openGuide();
      expect(at()).toBe(1300);
    });
  });

  describe("after a result that landed on a block", () => {
    const marks = () =>
      entries().flatMap((e) =>
        e.hasAttribute("aria-current") ? [e.textContent] : [],
      );
    const four = [0, 1, 2, 3].map((i) => `## H${i}`);
    const filler = (n: number) => Array.from({ length: n }, () => "filler");
    beforeEach(() => {
      width = 1280;
    });

    it.each([
      ["a lower window goes to it", 1000, 500, 800, 1300],
      ["a higher one shows it where it is", 500, 1000, 1300, 800],
      ["the same one is as it was left", 1000, 1000, 800, 800],
    ])(
      "near the page's end, %s, marked and without the focus",
      async (_, from, to, landed, top) => {
        setPane(from);
        const parts = ["# T", ...four, ...filler(12), "quokka"];
        setBody("changes", parts.join("\n\n"));
        const user = draw();
        await user.type(search(), "quokka{Enter}");
        expect(at()).toBe(landed);
        expect(marks()).toEqual(["H3"]);
        leave();
        setPane(to);
        openGuide();
        expect(at()).toBe(top);
        const block = screen.getByText("quokka");
        expect(topIn(block)).toBeGreaterThanOrEqual(0);
        expect(topIn(block) + 20).toBeLessThanOrEqual(to);
        expect(marks()).toEqual(["H3"]);
        expect(document.body).toHaveFocus();
        echo();
        expect(marks()).toEqual(["H3"]);
        // Nobody moved there, so the first window has it as it was.
        leave();
        setPane(from);
        openGuide();
        expect(at()).toBe(landed);
        // The user's own scroll ends it, for the next opening too.
        scrollTo(700);
        expect(marks()).toEqual(["H1"]);
        leave();
        openGuide();
        expect(at()).toBeCloseTo(700);
        expect(marks()).toEqual(["H1"]);
      },
    );

    it.each([
      ["a lower window goes to its match", 1000, 300],
      ["a higher one shows its match where it was", 300, 1000],
    ])("deep in a long one, %s", async (_, from, to) => {
      perLetter = 5;
      PANE.height = from;
      setBody("changes", `# T\n\n## H0\n\n${"filler ".repeat(60)}quokka end`);
      const user = draw();
      await user.type(search(), "quokka{Enter}");
      const spot = () => {
        const block = screen.getByText(/quokka end$/);
        const before = (block.textContent as string).indexOf("quokka");
        return topIn(block) + before * perLetter;
      };
      expect(spot()).toBeCloseTo(from / 3);
      leave();
      PANE.height = to;
      openGuide();
      expect(spot()).toBeCloseTo(100);
      expect(marks()).toEqual(["H0"]);
      expect(document.body).toHaveFocus();
    });

    it.each([
      ["landed on", false],
      ["reopened at", true],
    ])(
      "find scrolling away from the match %s stays there, in the same block",
      async (_, reopened) => {
        perLetter = 5;
        const long = `${"filler ".repeat(60)}quokka end`;
        const parts = ["# T", "## H0", long, "## H1", "## H2"];
        setBody("changes", parts.join("\n\n"));
        const user = draw();
        await user.type(search(), "quokka{Enter}");
        if (reopened) {
          leave();
          openGuide();
        }
        expect(marks()).toEqual(["H0"]);
        const el = reader() as HTMLElement;
        vi.spyOn(el, "clientHeight", "get").mockReturnValue(460);
        scrollTo(700);
        relaid(el);
        const block = screen.getByText(/quokka end$/).getBoundingClientRect();
        expect(block.top).toBeLessThan(PANE.top);
        expect(block.bottom).toBeGreaterThan(PANE.top + PANE.height);
        expect(marks()).toEqual(["H1"]);
        leave();
        openGuide();
        expect(at()).toBeCloseTo(700);
        expect(marks()).toEqual(["H1"]);
      },
    );

    it("another block at its position, once Hide AI took one, is not it", async () => {
      setPane(1000);
      const ai = "{{ai}}\ngone\n{{/ai}}";
      const parts = ["# T", ...four, ai, ...filler(11), "quokka", "after"];
      setBody("changes", parts.join("\n\n"));
      const user = draw();
      await user.type(search(), "quokka{Enter}");
      expect(marks()).toEqual(["H3"]);
      leave();
      await setSettings({ hideAi: true });
      setPane(500);
      openGuide();
      expect(at()).toBe(800);
      expect(marks()).toEqual(["H1"]);
      // Nor does it come back with AI: the reader last saw the page without it.
      leave();
      await setSettings({ hideAi: false });
      openGuide();
      expect(at()).toBe(800);
      expect(marks()).toEqual(["H1"]);
    });
  });

  it.each([
    ["a heading", "second child", "Second child"],
    [
      "a block",
      "numbat",
      { heading: "Third", position: 4, text: "numbat text", words: ["numbat"] },
    ],
    ["a title", "alpha title", null],
  ])(
    "a result that lands on %s, by %j, keeps %j as jumped to",
    async (_, query, jumped) => {
      const user = draw({ from: "history" });
      await user.type(search(), `${query}{Enter}`);
      leave();
      expect(useUiStore.getState().guidePlace).toMatchObject({
        page: "changes",
        jumped,
      });
    },
  );

  it("a stretch of no height counts as none of it read", () => {
    gapOf = () => 0;
    draw();
    scrollTo(HEADING_AT(0) + 5);
    leave();
    expect(useUiStore.getState().guidePlace).toEqual({
      page: "changes",
      heading: "Third",
      through: 0,
      jumped: null,
    });
  });

  it.each([
    ["the heading itself opens the page at its top", 1, 0],
    ["an earlier heading keeps the place", 2, 1.25],
  ])("Hide AI taking %s", async (_, from, to) => {
    setBody(
      "changes",
      "# T\n\n## Stays\n\n{{ai}}\n## Gone\n{{/ai}}\n\n## Next\n\ntext\n\n## Last",
    );
    draw();
    scrollTo(HEADING_AT(from + 0.25));
    leave();
    await setSettings({ hideAi: true });
    openGuide();
    expect(page()).toHaveTextContent("Changes");
    expect(at()).toBe(to === 0 ? 0 : HEADING_AT(to));
    // Only a place that led nowhere gives way to the one the page opened at.
    leave();
    expect(useUiStore.getState().guidePlace?.heading).toBe(
      to === 0 ? null : "Next",
    );
  });

  it("a search that takes the outline, and so re-wraps the text, moves nothing", async () => {
    width = 1280;
    gapOf = () => (outline() ? 400 : 300);
    const user = draw();
    const spot = HEADING_AT(2) + 100;
    scrollTo(spot);
    await user.type(search(), "beta");
    await user.keyboard("{Escape}");
    expect(at()).toBe(spot);
  });

  it("text that wraps anew under an offset that stays is a new place", () => {
    draw();
    const spot = HEADING_AT(2) + 100;
    scrollTo(spot);
    const el = reader() as HTMLElement;
    gapOf = () => 300;
    vi.spyOn(el, "scrollHeight", "get").mockReturnValue(1400);
    relaid(el);
    leave();
    openGuide();
    expect(at()).toBeCloseTo(spot);
  });

  it("so is other text of the same height", async () => {
    const ai = "{{ai}}\n## Gone\n{{/ai}}";
    const parts = ["# T", ai, "## Stays", "## Next", "## Last"];
    setBody("changes", parts.join("\n\n"));
    draw();
    const spot = HEADING_AT(1) + 100;
    scrollTo(spot);
    await setSettings({ hideAi: true });
    expect(at()).toBe(spot);
    leave();
    openGuide();
    expect(at()).toBeCloseTo(spot);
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
      guidePlace: {
        page: "history",
        heading: "Only",
        through: 0.375,
        jumped: null,
      },
    });
    draw({ strict: true });
    expect(page()).toHaveTextContent("History");
    expect(at()).toBe(HEADING_AT(0) + 150);
    leave();
    expect(useUiStore.getState().guidePlace).toEqual({
      page: "history",
      heading: "Only",
      through: 0.375,
      jumped: null,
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
      // The guide's own listener would clear it too; the field gets there first.
      const taken: boolean[] = [];
      const atWindow = (e: KeyboardEvent) => taken.push(e.defaultPrevented);
      window.addEventListener("keydown", atWindow);
      await user.keyboard("{Escape}");
      window.removeEventListener("keydown", atWindow);
      expect(taken).toEqual([true]);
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
