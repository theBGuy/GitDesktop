import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useRef } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import {
  useFindFromFilter,
  useFindScope,
} from "@/features/find/use-find-scope";
import { dispatchShortcut } from "@/lib/hotkeys/dispatch-shortcut";
import { dispatchAction } from "@/lib/hotkeys/handler-registry";
import {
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

vi.mock("@/features/find/highlight-registry", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/find/highlight-registry")
  >()),
  highlightsSupported: vi.fn(() => true),
}));

// Windows stays off, so the native find-key guard never prevents a chord.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return false;
  },
  get isMac() {
    return false;
  },
}));

function FilterList() {
  const ref = useRef<HTMLInputElement>(null);
  const findFromFilter = useFindFromFilter();
  useHotkeyAction("focus-filter", () => ref.current?.focus(), true);
  return <input ref={ref} aria-label="filter" onKeyDown={findFromFilter} />;
}

interface PaneProps {
  name: string;
  words: string;
  available?: boolean;
  diffPane?: boolean;
  besideAnother?: boolean;
  filterChord?: boolean;
  withLanding?: boolean;
  withOpener?: boolean;
  revealInScrollHost?: boolean;
  children?: ReactNode;
}

/** A reading pane: the listed comments when unmarked, the diff pane when
 *  marked. A landing, when named, is a `tabIndex={-1}` span in its header. */
function Pane({
  name,
  words,
  available = true,
  diffPane,
  besideAnother,
  filterChord,
  withLanding,
  withOpener = true,
  revealInScrollHost,
  children,
}: PaneProps) {
  const landingRef = useRef<HTMLSpanElement>(null);
  const find = useFindScope({
    scopeKey: name,
    available,
    rowPad: "px-3",
    diffPane,
    besideAnother,
    filterChord,
    revealInScrollHost,
    landing: withLanding ? () => landingRef.current : undefined,
  });
  return (
    <div
      ref={find.paneRef}
      tabIndex={-1}
      onKeyDown={find.onPaneKeyDown}
      data-testid={`${name} pane`}
    >
      {withLanding && (
        <span ref={landingRef} tabIndex={-1} data-testid={`${name} landing`} />
      )}
      {find.bar}
      <div ref={find.rootRef}>
        <div className="markdown-body">
          <p>{words}</p>
        </div>
        {withOpener && <button type="button">{`in ${name}`}</button>}
        {children}
      </div>
    </div>
  );
}

interface ScreenProps {
  listedFirst?: boolean;
  filter?: boolean;
  listed?: Partial<PaneProps> | null;
  diff?: Partial<PaneProps> | null;
  /** Children in place of the two panes. */
  body?: ReactNode;
}

function Screen({
  listedFirst = false,
  filter = true,
  listed = {},
  diff = {},
  body,
}: ScreenProps) {
  useHotkeysListener();
  const binding = useEffectiveBindings().get("focus-filter");
  const diffPane = diff && (
    <Pane key="diff" name="diff" words="foo diff" diffPane {...diff} />
  );
  const listedPane = listed && (
    <Pane key="listed" name="listed" words="foo listed foo" {...listed} />
  );
  return (
    <>
      <span data-testid="binding">{binding ?? "unbound"}</span>
      <button type="button">outside</button>
      {filter && <FilterList />}
      {body ?? (listedFirst ? [listedPane, diffPane] : [diffPane, listedPane])}
    </>
  );
}

const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** Renders the screen, waits for the stored settings, and returns a rerender
 *  that keeps the same tree. */
async function renderScreen(props: ScreenProps = {}) {
  const qc = client();
  const view = render(
    <QueryClientProvider client={qc}>
      <Screen {...props} />
    </QueryClientProvider>,
  );
  await screen.findByText("mod+f");
  return (next: ScreenProps) =>
    view.rerender(
      <QueryClientProvider client={qc}>
        <Screen {...next} />
      </QueryClientProvider>,
    );
}

const MOD_F = "{Control>}f{/Control}";

const pane = (name: string) => screen.getByTestId(`${name} pane`);
const barIn = (name: string) =>
  within(pane(name)).queryByRole("search", { name: "Find in page" });
const fieldIn = (name: string) =>
  within(pane(name)).getByRole("textbox", { name: "Find" });
const statusIn = (name: string) => within(pane(name)).getByRole("status");
const inPane = (name: string) =>
  screen.getByRole("button", { name: `in ${name}` });
const outside = () => screen.getByRole("button", { name: "outside" });
const filterInput = () => screen.getByRole("textbox", { name: "filter" });

function focusOn(el: HTMLElement) {
  act(() => el.focus());
}

async function keys(on: HTMLElement, text: string) {
  focusOn(on);
  await userEvent.setup().keyboard(text);
}

function findInPage(raw = false) {
  act(() => {
    if (raw) dispatchAction("find-in-page");
    else dispatchShortcut("find-in-page");
  });
}

/** Opens the listed pane's bar on "foo" (two matches) from inside it. */
async function openListedOnFoo() {
  focusOn(inPane("listed"));
  findInPage();
  const user = userEvent.setup();
  await user.type(fieldIn("listed"), "foo");
  expect(statusIn("listed")).toHaveTextContent("1 of 2");
}

let seen: KeyboardEvent[] = [];
const onWindowKey = (e: KeyboardEvent) => {
  seen.push(e);
};
const lastPrevented = (key: string) =>
  seen.filter((e) => e.key === key).at(-1)?.defaultPrevented;

let error: MockInstance<typeof console.error>;

beforeEach(() => {
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  setPainterForTests(() => ({ paint: vi.fn(), clear: vi.fn() }));
  seen = [];
  window.addEventListener("keydown", onWindowKey, true);
  error = vi.spyOn(console, "error");
});

afterEach(() => {
  window.removeEventListener("keydown", onWindowKey, true);
  for (const el of document.querySelectorAll("[data-test-modal]")) el.remove();
  resetFindStoreForTests();
  setPainterForTests(null);
  error.mockRestore();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("two usable scopes: the focused pane answers", () => {
  it.each(["listed", "diff"])(
    "focus in the %s pane: the chord, find-in-page and F3 open its bar",
    async (name) => {
      const other = name === "listed" ? "diff" : "listed";
      await renderScreen();
      await keys(inPane(name), MOD_F);
      expect(barIn(name)).not.toBeNull();
      expect(barIn(other)).toBeNull();
      await keys(fieldIn(name), "{Escape}");
      expect(barIn(name)).toBeNull();

      focusOn(inPane(name));
      findInPage();
      expect(barIn(name)).not.toBeNull();
      expect(barIn(other)).toBeNull();
      await keys(fieldIn(name), "{Escape}");

      await keys(inPane(name), "{F3}");
      expect(barIn(name)).not.toBeNull();
      expect(barIn(other)).toBeNull();
    },
  );
});

describe("focus in neither pane, no bar open: the diff pane answers", () => {
  it.each([
    ["the listed pane registers last", false],
    ["the listed pane registers first", true],
  ])("%s", async (_, listedFirst) => {
    await renderScreen({ listedFirst });
    focusOn(outside());
    findInPage();
    expect(barIn("diff")).not.toBeNull();
    expect(barIn("listed")).toBeNull();
    await keys(fieldIn("diff"), "{Escape}");

    await keys(outside(), "{F3}");
    expect(barIn("diff")).not.toBeNull();
    expect(barIn("listed")).toBeNull();
    await keys(fieldIn("diff"), "{Escape}");

    // The first press focuses the filter, the second opens find.
    focusOn(outside());
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    await userEvent.setup().keyboard(MOD_F);
    expect(document.activeElement).toBe(filterInput());
    expect(barIn("diff")).toBeNull();
    await userEvent.setup().keyboard(MOD_F);
    expect(barIn("diff")).not.toBeNull();
    expect(barIn("listed")).toBeNull();
  });
});

describe("focus in neither pane, a bar open on the listed pane", () => {
  it("find-in-page and the filter's second press return to that bar; F3 steps it", async () => {
    await renderScreen();
    await openListedOnFoo();

    focusOn(outside());
    findInPage();
    expect(document.activeElement).toBe(fieldIn("listed"));
    expect(barIn("diff")).toBeNull();

    // A key ends the bar's opening-focus hold, which would otherwise take
    // focus back to the field before the press lands.
    await userEvent.setup().keyboard("{Shift}");
    await keys(filterInput(), MOD_F);
    expect(document.activeElement).toBe(fieldIn("listed"));
    expect(barIn("diff")).toBeNull();

    await userEvent.setup().keyboard("{Shift}");
    await keys(outside(), "{F3}");
    expect(document.activeElement).toBe(outside());
    expect(statusIn("listed")).toHaveTextContent("2 of 2");
    await keys(outside(), "{Shift>}{F3}{/Shift}");
    expect(statusIn("listed")).toHaveTextContent("1 of 2");
    expect(barIn("diff")).toBeNull();
  });
});

describe("an open bar keeps F3 against focus", () => {
  it("F3 steps the open bar from the other pane; find-in-page opens the focused pane", async () => {
    await renderScreen();
    await openListedOnFoo();

    await keys(inPane("diff"), "{F3}");
    expect(statusIn("listed")).toHaveTextContent("2 of 2");
    await keys(inPane("diff"), "{Shift>}{F3}{/Shift}");
    expect(statusIn("listed")).toHaveTextContent("1 of 2");
    expect(barIn("diff")).toBeNull();

    focusOn(inPane("diff"));
    findInPage();
    expect(barIn("diff")).not.toBeNull();
    expect(barIn("listed")).toBeNull();
  });
});

describe("one usable scope answers from anywhere", () => {
  it.each([
    ["diff", "listed"],
    ["listed", "diff"],
  ])(
    "the %s pane answers with focus in the unusable %s pane",
    async (usable, unusable) => {
      await renderScreen({ [unusable]: { available: false } });
      focusOn(inPane(unusable));
      findInPage();
      expect(barIn(usable)).not.toBeNull();
      await keys(fieldIn(usable), "{Escape}");
      await keys(inPane(unusable), "{F3}");
      expect(barIn(usable)).not.toBeNull();
      expect(barIn(unusable)).toBeNull();
    },
  );
});

describe("nested panes", () => {
  const nested = (outerAvailable: boolean) => (
    <Pane name="outer" words="foo outer" available={outerAvailable}>
      <Pane name="inner" words="foo inner" />
    </Pane>
  );

  it("an unusable outer pane never answers for the usable inner one", async () => {
    await renderScreen({ filter: false, body: nested(false) });
    focusOn(inPane("outer"));
    findInPage();
    expect(barIn("inner")).not.toBeNull();
    expect(within(pane("outer")).getAllByRole("search")).toHaveLength(1);
  });

  it("with both usable, the innermost pane holding focus answers", async () => {
    error.mockImplementation(() => undefined);
    await renderScreen({ filter: false, body: nested(true) });
    focusOn(inPane("inner"));
    findInPage();
    expect(barIn("inner")).not.toBeNull();
    await keys(fieldIn("inner"), "{Escape}");

    await keys(inPane("inner"), "{F3}");
    expect(barIn("inner")).not.toBeNull();
    await keys(fieldIn("inner"), "{Escape}");

    // Focus in the outer pane outside the inner one: the outer answers.
    focusOn(inPane("outer"));
    findInPage();
    expect(barIn("inner")).toBeNull();
    expect(within(pane("outer")).getAllByRole("search")).toHaveLength(1);
  });
});

describe("filterChord: false", () => {
  it("leaves the chord to the live filter; find-in-page and F3 still open the pane", async () => {
    await renderScreen({ diff: { filterChord: false } });
    await keys(inPane("diff"), MOD_F);
    expect(barIn("diff")).toBeNull();
    expect(document.activeElement).toBe(filterInput());

    focusOn(inPane("diff"));
    findInPage();
    expect(barIn("diff")).not.toBeNull();
    await keys(fieldIn("diff"), "{Escape}");

    await keys(inPane("diff"), "{F3}");
    expect(barIn("diff")).not.toBeNull();
  });

  it("control: the default takes the chord in the pane", async () => {
    await renderScreen();
    await keys(inPane("diff"), MOD_F);
    expect(barIn("diff")).not.toBeNull();
    expect(lastPrevented("f")).toBe(true);
  });
});

describe("landing", () => {
  it.each([
    ["the landing", true, "diff landing"],
    ["the pane, without a landing", false, "diff pane"],
  ])(
    "Escape with the opener gone focuses %s",
    async (_, withLanding, testId) => {
      const rerender = await renderScreen({ diff: { withLanding } });
      focusOn(inPane("diff"));
      findInPage();
      rerender({ diff: { withLanding, withOpener: false } });
      await keys(fieldIn("diff"), "{Escape}");
      expect(barIn("diff")).toBeNull();
      expect(document.activeElement).toBe(screen.getByTestId(testId));
    },
  );

  it.each([
    ["the landing", true, "diff landing"],
    ["the pane, without a landing", false, "diff pane"],
  ])(
    "a forced close with focus in the bar focuses %s",
    async (_, withLanding, testId) => {
      const rerender = await renderScreen({ diff: { withLanding } });
      focusOn(inPane("diff"));
      findInPage();
      expect(document.activeElement).toBe(fieldIn("diff"));
      rerender({ diff: { withLanding, available: false } });
      expect(barIn("diff")).toBeNull();
      expect(document.activeElement).toBe(screen.getByTestId(testId));
    },
  );

  it("a close that lands on the column both panes scroll in leaves find-in-page to the diff pane", async () => {
    await renderScreen({
      body: (
        <div data-testid="column" tabIndex={-1}>
          <Pane name="diff" words="foo diff" diffPane revealInScrollHost />
          <Pane name="listed" words="foo listed foo" revealInScrollHost />
        </div>
      ),
    });
    await openListedOnFoo();
    // A 100px scroller with the listed pane and its opener drawn below it.
    const column = screen.getByTestId("column");
    column.style.overflowY = "auto";
    Object.defineProperty(column, "clientHeight", { value: 100 });
    column.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
    inPane("listed").getBoundingClientRect = () => new DOMRect(0, 300, 50, 20);
    pane("listed").getBoundingClientRect = () => new DOMRect(0, 250, 100, 200);
    await keys(fieldIn("listed"), "{Escape}");
    expect(document.activeElement).toBe(column);
    findInPage();
    expect(barIn("diff")).not.toBeNull();
    expect(barIn("listed")).toBeNull();
  });

  /** Opens the diff bar from its pane inside a 100px scrolling column, then
   *  draws the pane across the column's top edge with the opener above it. */
  async function openDiffInColumn() {
    await renderScreen({
      body: (
        <div data-testid="column" tabIndex={-1}>
          <Pane
            name="diff"
            words="foo diff"
            diffPane
            withLanding
            revealInScrollHost
          />
        </div>
      ),
    });
    focusOn(inPane("diff"));
    findInPage();
    const column = screen.getByTestId("column");
    column.style.overflowY = "auto";
    Object.defineProperty(column, "clientHeight", { value: 100 });
    column.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
    pane("diff").getBoundingClientRect = () => new DOMRect(0, -200, 100, 300);
    inPane("diff").getBoundingClientRect = () => new DOMRect(0, -150, 50, 20);
    return { column, landing: screen.getByTestId("diff landing") };
  }

  it("a landing scrolled above the column hands focus to the column though the pane still shows", async () => {
    const { column, landing } = await openDiffInColumn();
    landing.getBoundingClientRect = () => new DOMRect(0, -200, 50, 20);
    await keys(fieldIn("diff"), "{Escape}");
    expect(document.activeElement).toBe(column);
  });

  it("a landing in view that refuses focus hands it to the column", async () => {
    const { column, landing } = await openDiffInColumn();
    landing.getBoundingClientRect = () => new DOMRect(0, 10, 50, 20);
    landing.removeAttribute("tabindex");
    await keys(fieldIn("diff"), "{Escape}");
    expect(document.activeElement).toBe(column);
  });

  it("with no scrolling ancestor the pane is never the host: an out-of-view landing still takes focus", async () => {
    await renderScreen({
      body: (
        <Pane
          name="diff"
          words="foo diff"
          diffPane
          withLanding
          revealInScrollHost
        />
      ),
    });
    focusOn(inPane("diff"));
    findInPage();
    const landing = screen.getByTestId("diff landing");
    // The pane keeps its in-view empty box and stays focusable.
    landing.getBoundingClientRect = () => new DOMRect(0, 2000, 50, 20);
    inPane("diff").getBoundingClientRect = () => new DOMRect(0, 2000, 50, 20);
    await keys(fieldIn("diff"), "{Escape}");
    expect(document.activeElement).toBe(landing);
  });
});

describe("modal, page half", () => {
  it("a page scope answers no route under a DOM-only modal", async () => {
    await renderScreen();
    const modal = document.createElement("div");
    modal.setAttribute("data-slot", "dialog-content");
    modal.setAttribute("data-open", "");
    modal.setAttribute("data-test-modal", "");
    document.body.append(modal);

    focusOn(inPane("diff"));
    findInPage();
    findInPage(true);
    expect(screen.queryByRole("search")).toBeNull();

    await keys(inPane("diff"), MOD_F);
    expect(screen.queryByRole("search")).toBeNull();
    await keys(inPane("diff"), "{F3}");
    expect(lastPrevented("F3")).toBe(false);
    await keys(filterInput(), MOD_F);
    expect(screen.queryByRole("search")).toBeNull();

    // Control: the modal gone, the same press opens the bar.
    modal.remove();
    await keys(inPane("diff"), "{F3}");
    expect(barIn("diff")).not.toBeNull();
  });
});

describe("the development log", () => {
  const bothAvailable = () =>
    error.mock.calls.filter((c) => String(c[0]).includes("are both available"));

  it("stays silent for a diff pane beside a listed pane", async () => {
    await renderScreen();
    focusOn(outside());
    findInPage();
    expect(barIn("diff")).not.toBeNull();
    expect(bothAvailable()).toHaveLength(0);
  });

  it.each([
    ["two unmarked scopes", false],
    ["two diff panes", true],
  ])("fires for %s", async (_, marked) => {
    error.mockImplementation(() => undefined);
    await renderScreen({
      filter: false,
      body: (
        <>
          <Pane name="one" words="foo one" diffPane={marked} />
          <Pane name="two" words="foo two" diffPane={marked} />
        </>
      ),
    });
    expect(bothAvailable().length).toBeGreaterThan(0);
  });

  it("stays silent for a pane beside another, which answers only from inside", async () => {
    await renderScreen({
      filter: false,
      body: (
        <>
          <Pane name="one" words="foo one" />
          <Pane name="two" words="foo two" besideAnother />
        </>
      ),
    });
    focusOn(outside());
    findInPage();
    expect(barIn("one")).not.toBeNull();
    focusOn(inPane("two"));
    findInPage();
    expect(barIn("two")).not.toBeNull();
    expect(bothAvailable()).toHaveLength(0);
  });

  it("stays silent for two diff panes at different modal levels", async () => {
    await renderScreen({
      filter: false,
      body: (
        <>
          <Pane name="page" words="foo page" diffPane />
          <Dialog open>
            <DialogContent>
              <DialogTitle>Stashes</DialogTitle>
              <Pane name="dialog" words="foo dialog" diffPane />
            </DialogContent>
          </Dialog>
        </>
      ),
    });
    expect(screen.getByText("foo dialog")).toBeInTheDocument();
    expect(bothAvailable()).toHaveLength(0);
  });
});
