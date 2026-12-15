// The file rails' tree view: the rail's toggle and action, the tree hook's
// rows, keys, folds and order, and where focus lands after a flip. A harness
// rail is a consumer in miniature: useFileListOrder -> useFileListFilter ->
// useFileListTree -> FileTreeRows, its rows rendered through FileRowPath.
// Folder state is read from `aria-expanded`.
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
import {
  Profiler,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DetailRail,
  DetailRailFilterStatus,
  DetailRailRow,
} from "@/components/detail-rail";
import {
  FileRowPath,
  FileTreeRows,
  FOLD_HOLD_REASON,
} from "@/components/file-tree-rows";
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
  useFoldHidden,
} from "@/components/use-file-list-tree";
import { TabPanel } from "@/features/repository/TabPanel";
import {
  CommandPalette,
  type PaletteOpener,
  readPaletteOpener,
} from "@/features/shortcuts/CommandPalette";
import { getAvailableSnapshot } from "@/lib/hotkeys/handler-registry";
import {
  dispatchAction,
  dispatchShortcut,
  useHotkeyAction,
} from "@/lib/hotkeys/hotkeys";
import {
  type AppSettings,
  loadSettings,
  saveSettingsMerged,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { ARIA_DISABLED_CLASS } from "@/lib/use-disabled-reason";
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
  const railScope = scope ?? `rail-${name}`;
  const foldHidden = useFoldHidden(kind, railScope, entity);
  const filter = useFileListFilter({
    scope: railScope,
    claimFocusFilter: false,
    files: ordered,
    settled,
    picked,
    onPick: pick,
    defaultHidden: foldHidden,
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
            filter={plain ? filter.rail : tree.rail}
          >
            <div data-rows="" onKeyDown={tree.onKeyDown}>
              <FileTreeRows
                tree={tree}
                renderFile={(f, slot) => (
                  <button
                    type="button"
                    data-path={f.path}
                    aria-current={
                      f.path === filter.openPath ? "true" : undefined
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

/** The real command palette, wired as App.tsx wires it: its action records
 *  what held focus, and a pick hands focus back there before it dispatches. */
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

/** Opens the palette over `from` and picks the action `label` names. */
async function paletteRun(from: HTMLElement, label: string) {
  act(() => from.focus());
  act(() => {
    expect(dispatchShortcut("command-palette")).toBe(true);
  });
  const search = await screen.findByRole("textbox", {
    name: "Search commands",
  });
  await waitFor(() => expect(document.activeElement).toBe(search));
  await userEvent.keyboard(label);
  await userEvent.keyboard("{Enter}");
  await waitFor(() =>
    expect(
      screen.queryByRole("textbox", { name: "Search commands" }),
    ).toBeNull(),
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

describe("the tree toggle", () => {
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

describe("tree rows", () => {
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

  it("a folder row is a disclosure button with a stateless label", () => {
    stored = TREE;
    renderTree(<TreeRail files={ABZ} />);
    const a = folder("a") as HTMLElement;
    // A native button: the role comes from the element, not an attribute.
    expect(a.tagName).toBe("BUTTON");
    const byRole = within(railEl()).getByRole("button", { name: "a — 1 file" });
    expect(byRole).toBe(a);
    expect(a).toHaveAttribute("aria-expanded", "true");
    expect(a).not.toHaveAttribute("role");
    expect(a).not.toHaveAttribute("aria-selected");
    expect(a).toHaveAttribute("aria-label", "a — 1 file");
    fireEvent.click(a);
    expect(folder("a")).toHaveAttribute("aria-expanded", "false");
    expect(folder("a")).not.toHaveAttribute("aria-selected");
    expect(folder("a")).toHaveAttribute("aria-label", "a — 1 file");
  });
});

describe("tree keys", () => {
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
    const focused = () => {
      const el = document.activeElement as HTMLElement;
      return el.dataset.treeDir !== undefined
        ? `dir:${el.dataset.treeDir}`
        : (el.dataset.path ?? "");
    };
    // One press past each end: a clamped press lands nowhere and picks nothing.
    const downFocus: string[] = [];
    for (let i = 0; i < order.length; i++) {
      key("ArrowDown");
      downFocus.push(focused());
    }
    const last = order[order.length - 1];
    expect(downFocus).toEqual([...order.slice(1), last]);
    expect(scrolled.at(-1)).toBe(rowOf(last));
    const upFocus: string[] = [];
    for (let i = 0; i < order.length; i++) {
      key("ArrowUp");
      upFocus.push(focused());
    }
    expect(upFocus).toEqual([...order.slice(0, -1).reverse(), order[0]]);
    const isFile = (r: string) => !r.startsWith("dir:");
    const down = order.slice(1).filter(isFile);
    const up = order.slice(0, -1).reverse().filter(isFile);
    expect(picks()).toEqual([...down, ...up].map((p) => `a:${p}`));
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
    // The fold and the unfold each pin the open file first, then Right's
    // landing picks it.
    expect(picks()).toEqual(Array(3).fill("a:src/a/x.ts"));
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

  it("a key reaching the rows' handler with focus on no row falls through", () => {
    stored = TREE;
    renderTree(<TreeRail files={ABZ} />);
    focusOn(toggleOf());
    const rows = railEl().querySelector("[data-rows]") as HTMLElement;
    expect(fireEvent.keyDown(rows, { key: "ArrowDown" })).toBe(true);
    expect(fireEvent.keyDown(rows, { key: "ArrowLeft" })).toBe(true);
    expect(document.activeElement).toBe(toggleOf());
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

describe("the filter over a tree", () => {
  const XF = F("src/a/x.ts", "src/a/w.ts", "src/xb.ts", "lib/q.ts");
  // The held-control dim, read from the shared class so a rename fails here.
  const HELD_DIM = "aria-disabled:opacity-50";
  it("the held dim token is the shared held-control class's", () => {
    expect(ARIA_DISABLED_CLASS.split(" ")).toContain(HELD_DIM);
  });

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
    // Press, Enter, Space and the arrows leave folds unchanged under a filter.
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

  it("under a filter a folder row is held with the filter reason", async () => {
    const user = userEvent.setup();
    stored = TREE;
    renderTree(<TreeRail files={XF} />);
    await user.type(fieldOf(), "x");
    const row = folder("src/a") as HTMLElement;
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(row).not.toBeDisabled();
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(row).toHaveAccessibleName("src/a — 1 file");
    expect(row).toHaveAccessibleDescription(FOLD_HOLD_REASON.filter);
    expect(row.parentElement).toHaveAttribute("title", FOLD_HOLD_REASON.filter);
    expect(row.className.split(/\s+/)).toContain(HELD_DIM);
    expect(folder("src")).toHaveAccessibleDescription(FOLD_HOLD_REASON.filter);
    const before = useFileTreeStore.getState().folds;
    fireEvent.click(row);
    expect(row).toHaveFocus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    expect(useFileTreeStore.getState().folds).toBe(before);
    expect(folder("src/a")).toHaveAttribute("aria-expanded", "true");
    key("ArrowDown");
    expect(document.activeElement).toBe(rowOf("src/a/x.ts"));
    key("ArrowUp");
    expect(document.activeElement).toBe(row);
  });

  it("an unsettled list holds its folder rows with the loading reason", () => {
    stored = TREE;
    renderTree(<TreeRail files={XF} settled={false} />);
    const row = folder("src/a") as HTMLElement;
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(row).toHaveAccessibleName("src/a — 2 files");
    expect(row).toHaveAccessibleDescription(FOLD_HOLD_REASON.loading);
    // The host already dims a placeholder list: no second dim on the row.
    expect(row.className.split(/\s+/)).not.toContain(HELD_DIM);
    const before = useFileTreeStore.getState().folds;
    fireEvent.click(row);
    expect(useFileTreeStore.getState().folds).toBe(before);
    expect(folder("src/a")).toHaveAttribute("aria-expanded", "true");
  });

  it("clearing the filter restores the ordinary folder button", async () => {
    const user = userEvent.setup();
    stored = TREE;
    renderTree(<TreeRail files={XF} />);
    await user.type(fieldOf(), "x");
    const row = folder("src/a") as HTMLElement;
    expect(row).toHaveAttribute("aria-disabled", "true");
    focusOn(row);
    await user.clear(fieldOf());
    expect(folder("src/a")).toBe(row);
    expect(row).not.toHaveAttribute("aria-disabled");
    expect(row).not.toHaveAttribute("aria-describedby");
    expect(row).not.toHaveAccessibleDescription();
    expect(row.parentElement).not.toHaveAttribute("title");
    fireEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "false");
  });

  // The folder label's PathText outer span: the row's caret, label, count.
  const labelOf = (row: HTMLElement) => row.children[1] as HTMLElement;
  /** jsdom lays nothing out, so the label's clip is stubbed as a browser
   *  would measure it (path-text.test.tsx's idiom). */
  const clipLabel = (row: HTMLElement) => {
    const first = labelOf(row).children[0];
    Object.defineProperty(first, "scrollWidth", {
      configurable: true,
      value: 500,
    });
    Object.defineProperty(first, "clientWidth", {
      configurable: true,
      value: 100,
    });
  };
  const hoverLabel = (row: HTMLElement) => {
    fireEvent.mouseEnter(labelOf(row));
    return labelOf(row).getAttribute("title");
  };

  it("a held clipped label's tooltip carries the path and the filter reason", async () => {
    const user = userEvent.setup();
    stored = TREE;
    renderTree(<TreeRail files={XF} />);
    await user.type(fieldOf(), "x");
    const row = folder("src/a") as HTMLElement;
    clipLabel(row);
    expect(hoverLabel(row)).toBe(`src/a — ${FOLD_HOLD_REASON.filter}`);
  });

  it("a held unclipped label sets no tooltip, so the row's reason shows", async () => {
    const user = userEvent.setup();
    stored = TREE;
    renderTree(<TreeRail files={XF} />);
    await user.type(fieldOf(), "x");
    const row = folder("src/a") as HTMLElement;
    expect(hoverLabel(row)).toBeNull();
    expect(row.parentElement).toHaveAttribute("title", FOLD_HOLD_REASON.filter);
  });

  it("an unheld clipped label's tooltip is the path alone", () => {
    stored = TREE;
    renderTree(<TreeRail files={XF} />);
    const row = folder("src/a") as HTMLElement;
    expect(row).not.toHaveAttribute("aria-disabled");
    clipLabel(row);
    expect(hoverLabel(row)).toBe("src/a");
  });

  it("a hold lifting in place drops the reason from a shown tooltip", async () => {
    const user = userEvent.setup();
    stored = TREE;
    renderTree(<TreeRail files={XF} />);
    await user.type(fieldOf(), "x");
    const row = folder("src/a") as HTMLElement;
    clipLabel(row);
    expect(hoverLabel(row)).toBe(`src/a — ${FOLD_HOLD_REASON.filter}`);
    await user.clear(fieldOf());
    expect(folder("src/a")).toBe(row);
    expect(row).not.toHaveAttribute("aria-disabled");
    // No hover between the clear and this read: the label's own effect drops it.
    expect(labelOf(row)).not.toHaveAttribute("title");
    clipLabel(row);
    expect(hoverLabel(row)).toBe("src/a");
  });

  it("a loading-held clipped label's tooltip carries the loading reason", () => {
    stored = TREE;
    renderTree(<TreeRail files={XF} settled={false} />);
    const row = folder("src/a") as HTMLElement;
    expect(row).toHaveAttribute("aria-disabled", "true");
    clipLabel(row);
    expect(hoverLabel(row)).toBe(`src/a — ${FOLD_HOLD_REASON.loading}`);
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

describe("the status after a clear counts files hidden by kept folds", () => {
  const status = () =>
    railEl().querySelector("[data-file-filter-status]")?.textContent;
  const typeThenClear = async (text: string) => {
    const user = userEvent.setup();
    await user.type(fieldOf(), text);
    await user.clear(fieldOf());
  };

  it("one file under a fold", async () => {
    stored = TREE;
    renderTree(<TreeRail files={F("a/x.ts")} />);
    fireEvent.click(folder("a") as HTMLElement);
    await typeThenClear("x");
    expect(status()).toBe("1 file, in a collapsed folder");
  });

  it("one of several files folded; an expand blanks the held text", async () => {
    stored = TREE;
    renderTree(<TreeRail files={ABZ} />);
    fireEvent.click(folder("a") as HTMLElement);
    await typeThenClear("y");
    expect(status()).toBe("3 files, 1 in a collapsed folder");
    fireEvent.click(folder("a") as HTMLElement);
    expect(status()).toBe("");
  });

  it("several files folded; a placeholder holds the text, a new total blanks it", async () => {
    stored = TREE;
    const { rerender } = renderTree(<TreeRail files={NESTED} />);
    fireEvent.click(folder("src") as HTMLElement);
    await typeThenClear("x");
    expect(status()).toBe("4 files, 3 in collapsed folders");
    const more = [...NESTED, { path: "y.ts" }];
    rerender(<TreeRail files={more} settled={false} />);
    expect(status()).toBe("4 files, 3 in collapsed folders");
    rerender(<TreeRail files={more} />);
    expect(status()).toBe("");
  });

  it("nothing folded in tree mode, and list mode over kept folds: the plain text", async () => {
    stored = TREE;
    const { unmount } = renderTree(<TreeRail files={ABZ} />);
    await typeThenClear("y");
    expect(status()).toBe("Showing all 3 files");
    unmount();
    stored = DEFAULT_SETTINGS;
    useFileTreeStore.setState({
      folds: {
        [fileTreeKey("branch-diff", "rail-a")]: {
          entity: "one",
          dirs: new Set(["a"]),
        },
      },
    });
    renderTree(<TreeRail files={ABZ} />);
    await typeThenClear("y");
    expect(status()).toBe("Showing all 3 files");
  });
});

describe("folds per entity and per kind", () => {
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

describe("tree order", () => {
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
    const files = F("z.ts", "b/y.md", "a/x.md", "c/q.ts");
    v.rerender(<TreeRail files={files} entity="two" />);
    expect(openPath()).toBe("c/q.ts");
    focusOn(fieldOf());
    pickSpy.mockClear();
    await user.keyboard("{Enter}");
    expect(picks()).toEqual(["a:c/q.ts"]);
  });

  const foldA = (entity = "one") =>
    useFileTreeStore.setState({
      folds: {
        [fileTreeKey("branch-diff", "rail-a")]: {
          entity,
          dirs: new Set(["a"]),
        },
      },
    });

  it("with no pick, the default is the first file no kept fold hides", async () => {
    const user = userEvent.setup();
    stored = TREE;
    foldA();
    renderTree(<TreeRail files={F("a/x.ts", "m.ts", "z.ts")} />);
    expect(rowsOf()).toEqual(["dir:a", "m.ts", "z.ts"]);
    expect(openPath()).toBe("m.ts");
    focusOn(fieldOf());
    pickSpy.mockClear();
    await user.keyboard("{Enter}");
    expect(picks()).toEqual(["a:m.ts"]);
  });

  it("another entity's folds and an unsettled list leave the first file", () => {
    stored = TREE;
    foldA("other");
    // The layout effect drops the other entity's folds after the first render.
    const committed: ReturnType<typeof openPath>[] = [];
    const at = (settled: boolean) => (
      <Profiler id="rail" onRender={() => committed.push(openPath())}>
        <TreeRail files={F("a/x.ts", "z.ts")} settled={settled} />
      </Profiler>
    );
    const v = renderTree(at(true));
    expect(committed[0]).toBe("a/x.ts");
    expect(openPath()).toBe("a/x.ts");
    foldA();
    v.rerender(at(false));
    expect(openPath()).toBe("a/x.ts");
  });

  it("folding or unfolding never moves the open file", () => {
    stored = TREE;
    foldA();
    renderTree(<TreeRail files={F("a/x.ts", "z.ts")} />);
    expect(openPath()).toBe("z.ts");
    fireEvent.click(folder("a") as HTMLElement);
    expect(rowOf("a/x.ts")).not.toBeNull();
    expect(openPath()).toBe("z.ts");
    fireEvent.click(folder("a") as HTMLElement);
    expect(openPath()).toBe("z.ts");
  });

  it("list mode and a query ignore kept folds", async () => {
    foldA();
    const v = renderTree(<TreeRail files={F("a/x.ts", "z.ts")} />);
    expect(openPath()).toBe("a/x.ts");
    v.unmount();
    stored = TREE;
    useFileFilterStore.setState({ texts: { "rail-a": "ts" } });
    const w = renderTree(<TreeRail files={F("a/x.ts", "z.ts")} />);
    expect(openPath()).toBe("a/x.ts");
    w.unmount();
    useFileFilterStore.setState({ texts: { "rail-a": "nothing" } });
    renderTree(<TreeRail files={F("a/x.ts", "z.ts")} />);
    expect(openPath()).toBe("a/x.ts");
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

describe("where focus lands", () => {
  it("an expand that re-keys the row keeps its node and focus", () => {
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
    const v = renderTree(at(true));
    expect(folder("a", "b")).not.toBeNull();
    probe.mockClear();
    v.rerender(at(false));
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

  // Kills: an outside-focus landing that ignores a removed origin. A popup took
  // focus from the folder row, the flip removed the row while the popup held
  // focus, and the popup's close handed focus to a control outside the rail.
  it("a flip from a popup whose close lands outside the rail lands on the toggle once its row is gone", async () => {
    stored = TREE;
    renderTree(
      <>
        <button type="button">Outside</button>
        <div role="menu" tabIndex={-1}>
          Row menu
        </div>
        <TreeRail files={ABZ} />
      </>,
    );
    const menu = screen.getByRole("menu");
    focusOn(folder("a"));
    focusOn(menu);
    act(() => {
      dispatchAction("toggle-file-list-tree");
    });
    await waitFor(() => expect(folder("a")).toBeNull());
    expect(menu).toHaveFocus();
    focusOn(screen.getByRole("button", { name: "Outside" }));
    await waitFor(() => expect(toggleOf()).toHaveFocus());
  });

  describe("a popup held open past the claim bound", () => {
    // The popup stays open well past DIALOG_CLAIM_MS (500 ms) on a held clock
    // while the landing's frame loop runs. Kills: an arm bound timed from the
    // flip, which ends the arm before the popup closes and lands nothing.
    const HELD_OPEN_MS = 1500;
    let clock: { mockRestore: () => void } | null = null;
    afterEach(() => {
      clock?.mockRestore();
      clock = null;
    });

    /** Holds the landing's clock still until `advance` moves it, so a loaded
     *  machine never runs the arm past its bound. */
    function heldClock() {
      let now = performance.now();
      clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      return (ms: number) => {
        now += ms;
      };
    }

    const frames = () =>
      act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });

    /** A row's menu outside the rail takes focus from `from`; the returned
     *  close removes it, handing focus to `to` or leaving it on nothing. */
    function popupHoldingFocus(from: HTMLElement) {
      focusOn(from);
      const popup = document.createElement("div");
      popup.setAttribute("role", "menu");
      const item = document.createElement("button");
      popup.append(item);
      document.body.append(popup);
      act(() => item.focus());
      return (to?: HTMLElement) =>
        act(() => {
          popup.remove();
          to?.focus();
        });
    }

    /** `during` runs in the same task as the clock move, before the next
     *  frame of the landing's loop. */
    async function flipHeldOpen(from: HTMLElement, during?: () => void) {
      const close = popupHoldingFocus(from);
      const advance = heldClock();
      act(() => {
        expect(dispatchShortcut("toggle-file-list-tree")).toBe(true);
      });
      await frames();
      act(() => {
        advance(HELD_OPEN_MS);
        during?.();
      });
      await frames();
      await frames();
      return close;
    }

    it("a removed row's flip lands on the toggle once the menu closes on nothing", async () => {
      stored = TREE;
      renderTree(<TreeRail files={ABZ} />);
      const close = await flipHeldOpen(folder("a") as HTMLElement);
      expect(folder("a")).toBeNull();
      close();
      await waitFor(() => expect(toggleOf()).toHaveFocus());
    });

    // Kills: a waiting arm that the rail's next commit expires by its stale
    // bound, as after frames paused while the popup held focus.
    it("a rail commit while the menu holds focus keeps the arm", async () => {
      stored = TREE;
      const v = renderTree(<TreeRail files={ABZ} />);
      const close = await flipHeldOpen(folder("a") as HTMLElement, () =>
        v.rerender(<TreeRail files={F("a/x.ts", "b/y.ts", "z.ts")} />),
      );
      expect(folder("a")).toBeNull();
      close();
      await waitFor(() => expect(toggleOf()).toHaveFocus());
    });

    it("a kept row's flip scrolls it into view once the menu hands focus back", async () => {
      renderTree(<TreeRail files={F("README.md", "src/x.ts")} />);
      const row = rowOf("README.md") as HTMLElement;
      const close = await flipHeldOpen(row);
      expect(rowsOf()).toEqual(["dir:src", "src/x.ts", "README.md"]);
      scrolled.length = 0;
      close(row);
      await waitFor(() => expect(scrolled.at(-1)).toBe(row));
      expect(document.activeElement).toBe(row);
    });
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
    expect(scrolled.at(-1)).toBe(row);
  });

  it("a flip that re-orders the focused row keeps its focus and scrolls it into view", async () => {
    // Git order [README.md, src/x.ts] becomes tree order [src/, src/x.ts,
    // README.md], so each flip moves README.md's node.
    renderTree(<TreeRail files={F("README.md", "src/x.ts")} />);
    const row = rowOf("README.md") as HTMLElement;
    focusOn(row);
    act(() => {
      dispatchAction("toggle-file-list-tree");
    });
    await waitFor(() => expect(folder("src")).not.toBeNull());
    expect(rowsOf()).toEqual(["dir:src", "src/x.ts", "README.md"]);
    expect(document.activeElement).toBe(row);
    expect(scrolled.at(-1)).toBe(row);
    scrolled.length = 0;
    // The toggle's press from the row arms the same landing.
    fireEvent.click(toggleOf());
    await waitFor(() => expect(folder("src")).toBeNull());
    expect(rowsOf()).toEqual(["README.md", "src/x.ts"]);
    expect(document.activeElement).toBe(row);
    expect(scrolled.at(-1)).toBe(row);
  });

  /** A palette pick of the rail's flip from `from`, through the real
   *  CommandPalette, which hands focus back to `from` before it dispatches. */
  const paletteFlipFrom = (from: HTMLElement) =>
    paletteRun(from, "Toggle directory tree view in file lists");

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
        <PaletteHost />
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
    await paletteFlipFrom(folder("a") as HTMLElement);
    await waitFor(() => expect(folder("a")).toBeNull());
  }

  // AC-31: the flip removes the folder row focus was handed back to.
  it("a palette flip off a folder row the flip removes lands on the toggle", async () => {
    await paletteFlip(false);
    await waitFor(() => expect(toggleOf()).toHaveFocus());
  });

  // Kills, as the test above does, only a landing that drops both the
  // lost-focus arm and the `origin` fallback (each alone covers the other
  // here). The staged popup puts an earlier trigger on Base UI's return stack,
  // but the palette hands focus back before it dispatches, so the flip runs
  // the orphaned-focus branch; the `origin` line alone is killed by the test
  // whose popup close lands outside the rail.
  it("a palette flip with a staged earlier popup lands on the toggle", async () => {
    await paletteFlip(true);
    await waitFor(() => expect(toggleOf()).toHaveFocus());
  });

  it("a palette flip started in the filter field keeps it there", async () => {
    stored = TREE;
    renderTree(
      <>
        <TreeRail files={ABZ} />
        <PaletteHost />
      </>,
    );
    const field = fieldOf() as HTMLElement;
    await paletteFlipFrom(field);
    await waitFor(() => expect(folder("a")).toBeNull());
    await new Promise((r) => setTimeout(r, 50));
    expect(field).toHaveFocus();
  });

  it("a palette flip started outside the rail returns focus there", async () => {
    stored = TREE;
    renderTree(
      <>
        <TreeRail files={ABZ} />
        <PaletteHost />
      </>,
    );
    const diffButton = within(railEl()).getByRole("button", {
      name: "Diff action",
    });
    await paletteFlipFrom(diffButton);
    await waitFor(() => expect(folder("a")).toBeNull());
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

describe("the action", () => {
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

describe("order, rollback and filter edits", () => {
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
    // Any settings read hangs, so the list comes back by the writer's restore.
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise(() => undefined),
    );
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

describe("a layout change keeps an unpicked open file", () => {
  // ZBA opens z.ts as a list and a/x.ts as a tree: a rail with no pick that
  // re-derived its open file from the new order would switch files.
  // Every open file a rail's DOM held from here on, one per commit that
  // changed it: a pin that lands after a commit showing another file still
  // shows that file in that commit.
  const watchOpen = (name = "a") => {
    const seen: string[] = [];
    const main = railEl(name).querySelector("main") as HTMLElement;
    const note = (records: MutationRecord[]) => {
      for (const r of records) seen.push(r.oldValue ?? "");
    };
    const observer = new MutationObserver(note);
    observer.observe(main, {
      attributeFilter: ["data-open-file"],
      attributeOldValue: true,
    });
    return () => {
      note(observer.takeRecords());
      observer.disconnect();
      return [...seen, main.dataset.openFile ?? ""];
    };
  };
  it("a press on one rail moves neither rail's open file", async () => {
    const user = userEvent.setup();
    renderTree(
      <>
        <TreeRail name="a" files={ZBA} />
        <TreeRail name="b" files={ZBA} />
      </>,
    );
    expect(openPath("a")).toBe("z.ts");
    expect(openPath("b")).toBe("z.ts");
    const seenA = watchOpen("a");
    const seenB = watchOpen("b");
    await user.click(toggleOf("a"));
    await waitFor(() => expect(folder("a", "b")).not.toBeNull());
    expect(folder("a", "a")).not.toBeNull();
    expect(openPath("a")).toBe("z.ts");
    expect(openPath("b")).toBe("z.ts");
    expect(rowOf("z.ts", "b")).toHaveAttribute("aria-current", "true");
    expect(picks()).toContain("b:z.ts");
    expect(seenA()).toEqual(["z.ts"]);
    expect(seenB()).toEqual(["z.ts"]);
  });

  it("a cached layout change without a press keeps the open file", async () => {
    const { client } = renderTree(<TreeRail files={ZBA} />);
    expect(openPath()).toBe("z.ts");
    const seen = watchOpen();
    act(() => client.setQueryData(settingsKeys.settings, TREE));
    await waitFor(() => expect(folder("a")).not.toBeNull());
    expect(openPath()).toBe("z.ts");
    expect(picks()).toEqual(["a:z.ts"]);
    // The pin keeps the same file open through a second layout change.
    act(() => client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS));
    await waitFor(() => expect(folder("a")).toBeNull());
    expect(openPath()).toBe("z.ts");
    expect(seen()).toEqual(["z.ts"]);
  });

  it("a rail hidden during the flip keeps its open file when shown", async () => {
    const user = userEvent.setup();
    const at = (show: boolean) => (
      <>
        <TreeRail name="a" files={ZBA} />
        <TabPanel active={show}>
          <TreeRail name="b" files={ZBA} />
        </TabPanel>
      </>
    );
    const v = renderTree(at(true));
    expect(openPath("b")).toBe("z.ts");
    const seenB = watchOpen("b");
    v.rerender(at(false));
    await user.click(toggleOf("a"));
    await waitFor(() => expect(folder("a", "a")).not.toBeNull());
    // A render while hidden, then the show.
    v.rerender(at(false));
    v.rerender(at(true));
    await waitFor(() => expect(folder("a", "b")).not.toBeNull());
    expect(openPath("b")).toBe("z.ts");
    expect(picks()).toContain("b:z.ts");
    expect(seenB()).not.toContain("a/x.ts");
  });

  it("an entity change in the same commit opens the new entity's own default", () => {
    const v = renderTree(<TreeRail files={ZBA} entity="one" />);
    expect(openPath()).toBe("z.ts");
    act(() => {
      v.client.setQueryData(settingsKeys.settings, TREE);
      v.rerender(<TreeRail files={ZBA} entity="two" />);
    });
    expect(folder("a")).not.toBeNull();
    expect(openPath()).toBe("a/x.ts");
    expect(picks()).toEqual([]);
  });
});

describe("an undone flip", () => {
  let clock: { mockRestore: () => void } | null = null;
  afterEach(() => {
    clock?.mockRestore();
    clock = null;
  });

  // Kills: a live arm whose target layout was undone before it rendered,
  // which holds the removal rescue back until its bound runs out.
  it("a rejected write restored before the tree renders leaves the rescue to land focus", async () => {
    const now = performance.now();
    clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.mocked(saveSettingsPatch).mockImplementation(() =>
      Promise.reject(new Error("disk full")),
    );
    // Any settings read hangs, so only the writer's restore answers.
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise(() => undefined),
    );
    const v = renderTree(<TreeRail files={ZBA} />);
    // Click the same row twice so the press re-pins an already picked path.
    // The press must commit no change to the rendered layout.
    fireEvent.click(rowOf("b/y.ts") as HTMLElement);
    fireEvent.click(rowOf("b/y.ts") as HTMLElement);
    expect(openPath()).toBe("b/y.ts");
    focusOn(rowOf("b/y.ts"));
    // Every layout the toggle showed, one per commit that changed it.
    const pressed: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const r of records) pressed.push(r.oldValue ?? "");
    });
    observer.observe(toggleOf(), {
      attributeFilter: ["aria-pressed"],
      attributeOldValue: true,
    });
    act(() => {
      dispatchAction("toggle-file-list-tree");
    });
    await act(async () => {
      await Promise.resolve();
    });
    await waitFor(() => expect(saveSettingsPatch).toHaveBeenCalledTimes(1));
    pressed.push(...observer.takeRecords().map((r) => r.oldValue ?? ""));
    observer.disconnect();
    // No commit ever rendered the tree.
    expect([...pressed, toggleOf().getAttribute("aria-pressed")]).toEqual([
      "false",
    ]);
    expect(folder("a")).toBeNull();
    expect(document.activeElement).toBe(rowOf("b/y.ts"));
    v.rerender(<TreeRail files={F("z.ts", "a/x.ts")} />);
    expect(document.activeElement).toBe(fieldOf());
  });
});

describe("a layout carry takes only a path a rail showed", () => {
  /** A host whose filter outlives its rail, as a pull request's Files filter
   *  does while another tab of the view shows. */
  function MaybeRail({ files, mounted }: { files: File[]; mounted: boolean }) {
    const [picked, setPicked] = useState<string | null>(null);
    const pick = (path: string) => {
      pickSpy(`m:${path}`);
      setPicked(path);
    };
    const ordered = useFileListOrder(files);
    const foldHidden = useFoldHidden("pr-files", "rail-m", "one");
    const filter = useFileListFilter({
      scope: "rail-m",
      files: ordered,
      settled: true,
      picked,
      onPick: pick,
      defaultHidden: foldHidden,
    });
    const tree = useFileListTree({
      filter,
      kind: "pr-files",
      entity: "one",
      onPick: pick,
    });
    return (
      <section data-rail="m">
        {mounted ? (
          <DetailRailRow>
            <DetailRail ariaLabel="Changed files m" filter={tree.rail}>
              <div />
            </DetailRail>
          </DetailRailRow>
        ) : null}
        <main data-open-file={filter.openPath ?? ""} />
      </section>
    );
  }

  it("a filter whose rail never mounted opens its tree default once one mounts", () => {
    const files = F("a.ts", "src/x.ts");
    const v = renderTree(<MaybeRail files={files} mounted={false} />);
    expect(openPath("m")).toBe("a.ts");
    act(() => v.client.setQueryData(settingsKeys.settings, TREE));
    v.rerender(<MaybeRail files={files} mounted />);
    expect(openPath("m")).toBe("src/x.ts");
    expect(picks()).toEqual([]);
  });

  it("placeholder rows under a new entity carry nothing into the list that settles with a layout change", () => {
    useFileFilterStore.setState({ texts: { "rail-a": "src" } });
    const first = F("README.md", "docs/a.md");
    const v = renderTree(<TreeRail files={first} entity="A" />);
    expect(openPath()).toBe("README.md");
    v.rerender(<TreeRail files={first} entity="B" settled={false} />);
    act(() => {
      v.client.setQueryData(settingsKeys.settings, TREE);
      v.rerender(<TreeRail files={F("README.md", "src/x.ts")} entity="B" />);
    });
    expect(folder("src")).not.toBeNull();
    expect(openPath()).toBe("src/x.ts");
    expect(picks()).toEqual([]);
  });
});
