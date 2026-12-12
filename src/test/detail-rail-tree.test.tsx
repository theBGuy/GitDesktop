// The file rails' tree view: the rail's toggle and action, the tree hook's
// rows, keys, folds and order, and where focus lands after a flip. A harness
// rail is a consumer in miniature: useFileListOrder -> useFileListFilter ->
// useFileListTree -> FileTreeRows, its rows rendered through FileRowPath.
// Folder state in a non-listbox rail is read from `aria-expanded`.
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
import { type ReactNode, useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DetailRail,
  DetailRailFilterStatus,
  DetailRailRow,
} from "@/components/detail-rail";
import { FileRowPath, FileTreeRows } from "@/components/file-tree-rows";
import { PanelActivityBoundary } from "@/components/panel-portal";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  useFileFilterStore,
  useFileListFilter,
} from "@/components/use-file-list-filter";
import {
  type FileTreeKind,
  fileTreeKey,
  useFileListOrder,
  useFileListTree,
  useFileTreeStore,
} from "@/components/use-file-list-tree";
import { TabPanel } from "@/features/repository/TabPanel";
import { getAvailableSnapshot } from "@/lib/hotkeys/handler-registry";
import { dispatchAction, dispatchShortcut } from "@/lib/hotkeys/hotkeys";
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

const pane = vi.hoisted(() => ({ width: 900 as number | null }));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, pane.width],
}));

// jsdom has no scrollIntoView; the spy records which element scrolled.
const scrolled: Element[] = [];
Element.prototype.scrollIntoView = function (this: Element) {
  scrolled.push(this);
};

type File = { path: string };
const F = (...paths: string[]): File[] => paths.map((path) => ({ path }));

const pickSpy = vi.fn<(at: string) => void>();
let stored: AppSettings = DEFAULT_SETTINGS;
const TREE: AppSettings = { ...DEFAULT_SETTINGS, fileListViewMode: "tree" };

interface RailProps {
  name?: string;
  files: File[];
  settled?: boolean;
  entity?: string;
  kind?: FileTreeKind;
  scope?: string;
  /** BranchDiffView's arm: a listbox of options. */
  option?: boolean;
  panelActive?: boolean;
  /** Hands the rail `filter.rail` (no tree) instead of `tree.rail`. */
  plain?: boolean;
  /** Re-parks lost focus on the enclosing dialog ahead of the rail's effects. */
  repark?: boolean;
}

let reparked = false;
/** Base UI focuses a popup whose focused node was removed; jsdom sends no
 *  focusout for a removed node, so the re-park is staged in the same commit. */
function Reparker({ mode }: { mode: string }) {
  useLayoutEffect(() => {
    if (mode === "" || document.activeElement !== document.body) return;
    const popup = document.querySelector<HTMLElement>('[role="dialog"]');
    popup?.focus();
    if (popup !== null && document.activeElement === popup) reparked = true;
  });
  return null;
}

function TreeRail({
  name = "a",
  files,
  settled = true,
  entity = "one",
  kind = "branch-diff",
  scope,
  option = false,
  panelActive = true,
  plain = false,
  repark = false,
}: RailProps) {
  const [picked, setPicked] = useState<string | null>(null);
  const [pickedFor, setPickedFor] = useState(entity);
  if (pickedFor !== entity) {
    setPickedFor(entity);
    setPicked(null);
  }
  const pick = (path: string) => {
    pickSpy(`${name}:${path}`);
    setPicked(path);
  };
  const ordered = useFileListOrder(files);
  const filter = useFileListFilter({
    scope: scope ?? `rail-${name}`,
    claimFocusFilter: false,
    files: ordered,
    settled,
    picked,
    onPick: pick,
  });
  const tree = useFileListTree({ filter, kind, entity, onPick: pick });
  return (
    <PanelActivityBoundary active={panelActive}>
      <section data-rail={name}>
        {repark ? <Reparker mode={tree.mode} /> : null}
        <DetailRailFilterStatus filter={filter.rail} />
        <DetailRailRow>
          <DetailRail
            ariaLabel={`Changed files ${name}`}
            role={option ? "listbox" : undefined}
            filter={plain ? filter.rail : tree.rail}
          >
            <div data-rows="" onKeyDown={tree.onKeyDown}>
              <FileTreeRows
                tree={tree}
                option={option}
                renderFile={(f, slot) => (
                  <button
                    type="button"
                    data-path={f.path}
                    role={option ? "option" : undefined}
                    aria-selected={
                      option ? f.path === filter.openPath : undefined
                    }
                    aria-current={
                      !option && f.path === filter.openPath ? "true" : undefined
                    }
                    style={slot.style}
                    className="flex w-full px-3 py-1.5 text-left text-xs"
                    onClick={() => pick(f.path)}
                  >
                    <FileRowPath
                      path={f.path}
                      tree={slot.tree}
                      className="flex-1 font-mono"
                    />
                    <span>+1 -2</span>
                  </button>
                )}
              />
            </div>
          </DetailRail>
          <main data-open-file={filter.openPath ?? ""}>
            <button type="button">Diff action</button>
          </main>
        </DetailRailRow>
      </section>
    </PanelActivityBoundary>
  );
}

let setPaletteOpen: (open: boolean) => void = () => undefined;
/** A palette stand-in: a Dialog with no trigger, opened from test code, so
 *  its close returns focus to whatever was focused before it opened. */
function Palette() {
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    setPaletteOpen = setOpen;
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <DialogTitle>Command palette</DialogTitle>
        <input aria-label="Command" />
      </DialogContent>
    </Dialog>
  );
}

function renderTree(ui: ReactNode, { loaded = true } = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (loaded) client.setQueryData(settingsKeys.settings, stored);
  const wrap = (node: ReactNode) => (
    <QueryClientProvider client={client}>{node}</QueryClientProvider>
  );
  const utils = render(wrap(ui));
  return {
    client,
    unmount: utils.unmount,
    rerender: (node: ReactNode) => utils.rerender(wrap(node)),
  };
}

const railEl = (name = "a") =>
  document.querySelector<HTMLElement>(`[data-rail="${name}"]`) as HTMLElement;
const toggleOf = (name = "a") =>
  within(railEl(name)).getByRole("button", {
    name: "Directory tree view",
    hidden: true,
  });
const queryToggle = (name = "a") =>
  within(railEl(name)).queryByRole("button", {
    name: "Directory tree view",
    hidden: true,
  });
const fieldOf = (name = "a") =>
  within(railEl(name)).getByRole<HTMLInputElement>("textbox", {
    name: "Filter changed files",
    hidden: true,
  });
const folder = (path: string, name = "a") =>
  railEl(name).querySelector<HTMLElement>(
    `[data-tree-dir="${CSS.escape(path)}"]`,
  );
const rowOf = (path: string, name = "a") =>
  railEl(name).querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`);
const openPath = (name = "a") =>
  railEl(name).querySelector("main")?.getAttribute("data-open-file");
/** Every rendered row, in order: folders as `dir:<path>`, files by path. */
const rowsOf = (name = "a") =>
  Array.from(
    railEl(name).querySelectorAll<HTMLElement>(
      "[data-rows] [data-tree-dir], [data-rows] [data-path]",
    ),
    (el) =>
      el.dataset.treeDir !== undefined
        ? `dir:${el.dataset.treeDir}`
        : (el.dataset.path ?? ""),
  );
const focusOn = (el: HTMLElement | null) => act(() => el?.focus());
const toBody = () =>
  act(() => {
    (document.activeElement as HTMLElement | null)?.blur();
  });
const key = (k: string, init: Partial<KeyboardEventInit> = {}) =>
  fireEvent.keyDown(document.activeElement as HTMLElement, { key: k, ...init });
const picks = () => pickSpy.mock.calls.map(([at]) => at);

beforeEach(() => {
  vi.clearAllMocks();
  stored = DEFAULT_SETTINGS;
  vi.mocked(loadSettings).mockImplementation(async () => stored);
  vi.mocked(saveSettingsPatch).mockImplementation(async (patch) => {
    stored = { ...stored, ...patch };
    return stored;
  });
  vi.mocked(saveSettingsMerged).mockImplementation(async (settings) => {
    stored = { ...stored, ...settings };
    return stored;
  });
  pane.width = 900;
  scrolled.length = 0;
  useUiStore.setState({ repoPath: "/repo-a" });
  useFileFilterStore.setState({ texts: {} });
  useFileTreeStore.setState({ folds: {} });
});

afterEach(() => {
  expect(unmockedCommands).toEqual([]);
});

const ABZ = F("a/x.ts", "b/y.ts", "z.ts");
const ZBA = F("z.ts", "b/y.ts", "a/x.ts");
const NESTED = F("src/a/x.ts", "src/a/y.ts", "src/b.ts", "z.ts");

describe("the tree toggle (AC-12, AC-13, AC-15)", () => {
  it("sits between the field group and the caret and follows the mode", async () => {
    const user = userEvent.setup();
    renderTree(<TreeRail files={ABZ} />);
    const toggle = toggleOf();
    const group = railEl().querySelector('[data-slot="input-group"]');
    const caret = within(railEl()).getByRole("button", {
      name: "Collapse file list",
    });
    expect(
      (group as Element).compareDocumentPosition(toggle) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      toggle.compareDocumentPosition(caret) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle).toHaveAttribute("title", "Group files by directory");
    await user.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-pressed", "true"));
    expect(toggle).toHaveAttribute("title", "Show files as a flat list");
    expect(saveSettingsPatch).toHaveBeenCalledWith({
      fileListViewMode: "tree",
    });
  });

  it("is absent collapsed, width-forced, without a filter or without a tree", () => {
    stored = { ...DEFAULT_SETTINGS, diffFileListCollapsed: true };
    const v = renderTree(<TreeRail files={ABZ} />);
    expect(queryToggle()).toBeNull();
    v.unmount();
    stored = DEFAULT_SETTINGS;
    pane.width = 400;
    const w = renderTree(<TreeRail files={ABZ} />);
    expect(queryToggle()).toBeNull();
    w.unmount();
    pane.width = 900;
    const p = renderTree(<TreeRail files={ABZ} plain />);
    expect(queryToggle()).toBeNull();
    expect(fieldOf()).toBeTruthy();
    p.unmount();
    renderTree(
      <QueryClientProvider client={new QueryClient()}>
        <DetailRailRow>
          <section data-rail="n">
            <DetailRail ariaLabel="No filter">
              <div />
            </DetailRail>
          </section>
        </DetailRailRow>
      </QueryClientProvider>,
    );
    expect(queryToggle("n")).toBeNull();
  });

  it("one press flips every mounted rail and keeps focus on the toggle", async () => {
    const user = userEvent.setup();
    stored = TREE;
    renderTree(
      <>
        <TreeRail name="a" files={ABZ} />
        <TreeRail name="b" files={ABZ} />
      </>,
    );
    expect(folder("a", "b")).not.toBeNull();
    await user.click(toggleOf("a"));
    await waitFor(() => expect(folder("a", "b")).toBeNull());
    expect(folder("a", "a")).toBeNull();
    expect(toggleOf("b")).toHaveAttribute("aria-pressed", "false");
    expect(toggleOf("a")).toHaveFocus();
  });

  it("before the settings load it reads list and a press changes nothing", async () => {
    const user = userEvent.setup();
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise(() => undefined),
    );
    renderTree(<TreeRail files={ABZ} />, { loaded: false });
    expect(toggleOf()).toHaveAttribute("aria-pressed", "false");
    expect(getAvailableSnapshot().has("toggle-file-list-tree")).toBe(false);
    await user.click(toggleOf());
    expect(toggleOf()).toHaveAttribute("aria-pressed", "false");
    expect(saveSettingsPatch).not.toHaveBeenCalled();
    expect(folder("a")).toBeNull();
  });
});

describe("tree rows (AC-19, AC-21, AC-35, AC-38, AC-42)", () => {
  it("folders first, compacted chains, indents and counts", () => {
    stored = TREE;
    renderTree(
      <TreeRail
        files={F("z.ts", "deep/er/chain/c.ts", "src/b.ts", "src/a.ts")}
      />,
    );
    expect(rowsOf()).toEqual([
      "dir:deep/er/chain",
      "deep/er/chain/c.ts",
      "dir:src",
      "src/a.ts",
      "src/b.ts",
      "z.ts",
    ]);
    const chain = folder("deep/er/chain") as HTMLElement;
    expect(chain).toHaveTextContent("deep/er/chain");
    expect(chain.style.paddingLeft).toBe("8px");
    expect(rowOf("src/a.ts")?.style.paddingLeft).toBe("24px");
    expect(rowOf("z.ts")?.style.paddingLeft).toBe("12px");
    expect(folder("src")).toHaveAttribute("aria-label", "src — 2 files");
    expect(chain).toHaveAttribute("aria-label", "deep/er/chain — 1 file");
    // Visible text is the basename; the full path is the title.
    const cell = rowOf("src/a.ts")?.querySelector('[aria-hidden="true"]');
    expect(cell).toHaveAttribute("title", "src/a.ts");
    expect(cell?.textContent).toBe("a.ts");
  });

  it("a rail row box: py-1.5 and pr-3 on folders, never py-1 or pr-2", () => {
    stored = TREE;
    renderTree(<TreeRail files={ABZ} />);
    const tokens = (folder("a") as HTMLElement).className.split(/\s+/);
    expect(tokens).toEqual(expect.arrayContaining(["py-1.5", "pr-3"]));
    expect(tokens).not.toContain("py-1");
    expect(tokens).not.toContain("pr-2");
  });

  it("two files with one basename have distinct full-path names", () => {
    stored = TREE;
    renderTree(<TreeRail files={F("src/index.ts", "test/index.ts")} />);
    const src = screen.getByRole("button", {
      name: /^src\/index\.ts\s*\+1 -2$/,
    });
    const test = screen.getByRole("button", {
      name: /^test\/index\.ts\s*\+1 -2$/,
    });
    expect(src).not.toBe(test);
    expect(src).not.toHaveAttribute("aria-label");
  });

  it("a non-listbox folder carries aria-expanded and a stateless label", () => {
    stored = TREE;
    renderTree(<TreeRail files={ABZ} />);
    const a = folder("a") as HTMLElement;
    expect(a).toHaveAttribute("aria-expanded", "true");
    expect(a).not.toHaveAttribute("role");
    expect(a).toHaveAttribute("aria-label", "a — 1 file");
    fireEvent.click(a);
    expect(folder("a")).toHaveAttribute("aria-expanded", "false");
    expect(folder("a")).toHaveAttribute("aria-label", "a — 1 file");
  });

  it("a listbox folder is an unselected option whose label carries the state", () => {
    stored = TREE;
    renderTree(<TreeRail files={ABZ} option />);
    const a = folder("a") as HTMLElement;
    expect(a).toHaveAttribute("role", "option");
    expect(a).toHaveAttribute("aria-selected", "false");
    expect(a).not.toHaveAttribute("aria-expanded");
    expect(a).toHaveAttribute("aria-label", "a — 1 file, expanded");
    fireEvent.click(a);
    expect(folder("a")).toHaveAttribute("aria-label", "a — 1 file, collapsed");
  });
});

describe("tree keys (AC-22..AC-25)", () => {
  it("Up/Down walk every row, clamp at both ends and pick only files", () => {
    stored = TREE;
    const files = F(
      "z-root.ts",
      "lib/back\\slash.ts",
      'docs/say "hi".md',
      "src/[id]/page.tsx",
      ...["api", "core", "ui", "util", "test", "cfg"].flatMap((d) =>
        Array.from({ length: 5 }, (_, i) => `${d}/f${i}.ts`),
      ),
    );
    renderTree(<TreeRail files={files} />);
    const order = rowsOf();
    expect(order.filter((r) => !r.startsWith("dir:"))).toHaveLength(34);
    focusOn(railEl().querySelector<HTMLElement>("[data-tree-dir]"));
    expect(key("ArrowUp")).toBe(false);
    expect(document.activeElement).toBe(folder(order[0].slice(4)));
    pickSpy.mockClear();
    for (let i = 1; i < order.length + 2; i++) key("ArrowDown");
    const last = order[order.length - 1];
    expect(document.activeElement).toBe(rowOf(last));
    const files34 = order.filter((r) => !r.startsWith("dir:"));
    expect([...new Set(picks())]).toEqual(files34.map((p) => `a:${p}`));
    expect(scrolled.at(-1)).toBe(rowOf(last));
    // The hostile names resolve through CSS.escape.
    expect(folder("src/[id]")).not.toBeNull();
    expect(rowOf('docs/say "hi".md')).not.toBeNull();
  });

  it("Left/Right fold, unfold and walk from the focused row", () => {
    stored = TREE;
    renderTree(<TreeRail files={NESTED} />);
    focusOn(rowOf("src/a/y.ts"));
    pickSpy.mockClear();
    expect(key("ArrowLeft")).toBe(false);
    expect(document.activeElement).toBe(folder("src/a"));
    key("ArrowLeft");
    expect(folder("src/a")).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(folder("src/a"));
    expect(rowOf("src/a/x.ts")).toBeNull();
    key("ArrowLeft");
    expect(document.activeElement).toBe(folder("src"));
    key("ArrowRight");
    expect(document.activeElement).toBe(folder("src/a"));
    key("ArrowRight");
    expect(folder("src/a")).toHaveAttribute("aria-expanded", "true");
    key("ArrowRight");
    expect(document.activeElement).toBe(rowOf("src/a/x.ts"));
    expect(picks()).toEqual(["a:src/a/x.ts"]);
    // A depth-0 file has no parent: the key is still taken, nothing moves.
    focusOn(rowOf("z.ts"));
    expect(key("ArrowLeft")).toBe(false);
    expect(document.activeElement).toBe(rowOf("z.ts"));
  });

  it("Alt+Left on a folder row falls through unprevented", () => {
    stored = TREE;
    renderTree(<TreeRail files={NESTED} />);
    focusOn(folder("src/a"));
    expect(key("ArrowLeft", { altKey: true })).toBe(true);
    expect(key("ArrowRight", { altKey: true })).toBe(true);
    expect(folder("src/a")).toHaveAttribute("aria-expanded", "true");
  });

  it("list mode keeps listKeyboardNav and never takes Left or Right", () => {
    renderTree(<TreeRail files={ABZ} />);
    focusOn(rowOf("a/x.ts"));
    expect(key("ArrowLeft")).toBe(true);
    expect(key("ArrowRight")).toBe(true);
    pickSpy.mockClear();
    key("ArrowDown");
    expect(picks()).toEqual(["a:b/y.ts"]);
  });

  it("a keydown from outside the rows falls through", () => {
    stored = TREE;
    renderTree(<TreeRail files={ABZ} />);
    focusOn(toggleOf());
    expect(key("ArrowDown")).toBe(true);
  });

  it("a press with focus on a descendant collapses and keeps focus on the folder", () => {
    stored = TREE;
    renderTree(<TreeRail files={ABZ} />);
    expect(openPath()).toBe("a/x.ts");
    focusOn(rowOf("a/x.ts"));
    const button = folder("a") as HTMLElement;
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveFocus();
    // The open file and its diff stay; its row is unmounted.
    expect(rowOf("a/x.ts")).toBeNull();
    expect(openPath()).toBe("a/x.ts");
  });

  it("nested folds: expanding the outer keeps the inner folded", () => {
    stored = TREE;
    renderTree(<TreeRail files={NESTED} />);
    fireEvent.click(folder("src/a") as HTMLElement);
    fireEvent.click(folder("src") as HTMLElement);
    expect(folder("src/a")).toBeNull();
    fireEvent.click(folder("src") as HTMLElement);
    expect(folder("src/a")).toHaveAttribute("aria-expanded", "false");
  });
});

describe("the filter over a tree (AC-18, AC-26, AC-27)", () => {
  const XF = F("src/a/x.ts", "src/a/w.ts", "src/xb.ts", "lib/q.ts");

  it("filter forces folders open, counts files only, and folds return", async () => {
    const user = userEvent.setup();
    stored = TREE;
    renderTree(<TreeRail files={XF} />);
    fireEvent.click(folder("src/a") as HTMLElement);
    expect(folder("src/a")).toHaveAttribute("aria-expanded", "false");
    const before = useFileTreeStore.getState().folds;
    await user.type(fieldOf(), "x");
    expect(folder("src/a")).toHaveAttribute("aria-expanded", "true");
    expect(rowOf("src/a/x.ts")).not.toBeNull();
    expect(rowOf("src/a/w.ts")).toBeNull();
    expect(folder("lib")).toBeNull();
    expect(folder("src/a")).toHaveAttribute("aria-label", "src/a — 1 file");
    expect(
      railEl().querySelector("[data-file-filter-status]")?.textContent,
    ).toBe("Showing 2 of 4 files");
    // Press, Enter, Space and the arrows write nothing under a filter.
    fireEvent.click(folder("src/a") as HTMLElement);
    focusOn(folder("src/a"));
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    key("ArrowLeft");
    focusOn(folder("src/a"));
    key("ArrowRight");
    expect(useFileTreeStore.getState().folds).toBe(before);
    expect(folder("src/a")).toHaveAttribute("aria-expanded", "true");
    await user.clear(fieldOf());
    expect(folder("src/a")).toHaveAttribute("aria-expanded", "false");
  });

  it("Left on a forced-open folder lands on its parent", async () => {
    const user = userEvent.setup();
    stored = TREE;
    renderTree(<TreeRail files={XF} />);
    await user.type(fieldOf(), "x");
    focusOn(folder("src/a"));
    pickSpy.mockClear();
    expect(key("ArrowLeft")).toBe(false);
    expect(document.activeElement).toBe(folder("src"));
    // A top-level folder has no parent: taken, nothing moves.
    expect(key("ArrowLeft")).toBe(false);
    expect(document.activeElement).toBe(folder("src"));
    key("ArrowRight");
    expect(document.activeElement).toBe(folder("src/a"));
    expect(picks()).toEqual([]);
  });

  it("the field's Arrow Down, Enter and filter-off scroll over a hidden open file", async () => {
    const user = userEvent.setup();
    stored = TREE;
    renderTree(<TreeRail files={ABZ} />);
    expect(openPath()).toBe("a/x.ts");
    fireEvent.click(folder("a") as HTMLElement);
    focusOn(fieldOf());
    pickSpy.mockClear();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(folder("a"));
    expect(picks()).toEqual([]);
    await user.type(fieldOf(), "y");
    scrolled.length = 0;
    await user.clear(fieldOf());
    expect(scrolled).toContain(folder("a"));
    focusOn(fieldOf());
    pickSpy.mockClear();
    await user.keyboard("{Enter}");
    // The first RENDERED file row: a/x.ts sits under the fold.
    expect(picks()).toEqual(["a:b/y.ts"]);
  });
});

describe("folds per entity and per kind (AC-29, AC-30, AC-41)", () => {
  const SRC = F("src/a.ts", "src/b.ts", "lib/c.ts");

  it("A -> B -> A resets, B unsettled keeps the painted folds", () => {
    stored = TREE;
    const v = renderTree(<TreeRail files={SRC} entity="A" />);
    fireEvent.click(folder("src") as HTMLElement);
    expect(folder("src")).toHaveAttribute("aria-expanded", "false");
    v.rerender(<TreeRail files={SRC} entity="B" settled={false} />);
    expect(folder("src")).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(folder("src") as HTMLElement);
    expect(folder("src")).toHaveAttribute("aria-expanded", "false");
    v.rerender(<TreeRail files={SRC} entity="B" />);
    expect(folder("src")).toHaveAttribute("aria-expanded", "true");
    v.rerender(<TreeRail files={SRC} entity="A" />);
    expect(folder("src")).toHaveAttribute("aria-expanded", "true");
  });

  it("folds survive a flip and an unmount while the entity holds", async () => {
    const user = userEvent.setup();
    stored = TREE;
    const v = renderTree(<TreeRail files={SRC} entity="A" />);
    fireEvent.click(folder("src") as HTMLElement);
    await user.click(toggleOf());
    await waitFor(() => expect(folder("src")).toBeNull());
    await user.click(toggleOf());
    await waitFor(() =>
      expect(folder("src")).toHaveAttribute("aria-expanded", "false"),
    );
    v.unmount();
    renderTree(<TreeRail files={SRC} entity="A" />);
    expect(folder("src")).toHaveAttribute("aria-expanded", "false");
  });

  it.each([
    ["compare", "branch-diff", "main..feature", "commit-detail", "abc123"],
    ["session", "worktree", "/wt", "branch-diff", "main..wt"],
  ] as const)(
    "a drill-in round trip in scope %s keeps each kind's folds",
    (scope, kindA, entityA, kindB, entityB) => {
      stored = TREE;
      const at = (kind: FileTreeKind, entity: string) => (
        <TreeRail files={SRC} scope={scope} kind={kind} entity={entity} />
      );
      const v = renderTree(at(kindA, entityA));
      fireEvent.click(folder("src") as HTMLElement);
      v.rerender(at(kindB, entityB));
      expect(folder("src")).toHaveAttribute("aria-expanded", "true");
      fireEvent.click(folder("lib") as HTMLElement);
      v.rerender(at(kindA, entityA));
      expect(folder("src")).toHaveAttribute("aria-expanded", "false");
      expect(folder("lib")).toHaveAttribute("aria-expanded", "true");
      const folds = useFileTreeStore.getState().folds;
      expect(folds[fileTreeKey(kindB, scope)]?.dirs.has("lib")).toBe(true);
      // Another entity of the same kind still resets.
      v.rerender(at(kindA, "other"));
      v.rerender(at(kindA, entityA));
      expect(folder("src")).toHaveAttribute("aria-expanded", "true");
    },
  );

  it("a repository switch empties the store", () => {
    stored = TREE;
    renderTree(<TreeRail files={SRC} />);
    fireEvent.click(folder("src") as HTMLElement);
    expect(Object.keys(useFileTreeStore.getState().folds)).toHaveLength(1);
    act(() => useUiStore.setState({ repoPath: "/repo-b" }));
    expect(Object.keys(useFileTreeStore.getState().folds)).toEqual([]);
  });
});

describe("tree order (AC-39, AC-40)", () => {
  it("a fresh entity in list mode opens the list's first file", () => {
    renderTree(<TreeRail files={ZBA} />);
    expect(rowOf("z.ts")).toHaveAttribute("aria-current", "true");
  });

  it("a fresh entity in tree mode opens the tree's first file", () => {
    stored = TREE;
    renderTree(<TreeRail files={ZBA} />);
    expect(rowOf("a/x.ts")).toHaveAttribute("aria-current", "true");
    expect(rowsOf()).toEqual(["dir:a", "a/x.ts", "dir:b", "b/y.ts", "z.ts"]);
  });

  it("under a stored filter text a new entity opens the first tree-order match", async () => {
    const user = userEvent.setup();
    stored = TREE;
    const v = renderTree(<TreeRail files={F("q/r.ts")} entity="one" />);
    await user.type(fieldOf(), "ts");
    v.rerender(<TreeRail files={ZBA} entity="two" />);
    expect(openPath()).toBe("a/x.ts");
    focusOn(fieldOf());
    pickSpy.mockClear();
    await user.keyboard("{Enter}");
    expect(picks()).toEqual(["a:a/x.ts"]);
  });

  it("a flip keeps the shown diff", async () => {
    const user = userEvent.setup();
    renderTree(<TreeRail files={ZBA} />);
    expect(openPath()).toBe("z.ts");
    await user.click(toggleOf());
    await waitFor(() => expect(folder("a")).not.toBeNull());
    expect(openPath()).toBe("z.ts");
    expect(picks()[0]).toBe("a:z.ts");
    await user.click(toggleOf());
    await waitFor(() => expect(folder("a")).toBeNull());
    expect(openPath()).toBe("z.ts");
    expect(rowOf("z.ts")).toHaveAttribute("aria-current", "true");
  });

  it("a flip on an unsettled list pins nothing", async () => {
    const user = userEvent.setup();
    renderTree(<TreeRail files={ZBA} settled={false} />);
    await user.click(toggleOf());
    await waitFor(() => expect(folder("a")).not.toBeNull());
    expect(picks()).toEqual([]);
  });
});

describe("where focus lands (AC-31)", () => {
  it("the F5 re-key: an expand that re-keys the row keeps its node and focus", () => {
    stored = TREE;
    const v = renderTree(<TreeRail files={F("a/x.ts", "a/b/c/y.ts")} />);
    fireEvent.click(folder("a") as HTMLElement);
    v.rerender(<TreeRail files={F("a/b/c/y.ts")} />);
    const node = folder("a") as HTMLElement;
    focusOn(node);
    fireEvent.click(node);
    expect(node.getAttribute("data-tree-dir")).toBe("a/b/c");
    expect(document.activeElement).toBe(node);
  });

  it("a refresh that removes the focused row lands on the field", () => {
    stored = TREE;
    const v = renderTree(<TreeRail files={ABZ} />);
    focusOn(rowOf("b/y.ts"));
    v.rerender(<TreeRail files={F("a/x.ts", "z.ts")} />);
    expect(document.activeElement).toBe(fieldOf());
  });

  it("a show or a flip this rail did not issue moves nothing", async () => {
    const user = userEvent.setup();
    stored = TREE;
    const probe = vi.fn();
    function Probe() {
      useLayoutEffect(() => {
        probe();
      }, []);
      return null;
    }
    const at = (show: boolean) => (
      <>
        <TreeRail name="a" files={ABZ} />
        <TabPanel active={show}>
          <Probe />
          <TreeRail name="b" files={ABZ} />
        </TabPanel>
      </>
    );
    const v = renderTree(at(false));
    expect(probe).not.toHaveBeenCalled();
    await user.click(toggleOf("a"));
    await waitFor(() => expect(folder("a", "a")).toBeNull());
    await toBody();
    v.rerender(at(true));
    expect(probe).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(document.body);
  });

  it("an action flip with focus on a removed row lands on the toggle", async () => {
    stored = TREE;
    renderTree(<TreeRail files={ABZ} />);
    focusOn(folder("a"));
    act(() => {
      dispatchAction("toggle-file-list-tree");
    });
    await waitFor(() => expect(folder("a")).toBeNull());
    expect(toggleOf()).toHaveFocus();
  });

  it("another visible rail's flip lands this rail's focus on its field", async () => {
    stored = TREE;
    // B first: each rail re-renders in its own commit, in subscription order,
    // so A's landing runs after B's flip removed the row.
    renderTree(
      <>
        <TreeRail name="b" files={ABZ} />
        <TreeRail name="a" files={ABZ} />
      </>,
    );
    focusOn(folder("a", "b"));
    fireEvent.click(toggleOf("a"));
    await waitFor(() => expect(folder("a", "b")).toBeNull());
    expect(document.activeElement).toBe(fieldOf("b"));
  });

  it("the toggle's own press keeps focus; a fireEvent press from a removed row lands on it", async () => {
    const user = userEvent.setup();
    stored = TREE;
    renderTree(<TreeRail files={ABZ} />);
    await user.click(toggleOf());
    await waitFor(() => expect(folder("a")).toBeNull());
    expect(toggleOf()).toHaveFocus();
    await user.click(toggleOf());
    await waitFor(() => expect(folder("a")).not.toBeNull());
    focusOn(folder("a"));
    fireEvent.click(toggleOf());
    await waitFor(() => expect(folder("a")).toBeNull());
    expect(toggleOf()).toHaveFocus();
  });

  it("an action flip keeps focus on a surviving row", async () => {
    stored = TREE;
    renderTree(<TreeRail files={ABZ} />);
    const row = rowOf("a/x.ts") as HTMLElement;
    focusOn(row);
    act(() => {
      dispatchAction("toggle-file-list-tree");
    });
    await waitFor(() => expect(folder("a")).toBeNull());
    expect(document.activeElement).toBe(row);
  });

  async function paletteFlip(staged: boolean) {
    const user = userEvent.setup();
    stored = TREE;
    renderTree(
      <>
        {staged ? (
          <Popover>
            <PopoverTrigger render={<button type="button">Earlier</button>} />
            <PopoverContent>Staged popup</PopoverContent>
          </Popover>
        ) : null}
        <TreeRail files={ABZ} />
        <Palette />
      </>,
    );
    if (staged) {
      await user.click(screen.getByRole("button", { name: "Earlier" }));
      await screen.findByText("Staged popup");
      await user.keyboard("{Escape}");
      await waitFor(() =>
        expect(screen.queryByText("Staged popup")).toBeNull(),
      );
    }
    focusOn(folder("a"));
    act(() => setPaletteOpen(true));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
    act(() => {
      dispatchAction("toggle-file-list-tree");
    });
    await waitFor(() => expect(folder("a")).toBeNull());
    act(() => setPaletteOpen(false));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }

  it("a palette flip without an earlier popup lands on the toggle", async () => {
    await paletteFlip(false);
    await waitFor(() => expect(toggleOf()).toHaveFocus());
  });

  it("a palette flip with a staged earlier popup lands on the toggle", async () => {
    await paletteFlip(true);
    await waitFor(() => expect(toggleOf()).toHaveFocus());
  });

  it("a palette flip started outside the rail returns focus there", async () => {
    stored = TREE;
    renderTree(
      <>
        <TreeRail files={ABZ} />
        <Palette />
      </>,
    );
    const diffButton = within(railEl()).getByRole("button", {
      name: "Diff action",
    });
    focusOn(diffButton);
    act(() => setPaletteOpen(true));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
    act(() => {
      dispatchAction("toggle-file-list-tree");
    });
    await waitFor(() => expect(folder("a")).toBeNull());
    act(() => setPaletteOpen(false));
    await waitFor(() => expect(diffButton).toHaveFocus());
    await new Promise((r) => setTimeout(r, 50));
    expect(diffButton).toHaveFocus();
  });

  it("a rail inside a dialog: focus re-parked on the dialog lands on the toggle", async () => {
    stored = TREE;
    reparked = false;
    renderTree(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Stashes</DialogTitle>
          <TreeRail files={ABZ} repark />
        </DialogContent>
      </Dialog>,
    );
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
    focusOn(folder("a"));
    act(() => {
      dispatchAction("toggle-file-list-tree");
    });
    await waitFor(() => expect(folder("a")).toBeNull());
    await waitFor(() => expect(toggleOf()).toHaveFocus());
    // The harness proves its staging: focus did sit on the dialog.
    expect(reparked).toBe(true);
  });
});

describe("the action (AC-14)", () => {
  it("a hidden panel's rail does not answer", () => {
    renderTree(<TreeRail files={ABZ} panelActive={false} />);
    expect(getAvailableSnapshot().has("toggle-file-list-tree")).toBe(false);
    act(() => {
      dispatchAction("toggle-file-list-tree");
    });
    expect(saveSettingsPatch).not.toHaveBeenCalled();
  });

  it("under a modal with its own rail, only the modal's rail answers", async () => {
    renderTree(
      <>
        <TreeRail name="tab" files={ABZ} />
        <Dialog open>
          <DialogContent>
            <DialogTitle>Stashes</DialogTitle>
            <TreeRail name="modal" files={ZBA} />
          </DialogContent>
        </Dialog>
      </>,
    );
    await screen.findByRole("dialog");
    act(() => {
      dispatchShortcut("toggle-file-list-tree");
    });
    // The answering rail pins its open file before the flip.
    expect(picks()).toEqual(["modal:z.ts"]);
    await waitFor(() => expect(saveSettingsPatch).toHaveBeenCalledTimes(1));
  });
});

describe("order, rollback and filter edits (AC-31, AC-39, AC-40)", () => {
  // List order differs from tree order among the matches of "ts".
  const MIXED = F("z.ts", "c/q.ts", "b/y.ts", "a/x.md");

  it("Arrow Down from the field over a filtered-out open file picks the first tree file", async () => {
    const user = userEvent.setup();
    stored = TREE;
    renderTree(<TreeRail files={MIXED} />);
    expect(openPath()).toBe("a/x.md");
    await user.type(fieldOf(), "ts");
    expect(rowOf("a/x.md")).toBeNull();
    expect(openPath()).toBe("a/x.md");
    pickSpy.mockClear();
    await user.keyboard("{ArrowDown}");
    expect(picks()).toEqual(["a:b/y.ts"]);
    expect(openPath()).toBe("b/y.ts");
    expect(document.activeElement).toBe(rowOf("b/y.ts"));
  });

  it("after a rejected write's rollback the open file is unchanged", async () => {
    const user = userEvent.setup();
    let refuse: (e: unknown) => void = () => undefined;
    vi.mocked(saveSettingsPatch).mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          refuse = reject;
        }),
    );
    renderTree(<TreeRail files={ZBA} />);
    expect(openPath()).toBe("z.ts");
    await user.click(toggleOf());
    await waitFor(() => expect(folder("a")).not.toBeNull());
    expect(openPath()).toBe("z.ts");
    await waitFor(() => expect(saveSettingsPatch).toHaveBeenCalledTimes(1));
    await act(async () => refuse(new Error("disk full")));
    await waitFor(() => expect(folder("a")).toBeNull());
    expect(openPath()).toBe("z.ts");
    expect(rowOf("z.ts")).toHaveAttribute("aria-current", "true");
    expect(rowsOf()).toEqual(["z.ts", "b/y.ts", "a/x.ts"]);
  });

  it("a filter edit moves nothing: focus stays in the field as the open row goes and comes back", async () => {
    const user = userEvent.setup();
    stored = TREE;
    renderTree(<TreeRail files={MIXED} />);
    expect(openPath()).toBe("a/x.md");
    focusOn(fieldOf());
    for (const ch of ["t", "s"]) {
      await user.keyboard(ch);
      expect(document.activeElement).toBe(fieldOf());
    }
    expect(rowOf("a/x.md")).toBeNull();
    expect(openPath()).toBe("a/x.md");
    for (let i = 0; i < 2; i += 1) {
      await user.keyboard("{Backspace}");
      expect(document.activeElement).toBe(fieldOf());
    }
    expect(fieldOf().value).toBe("");
    expect(rowOf("a/x.md")).not.toBeNull();
    expect(openPath()).toBe("a/x.md");
    expect(document.activeElement).toBe(fieldOf());
  });

  it("a toggle press before the settings load pins nothing: tree settings then open the tree's first file", async () => {
    const user = userEvent.setup();
    let land: (s: AppSettings) => void = () => undefined;
    vi.mocked(loadSettings).mockImplementation(
      () =>
        new Promise((resolve) => {
          land = resolve;
        }),
    );
    renderTree(<TreeRail files={F("z.ts", "a/x.ts")} />, { loaded: false });
    expect(openPath()).toBe("z.ts");
    await user.click(toggleOf());
    expect(picks()).toEqual([]);
    await act(async () => land(TREE));
    await waitFor(() => expect(folder("a")).not.toBeNull());
    expect(openPath()).toBe("a/x.ts");
    expect(rowOf("a/x.ts")).toHaveAttribute("aria-current", "true");
  });
});
