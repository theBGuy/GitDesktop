// The file rail in a row too narrow for a list beside the diff: opening it
// turns the row into a column. jsdom has no layout, so these pin class tokens,
// the stacked marker, names, glyphs and focus, never a size.
import {
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  CaretUpIcon,
} from "@phosphor-icons/react";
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
import { Profiler, type ReactNode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DetailRail, DetailRailRow } from "@/components/detail-rail";
import { FileRowPath, FileTreeRows } from "@/components/file-tree-rows";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  useFileFilterStore,
  useFileListFilter,
} from "@/components/use-file-list-filter";
import {
  useFileListOrder,
  useFileListTree,
  useFileTreeStore,
  useFoldHidden,
} from "@/components/use-file-list-tree";
import { revealElement } from "@/features/find/find-dom";
import { TabPanel } from "@/features/repository/TabPanel";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import {
  type AppSettings,
  loadSettings,
  saveSettingsMerged,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsMerged: vi.fn(),
  saveSettingsPatch: vi.fn(),
}));
vi.mock("@/features/find/find-dom", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/find/find-dom")>()),
  revealElement: vi.fn(),
}));

/** The width every measured row reports; null = not yet measured. A store, so
 *  a change re-renders the row alone, as its ResizeObserver does. */
const pane = vi.hoisted(() => ({
  width: 900 as number | null,
  listeners: new Set<() => void>(),
}));
vi.mock("@/lib/use-container-width", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (cb: () => void) => {
    pane.listeners.add(cb);
    return () => pane.listeners.delete(cb);
  };
  return {
    useContainerWidth: () => [
      () => undefined,
      useSyncExternalStore(subscribe, () => pane.width),
    ],
  };
});
const setWidth = (width: number | null) =>
  act(() => {
    pane.width = width;
    for (const cb of pane.listeners) cb();
  });

// jsdom has no scrollIntoView; the rail calls it when a filter clears.
const scrolled: Element[] = [];
Element.prototype.scrollIntoView = function (this: Element) {
  scrolled.push(this);
};

type File = { path: string };
const F = (...paths: string[]): File[] => paths.map((path) => ({ path }));

const LAST = 'docs/say "hi"/[id].md';
const THIRTEEN = F(
  ...Array.from(
    { length: 12 },
    (_, i) => `src/file-${String(i).padStart(2, "0")}.ts`,
  ),
  LAST,
);
const NESTED = F("a/one.ts", "src/deep/two.ts", "z.ts");

let stored: AppSettings = DEFAULT_SETTINGS;

interface HarnessProps {
  name?: string;
  files?: File[];
  /** The file open from the start; the first one otherwise. */
  open?: string;
  withFilter?: boolean;
  /** What the list holds files of, and whether `files` are its own yet. */
  entity?: string;
  settled?: boolean;
  /** Rendered in the diff, as a view's own dialog is. */
  nested?: ReactNode;
}

function Harness({
  name = "a",
  files = THIRTEEN,
  open,
  withFilter = true,
  entity = "one",
  settled = true,
  nested,
}: HarnessProps) {
  const [picked, setPicked] = useState<string | null>(open ?? null);
  const scope = `stack-${name}`;
  const filter = useFileListFilter({
    scope,
    claimFocusFilter: false,
    files: useFileListOrder(files),
    settled,
    picked,
    onPick: setPicked,
    defaultHidden: useFoldHidden("branch-diff", scope, entity),
  });
  const tree = useFileListTree({
    filter,
    kind: "branch-diff",
    entity,
    onPick: setPicked,
  });
  return (
    <section data-rail={name}>
      <button type="button" onClick={() => setPicked("src/file-05.ts")}>
        Pick from outside
      </button>
      <DetailRailRow>
        <DetailRail
          ariaLabel={`Changed files ${name}`}
          filter={withFilter ? tree.rail : undefined}
        >
          <div data-rows="" onKeyDown={tree.onKeyDown}>
            <FileTreeRows
              tree={tree}
              renderFile={(f, slot) => (
                <button
                  type="button"
                  data-path={f.path}
                  style={slot.style}
                  onClick={() => setPicked(f.path)}
                >
                  <FileRowPath path={f.path} tree={slot.tree} />
                </button>
              )}
            />
          </div>
        </DetailRail>
        <main data-open-file={filter.openPath ?? ""}>
          <button type="button">Diff action</button>
          {nested}
        </main>
      </DetailRailRow>
    </section>
  );
}

function renderUi(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, stored);
  const wrap = (node: ReactNode) => (
    <QueryClientProvider client={client}>{node}</QueryClientProvider>
  );
  const utils = render(wrap(ui));
  return {
    unmount: utils.unmount,
    rerender: (node: ReactNode) => utils.rerender(wrap(node)),
  };
}

const hostEl = (name = "a") =>
  document.querySelector<HTMLElement>(`[data-rail="${name}"]`) as HTMLElement;
const railOf = (name = "a") =>
  hostEl(name).querySelector("aside") as HTMLElement;
const rowOf = (name = "a") => railOf(name).parentElement as HTMLElement;
const listOf = (name = "a") =>
  hostEl(name).querySelector("[data-rows]")?.parentElement;
const fileRow = (path: string) =>
  document.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`);
const folderRow = (dir: string) =>
  document.querySelector<HTMLElement>(`[data-tree-dir="${CSS.escape(dir)}"]`);
const caret = (label: "Expand file list" | "Collapse file list", name = "a") =>
  within(railOf(name)).getByRole("button", { name: label, hidden: true });
const field = () =>
  screen.getByRole<HTMLInputElement>("textbox", {
    name: "Filter changed files",
  });
const openFile = () =>
  document.querySelector("main")?.getAttribute("data-open-file");
const has = (el: Element, ...names: string[]) =>
  names.map((n) => el.classList.contains(n));
const classes = (el: Element) => Array.from(el.classList).sort();
const glyph = (button: HTMLElement) => button.querySelector("svg")?.innerHTML;
const focusOn = (el: HTMLElement | null) => act(() => el?.focus());

const ROW_STACK = ["min-w-0", "flex-col", "[&>:not(aside)]:min-h-0"];
const RAIL_STACK = [
  "max-h-[max(40%,4.5rem)]",
  "border-b",
  "shrink-0",
  "flex-col",
];
const RAIL_SIDE = ["border-r", "flex", "flex-col", "shrink-0", "w-72"];
const STRIP = ["border-r", "flex", "flex-col", "items-center", "shrink-0"];

function expectStacked(name = "a") {
  expect(has(rowOf(name), ...ROW_STACK)).toEqual([true, true, true]);
  expect(has(railOf(name), ...RAIL_STACK)).toEqual([true, true, true, true]);
  expect(railOf(name).dataset.railStacked).toBe("");
  expect(has(railOf(name), "w-72", "border-r")).toEqual([false, false]);
}
function expectSideBySide() {
  expect(classes(railOf())).toEqual(RAIL_SIDE);
  expect(has(rowOf(), ...ROW_STACK)).toEqual([false, false, false]);
  expect(railOf().hasAttribute("data-rail-stacked")).toBe(false);
}
function expectStrip(name = "a") {
  expect(classes(railOf(name))).toEqual([...STRIP, "w-7"]);
  expect(has(rowOf(name), ...ROW_STACK)).toEqual([false, false, false]);
  expect(railOf(name).hasAttribute("data-rail-stacked")).toBe(false);
}

beforeEach(() => {
  vi.clearAllMocks();
  stored = DEFAULT_SETTINGS;
  vi.mocked(loadSettings).mockImplementation(async () => stored);
  vi.mocked(saveSettingsMerged).mockImplementation(async (settings) => {
    stored = { ...stored, ...settings };
    return stored;
  });
  vi.mocked(saveSettingsPatch).mockImplementation(async (patch) => {
    stored = { ...stored, ...patch };
    return stored;
  });
  pane.width = 400;
  scrolled.length = 0;
  useUiStore.setState({ repoPath: "/repo-a" });
  useFileFilterStore.setState({ texts: {} });
  useFileTreeStore.setState({ folds: {} });
});

afterEach(() => {
  expect(unmockedCommands).toEqual([]);
});

describe("when the row stacks", () => {
  it("a narrow open row stacks", () => {
    renderUi(<Harness />);
    fireEvent.click(caret("Expand file list"));
    expectStacked();
    // The list comes first in the DOM, and every control stays in the strip.
    expect(rowOf().firstElementChild).toBe(railOf());
    const names = within(railOf())
      .getAllByRole("button")
      .slice(0, 2)
      .map((b) => b.getAttribute("aria-label"));
    expect(names).toEqual(["Directory tree view", "Collapse file list"]);
    expect(field()).toBeTruthy();
    expect(fileRow(LAST)).not.toBeNull();
  });

  it("a narrow closed row keeps the strip in a row", () => {
    renderUi(<Harness />);
    expect(has(rowOf(), "flex-col")).toEqual([false]);
    expectStrip();
  });

  it.each([900, null])(
    "a wide row is unchanged, open and closed, measured or not (%s)",
    (width) => {
      pane.width = width;
      const open = renderUi(<Harness />);
      expect(has(railOf(), "w-72")).toEqual([true]);
      expectSideBySide();
      open.unmount();
      stored = { ...DEFAULT_SETTINGS, diffFileListCollapsed: true };
      renderUi(<Harness />);
      expectStrip();
    },
  );

  it("511 stacks, 512 does not", () => {
    pane.width = 511;
    const narrow = renderUi(<Harness />);
    fireEvent.click(caret("Expand file list"));
    expectStacked();
    narrow.unmount();
    pane.width = 512;
    renderUi(<Harness />);
    expect(has(railOf(), "w-72")).toEqual([true]);
    expectSideBySide();
  });

  it("a rail without a filter stacks too, and reveals nothing", () => {
    renderUi(<Harness withFilter={false} open={LAST} />);
    fireEvent.click(caret("Expand file list"));
    expectStacked();
    expect(revealElement).not.toHaveBeenCalled();
  });

  it("opening a list in a dialog leaves the one under it closed", () => {
    renderUi(
      <Harness
        nested={
          <Dialog open>
            <DialogContent>
              <DialogTitle>Stashes</DialogTitle>
              <Harness name="b" />
            </DialogContent>
          </Dialog>
        }
      />,
    );
    fireEvent.click(caret("Expand file list", "b"));
    expectStacked("b");
    expectStrip("a");
  });
});

describe("crossing the width", () => {
  it.each([
    { collapsed: false, wide: expectSideBySide },
    { collapsed: true, wide: expectStrip },
  ])(
    "regaining room un-stacks in the same render and drops the transient open (collapsed: $collapsed)",
    ({ collapsed, wide }) => {
      stored = { ...DEFAULT_SETTINGS, diffFileListCollapsed: collapsed };
      const frames: boolean[] = [];
      renderUi(
        <Profiler
          id="rail"
          onRender={() => {
            frames.push("railStacked" in railOf().dataset);
          }}
        >
          <Harness />
        </Profiler>,
      );
      fireEvent.click(caret("Expand file list"));
      expectStacked();
      frames.length = 0;
      setWidth(900);
      wide();
      expect(frames.length).toBeGreaterThan(0);
      expect(frames).not.toContain(true);
      setWidth(400);
      expect(caret("Expand file list")).toBeTruthy();
      expectStrip();
    },
  );

  it("the caret keeps focus across the crossing", () => {
    renderUi(<Harness />);
    fireEvent.click(caret("Expand file list"));
    const before = caret("Collapse file list");
    focusOn(before);
    setWidth(900);
    expectSideBySide();
    expect(document.activeElement).toBe(caret("Collapse file list"));
    expect(caret("Collapse file list")).toBe(before);
  });
});

describe("using the stacked list", () => {
  it("picking a file leaves the list open", async () => {
    const user = userEvent.setup();
    renderUi(<Harness />);
    await user.click(caret("Expand file list"));
    await user.click(fileRow("src/file-03.ts") as HTMLElement);
    expect(caret("Collapse file list")).toBeTruthy();
    expectStacked();
    expect(openFile()).toBe("src/file-03.ts");

    await user.type(field(), "file-07{Enter}");
    expectStacked();
    expect(openFile()).toBe("src/file-07.ts");
    expect(document.activeElement).toBe(fileRow("src/file-07.ts"));
  });

  it.each([
    {
      route: "the caret",
      open: async () => {
        await userEvent.click(caret("Expand file list"));
      },
      lands: () => caret("Collapse file list"),
    },
    {
      route: "the action, from outside the rail",
      open: async () => {
        focusOn(screen.getByRole("button", { name: "Diff action" }));
        act(() => {
          dispatchAction("toggle-diff-file-list");
        });
      },
      lands: () => screen.getByRole("button", { name: "Diff action" }),
    },
    {
      route: "the filter chord, from the diff",
      open: async () => {
        focusOn(screen.getByRole("button", { name: "Diff action" }));
        await userEvent.keyboard("{Control>}f{/Control}");
      },
      lands: field,
    },
    {
      route: "the closed strip's funnel",
      text: "file-0",
      open: async () => {
        await userEvent.click(
          screen.getByRole("button", { name: /Show the file list/ }),
        );
      },
      lands: field,
    },
  ])("each route opens the stacked list: $route", async (c) => {
    if (c.text) useFileFilterStore.getState().setText("stack-a", c.text);
    renderUi(<Harness />);
    await c.open();
    expect(railOf().dataset.railStacked).toBe("");
    expectStacked();
    expect(document.activeElement).toBe(c.lands());
    expect(saveSettingsMerged).not.toHaveBeenCalled();
    expect(saveSettingsPatch).not.toHaveBeenCalled();
  });

  it("a narrow open and close writes nothing and lands focus on the other caret", async () => {
    const user = userEvent.setup();
    renderUi(<Harness />);
    focusOn(caret("Expand file list"));
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(caret("Collapse file list"));
    expectStacked();
    await user.keyboard("{Enter}");
    expect(document.activeElement).toBe(caret("Expand file list"));
    expectStrip();
    expect(saveSettingsMerged).not.toHaveBeenCalled();
    expect(saveSettingsPatch).not.toHaveBeenCalled();
  });

  it("glyphs follow the layout", () => {
    const bare = (icon: ReactNode) => {
      const { container, unmount } = render(icon);
      const html = container.querySelector("svg")?.innerHTML;
      unmount();
      expect(html).toBeTruthy();
      return html;
    };
    const left = bare(<CaretLeftIcon />);
    const right = bare(<CaretRightIcon />);
    const up = bare(<CaretUpIcon />);
    const down = bare(<CaretDownIcon />);
    expect(new Set([left, right, up, down]).size).toBe(4);

    const open = renderUi(<Harness />);
    expect(glyph(caret("Expand file list"))).toBe(down);
    fireEvent.click(caret("Expand file list"));
    expect(glyph(caret("Collapse file list"))).toBe(up);
    setWidth(900);
    expect(glyph(caret("Collapse file list"))).toBe(left);
    open.unmount();

    stored = { ...DEFAULT_SETTINGS, diffFileListCollapsed: true };
    renderUi(<Harness />);
    expect(glyph(caret("Expand file list"))).toBe(right);
  });

  it("the no-match block fits the stacked list", async () => {
    const user = userEvent.setup();
    renderUi(<Harness />);
    await user.click(caret("Expand file list"));
    await user.type(field(), "zzz");
    const block = () =>
      screen.getByText("No files match the filter").parentElement as Element;
    const STACK = ["py-1", "min-h-0", "overflow-y-auto"];
    expect(has(block(), ...STACK)).toEqual([true, true, true]);
    expect(has(block(), "py-8")).toEqual([false]);
    setWidth(900);
    expect(has(block(), ...STACK)).toEqual([false, false, false]);
    expect(has(block(), "py-8")).toEqual([true]);
  });
});

describe("keeping the open row in view", () => {
  it("opening stacked reveals the open row inside the list", async () => {
    renderUi(<Harness open={LAST} />);
    expect(revealElement).not.toHaveBeenCalled();
    focusOn(screen.getByRole("button", { name: "Diff action" }));
    act(() => {
      dispatchAction("toggle-diff-file-list");
    });
    expect(vi.mocked(revealElement).mock.calls).toEqual([
      [fileRow(LAST), listOf(), 0],
    ]);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Diff action" }),
    );
    // Closing and opening again reveals once more; a wide row never does.
    fireEvent.click(caret("Collapse file list"));
    fireEvent.click(caret("Expand file list"));
    expect(revealElement).toHaveBeenCalledTimes(2);
    vi.mocked(revealElement).mockClear();
    setWidth(900);
    fireEvent.click(caret("Collapse file list"));
    await waitFor(() => caret("Expand file list"));
    fireEvent.click(caret("Expand file list"));
    await waitFor(() => caret("Collapse file list"));
    expect(revealElement).not.toHaveBeenCalled();
  });

  it("a new open row is revealed while stacked, and nothing is on a plain re-render", () => {
    renderUi(<Harness open={LAST} />);
    fireEvent.click(caret("Expand file list"));
    expect(revealElement).toHaveBeenCalledTimes(1);
    setWidth(401);
    expect(revealElement).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Pick from outside" }));
    expect(vi.mocked(revealElement).mock.calls[1]).toEqual([
      fileRow("src/file-05.ts"),
      listOf(),
      0,
    ]);
    setWidth(402);
    expect(revealElement).toHaveBeenCalledTimes(2);
  });

  it("a filtered-out open file reveals nothing until the filter clears", async () => {
    const user = userEvent.setup();
    useFileFilterStore.getState().setText("stack-a", "file-0");
    renderUi(<Harness open={LAST} />);
    await user.click(
      screen.getByRole("button", { name: /Show the file list/ }),
    );
    expectStacked();
    expect(fileRow(LAST)).toBeNull();
    expect(revealElement).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(scrolled).toEqual([]);
    expect(vi.mocked(revealElement).mock.calls).toEqual([
      [fileRow(LAST), listOf(), 0],
    ]);
  });

  it("clearing a filter the open file matched all along reveals it once, in the list alone", async () => {
    const user = userEvent.setup();
    renderUi(<Harness open={LAST} />);
    await user.click(caret("Expand file list"));
    await user.type(field(), "docs");
    expect(fileRow(LAST)).not.toBeNull();
    expect(revealElement).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    expect(field().value).toBe("");
    expect(vi.mocked(revealElement).mock.calls.slice(1)).toEqual([
      [fileRow(LAST), listOf(), 0],
    ]);
    setWidth(401);
    expect(revealElement).toHaveBeenCalledTimes(2);
    expect(scrolled).toEqual([]);
  });

  it("clearing the filter in a wide row scrolls the open row into view", async () => {
    pane.width = 900;
    const user = userEvent.setup();
    renderUi(<Harness open={LAST} />);
    await user.type(field(), "docs");
    await user.keyboard("{Escape}");
    expect(scrolled).toEqual([fileRow(LAST)]);
    expect(revealElement).not.toHaveBeenCalled();
  });

  it("clearing the filter over unsettled rows reveals once, in the list alone", async () => {
    const user = userEvent.setup();
    const { rerender } = renderUi(<Harness open={LAST} />);
    await user.click(caret("Expand file list"));
    await user.type(field(), "docs");
    rerender(<Harness open={LAST} settled={false} />);
    expect(revealElement).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    expect(field().value).toBe("");
    expect(revealElement).toHaveBeenCalledTimes(2);
    setWidth(401);
    expect(revealElement).toHaveBeenCalledTimes(2);
    expect(scrolled).toEqual([]);
  });

  it("widening a filter that hid the open file reveals its row once", async () => {
    const user = userEvent.setup();
    renderUi(<Harness open={LAST} />);
    await user.click(caret("Expand file list"));
    expect(revealElement).toHaveBeenCalledTimes(1);
    await user.type(field(), "src");
    expect(fileRow(LAST)).toBeNull();
    expect(revealElement).toHaveBeenCalledTimes(1);
    await user.keyboard("{Backspace}{Backspace}");
    expect(field().value).toBe("s");
    expect(vi.mocked(revealElement).mock.calls.slice(1)).toEqual([
      [fileRow(LAST), listOf(), 0],
    ]);
    expect(scrolled).toEqual([]);
  });

  it("hiding and showing the tab reveals nothing", () => {
    const tab = (active: boolean) => (
      <TabPanel active={active}>
        <Harness open={LAST} />
      </TabPanel>
    );
    const { rerender } = renderUi(tab(true));
    fireEvent.click(caret("Expand file list"));
    expect(revealElement).toHaveBeenCalledTimes(1);
    rerender(tab(false));
    rerender(tab(true));
    expectStacked();
    expect(revealElement).toHaveBeenCalledTimes(1);
  });

  it("another entity with the same open path reveals once, when its own rows arrive", () => {
    const { rerender } = renderUi(<Harness open={LAST} />);
    fireEvent.click(caret("Expand file list"));
    expect(revealElement).toHaveBeenCalledTimes(1);
    rerender(<Harness open={LAST} entity="two" settled={false} />);
    setWidth(401);
    expect(revealElement).toHaveBeenCalledTimes(1);
    rerender(<Harness open={LAST} entity="two" files={[...THIRTEEN]} />);
    expect(openFile()).toBe(LAST);
    expect(vi.mocked(revealElement).mock.calls.slice(1)).toEqual([
      [fileRow(LAST), listOf(), 0],
    ]);
    setWidth(402);
    expect(revealElement).toHaveBeenCalledTimes(2);
  });

  it.each([
    { rows: "kept", files: THIRTEEN },
    { rows: "gone", files: [] },
  ])(
    "the same entity loading again reveals nothing (rows $rows meanwhile)",
    ({ files }) => {
      const { rerender } = renderUi(<Harness open={LAST} />);
      fireEvent.click(caret("Expand file list"));
      expect(revealElement).toHaveBeenCalledTimes(1);
      rerender(<Harness open={LAST} files={files} settled={false} />);
      rerender(<Harness open={LAST} />);
      expect(fileRow(LAST)).not.toBeNull();
      expect(revealElement).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { meanwhile: "the same file stays open", pick: false, lands: LAST },
    {
      meanwhile: "another file is picked",
      pick: true,
      lands: "src/file-05.ts",
    },
  ])(
    "a list opened over unsettled rows reveals once, and once more when they settle ($meanwhile)",
    ({ pick, lands }) => {
      const { rerender } = renderUi(<Harness open={LAST} settled={false} />);
      fireEvent.click(caret("Expand file list"));
      expect(vi.mocked(revealElement).mock.calls).toEqual([
        [fileRow(LAST), listOf(), 0],
      ]);
      setWidth(401);
      if (pick)
        fireEvent.click(
          screen.getByRole("button", { name: "Pick from outside" }),
        );
      expect(openFile()).toBe(lands);
      expect(revealElement).toHaveBeenCalledTimes(1);
      rerender(<Harness open={LAST} />);
      expect(vi.mocked(revealElement).mock.calls.slice(1)).toEqual([
        [fileRow(lands), listOf(), 0],
      ]);
      setWidth(402);
      expect(revealElement).toHaveBeenCalledTimes(2);
    },
  );

  it("a list closed while its rows load reveals again on the next open", () => {
    const { rerender } = renderUi(<Harness open={LAST} />);
    fireEvent.click(caret("Expand file list"));
    rerender(<Harness open={LAST} settled={false} />);
    fireEvent.click(caret("Collapse file list"));
    expect(revealElement).toHaveBeenCalledTimes(1);
    fireEvent.click(caret("Expand file list"));
    expect(revealElement).toHaveBeenCalledTimes(2);
  });

  it("another entity in a wide row reveals nothing", () => {
    pane.width = 900;
    const { rerender } = renderUi(<Harness open={LAST} />);
    rerender(<Harness open={LAST} entity="two" settled={false} />);
    rerender(<Harness open={LAST} entity="two" />);
    expect(fileRow(LAST)).not.toBeNull();
    expect(revealElement).not.toHaveBeenCalled();
  });

  it("tree mode reveals the folder row that hides the open file", () => {
    stored = { ...DEFAULT_SETTINGS, fileListViewMode: "tree" };
    pane.width = 900;
    renderUi(<Harness files={NESTED} open="src/deep/two.ts" />);
    const folded = folderRow("src/deep") ?? folderRow("src");
    fireEvent.click(folded as HTMLElement);
    expect(fileRow("src/deep/two.ts")).toBeNull();
    const dir = (folded as HTMLElement).dataset.treeDir as string;
    setWidth(400);
    fireEvent.click(caret("Expand file list"));
    expect(openFile()).toBe("src/deep/two.ts");
    expect(vi.mocked(revealElement).mock.calls[0]?.[0]).toBe(folderRow(dir));
    expect(vi.mocked(revealElement).mock.calls).toEqual([
      [folderRow(dir), listOf(), 0],
    ]);
  });

  it("folding and unfolding the open file's folder reveals nothing", () => {
    stored = { ...DEFAULT_SETTINGS, fileListViewMode: "tree" };
    renderUi(<Harness files={NESTED} open="src/deep/two.ts" />);
    fireEvent.click(caret("Expand file list"));
    expect(revealElement).toHaveBeenCalledTimes(1);
    const folder = () =>
      (folderRow("src/deep") ?? folderRow("src")) as HTMLElement;
    fireEvent.click(folder());
    expect(fileRow("src/deep/two.ts")).toBeNull();
    expect(revealElement).toHaveBeenCalledTimes(1);
    fireEvent.click(folder());
    expect(fileRow("src/deep/two.ts")).not.toBeNull();
    expect(openFile()).toBe("src/deep/two.ts");
    expect(revealElement).toHaveBeenCalledTimes(1);
  });

  it("unfolding the folder that hid the open file reveals nothing", () => {
    stored = { ...DEFAULT_SETTINGS, fileListViewMode: "tree" };
    pane.width = 900;
    renderUi(<Harness files={NESTED} open="src/deep/two.ts" />);
    const folder = () =>
      (folderRow("src/deep") ?? folderRow("src")) as HTMLElement;
    fireEvent.click(folder());
    setWidth(400);
    fireEvent.click(caret("Expand file list"));
    expect(revealElement).toHaveBeenCalledTimes(1);
    fireEvent.click(folder());
    expect(fileRow("src/deep/two.ts")).not.toBeNull();
    expect(revealElement).toHaveBeenCalledTimes(1);
  });

  it("a flip to the tree while stacked reveals the moved open row", async () => {
    const user = userEvent.setup();
    renderUi(<Harness files={NESTED} open="z.ts" />);
    await user.click(caret("Expand file list"));
    expect(revealElement).toHaveBeenCalledTimes(1);
    await user.click(
      screen.getByRole("button", { name: "Directory tree view" }),
    );
    await waitFor(() => expect(folderRow("a")).not.toBeNull());
    expect(vi.mocked(revealElement).mock.calls.slice(1)).toEqual([
      [fileRow("z.ts"), listOf(), 0],
    ]);
  });
});
