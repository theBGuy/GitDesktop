import { DiffFile } from "@git-diff-view/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  type ComponentProps,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { DetailRail, DetailRailRow } from "@/components/detail-rail";
import { Markdown } from "@/components/markdown/markdown";
import { useFileListFilter } from "@/components/use-file-list-filter";
import { DiffContent } from "@/features/diff/DiffSurface";
import {
  FileSlots,
  keyedPaneView,
  useFileSlots,
} from "@/features/diff/file-slot";
import {
  resetFindStoreForTests,
  setPainterForTests,
} from "@/features/find/find-store";
import {
  useFindFromFilter,
  useFindScope,
} from "@/features/find/use-find-scope";
import { TabPanel } from "@/features/repository/TabPanel";
import type { FileDiff } from "@/lib/git/types";
import { dispatchShortcut } from "@/lib/hotkeys/dispatch-shortcut";
import { getAvailableSnapshot } from "@/lib/hotkeys/handler-registry";
import { useHotkeyAction, useHotkeysListener } from "@/lib/hotkeys/hotkeys";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { bodies, renderBody } from "./anchor-bodies";
import { stubCanvas } from "./canvas-stub";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, null],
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

Element.prototype.scrollIntoView = vi.fn();

const header = `diff --git a/n.txt b/n.txt\nindex 1111aaa..2222bbb 100644\n--- a/n.txt\n+++ b/n.txt\n`;
const CODE = `${header}@@ -1,3 +1,3 @@\n a\n-zzcode\n+zzcode two\n c\n`;
const CODE_NEXT = `${header}@@ -1,3 +1,3 @@\n a\n-zzcode\n+zzcode three\n c\n`;
const diff = (text: string): FileDiff => ({
  filePath: "n.txt",
  text,
  isBinary: false,
  isTruncated: false,
});
const MOD_F = "{Control>}f{/Control}";

function Prose() {
  return (
    <div>
      <Markdown>{"anchor prose words"}</Markdown>
      <button type="button">in anchor</button>
    </div>
  );
}
const PROSE = bodies([{ side: "new", line: 2, render: () => <Prose /> }]);

function LaterProse() {
  return <Markdown>{"later prose words"}</Markdown>;
}
const TWO_PROSE = bodies([
  { side: "new", line: 2, render: () => <Prose /> },
  { side: "new", line: 3, render: () => <LaterProse /> },
]);

const INJECTED = "injected anchor render failure";
let anchorFails = false;
const failListeners = new Set<() => void>();
const onFailChange = (listener: () => void) => {
  failListeners.add(listener);
  return () => failListeners.delete(listener);
};
function failAnchor() {
  anchorFails = true;
  for (const listener of failListeners) listener();
}
/** Prose that throws {@link INJECTED} from its render once `failAnchor` ran. */
function FailingProse() {
  if (useSyncExternalStore(onFailChange, () => anchorFails))
    throw new Error(INJECTED);
  return <Prose />;
}
const FAILING_PROSE = bodies([
  { side: "new", line: 2, render: () => <FailingProse /> },
]);

function HalfProse() {
  return <Markdown>{"half prose words"}</Markdown>;
}
/** A symlink turned into a binary file: the text half is the removed link. */
const TYPECHANGE =
  "diff --git a/link b/link\ndeleted file mode 120000\nindex 1111111..0000000\n--- a/link\n+++ /dev/null\n" +
  "@@ -1 +0,0 @@\n-old-target\n\\ No newline at end of file\n" +
  "diff --git a/link b/link\nnew file mode 100644\nindex 0000000..3333333\nBinary files /dev/null and b/link differ\n";

/** A list filter with a live `focus-filter` handler, as a file rail has. */
function FilterList() {
  const ref = useRef<HTMLInputElement>(null);
  const findFromFilter = useFindFromFilter();
  useHotkeyAction("focus-filter", () => ref.current?.focus(), true);
  return <input ref={ref} aria-label="filter" onKeyDown={findFromFilter} />;
}

type PaneProps = Partial<ComponentProps<typeof DiffContent>>;

function Screen({
  p,
  shown,
  slot,
}: {
  p: PaneProps;
  shown: boolean;
  slot: string;
}) {
  useHotkeysListener();
  const target = keyedPaneView("/repo", "commit-1", slot, slot);
  const slots = useFileSlots(target);
  return (
    <>
      <FilterList />
      <button type="button">outside</button>
      <TabPanel active={shown}>
        <FileSlots slots={slots} target={target}>
          {() => (
            <DiffContent
              filePath="n.txt"
              data={diff(CODE)}
              isPending={false}
              isError={false}
              lineAnchors={PROSE}
              renderAnchor={renderBody}
              {...p}
            />
          )}
        </FileSlots>
      </TabPanel>
    </>
  );
}

const RAIL_FILES = [{ path: "n.txt" }];

/** A real filter rail beside the pane, as the file-rail hosts render it. */
function RailScreen({ p }: { p: PaneProps }) {
  useHotkeysListener();
  const target = keyedPaneView("/repo", "commit-1", "n", "n");
  const slots = useFileSlots(target);
  const filter = useFileListFilter({
    scope: "rail",
    claimFocusFilter: true,
    files: RAIL_FILES,
    settled: true,
    picked: "n.txt",
    onPick: () => undefined,
  });
  return (
    <DetailRailRow>
      <DetailRail ariaLabel="Changed files" role="listbox" filter={filter.rail}>
        <button type="button" data-path="n.txt">
          n.txt
        </button>
      </DetailRail>
      <FileSlots slots={slots} target={target}>
        {() => (
          <DiffContent
            filePath="n.txt"
            data={diff(CODE)}
            isPending={false}
            isError={false}
            lineAnchors={PROSE}
            renderAnchor={renderBody}
            {...p}
          />
        )}
      </FileSlots>
    </DetailRailRow>
  );
}

function renderRail(p: PaneProps = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, structuredClone(DEFAULT_SETTINGS));
  render(
    <QueryClientProvider client={client}>
      <RailScreen p={p} />
    </QueryClientProvider>,
  );
}

const railField = () =>
  screen.getByRole("textbox", { name: "Filter changed files" });

function renderScreen(p: PaneProps = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, structuredClone(DEFAULT_SETTINGS));
  const ui = (next: PaneProps, shown = true, slot = "n") => (
    <QueryClientProvider client={client}>
      <Screen p={next} shown={shown} slot={slot} />
    </QueryClientProvider>
  );
  const view = render(ui(p));
  return {
    client,
    rerender: (next: PaneProps, shown = true, slot = "n") =>
      view.rerender(ui(next, shown, slot)),
  };
}

/** Lets a show's or a setting's deferred re-render land. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 0)));

const bar = () => screen.queryByRole("search", { name: "Find in page" });
const field = () => screen.getByRole("textbox", { name: "Find" });
const filterInput = () => screen.getByRole("textbox", { name: "filter" });
const barStatus = () =>
  within(screen.getByRole("search", { name: "Find in page" })).getByRole(
    "status",
  );
const available = () => getAvailableSnapshot().has("find-in-page");

async function press(on: HTMLElement, text: string) {
  act(() => on.focus());
  await userEvent.setup().keyboard(text);
}

function findInPage() {
  act(() => {
    dispatchShortcut("find-in-page");
  });
}

beforeAll(stubCanvas);
beforeEach(() => {
  unmockedCommands.length = 0;
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  setPainterForTests(() => ({ paint: vi.fn(), clear: vi.fn() }));
});
afterEach(() => {
  cleanup();
  resetFindStoreForTests();
  setPainterForTests(null);
  vi.clearAllMocks();
  expect(unmockedCommands).toEqual([]);
});

describe("find over a diff pane's anchor rows in Raw view", () => {
  it("is available on a fresh mount whose rows draw a comment, and counts its prose but no code", async () => {
    renderScreen();
    await screen.findByText("anchor prose words");
    // Settled by the rows' own mount, with no later render to wait for.
    expect(available()).toBe(true);
    act(() => screen.getByRole("button", { name: "outside" }).focus());
    findInPage();
    expect(bar()).not.toBeNull();
    const user = userEvent.setup();
    await user.type(field(), "prose");
    await waitFor(() => expect(barStatus()).toHaveTextContent("1 of 1"));
    await user.clear(field());
    await user.type(field(), "zzcode");
    await waitFor(() => expect(barStatus()).toHaveTextContent("No matches"));
  });

  it("offers no find over code-only rows, or anchors whose bodies are all null", async () => {
    const view = renderScreen({ lineAnchors: undefined });
    await waitFor(() =>
      expect(document.querySelector("[data-line-new-num]")).not.toBeNull(),
    );
    expect(available()).toBe(false);
    view.rerender({ renderAnchor: () => null });
    await waitFor(() =>
      expect(screen.queryByText("anchor prose words")).toBeNull(),
    );
    expect(available()).toBe(false);
    findInPage();
    expect(bar()).toBeNull();
  });

  it("leaves the filter chord in the pane to the file filter, whose second press opens find", async () => {
    renderScreen();
    await screen.findByText("anchor prose words");
    await waitFor(() => expect(available()).toBe(true));
    await press(screen.getByRole("button", { name: "in anchor" }), MOD_F);
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(filterInput());
    await press(filterInput(), MOD_F);
    expect(bar()).not.toBeNull();
  });

  it("keeps the bar across a rebuild of the same file and closes it when the rows leave", async () => {
    const view = renderScreen();
    await screen.findByText("anchor prose words");
    await waitFor(() => expect(available()).toBe(true));
    await press(screen.getByRole("button", { name: "in anchor" }), "{F3}");
    expect(bar()).not.toBeNull();
    view.rerender({ data: diff(CODE_NEXT) });
    await waitFor(() =>
      expect(document.body.textContent).toContain("zzcode three"),
    );
    expect(bar()).not.toBeNull();
    act(() => field().focus());
    view.rerender({ data: diff("") });
    await waitFor(() => expect(bar()).toBeNull());
    expect(document.activeElement).not.toBe(document.body);
  });

  // Each file's `DiffFile.clear` (the diff library's unmount cleanup) does
  // nothing here, so the case reads find's registration across a hide and show
  // apart from that cleanup.
  it("is withheld while its tab panel is hidden and counts the anchor again once shown", async () => {
    const realCreate = DiffFile.createInstance.bind(DiffFile);
    const create = vi
      .spyOn(DiffFile, "createInstance")
      .mockImplementation((...args) => {
        const file = realCreate(...args);
        file.clear = () => undefined;
        return file;
      });
    const errors = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      const view = renderScreen();
      await screen.findByText("anchor prose words");
      await waitFor(() => expect(available()).toBe(true));
      view.rerender({}, false);
      expect(available()).toBe(false);
      view.rerender({}, true);
      act(() => screen.getByRole("button", { name: "outside" }).focus());
      findInPage();
      expect(bar()).not.toBeNull();
      await settle();
      expect(screen.getByText("anchor prose words")).toBeTruthy();
      expect(available()).toBe(true);
      expect(bar()).not.toBeNull();
      await userEvent.setup().type(field(), "prose");
      await waitFor(() => expect(barStatus()).toHaveTextContent("1 of 1"));
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      create.mockRestore();
    }
  });

  // An anchor body the case makes throw while find is open: the pane's error
  // boundary replaces the rows, so find leaves with them.
  it("closes an open bar and withholds find once a render error replaces the shown rows", async () => {
    const errors = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      renderScreen({ lineAnchors: FAILING_PROSE });
      await screen.findByText("anchor prose words");
      await waitFor(() => expect(available()).toBe(true));
      act(() => screen.getByRole("button", { name: "outside" }).focus());
      findInPage();
      expect(bar()).not.toBeNull();
      expect(errors).not.toHaveBeenCalled();
      act(failAnchor);
      await waitFor(() => expect(bar()).toBeNull());
      expect(
        screen.getByText("This file's diff couldn't be displayed."),
      ).toBeTruthy();
      expect(screen.queryByText("anchor prose words")).toBeNull();
      expect(available()).toBe(false);
      expect(errors).toHaveBeenCalled();
      for (const call of errors.mock.calls)
        expect(call.map(String).join(" ")).toContain(INJECTED);
    } finally {
      errors.mockRestore();
      anchorFails = false;
    }
  });

  it("closes the bar when its slot turns held, focus landing on the slots' sink", async () => {
    const view = renderScreen();
    await screen.findByText("anchor prose words");
    await waitFor(() => expect(available()).toBe(true));
    await press(screen.getByRole("button", { name: "in anchor" }), "{F3}");
    await waitFor(() => expect(document.activeElement).toBe(field()));
    // Another file selected: this slot is held while the next one prepares.
    view.rerender({}, true, "m");
    await waitFor(() => expect(bar()).toBeNull());
    const sink = document.activeElement as HTMLElement;
    expect(sink).not.toBe(document.body);
    expect(sink.tagName).toBe("SPAN");
    expect(sink.tabIndex).toBe(-1);
    expect(sink.classList.contains("sr-only")).toBe(true);
    // The slots' own sink: the first child of the slots' root, beside them.
    expect(sink.parentElement?.firstElementChild).toBe(sink);
    expect(sink.parentElement?.querySelector("[data-line-new-num]")).not.toBe(
      null,
    );
  });

  it("closes on Escape pressed in the pane and returns focus to the opener", async () => {
    renderScreen();
    await screen.findByText("anchor prose words");
    await waitFor(() => expect(available()).toBe(true));
    const opener = screen.getByRole("button", { name: "outside" });
    act(() => opener.focus());
    findInPage();
    await waitFor(() => expect(document.activeElement).toBe(field()));
    // A pointer press ends the bar's opening-focus hold.
    const inAnchor = screen.getByRole("button", { name: "in anchor" });
    await userEvent.setup().click(inAnchor);
    expect(document.activeElement).toBe(inAnchor);
    await userEvent.setup().keyboard("{Escape}");
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("counts an anchor body that mounts while the bar is open on the next re-count", async () => {
    const view = renderScreen();
    await screen.findByText("anchor prose words");
    await waitFor(() => expect(available()).toBe(true));
    await press(screen.getByRole("button", { name: "in anchor" }), "{F3}");
    await userEvent.setup().type(field(), "prose");
    await waitFor(() => expect(barStatus()).toHaveTextContent("1 of 1"));
    view.rerender({ lineAnchors: TWO_PROSE });
    await screen.findByText("later prose words");
    await waitFor(() => expect(barStatus()).toHaveTextContent("of 2"));
  });

  it("leaves a typechange's text half out of find on a host that does not anchor it", async () => {
    const half = {
      filePath: "link",
      data: { ...diff(TYPECHANGE), filePath: "link", isBinary: true },
      lineAnchors: bodies([
        { side: "old", line: 1, render: () => <HalfProse /> },
      ]),
    };
    const view = renderScreen(half);
    await waitFor(() =>
      expect(document.querySelector("[data-line-old-num]")).not.toBeNull(),
    );
    expect(screen.queryByText("half prose words")).toBeNull();
    expect(available()).toBe(false);
    // Control: the same half on a host that anchors it offers find.
    view.rerender({ ...half, typechangeAnchors: true });
    await screen.findByText("half prose words");
    expect(available()).toBe(true);
    act(() => screen.getByRole("button", { name: "outside" }).focus());
    findInPage();
    expect(bar()).not.toBeNull();
  });
});

describe("the real filter rail beside a diff pane", () => {
  it("takes the first press into its field and opens find on the second", async () => {
    renderRail();
    await screen.findByText("anchor prose words");
    await waitFor(() => expect(available()).toBe(true));
    await press(screen.getByRole("button", { name: "in anchor" }), MOD_F);
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(railField());
    await press(railField(), MOD_F);
    expect(bar()).not.toBeNull();
    expect(document.activeElement).toBe(field());
  });

  it("leaves the shortcut pressed on Clear filter to the filter, which focuses its field", async () => {
    renderRail();
    await screen.findByText("anchor prose words");
    await waitFor(() => expect(available()).toBe(true));
    await userEvent.setup().type(railField(), "n");
    const clear = screen.getByRole("button", { name: "Clear filter" });
    await press(clear, MOD_F);
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(railField());
    await press(railField(), MOD_F);
    expect(bar()).not.toBeNull();
  });

  it("leaves the second press alone over code-only rows, the field keeping focus", async () => {
    renderRail({ lineAnchors: undefined });
    await waitFor(() =>
      expect(document.querySelector("[data-line-new-num]")).not.toBeNull(),
    );
    expect(available()).toBe(false);
    await press(railField(), MOD_F);
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(railField());
  });
});

/** A review thread that starts folded and mounts its body only when expanded. */
function FoldedThread() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen((o) => !o)}>
        toggle thread
      </button>
      {open && <Markdown>{"folded thread words"}</Markdown>}
    </div>
  );
}
const FOLDED = bodies([
  { side: "new", line: 2, render: () => <FoldedThread /> },
]);

describe("find over a diff pane whose only thread is folded", () => {
  it("is offered only while the thread is expanded", async () => {
    renderScreen({ lineAnchors: FOLDED });
    const toggle = await screen.findByRole("button", { name: "toggle thread" });
    expect(available()).toBe(false);
    findInPage();
    expect(bar()).toBeNull();
    await userEvent.setup().click(toggle);
    await screen.findByText("folded thread words");
    await waitFor(() => expect(available()).toBe(true));
    await userEvent.setup().click(toggle);
    await waitFor(() => expect(available()).toBe(false));
    findInPage();
    expect(bar()).toBeNull();
  });
});

/** The pane with no list filter on screen, as with the sidebar collapsed. */
function BareScreen() {
  useHotkeysListener();
  const target = keyedPaneView("/repo", "commit-1", "n", "n");
  const slots = useFileSlots(target);
  return (
    <>
      <button type="button">outside</button>
      <FileSlots slots={slots} target={target}>
        {() => (
          <DiffContent
            filePath="n.txt"
            data={diff(CODE)}
            isPending={false}
            isError={false}
            lineAnchors={PROSE}
            renderAnchor={renderBody}
          />
        )}
      </FileSlots>
    </>
  );
}

describe("the filter shortcut with no list filter on screen", () => {
  it("opens nothing from inside a Raw diff, and opens its find from outside it", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(
      settingsKeys.settings,
      structuredClone(DEFAULT_SETTINGS),
    );
    render(
      <QueryClientProvider client={client}>
        <BareScreen />
      </QueryClientProvider>,
    );
    await screen.findByText("anchor prose words");
    await waitFor(() => expect(available()).toBe(true));
    await press(screen.getByRole("button", { name: "in anchor" }), MOD_F);
    expect(bar()).toBeNull();
    await press(screen.getByRole("button", { name: "outside" }), MOD_F);
    expect(bar()).not.toBeNull();
  });
});

/** A line composer showing its draft's Markdown preview, as MarkdownEditor's
 *  Preview tab draws it. */
const COMPOSER: NonNullable<PaneProps["lineWidget"]> = {
  enabled: true,
  render: () => <Markdown>{"unsent draft words"}</Markdown>,
};

/** Opens the line composer from the gutter's "+" on new line `line`. */
async function openComposer(line: number) {
  const num = await waitFor(() => {
    const cell = document
      .querySelector(`span[data-line-new-num="${line}"]`)
      ?.closest(".diff-line-num");
    expect(cell).toBeTruthy();
    return cell as HTMLElement;
  });
  fireEvent.mouseOver(num);
  fireEvent.mouseDown(
    num.closest("tr")?.querySelector(".diff-add-widget") as HTMLElement,
  );
  await screen.findByText("unsent draft words");
}

describe("an open line composer's preview", () => {
  it("is never searched, as a conversation's new comment box is not", async () => {
    renderScreen({ lineWidget: COMPOSER });
    await screen.findByText("anchor prose words");
    await openComposer(3);
    await waitFor(() => expect(available()).toBe(true));
    act(() => screen.getByRole("button", { name: "outside" }).focus());
    findInPage();
    const user = userEvent.setup();
    await user.type(field(), "words");
    await waitFor(() => expect(barStatus()).toHaveTextContent("1 of 1"));
    await user.clear(field());
    await user.type(field(), "unsent");
    await waitFor(() => expect(barStatus()).toHaveTextContent("No matches"));
  });

  it("offers no find beside a drawn thread with no text to search", async () => {
    // A drawn anchor keeps the pane's own gate open, so only the prose read
    // can refuse: the draft must not count as searchable prose.
    renderScreen({ lineWidget: COMPOSER, lineAnchors: FOLDED });
    await screen.findByRole("button", { name: "toggle thread" });
    await openComposer(3);
    // Past the prose watch's mutation callback.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(available()).toBe(false);
    findInPage();
    expect(bar()).toBeNull();
  });
});

describe("an open bar over Raw rows that draw a comment", () => {
  const paint = vi.fn((_all: Range[], _current: Range | null) => undefined);
  async function openOnProse() {
    paint.mockClear();
    setPainterForTests(() => ({ paint, clear: () => undefined }));
    const view = renderScreen();
    await screen.findByText("anchor prose words");
    await waitFor(() => expect(available()).toBe(true));
    await press(screen.getByRole("button", { name: "in anchor" }), "{F3}");
    await userEvent.setup().type(field(), "prose");
    await waitFor(() => expect(barStatus()).toHaveTextContent("1 of 1"));
    return view;
  }
  const writeSettings = (
    view: ReturnType<typeof renderScreen>,
    patch: Partial<typeof DEFAULT_SETTINGS>,
  ) =>
    act(() => {
      view.client.setQueryData(settingsKeys.settings, {
        ...structuredClone(DEFAULT_SETTINGS),
        ...patch,
      });
    });

  /** A re-count painted after the first `before` paints, its one match on a
   *  connected node inside `rows()`: the replacement rows, not the old ones. */
  async function recountedInside(before: number, rows: () => Element | null) {
    await waitFor(() => {
      expect(paint.mock.calls.length).toBeGreaterThan(before);
      const all = paint.mock.lastCall?.[0] ?? [];
      expect(all).toHaveLength(1);
      const node = all[0].startContainer;
      expect(node.isConnected).toBe(true);
      expect(rows()?.contains(node)).toBe(true);
    });
    expect(bar()).not.toBeNull();
    expect(barStatus()).toHaveTextContent("1 of 1");
  }
  /** The diff table drawing `code`, a line only one build holds. */
  const tableWith = (code: string) => () =>
    [...document.querySelectorAll("table")].find((t) =>
      t.textContent?.includes(code),
    ) ?? null;

  it("stays open and re-counts the new rows across a switch to split and back to unified", async () => {
    const view = await openOnProse();
    let before = paint.mock.calls.length;
    writeSettings(view, { diffViewMode: "split" });
    await settle();
    await recountedInside(before, () =>
      document.querySelector(".split-diff-view"),
    );
    before = paint.mock.calls.length;
    writeSettings(view, { diffViewMode: "unified" });
    await settle();
    expect(document.querySelector(".split-diff-view")).toBeNull();
    await recountedInside(before, () =>
      document.querySelector(".unified-diff-view"),
    );
  });

  it("stays open and re-counts the new rows across a rebuilt read that hides whitespace", async () => {
    const view = await openOnProse();
    let before = paint.mock.calls.length;
    writeSettings(view, { diffHideWhitespace: true });
    view.rerender({ data: { ...diff(CODE_NEXT), whitespaceHidden: true } });
    await recountedInside(before, tableWith("zzcode three"));
    before = paint.mock.calls.length;
    writeSettings(view, { diffHideWhitespace: false });
    view.rerender({ data: diff(CODE) });
    await recountedInside(before, tableWith("zzcode two"));
  });
});

/** An answerable reading pane around a Raw diff whose one drawn anchor has no
 *  prose, so the inner pane registers but cannot answer. */
function NestedScreen() {
  useHotkeysListener();
  const find = useFindScope({
    scopeKey: "outer",
    available: true,
    rowPad: "px-4",
  });
  return (
    <div
      ref={find.paneRef}
      tabIndex={-1}
      onKeyDown={find.onPaneKeyDown}
      data-testid="outer pane"
    >
      {find.bar}
      <div ref={find.rootRef}>
        <Markdown>{"outer prose words"}</Markdown>
      </div>
      <DiffContent
        filePath="n.txt"
        data={diff(CODE)}
        isPending={false}
        isError={false}
        lineAnchors={bodies([
          {
            side: "new",
            line: 2,
            render: () => <button type="button">bare anchor</button>,
          },
        ])}
        renderAnchor={renderBody}
      />
    </div>
  );
}

describe("a Raw diff nested inside another reading pane", () => {
  async function renderNested() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    client.setQueryData(
      settingsKeys.settings,
      structuredClone(DEFAULT_SETTINGS),
    );
    render(
      <QueryClientProvider client={client}>
        <NestedScreen />
      </QueryClientProvider>,
    );
    await screen.findByRole("button", { name: "bare anchor" });
    await waitFor(() => expect(available()).toBe(true));
  }

  it("leaves the filter chord pressed inside the diff to its other owner, unprevented", async () => {
    await renderNested();
    // Read after every listener, the window's hotkey listener included.
    const prevented: boolean[] = [];
    const record = (e: KeyboardEvent) => {
      if (e.key === "f") prevented.push(e.defaultPrevented);
    };
    window.addEventListener("keydown", record);
    try {
      await press(screen.getByRole("button", { name: "bare anchor" }), MOD_F);
      expect(prevented).toEqual([false]);
      expect(bar()).toBeNull();
      // Control: the same chord pressed on the outer pane itself opens it.
      await press(screen.getByTestId("outer pane"), MOD_F);
      expect(bar()).not.toBeNull();
    } finally {
      window.removeEventListener("keydown", record);
    }
  });

  it("closes the outer bar on Escape pressed inside the diff", async () => {
    await renderNested();
    act(() => screen.getByTestId("outer pane").focus());
    findInPage();
    expect(bar()).not.toBeNull();
    // A pointer press ends the bar's opening-focus hold.
    const inner = screen.getByRole("button", { name: "bare anchor" });
    const user = userEvent.setup();
    await user.click(inner);
    expect(document.activeElement).toBe(inner);
    await user.keyboard("{Escape}");
    expect(bar()).toBeNull();
  });
});
