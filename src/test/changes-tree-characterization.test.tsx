import { CaretDownIcon, CaretRightIcon } from "@phosphor-icons/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PathText } from "@/components/path-text";
import { pathTreeFolderRowClass } from "@/components/path-tree-folder-row";
import { ChangesPanel } from "@/features/repository/ChangesPanel";
import {
  CommandPalette,
  type PaletteOpener,
  readPaletteOpener,
} from "@/features/shortcuts/CommandPalette";
import {
  forgeStatus,
  getSecret,
  gitDefaultBranch,
  gitOpState,
  gitStage,
  gitStashCount,
  gitStatus,
  gitUnstage,
  gitWorkingLineStats,
} from "@/lib/git/api";
import type { FileEntry, RepoStatus } from "@/lib/git/types";
import {
  dispatchAction,
  dispatchShortcut,
  useHotkeyAction,
} from "@/lib/hotkeys/hotkeys";
import { loadSettings, saveSettingsPatch } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { unmockedCommands } from "./setup";

// Characterizes the Changes list's tree mode at the sites that share their
// spelling with the file rails (src/lib/path-tree.ts and
// src/components/path-tree-folder-row.tsx): the folder row's box, name and
// content, the file row's indent, and Left/Right from a focused row.

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  getSecret: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitOpState: vi.fn(),
  gitStage: vi.fn(),
  gitStashCount: vi.fn(),
  gitStatus: vi.fn(),
  gitUnstage: vi.fn(),
  gitWorkingLineStats: vi.fn(),
}));

// jsdom lays nothing out, so it has no scrollIntoView for the list nav to call.
Element.prototype.scrollIntoView ??= () => undefined;

const REPO = "C:/repos/demo";
const TREE_SETTINGS = { ...DEFAULT_SETTINGS, changesViewMode: "tree" as const };

/** The Changes folder row's class string before the shared helper. */
const CHANGES_FOLDER_CLASS =
  "flex cursor-pointer items-center gap-1 py-1 pr-2 text-xs text-muted-foreground hover:bg-muted/60";

const modified = (path: string): FileEntry =>
  ({ path, staged: null, unstaged: "modified" }) as FileEntry;

// Rows: lib/deep/chain (compacted, depth 0) > z.ts; src (depth 0) > a
// (depth 1) > x.ts, y.ts (depth 2); src > b.ts (depth 1); root.ts (depth 0).
const ENTRIES = [
  "src/a/x.ts",
  "src/a/y.ts",
  "src/b.ts",
  "lib/deep/chain/z.ts",
  "root.ts",
].map(modified);

beforeEach(() => {
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(TREE_SETTINGS),
  );
  vi.mocked(gitStatus).mockImplementation(
    async (): Promise<RepoStatus> => ({
      branch: {} as RepoStatus["branch"],
      entries: ENTRIES,
    }),
  );
  vi.mocked(forgeStatus).mockRejectedValue({ kind: "io", message: "offline" });
  vi.mocked(getSecret).mockResolvedValue(null);
  vi.mocked(gitDefaultBranch).mockResolvedValue(null);
  vi.mocked(gitOpState).mockResolvedValue({
    merging: false,
    rebasing: false,
    cherryPicking: false,
    reverting: false,
    editPaused: false,
    rebaseStop: null,
  });
  vi.mocked(gitStage).mockResolvedValue(undefined);
  vi.mocked(gitStashCount).mockResolvedValue(0);
  vi.mocked(gitUnstage).mockResolvedValue(undefined);
  vi.mocked(gitWorkingLineStats).mockResolvedValue({
    staged: [],
    unstaged: [],
  });
  // A laid-out viewport (what the virtualizer reads), so the list renders rows.
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO });
  useConfirm.setState({ request: null, requestHold: null });
});

afterEach(() => {
  useConfirm.getState().answer(false);
  vi.restoreAllMocks();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function renderPanel({ palette = false } = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, structuredClone(TREE_SETTINGS));
  render(
    <QueryClientProvider client={client}>
      <ChangesPanel repoPath={REPO} active />
      {palette ? <PaletteHost /> : null}
    </QueryClientProvider>,
  );
  return client;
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

const folderRow = (path: string) =>
  document.querySelector<HTMLElement>(
    `[data-row="folder:unstaged:${CSS.escape(path)}"]`,
  );
const fileRow = (path: string) =>
  document.querySelector<HTMLElement>(
    `[data-row="unstaged:${CSS.escape(path)}"]`,
  );

async function mounted(path: string) {
  await waitFor(() => expect(folderRow(path)).not.toBeNull());
  return folderRow(path) as HTMLElement;
}

/** The folder row's inside as the panel spelled it before the shared helper. */
function referenceContent(
  label: string,
  path: string,
  count: number,
  collapsed: boolean,
) {
  const { container, unmount } = render(
    <div>
      {collapsed ? (
        <CaretRightIcon className="size-3 shrink-0" />
      ) : (
        <CaretDownIcon className="size-3 shrink-0" />
      )}
      <PathText path={label} title={path} className="min-w-0 flex-1" />
      <span className="shrink-0 tabular-nums">({count})</span>
    </div>,
  );
  const html = (container.firstElementChild as HTMLElement).innerHTML;
  unmount();
  return html;
}

describe("the Changes tree's shared row spelling", () => {
  it("the shared folder-row class is the Changes class byte for byte", () => {
    expect(pathTreeFolderRowClass("py-1", "pr-2")).toBe(CHANGES_FOLDER_CLASS);
  });

  it("a folder row keeps its box, name, indent and content", async () => {
    renderPanel();
    const chain = await mounted("lib/deep/chain");
    expect(chain.getAttribute("role")).toBe("option");
    expect(chain.getAttribute("aria-selected")).toBe("false");
    expect(chain.hasAttribute("aria-expanded")).toBe(false);
    expect(chain.getAttribute("aria-label")).toBe(
      "lib/deep/chain — 1 file, expanded",
    );
    expect(chain.getAttribute("class")).toBe(CHANGES_FOLDER_CLASS);
    expect(chain.style.paddingLeft).toBe("8px");
    expect(chain.innerHTML).toBe(
      referenceContent("lib/deep/chain", "lib/deep/chain", 1, false),
    );

    const src = folderRow("src") as HTMLElement;
    expect(src.getAttribute("aria-label")).toBe("src — 3 files, expanded");
    expect(src.style.paddingLeft).toBe("8px");
    const a = folderRow("src/a") as HTMLElement;
    expect(a.getAttribute("aria-label")).toBe("src/a — 2 files, expanded");
    expect(a.getAttribute("class")).toBe(CHANGES_FOLDER_CLASS);
    expect(a.style.paddingLeft).toBe("20px");
    expect(a.innerHTML).toBe(referenceContent("a", "src/a", 2, false));
  });

  it("a file row indents by its depth", async () => {
    renderPanel();
    await mounted("src");
    expect(fileRow("root.ts")?.style.paddingLeft).toBe("8px");
    expect(fileRow("src/b.ts")?.style.paddingLeft).toBe("20px");
    expect(fileRow("src/a/x.ts")?.style.paddingLeft).toBe("32px");
    expect(fileRow("lib/deep/chain/z.ts")?.style.paddingLeft).toBe("20px");
  });

  it("Left collapses an open folder and Right expands it again", async () => {
    const user = userEvent.setup();
    renderPanel();
    const a = await mounted("src/a");
    act(() => a.focus());
    await user.keyboard("{ArrowLeft}");
    await waitFor(() =>
      expect(folderRow("src/a")?.getAttribute("aria-label")).toBe(
        "src/a — 2 files, collapsed",
      ),
    );
    expect(fileRow("src/a/x.ts")).toBeNull();
    const collapsed = folderRow("src/a") as HTMLElement;
    expect(collapsed.getAttribute("class")).toBe(CHANGES_FOLDER_CLASS);
    expect(collapsed.innerHTML).toBe(referenceContent("a", "src/a", 2, true));

    act(() => collapsed.focus());
    await user.keyboard("{ArrowRight}");
    await waitFor(() =>
      expect(folderRow("src/a")?.getAttribute("aria-label")).toBe(
        "src/a — 2 files, expanded",
      ),
    );
    expect(fileRow("src/a/x.ts")).not.toBeNull();
  });

  it("Right on an open folder steps into its first child", async () => {
    const user = userEvent.setup();
    renderPanel();
    const src = await mounted("src");
    act(() => src.focus());
    await user.keyboard("{ArrowRight}");
    await waitFor(() =>
      expect(document.activeElement).toBe(folderRow("src/a")),
    );
    expect(folderRow("src")?.getAttribute("aria-label")).toBe(
      "src — 3 files, expanded",
    );
  });

  it("Left from a file moves to its parent folder row", async () => {
    const user = userEvent.setup();
    renderPanel();
    await mounted("src/a");
    act(() => fileRow("src/a/y.ts")?.focus());
    await user.keyboard("{ArrowLeft}");
    await waitFor(() =>
      expect(document.activeElement).toBe(folderRow("src/a")),
    );
    expect(folderRow("src/a")?.getAttribute("aria-label")).toBe(
      "src/a — 2 files, expanded",
    );
  });

  it("Left from a collapsed folder moves to its parent folder row", async () => {
    const user = userEvent.setup();
    renderPanel();
    const a = await mounted("src/a");
    act(() => a.focus());
    await user.keyboard("{ArrowLeft}");
    await waitFor(() =>
      expect(folderRow("src/a")?.getAttribute("aria-label")).toBe(
        "src/a — 2 files, collapsed",
      ),
    );
    act(() => folderRow("src/a")?.focus());
    await user.keyboard("{ArrowLeft}");
    await waitFor(() => expect(document.activeElement).toBe(folderRow("src")));
    expect(folderRow("src/a")?.getAttribute("aria-label")).toBe(
      "src/a — 2 files, collapsed",
    );
  });

  it("Left from a top-level file moves nowhere", async () => {
    const user = userEvent.setup();
    renderPanel();
    await mounted("src");
    const root = fileRow("root.ts") as HTMLElement;
    act(() => root.focus());
    await user.keyboard("{ArrowLeft}");
    expect(document.activeElement).toBe(root);
  });

  it("an untracked directory (a path ending in /) is one file row named with its slash", async () => {
    vi.mocked(gitStatus).mockImplementation(
      async (): Promise<RepoStatus> => ({
        branch: {} as RepoStatus["branch"],
        entries: [
          modified("src/b.ts"),
          modified("z.ts"),
          { path: "sub/", staged: null, unstaged: "untracked" } as FileEntry,
        ],
      }),
    );
    const user = userEvent.setup();
    renderPanel();
    await mounted("src");
    await waitFor(() => expect(fileRow("sub/")).not.toBeNull());
    expect(folderRow("sub")).toBeNull();
    expect(
      Array.from(
        document.querySelectorAll<HTMLElement>(
          '[data-row^="folder:unstaged:"]',
        ),
        (el) => el.dataset.row,
      ),
    ).toEqual(["folder:unstaged:src"]);
    // Every file row's visible name is non-empty; the leaf's keeps its slash.
    const names = Array.from(
      document.querySelectorAll<HTMLElement>('[data-row^="unstaged:"]'),
      (row) => [
        row.dataset.row,
        row.querySelector("span[aria-hidden][title]")?.textContent,
      ],
    );
    expect(names).toEqual([
      ["unstaged:src/b.ts", "b.ts"],
      ["unstaged:sub/", "sub/"],
      ["unstaged:z.ts", "z.ts"],
    ]);
    const sub = fileRow("sub/") as HTMLElement;
    expect(sub.style.paddingLeft).toBe("8px");
    // ArrowDown steps from the cursor, which a click sets.
    await user.click(fileRow("src/b.ts") as HTMLElement);
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(document.activeElement).toBe(sub));
  });
});

describe("the layout toggle", () => {
  // Kills: a whole-snapshot save of the layout, and a failure that keeps the
  // refused layout cached.
  it("flips only changesViewMode and restores the tree when the write fails", async () => {
    let reject: (e: Error) => void = () => undefined;
    vi.mocked(saveSettingsPatch).mockReset();
    vi.mocked(saveSettingsPatch).mockImplementation(
      () =>
        new Promise((_, rej) => {
          reject = rej;
        }),
    );
    renderPanel();
    await mounted("src");
    const pressed = () =>
      screen
        .getByRole("button", { name: "Directory tree view" })
        .getAttribute("aria-pressed");
    expect(pressed()).toBe("true");
    act(() => {
      screen.getByRole("button", { name: "Directory tree view" }).click();
    });
    await waitFor(() => expect(pressed()).toBe("false"));
    await waitFor(() =>
      expect(vi.mocked(saveSettingsPatch).mock.calls).toEqual([
        [{ changesViewMode: "list" }],
      ]),
    );
    // No settings read lands, so the tree comes back by the restore.
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise(() => undefined),
    );
    await act(async () => {
      reject(new Error("disk"));
    });
    await waitFor(() => expect(pressed()).toBe("true"));
    await mounted("src");
  });

  /** List mode with src/a collapsed from tree mode, x.ts focused and picked,
   *  then a held flip to tree that parks the cursor on the folder swallowing
   *  it. Returns the held write's reject. */
  async function parkedOnCollapsedFolder() {
    const user = userEvent.setup();
    let reject: (e: Error) => void = () => undefined;
    vi.mocked(saveSettingsPatch).mockReset();
    vi.mocked(saveSettingsPatch).mockImplementation(
      () =>
        new Promise((_, rej) => {
          reject = rej;
        }),
    );
    const client = renderPanel();
    const a = await mounted("src/a");
    act(() => a.focus());
    await user.keyboard("{ArrowLeft}");
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    onDisk("list");
    act(() => {
      client.setQueryData(settingsKeys.settings, {
        ...structuredClone(TREE_SETTINGS),
        changesViewMode: "list",
      });
    });
    await waitFor(() => expect(fileRow("src/a/x.ts")).not.toBeNull());
    await user.click(fileRow("src/a/x.ts") as HTMLElement);
    await waitFor(() =>
      expect(document.activeElement).toBe(fileRow("src/a/x.ts")),
    );
    act(() => {
      screen.getByRole("button", { name: "Directory tree view" }).click();
    });
    await waitFor(() =>
      expect(document.activeElement).toBe(folderRow("src/a")),
    );
    return (e: Error) => reject(e);
  }

  // Kills: a restore that arms no focus, which unmounts the focused folder row.
  it("a failed flip's restore re-homes focus off the folder row it unmounts", async () => {
    const reject = await parkedOnCollapsedFolder();
    // No settings read lands, so the list comes back by the restore.
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise(() => undefined),
    );
    await act(async () => {
      reject(new Error("disk"));
    });
    await waitFor(() => expect(folderRow("src/a")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(fileRow("src/a/x.ts")),
    );
  });

  // Kills: a failure that never toasts, or toasts again on the restore.
  it("a failed flip toasts once, re-reads nothing and restores the list with focus re-homed", async () => {
    vi.mocked(toastError).mockClear();
    const reject = await parkedOnCollapsedFolder();
    const reads = vi.mocked(loadSettings).mock.calls.length;
    await act(async () => {
      reject(new Error("disk"));
    });
    await waitFor(() => expect(folderRow("src/a")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(fileRow("src/a/x.ts")),
    );
    await settle();
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(vi.mocked(loadSettings).mock.calls.length).toBe(reads);
  });

  it("a failed flip's restore leaves focus outside the panel alone", async () => {
    const reject = await parkedOnCollapsedFolder();
    const outside = document.createElement("button");
    document.body.append(outside);
    act(() => outside.focus());
    // No settings read lands, so the list comes back by the restore.
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise(() => undefined),
    );
    await act(async () => {
      reject(new Error("disk"));
    });
    await waitFor(() => expect(folderRow("src/a")).toBeNull());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  // Kills: a restore that arms only toward list, so a failed flip back to tree
  // neither parks focus nor prunes the way a press toward tree does.
  it("a failed flip's restore toward tree parks focus and prunes as a press would", async () => {
    const user = userEvent.setup();
    const reject = holdWrites();
    renderPanel();
    const a = await mounted("src/a");
    act(() => a.focus());
    await user.keyboard("{ArrowLeft}");
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    act(() => toggle().click());
    await waitFor(() => expect(fileRow("src/a/x.ts")).not.toBeNull());
    await user.click(fileRow("root.ts") as HTMLElement);
    await ctrlClick(user, fileRow("src/a/x.ts") as HTMLElement);
    await waitFor(() =>
      expect(document.activeElement).toBe(fileRow("src/a/x.ts")),
    );
    // No settings read lands, so the tree comes back by the restore.
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise(() => undefined),
    );
    await act(async () => {
      reject(new Error("disk"));
    });
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(folderRow("src/a")),
    );
    await stagesOnly(["root.ts"]);
  });

  // Kills: a hidden-selection test that misses the filter, whose claim then
  // names a row neither layout mounts.
  it("leaving tree mode with the selection filtered out lands focus on the toggle", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel();
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    act(() =>
      useUiStore.getState().patchListFilters(REPO, { changesSearch: "src" }),
    );
    await waitFor(() => expect(fileRow("root.ts")).toBeNull());
    act(() => folderRow("src")?.focus());
    act(() => toggle().click());
    await waitFor(() => expect(folderRow("src")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(toggle()));
  });

  // Kills: a leaving-row test that reads only the focused element, so focus on
  // a row's own Stage button arms nothing for the folder that swallows it.
  it("a flip that swallows the file whose Stage button holds focus parks it on the folder", async () => {
    const user = userEvent.setup();
    holdWrites();
    await listWithACollapsed(user);
    await user.click(fileRow("src/a/x.ts") as HTMLElement);
    await user.tab();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Stage src/a/x.ts" }),
    );
    act(() => toggle().click());
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(folderRow("src/a")),
    );
  });

  // Kills: a surviving row's claim that counts its focused Stage button as the
  // row, so the claim moves focus onto the row and Enter selects, not stages.
  it("a bound flip leaves focus on a surviving file's Stage button", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel();
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    await user.tab();
    const stage = screen.getByRole("button", { name: "Stage root.ts" });
    expect(document.activeElement).toBe(stage);
    act(() => {
      expect(dispatchAction("toggle-changes-tree")).toBe(true);
    });
    await waitFor(() => expect(folderRow("src")).toBeNull());
    await settle();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Stage root.ts" }),
    );
  });

  /** A palette pick of the flip from `from`, through the real CommandPalette,
   *  which hands focus back to `from` before it dispatches. Each origin below
   *  ends where the bound flip leaves it. `gone` names a row the flip unmounts
   *  (by default leaving tree mode). */
  async function paletteFlipFrom(
    from: HTMLElement,
    gone: () => HTMLElement | null = () => folderRow("src"),
  ) {
    await paletteRun(from, "Toggle directory tree view");
    await waitFor(() => expect(gone()).toBeNull());
    await settle();
  }

  // Kills: a palette route whose claim lands on the surviving row, so Enter
  // selects instead of staging.
  it("a palette flip leaves focus on a surviving file's Stage button", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel({ palette: true });
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    await user.tab();
    await paletteFlipFrom(
      screen.getByRole("button", { name: "Stage root.ts" }),
    );
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Stage root.ts" }),
    );
  });

  // Kills: a palette route that claims the cursor row for focus the list
  // never held.
  it("a palette flip started in the filter box leaves focus there", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel({ palette: true });
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    const filter = screen.getByPlaceholderText("Filter");
    await paletteFlipFrom(filter);
    expect(document.activeElement).toBe(filter);
  });

  // Kills: a palette route that trusts the list's record of focus after focus
  // left the list through <body>, so its claim takes the filter's caret.
  it("a palette flip from the filter after the list lost focus to <body> keeps the filter", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel({ palette: true });
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    await user.tab();
    const stage = screen.getByRole("button", { name: "Stage root.ts" });
    expect(document.activeElement).toBe(stage);
    act(() => stage.blur());
    expect(document.activeElement).toBe(document.body);
    const filter = screen.getByPlaceholderText("Filter");
    await paletteFlipFrom(filter);
    expect(document.activeElement).toBe(filter);
  });

  it("a palette flip started on a surviving row keeps it on the row", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel({ palette: true });
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    await paletteFlipFrom(fileRow("root.ts") as HTMLElement);
    expect(document.activeElement).toBe(fileRow("root.ts"));
  });

  // Kills: a palette claim that lands on the cursor row for focus a section
  // header's control held.
  it("a palette flip started on a section header's control keeps it there", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel({ palette: true });
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    await paletteFlipFrom(sectionToggle() as HTMLElement);
    expect(document.activeElement).toBe(sectionToggle());
  });

  /** 120 files under `big`, collapsed in tree mode with `root.ts` selected,
   *  so leaving tree mode scrolls the cursor 120 rows below the Changes header.
   *  jsdom lays nothing out: rows report a height and the scroller keeps the
   *  offset the virtualizer writes, so the header leaves the rendered window. */
  async function headerOverBigFolder({ palette = false } = {}) {
    const entries = [
      ...Array.from({ length: 120 }, (_, i) =>
        modified(`big/f${String(i).padStart(3, "0")}.ts`),
      ),
      modified("root.ts"),
    ];
    vi.mocked(gitStatus).mockImplementation(
      async (): Promise<RepoStatus> => ({
        branch: {} as RepoStatus["branch"],
        entries,
      }),
    );
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.hasAttribute("data-index") ? 28 : 0;
      },
    );
    // The virtualizer clamps a scroll to scrollHeight - clientHeight.
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(
      10_000,
    );
    const offsets = new WeakMap<Element, number>();
    vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(
      function (this: HTMLElement) {
        return offsets.get(this) ?? 0;
      },
    );
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value(this: HTMLElement, opts?: ScrollToOptions) {
        offsets.set(this, opts?.top ?? 0);
        this.dispatchEvent(new Event("scroll"));
      },
    });
    const user = userEvent.setup();
    holdWrites();
    renderPanel({ palette });
    const big = await mounted("big");
    act(() => big.focus());
    await user.keyboard("{ArrowLeft}");
    await waitFor(() => expect(fileRow("root.ts")).not.toBeNull());
    await user.click(fileRow("root.ts") as HTMLElement);
    return sectionToggle() as HTMLElement;
  }

  afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
  });

  // Kills: a virtualizer that pins only the rows' tab stop, so the cursor
  // scroll carries the focused header out of the window and focus to <body>.
  it("a bound flip that scrolls the cursor far keeps the focused header's control", async () => {
    const header = await headerOverBigFolder();
    act(() => header.focus());
    act(() => {
      expect(dispatchShortcut("toggle-changes-tree")).toBe(true);
    });
    await waitFor(() => expect(folderRow("big")).toBeNull());
    await settle();
    expect(fileRow("big/f000.ts")).toBeNull();
    expect(header.isConnected).toBe(true);
    expect(document.activeElement).toBe(header);
  });

  it("a palette flip that scrolls the cursor far keeps the focused header's control", async () => {
    const header = await headerOverBigFolder({ palette: true });
    await paletteFlipFrom(header, () => folderRow("big"));
    expect(fileRow("big/f000.ts")).toBeNull();
    expect(header.isConnected).toBe(true);
    expect(document.activeElement).toBe(header);
  });

  it("a flip's menu poll leaves ArrowUp free to focus a row outside the window", async () => {
    await headerOverBigFolder();
    const list = screen.getByRole("listbox", { name: "Changed files" });
    const close = popupHoldingFocus("menu");
    const menu = screen.getByRole("menu");
    vi.useFakeTimers({
      toFake: ["requestAnimationFrame", "cancelAnimationFrame"],
    });
    try {
      act(() => {
        expect(dispatchShortcut("toggle-changes-tree")).toBe(true);
      });
      await waitFor(() => expect(folderRow("big")).toBeNull());
      // Exhaust the list's three focus attempts under the menu. Only the
      // flip's slow poll should still be waiting when focus returns to the row.
      act(() => {
        for (let i = 0; i < 3; i++) vi.advanceTimersToNextFrame();
      });
      expect(menu.contains(document.activeElement)).toBe(true);
      close();
      const root = fileRow("root.ts") as HTMLElement;
      act(() => root.focus());
      act(() => list.scrollTo({ top: 0 }));
      expect(document.activeElement).toBe(root);
      expect(fileRow("big/f119.ts")).toBeNull();
      fireEvent.keyDown(root, { key: "ArrowUp" });
      // The 100 ms poll runs while the source still has focus, before the
      // arrow's first frame. A loop that adopts the newer claim drops it here.
      await act(async () => {
        await new Promise((resolve) => window.setTimeout(resolve, 100));
      });
      expect(document.activeElement).toBe(root);
      act(() => {
        vi.advanceTimersToNextFrame();
      });
      expect(document.activeElement).toBe(fileRow("big/f119.ts"));
    } finally {
      vi.useRealTimers();
      close();
    }
  });

  /** The header's control, focused and carried out of the window by a bound
   *  flip's cursor scroll (the list layout: 121 rows under the header). */
  async function scrolledOffHeader() {
    const header = await headerOverBigFolder({ palette: true });
    act(() => header.focus());
    act(() => {
      expect(dispatchShortcut("toggle-changes-tree")).toBe(true);
    });
    await waitFor(() => expect(folderRow("big")).toBeNull());
    await settle();
    expect(fileRow("big/f000.ts")).toBeNull();
    expect(document.activeElement).toBe(header);
    return header;
  }

  /** Opens the palette over `from` (so it takes focus) and dismisses it. */
  async function paletteEscape(from: HTMLElement) {
    act(() => from.focus());
    act(() => {
      expect(dispatchShortcut("command-palette")).toBe(true);
    });
    const search = await screen.findByRole("textbox", {
      name: "Search commands",
    });
    await waitFor(() => expect(document.activeElement).toBe(search));
    await settle();
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Search commands" }),
      ).toBeNull(),
    );
    await settle();
  }

  // Kills: a pin that drops the focused row once the palette takes focus, so
  // the row unmounts under the dialog and its Escape returns focus to <body>.
  it("a scrolled-off focused header keeps focus through the palette's Escape", async () => {
    const header = await scrolledOffHeader();
    await paletteEscape(header);
    expect(header.isConnected).toBe(true);
    expect(document.activeElement).toBe(header);
  });

  it("a scrolled-off focused file row keeps focus through the palette's Escape", async () => {
    await scrolledOffHeader();
    const list = screen.getByRole("listbox", { name: "Changed files" });
    act(() => list.scrollTo({ top: 0 }));
    await waitFor(() => expect(fileRow("big/f002.ts")).not.toBeNull());
    const row = fileRow("big/f002.ts") as HTMLElement;
    act(() => row.focus());
    act(() => list.scrollTo({ top: 3_000 }));
    await waitFor(() => expect(fileRow("big/f000.ts")).toBeNull());
    expect(row.isConnected).toBe(true);
    await paletteEscape(row);
    expect(row.isConnected).toBe(true);
    expect(document.activeElement).toBe(row);
  });

  // Kills: the same drop on the palette's flip: its pick finds the opener
  // detached and the settle loop lands elsewhere.
  it("a palette flip from a scrolled-off focused header keeps it there", async () => {
    const header = await scrolledOffHeader();
    await paletteRun(header, "Toggle directory tree view");
    await waitFor(() => expect(folderRow("big")).not.toBeNull());
    await settle();
    expect(header.isConnected).toBe(true);
    expect(document.activeElement).toBe(header);
  });

  // Kills: a kept row that never lets go: once a popup hands focus to a live
  // control outside the list, Tab re-enters the list at the cursor.
  it("a popup's hold on the focused row ends once focus lands outside it", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel();
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    // Focusing a file row leaves the cursor on the selection (a folder row
    // would take the cursor with it).
    const focused = fileRow("src/b.ts") as HTMLElement;
    act(() => focused.focus());
    await waitFor(() => expect(focused.tabIndex).toBe(0));
    const popup = document.createElement("div");
    popup.setAttribute("role", "menu");
    const item = document.createElement("button");
    popup.append(item);
    const outside = document.createElement("button");
    document.body.append(popup, outside);
    try {
      act(() => item.focus());
      await settle();
      expect(focused.tabIndex).toBe(0);
      expect((fileRow("root.ts") as HTMLElement).tabIndex).toBe(-1);
      act(() => outside.focus());
      await waitFor(() =>
        expect((fileRow("root.ts") as HTMLElement).tabIndex).toBe(0),
      );
      expect(focused.tabIndex).toBe(-1);
    } finally {
      popup.remove();
      outside.remove();
    }
  });

  // Kills: a palette flip that skips the parked-folder arm, so the folder row
  // unmounts with focus and the layout floor sends it to the view toggle.
  it("a palette flip off a parked folder cursor lands on the file row", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel({ palette: true });
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    await paletteFlipFrom(folderRow("src") as HTMLElement);
    await waitFor(() =>
      expect(document.activeElement).toBe(fileRow("root.ts")),
    );
  });

  // Kills: a palette flip that skips the swallow arm, so the file row the
  // collapse hides unmounts with focus and the layout floor sends it to the
  // view toggle.
  it("a palette flip that swallows the cursor file lands on its folder", async () => {
    const user = userEvent.setup();
    holdWrites();
    await listWithACollapsed(user, { palette: true });
    await user.click(fileRow("src/a/x.ts") as HTMLElement);
    await paletteFlipFrom(fileRow("src/a/x.ts") as HTMLElement, () =>
      fileRow("src/a/x.ts"),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(folderRow("src/a")),
    );
  });

  /** List mode with root.ts selected and src/a collapsed for tree mode, then
   *  src/a/x.ts staged by its own Stage button: the advance focuses src/a/y.ts
   *  without selecting it, so focus sits on a row the cursor does not name. */
  async function focusOnAdvancedRow(
    user: ReturnType<typeof userEvent.setup>,
    { palette = false } = {},
  ) {
    await listWithACollapsed(user, { palette });
    await user.click(fileRow("root.ts") as HTMLElement);
    act(() => fileRow("src/a/x.ts")?.focus());
    await user.tab();
    const stage = screen.getByRole("button", { name: "Stage src/a/x.ts" });
    expect(document.activeElement).toBe(stage);
    vi.mocked(gitStatus).mockImplementation(
      async (): Promise<RepoStatus> => ({
        branch: {} as RepoStatus["branch"],
        entries: ENTRIES.map((e) =>
          e.path === "src/a/x.ts"
            ? ({
                path: e.path,
                staged: "modified",
                unstaged: null,
              } as FileEntry)
            : e,
        ),
      }),
    );
    await user.keyboard(" ");
    await waitFor(() =>
      expect(document.activeElement).toBe(fileRow("src/a/y.ts")),
    );
    expect(useUiStore.getState().selectedFile?.path).toBe("root.ts");
  }

  // Kills: a swallow arm keyed on the selection alone, so the folded row that
  // holds focus unmounts and the layout floor sends focus to the view toggle.
  it("a bound flip that swallows a focused non-cursor row lands on its folder", async () => {
    const user = userEvent.setup();
    holdWrites();
    await focusOnAdvancedRow(user);
    act(() => {
      expect(dispatchShortcut("toggle-changes-tree")).toBe(true);
    });
    await waitFor(() => expect(fileRow("src/a/y.ts")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(folderRow("src/a")),
    );
    await user.keyboard("{ArrowDown}");
    await waitFor(() =>
      expect(document.activeElement).toBe(fileRow("src/b.ts")),
    );
  });

  it("a palette flip that swallows a focused non-cursor row lands on its folder", async () => {
    const user = userEvent.setup();
    holdWrites();
    await focusOnAdvancedRow(user, { palette: true });
    await paletteFlipFrom(fileRow("src/a/y.ts") as HTMLElement, () =>
      fileRow("src/a/y.ts"),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(folderRow("src/a")),
    );
    await user.keyboard("{ArrowDown}");
    await waitFor(() =>
      expect(document.activeElement).toBe(fileRow("src/b.ts")),
    );
  });

  // Guards the ordinary route: the palette hands focus back before it
  // dispatches, so no popup holds focus and no settle loop starts. Kills: a
  // layout floor that takes focus from a live header control the flip keeps.
  // The loop's no-claim toggle fallback is out of its reach unless the loop
  // also starts with no popup.
  it("a palette flip with the selection hidden keeps a header control's focus", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel({ palette: true });
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    act(() =>
      useUiStore.getState().patchListFilters(REPO, { changesSearch: "src" }),
    );
    await waitFor(() => expect(fileRow("root.ts")).toBeNull());
    await paletteFlipFrom(sectionToggle() as HTMLElement);
    expect(document.activeElement).toBe(sectionToggle());
  });
});

/** Stands in for a row's context menu or a dialog a row action opened. It
 *  takes focus from the current element. Closing it while it holds focus
 *  leaves focus on nothing, the case the flip's settle loop exists to land. */
function popupHoldingFocus(role: "menu" | "dialog") {
  const popup = document.createElement("div");
  popup.setAttribute("role", role);
  const item = document.createElement("button");
  popup.append(item);
  document.body.append(popup);
  act(() => item.focus());
  return () => act(() => popup.remove());
}

describe("a flip while a popup holds focus", () => {
  /** Holds the settle loop's clock still until `advance` moves it, so a
   *  loaded machine never runs a wait past its deadline. */
  function heldClock() {
    let now = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => now);
    return (ms: number) => {
      now += ms;
    };
  }

  const flip = () =>
    act(() => {
      expect(dispatchShortcut("toggle-changes-tree")).toBe(true);
    });

  /** An arrow key moves focus on from `path`'s focused file row, to the
   *  neighbouring file row the list shows. */
  async function expectArrowsFrom(
    path: string,
    user: ReturnType<typeof userEvent.setup>,
  ) {
    const rows = [
      ...document.querySelectorAll<HTMLElement>('[data-row^="unstaged:"]'),
    ];
    const at = rows.indexOf(fileRow(path) as HTMLElement);
    const down = at + 1 < rows.length;
    await user.keyboard(down ? "{ArrowDown}" : "{ArrowUp}");
    expect(document.activeElement).toBe(rows[down ? at + 1 : at - 1]);
  }

  // The row's real context menu: a menu doesn't block the flip's shortcut,
  // and its close hands focus back to the row the flip kept, so this case
  // lands whether or not the flip claims it; the cases below close with focus
  // left on nothing.
  it("a flip under a row's real context menu keeps the row once it closes", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel();
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    fireEvent.contextMenu(fileRow("root.ts") as HTMLElement);
    const menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(menu.contains(document.activeElement)).toBe(true),
    );
    flip();
    await waitFor(() => expect(folderRow("src")).toBeNull());
    await settle();
    expect(menu.contains(document.activeElement)).toBe(true);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(fileRow("root.ts")),
    );
    await expectArrowsFrom("root.ts", user);
  });

  // Kills: a flip that arms nothing while a popup holds focus, or a surviving
  // row's arm skipped under one: the menu's close leaves focus on nothing, or
  // on the view toggle.
  it("a flip under a row's menu lands on the surviving row once the menu closes", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel();
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    const close = popupHoldingFocus("menu");
    heldClock();
    flip();
    await waitFor(() => expect(folderRow("src")).toBeNull());
    await settle();
    close();
    await waitFor(() =>
      expect(document.activeElement).toBe(fileRow("root.ts")),
    );
    await expectArrowsFrom("root.ts", user);
  });

  it("a flip under a row's menu that folds the row lands on its folder once the menu closes", async () => {
    const user = userEvent.setup();
    holdWrites();
    await listWithACollapsed(user);
    await user.click(fileRow("src/a/x.ts") as HTMLElement);
    const close = popupHoldingFocus("menu");
    heldClock();
    flip();
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    await settle();
    close();
    await waitFor(() =>
      expect(document.activeElement).toBe(folderRow("src/a")),
    );
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(fileRow("src/b.ts"));
  });

  // Kills: a failed write's restore that skips its arm while a dialog holds
  // focus, so the folder it parks the cursor on never takes focus.
  it("a failed flip's restore under a dialog lands once the dialog closes", async () => {
    const user = userEvent.setup();
    const reject = holdWrites();
    renderPanel();
    const a = await mounted("src/a");
    act(() => a.focus());
    await user.keyboard("{ArrowLeft}");
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    act(() => toggle().click());
    await waitFor(() => expect(fileRow("src/a/x.ts")).not.toBeNull());
    await user.click(fileRow("src/a/x.ts") as HTMLElement);
    const close = popupHoldingFocus("dialog");
    heldClock();
    // No settings read lands, so the tree comes back by the restore.
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise(() => undefined),
    );
    await act(async () => {
      reject(new Error("disk"));
    });
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    await settle();
    close();
    await waitFor(() =>
      expect(document.activeElement).toBe(folderRow("src/a")),
    );
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(fileRow("src/b.ts"));
  });

  it("a flip with no visible selection yields to a later row claim under the same menu", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel();
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    const filter = (changesSearch: string) =>
      act(() => {
        useUiStore.getState().patchListFilters(REPO, { changesSearch });
      });
    filter("src");
    await waitFor(() => expect(fileRow("root.ts")).toBeNull());

    // Keep both flips on the first frame after close, in dispatch order.
    // If the row lands first, live focus alone blocks the toggle fallback.
    const close = popupHoldingFocus("menu");
    const menu = screen.getByRole("menu");
    vi.useFakeTimers({
      toFake: ["requestAnimationFrame", "cancelAnimationFrame"],
    });
    try {
      flip();
      await waitFor(() => expect(folderRow("src")).toBeNull());
      filter("");
      await waitFor(() => expect(fileRow("root.ts")).not.toBeNull());
      flip();
      await mounted("src");
      expect(menu.contains(document.activeElement)).toBe(true);
      close();
      act(() => {
        vi.advanceTimersToNextFrame();
      });
      expect(document.activeElement).toBe(fileRow("root.ts"));
      expect(document.activeElement).not.toBe(toggle());
    } finally {
      vi.useRealTimers();
    }
  });

  // Kills: a surviving-row arm that claims a selection the filter hides, whose
  // row neither layout mounts, so the menu's close leaves focus on nothing.
  it("leaving tree mode under a menu with the selection filtered out lands on the toggle", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel();
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    act(() =>
      useUiStore.getState().patchListFilters(REPO, { changesSearch: "src" }),
    );
    await waitFor(() => expect(fileRow("root.ts")).toBeNull());
    const close = popupHoldingFocus("menu");
    heldClock();
    flip();
    await waitFor(() => expect(folderRow("src")).toBeNull());
    await settle();
    close();
    await waitFor(() => expect(document.activeElement).toBe(toggle()));
  });

  // Kills: a swallow arm that parks the cursor on the folder over a selection
  // the filter hides, so the close lands on the folder even though the menu
  // took focus from the filter.
  it("entering tree mode under a menu with a folded selection filtered out lands on the toggle", async () => {
    const user = userEvent.setup();
    holdWrites();
    await listWithACollapsed(user);
    await user.click(fileRow("src/a/x.ts") as HTMLElement);
    act(() =>
      useUiStore.getState().patchListFilters(REPO, { changesSearch: "y.ts" }),
    );
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    act(() => screen.getByPlaceholderText("Filter").focus());
    const close = popupHoldingFocus("menu");
    heldClock();
    flip();
    await mounted("src/a");
    await settle();
    close();
    await waitFor(() => expect(document.activeElement).toBe(toggle()));
  });

  it("leaving tree mode under a menu with the selected file's section collapsed lands on the toggle", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel();
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    await user.click(sectionToggle() as HTMLElement);
    await waitFor(() => expect(fileRow("root.ts")).toBeNull());
    const close = popupHoldingFocus("menu");
    heldClock();
    flip();
    await waitFor(() =>
      expect(toggle()).toHaveAttribute("aria-pressed", "false"),
    );
    await settle();
    close();
    await waitFor(() => expect(document.activeElement).toBe(toggle()));
  });

  it("flipping back before the first frame focuses the collapsed folder when the menu closes", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel();
    const a = await mounted("src/a");
    await user.click(fileRow("src/a/x.ts") as HTMLElement);
    act(() => a.focus());
    await user.keyboard("{ArrowLeft}");
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    const close = popupHoldingFocus("menu");
    const menu = screen.getByRole("menu");
    vi.useFakeTimers({
      toFake: ["requestAnimationFrame", "cancelAnimationFrame"],
    });
    try {
      flip();
      await waitFor(() => expect(fileRow("src/a/x.ts")).not.toBeNull());
      flip();
      await mounted("src/a");
      expect(menu.contains(document.activeElement)).toBe(true);
      close();
      act(() => {
        vi.advanceTimersToNextFrame();
      });
      expect(document.activeElement).toBe(folderRow("src/a"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("an older flip's poll leaves a newer flip's claim to its own loop", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel();
    const a = await mounted("src/a");
    await user.click(fileRow("src/a/x.ts") as HTMLElement);
    act(() => a.focus());
    await user.keyboard("{ArrowLeft}");
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    const close = popupHoldingFocus("menu");
    const menu = screen.getByRole("menu");
    vi.useFakeTimers({
      toFake: [
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "setTimeout",
        "clearTimeout",
        "performance",
      ],
    });
    // The first frame starts each flip's 100 ms poll. Keep the menu open
    // through all three cursor attempts so only the polls can land focus.
    const exhaustCursorAttempts = () =>
      act(() => {
        for (let i = 0; i < 3; i++) vi.advanceTimersToNextFrame();
      });
    try {
      flip();
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(fileRow("src/a/x.ts")).not.toBeNull();
      exhaustCursorAttempts();

      flip();
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(folderRow("src/a")).not.toBeNull();
      expect(fileRow("src/a/x.ts")).toBeNull();
      exhaustCursorAttempts();
      expect(menu.contains(document.activeElement)).toBe(true);
      close();
      expect(document.activeElement).toBe(document.body);

      // The menu closes at 96 ms. The polls fall at 116 and 164 ms.
      act(() => {
        vi.advanceTimersByTime(21);
      });
      expect(document.activeElement).toBe(document.body);
      act(() => {
        vi.advanceTimersByTime(48);
      });
      expect(document.activeElement).toBe(folderRow("src/a"));
    } finally {
      vi.useRealTimers();
      close();
    }
  });

  // Kills: reusing the first claim's token for a second claim on the same
  // row, letting the first poll land the second claim early.
  it("an older flip's poll leaves a newer same-row claim to its own loop", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel();
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    const close = popupHoldingFocus("menu");
    const menu = screen.getByRole("menu");
    vi.useFakeTimers({
      toFake: [
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "setTimeout",
        "clearTimeout",
        "performance",
      ],
    });
    // The first frame starts each flip's 100 ms poll. Keep the menu open
    // through all three cursor attempts so only the polls can land focus.
    const exhaustCursorAttempts = () =>
      act(() => {
        for (let i = 0; i < 3; i++) vi.advanceTimersToNextFrame();
      });
    try {
      flip();
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(folderRow("src")).toBeNull();
      expect(fileRow("root.ts")).not.toBeNull();
      exhaustCursorAttempts();

      flip();
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(folderRow("src")).not.toBeNull();
      expect(fileRow("root.ts")).not.toBeNull();
      exhaustCursorAttempts();
      expect(menu.contains(document.activeElement)).toBe(true);
      close();
      expect(document.activeElement).toBe(document.body);

      // The menu closes at 96 ms. The polls fall at 116 and 164 ms.
      act(() => {
        vi.advanceTimersByTime(21);
      });
      expect(document.activeElement).toBe(document.body);
      act(() => {
        vi.advanceTimersByTime(48);
      });
      expect(document.activeElement).toBe(fileRow("root.ts"));
    } finally {
      vi.useRealTimers();
      close();
    }
  });

  // A second flip under one popup re-aims the claim: the close lands the
  // second flip's target. Neither loop's bound runs while the popup stays
  // open, so a token the second flip leaves uninstalled or reuses lands the
  // same way here. The first-frame case covers an early return. ArrowUp covers
  // token reuse between a flip and an arrow claim. The staggered-poll tests
  // cover reuse between two flip claims.
  it("a second flip under the same popup lands its own claim, not the first's", async () => {
    const user = userEvent.setup();
    holdWrites();
    renderPanel();
    const a = await mounted("src/a");
    await user.click(fileRow("src/a/x.ts") as HTMLElement);
    act(() => a.focus());
    await user.keyboard("{ArrowLeft}");
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    const close = popupHoldingFocus("menu");
    const advance = heldClock();
    flip();
    await waitFor(() => expect(fileRow("src/a/x.ts")).not.toBeNull());
    await settle();
    advance(300);
    flip();
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    await settle();
    // Past the claim bound from the first flip, held anyway by the popup.
    advance(300);
    await settle();
    close();
    await waitFor(() =>
      expect(document.activeElement).toBe(folderRow("src/a")),
    );
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(fileRow("src/b.ts"));
  });

  // The popup cases below stay open well past DIALOG_CLAIM_MS (500 ms) while
  // the hold's poll runs. Kills: a claim bound timed from the dispatch, which
  // drops the claim before the popup closes and leaves focus on nothing.
  const HELD_OPEN_MS = 1500;
  async function holdOpen(advance: (ms: number) => void) {
    advance(HELD_OPEN_MS);
    // Long enough for the slow poll and a frame to run on the moved clock.
    await settle();
    await settle();
    await settle();
  }

  it("a fold under a menu held open past the claim bound lands on its folder", async () => {
    const user = userEvent.setup();
    holdWrites();
    await listWithACollapsed(user);
    await user.click(fileRow("src/a/x.ts") as HTMLElement);
    const close = popupHoldingFocus("menu");
    const advance = heldClock();
    flip();
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    await settle();
    await holdOpen(advance);
    close();
    await waitFor(() =>
      expect(document.activeElement).toBe(folderRow("src/a")),
    );
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(fileRow("src/b.ts"));
  });

  it("a failed flip's restore under a dialog held open past the claim bound lands", async () => {
    const user = userEvent.setup();
    const reject = holdWrites();
    renderPanel();
    const a = await mounted("src/a");
    act(() => a.focus());
    await user.keyboard("{ArrowLeft}");
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    act(() => toggle().click());
    await waitFor(() => expect(fileRow("src/a/x.ts")).not.toBeNull());
    await user.click(fileRow("src/a/x.ts") as HTMLElement);
    const close = popupHoldingFocus("dialog");
    const advance = heldClock();
    vi.mocked(loadSettings).mockImplementation(
      () => new Promise(() => undefined),
    );
    await act(async () => {
      reject(new Error("disk"));
    });
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    await settle();
    await holdOpen(advance);
    close();
    await waitFor(() =>
      expect(document.activeElement).toBe(folderRow("src/a")),
    );
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(fileRow("src/b.ts"));
  });

  it("a fold under a row's real context menu held open lands on its folder after Escape", async () => {
    const user = userEvent.setup();
    holdWrites();
    await listWithACollapsed(user);
    await user.click(fileRow("src/a/y.ts") as HTMLElement);
    fireEvent.contextMenu(fileRow("src/a/y.ts") as HTMLElement);
    const menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(menu.contains(document.activeElement)).toBe(true),
    );
    const advance = heldClock();
    flip();
    await waitFor(() => expect(fileRow("src/a/y.ts")).toBeNull());
    await settle();
    await holdOpen(advance);
    expect(menu.contains(document.activeElement)).toBe(true);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(folderRow("src/a")),
    );
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(fileRow("src/b.ts"));
  });

  // The advance's wait holds the same way: a row that leaves its section while
  // a menu stays open on it lands focus in the list once the menu closes.
  it("a row that leaves under a menu held open past the claim bound lands in the list", async () => {
    const user = userEvent.setup();
    const client = renderPanel();
    await mounted("src");
    await user.click(fileRow("root.ts") as HTMLElement);
    const close = popupHoldingFocus("menu");
    const advance = heldClock();
    vi.mocked(gitStatus).mockImplementation(
      async (): Promise<RepoStatus> => ({
        branch: {} as RepoStatus["branch"],
        entries: ENTRIES.map((e) =>
          e.path === "root.ts"
            ? ({
                path: e.path,
                staged: "modified",
                unstaged: null,
              } as FileEntry)
            : e,
        ),
      }),
    );
    await act(async () => {
      await client.refetchQueries({ type: "active" });
    });
    await waitFor(() => expect(fileRow("root.ts")).toBeNull());
    await settle();
    await holdOpen(advance);
    close();
    await waitFor(() =>
      expect(document.activeElement?.closest("[data-row]")).not.toBeNull(),
    );
    const from = document.activeElement;
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).not.toBe(from);
    expect(document.activeElement?.closest("[data-row]")).not.toBeNull();
  });
});

describe("a layout change no press made", () => {
  // Kills: tree-entry pruning that only the press runs.
  it("entering tree mode prunes the selection a collapsed folder hides", async () => {
    const user = userEvent.setup();
    const client = await listWithACollapsed(user);
    await user.click(fileRow("root.ts") as HTMLElement);
    await ctrlClick(user, fileRow("src/a/x.ts") as HTMLElement);
    setLayout(client, "tree");
    await mounted("src/a");
    await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
    await stagesOnly(["root.ts"]);
  });

  // Kills: no floor for focus whose row the layout change unmounts.
  it("lands focus on the view toggle when it unmounts the focused row", async () => {
    const client = renderPanel();
    const a = await mounted("src/a");
    act(() => a.focus());
    setLayout(client, "list");
    await waitFor(() => expect(folderRow("src/a")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(toggle()));
  });

  it("leaves focus outside the panel alone", async () => {
    const client = renderPanel();
    await mounted("src/a");
    const outside = document.createElement("button");
    document.body.append(outside);
    act(() => outside.focus());
    setLayout(client, "list");
    await waitFor(() => expect(folderRow("src/a")).toBeNull());
    await settle();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  // Kills: a floor that takes focus the list did not hold before the change.
  it("leaves focus nobody held where it was", async () => {
    const client = renderPanel();
    const a = await mounted("src/a");
    act(() => a.focus());
    act(() => a.blur());
    expect(document.activeElement).toBe(document.body);
    setLayout(client, "list");
    await waitFor(() => expect(folderRow("src/a")).toBeNull());
    await settle();
    expect(document.activeElement).toBe(document.body);
  });
});

describe("a trailing-slash row under a kept fold", () => {
  const statusOf = (entries: FileEntry[]) =>
    vi.mocked(gitStatus).mockImplementation(
      async (): Promise<RepoStatus> => ({
        branch: {} as RepoStatus["branch"],
        entries,
      }),
    );
  const untracked = (path: string) =>
    ({ path, staged: null, unstaged: "untracked" }) as FileEntry;

  /** Tree mode with `fold` collapsed (hiding `before[0]`), then list mode by a
   *  re-read, then the status `after` lands; root.ts and `pick` end up selected, `pick` focused,
   *  and a bound flip enters tree mode. */
  async function foldListPickFlip(
    before: FileEntry[],
    fold: string,
    after: FileEntry[],
    pick: string,
  ) {
    const user = userEvent.setup();
    holdWrites();
    statusOf(before);
    const client = renderPanel();
    const folder = await mounted(fold);
    act(() => folder.focus());
    await user.keyboard("{ArrowLeft}");
    await waitFor(() => expect(fileRow(before[0].path)).toBeNull());
    setLayout(client, "list");
    await waitFor(() => expect(folderRow(fold)).toBeNull());
    statusOf(after);
    await act(async () => {
      await client.refetchQueries({ type: "active" });
    });
    await waitFor(() => expect(fileRow(pick)).not.toBeNull());
    await user.click(fileRow("root.ts") as HTMLElement);
    await ctrlClick(user, fileRow(pick) as HTMLElement);
    await waitFor(() => expect(document.activeElement).toBe(fileRow(pick)));
    act(() => {
      expect(dispatchShortcut("toggle-changes-tree")).toBe(true);
    });
    await waitFor(() =>
      expect(toggle().getAttribute("aria-pressed")).toBe("true"),
    );
    await settle();
  }

  // Kills: a fold `sub` read as a folder holding the row `sub/`, which prunes
  // that visible row's selection.
  it("entering tree mode keeps a fold-named trailing-slash row selected", async () => {
    await foldListPickFlip(
      [modified("sub/x.ts"), modified("root.ts")],
      "sub",
      [untracked("sub/"), modified("root.ts")],
      "sub/",
    );
    expect(fileRow("sub/")).not.toBeNull();
    await stagesOnly(["sub/", "root.ts"]);
  });

  // Kills: a flip that reads the focused `sub/` row as swallowed by the fold
  // `sub` and sends focus to the view toggle.
  it("entering tree mode leaves focus on a fold-named trailing-slash row", async () => {
    await foldListPickFlip(
      [modified("sub/x.ts"), modified("root.ts")],
      "sub",
      [untracked("sub/"), modified("root.ts")],
      "sub/",
    );
    expect(document.activeElement).toBe(fileRow("sub/"));
  });

  // Kills: a strict-inside rule that also spares a row a real ancestor folds.
  it("entering tree mode still prunes a trailing-slash row a collapsed ancestor hides", async () => {
    const entries = [
      untracked("a/sub/"),
      modified("a/x.ts"),
      modified("root.ts"),
    ];
    await foldListPickFlip(entries, "a", entries, "a/sub/");
    await waitFor(() => expect(fileRow("a/sub/")).toBeNull());
    await stagesOnly(["root.ts"]);
  });

  /** A focused folder `sub` whose files become the nested repository `sub/`. */
  async function folderBecomesNestedRepo() {
    statusOf([untracked("sub/x.ts"), modified("root.ts")]);
    const client = renderPanel();
    const sub = await mounted("sub");
    act(() => sub.focus());
    statusOf([untracked("sub/"), modified("root.ts")]);
    await act(async () => {
      await client.refetchQueries({ type: "active" });
    });
    await waitFor(() => expect(folderRow("sub")).toBeNull());
  }

  const advanceNote = () =>
    screen
      .getAllByRole("status")
      .map((s) => s.textContent ?? "")
      .find((t) => t.includes(" has no "));

  // Kills: a folder's leftover count that reads `sub/` as inside `sub` and
  // announces changes a filter hides when no filter is on.
  it("an emptied folder replaced by its nested repository row announces no hidden changes", async () => {
    await folderBecomesNestedRepo();
    await waitFor(() =>
      expect(advanceNote()).toMatch(/^sub has no unstaged changes left\./),
    );
    expect(advanceNote()).not.toContain("visible");
  });

  it("an emptied folder replaced by its nested repository row lands on root.ts", async () => {
    await folderBecomesNestedRepo();
    await waitFor(() =>
      expect(document.activeElement).toBe(fileRow("root.ts")),
    );
  });
});

// git lists an untracked nested repository as `sub/` and, once staged, the
// gitlink as `sub` (porcelain v2 `1 A. S... 000000 160000 160000 ...`): one item
// spelled two ways across the sections.
describe("a nested repository moving between sections", () => {
  const statusOf = (entries: FileEntry[]) =>
    vi.mocked(gitStatus).mockImplementation(
      async (): Promise<RepoStatus> => ({
        branch: {} as RepoStatus["branch"],
        entries,
      }),
    );
  const untracked = (path: string) =>
    ({ path, staged: null, unstaged: "untracked" }) as FileEntry;
  /** The record the status parser builds from `1 A. S... ... sub`. */
  const stagedGitlink: FileEntry = {
    path: "sub",
    staged: "added",
    unstaged: null,
    submodule: {
      commitChanged: false,
      trackedModified: false,
      untracked: false,
      worktreeIsGitlink: true,
    },
  };
  const stagedFile = (path: string) =>
    ({ path, staged: "modified", unstaged: null }) as FileEntry;
  const stagedRow = (path: string) =>
    document.querySelector<HTMLElement>(
      `[data-row="staged:${CSS.escape(path)}"]`,
    );

  /** root.ts, `sub/` and z.ts unstaged in `mode`; `sub/` clicked (selected and
   *  focused), then staged with Space. */
  async function stageSelectedNestedRepo(mode: "list" | "tree") {
    const user = userEvent.setup();
    statusOf([modified("root.ts"), untracked("sub/"), modified("z.ts")]);
    const client = renderPanel();
    if (mode === "list") setLayout(client, "list");
    await waitFor(() => expect(fileRow("sub/")).not.toBeNull());
    await user.click(fileRow("sub/") as HTMLElement);
    expect(document.activeElement).toBe(fileRow("sub/"));
    expect(useUiStore.getState().selectedFile?.path).toBe("sub/");
    statusOf([modified("root.ts"), stagedGitlink, modified("z.ts")]);
    await user.keyboard(" ");
    await waitFor(() => expect(gitStage).toHaveBeenCalledTimes(1));
    expect(gitStage).toHaveBeenCalledWith(REPO, [":(literal)sub/"]);
    await waitFor(() => expect(stagedRow("sub")).not.toBeNull());
  }

  for (const mode of ["list", "tree"] as const) {
    it(`AW-${mode === "list" ? 1 : 2} ${mode} mode: staging the selected nested repository selects the next file`, async () => {
      await stageSelectedNestedRepo(mode);
      await waitFor(() =>
        expect(useUiStore.getState().selectedFile).toEqual({
          path: "z.ts",
          staged: false,
          untracked: false,
        }),
      );
    });

    it(`AW-${mode === "list" ? 1 : 2} ${mode} mode: staging the focused nested repository focuses the next file`, async () => {
      await stageSelectedNestedRepo(mode);
      await waitFor(() => expect(document.activeElement).toBe(fileRow("z.ts")));
    });
  }

  it.each([
    ["list", "zz.ts"],
    ["tree", "z.ts"],
  ] as const)("%s mode stages sub/ and advances to %s", async (mode, next) => {
    const user = userEvent.setup();
    const entriesWith = (nested: FileEntry) => [
      modified("root.ts"),
      modified("z.ts"),
      nested,
      modified("zz.ts"),
    ];
    statusOf(entriesWith(untracked("sub/")));
    const client = renderPanel();
    if (mode === "list") setLayout(client, "list");
    await waitFor(() => expect(fileRow("sub/")).not.toBeNull());
    await user.click(fileRow("sub/") as HTMLElement);
    expect(document.activeElement).toBe(fileRow("sub/"));
    expect(useUiStore.getState().selectedFile?.path).toBe("sub/");

    statusOf(entriesWith(stagedGitlink));
    await user.keyboard(" ");
    await waitFor(() => expect(gitStage).toHaveBeenCalledTimes(1));
    expect(gitStage).toHaveBeenCalledWith(REPO, [":(literal)sub/"]);
    await waitFor(() => expect(stagedRow("sub")).not.toBeNull());
    await waitFor(() => {
      expect(useUiStore.getState().selectedFile).toEqual({
        path: next,
        staged: false,
        untracked: false,
      });
      expect(document.activeElement).toBe(fileRow(next));
    });
  });

  it("AW-3 the last unstaged file, a nested repository, takes focus into the staged section", async () => {
    const user = userEvent.setup();
    statusOf([untracked("sub/")]);
    renderPanel();
    await waitFor(() => expect(fileRow("sub/")).not.toBeNull());
    await user.click(fileRow("sub/") as HTMLElement);
    statusOf([stagedGitlink]);
    await user.keyboard(" ");
    await waitFor(() => expect(stagedRow("sub")).not.toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(stagedRow("sub")));
  });

  // The focused row is not the selection, so the follow comes from the
  // focused-row arm.
  it("AW-3b a focused, unselected last nested repository follows itself into the staged section", async () => {
    const user = userEvent.setup();
    statusOf([stagedFile("a.ts"), untracked("sub/")]);
    renderPanel();
    await waitFor(() => expect(fileRow("sub/")).not.toBeNull());
    await user.click(stagedRow("a.ts") as HTMLElement);
    act(() => fileRow("sub/")?.focus());
    expect(useUiStore.getState().selectedFile?.path).toBe("a.ts");
    statusOf([stagedFile("a.ts"), stagedGitlink]);
    await user.keyboard(" ");
    await waitFor(() => expect(stagedRow("sub")).not.toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(stagedRow("sub")));
  });

  // Only `sub` is staged, so nothing in its section can take the selection:
  // focus follows the item back to its untracked `sub/` row.
  it("AW-4 unstaging the only staged gitlink takes focus to its untracked row", async () => {
    const user = userEvent.setup();
    statusOf([stagedGitlink]);
    renderPanel();
    await waitFor(() => expect(stagedRow("sub")).not.toBeNull());
    await user.click(stagedRow("sub") as HTMLElement);
    expect(document.activeElement).toBe(stagedRow("sub"));
    statusOf([untracked("sub/")]);
    await user.keyboard(" ");
    await waitFor(() => expect(gitUnstage).toHaveBeenCalledTimes(1));
    expect(gitUnstage).toHaveBeenCalledWith(REPO, [":(literal)sub"]);
    await waitFor(() => expect(fileRow("sub/")).not.toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(fileRow("sub/")));
  });

  it("AW-5 a focused Stage all that moves a nested repository across lands on the staged row", async () => {
    const user = userEvent.setup();
    statusOf([untracked("sub/")]);
    renderPanel();
    await waitFor(() => expect(fileRow("sub/")).not.toBeNull());
    const stageAll = screen.getByRole("button", { name: "Stage all" });
    act(() => stageAll.focus());
    statusOf([stagedGitlink]);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(gitStage).toHaveBeenCalledTimes(1));
    expect(gitStage).toHaveBeenCalledWith(REPO, [":(literal)sub/"]);
    await waitFor(() => expect(stagedRow("sub")).not.toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(stagedRow("sub")));
  });

  /** The record the status parser builds from `1 D. S... ... sub` (after
   *  `git rm --cached sub`), listed beside the untracked `sub/`. */
  const stagedGitlinkDeletion: FileEntry = {
    path: "sub",
    staged: "deleted",
    unstaged: null,
    submodule: {
      commitChanged: false,
      trackedModified: false,
      untracked: false,
      worktreeIsGitlink: false,
    },
  };

  /** `sub` deleted from the index, `sub/` untracked and z.ts unstaged; `sub/`
   *  clicked, then moved out of the worktree with HEAD unchanged. */
  async function nestedRepoLeavesBesideItsDeletion() {
    const user = userEvent.setup();
    statusOf([stagedGitlinkDeletion, untracked("sub/"), modified("z.ts")]);
    const client = renderPanel();
    await waitFor(() => expect(fileRow("sub/")).not.toBeNull());
    await user.click(fileRow("sub/") as HTMLElement);
    expect(document.activeElement).toBe(fileRow("sub/"));
    expect(useUiStore.getState().selectedFile?.path).toBe("sub/");
    statusOf([stagedGitlinkDeletion, modified("z.ts")]);
    await act(async () => {
      await client.refetchQueries({ type: "active" });
    });
    await waitFor(() => expect(fileRow("sub/")).toBeNull());
  }

  it("AX-2 a nested repository leaving beside its staged deletion clears the selection", async () => {
    await nestedRepoLeavesBesideItsDeletion();
    await waitFor(() => expect(useUiStore.getState().selectedFile).toBeNull());
  });

  it("AX-2 a nested repository leaving beside its staged deletion moves no focus to the next file", async () => {
    await nestedRepoLeavesBesideItsDeletion();
    await settle();
    expect(document.activeElement).not.toBe(fileRow("z.ts"));
  });
});

const toggle = () =>
  screen.getByRole("button", { name: "Directory tree view" });

/** The unstaged section header's collapse toggle. */
const sectionToggle = () =>
  document.querySelector<HTMLElement>('[data-section-toggle="unstaged"]');

/** Holds every settings write unresolved; returns the latest one's reject. */
function holdWrites() {
  let reject: (e: Error) => void = () => undefined;
  vi.mocked(saveSettingsPatch).mockReset();
  vi.mocked(saveSettingsPatch).mockImplementation(
    () =>
      new Promise((_, rej) => {
        reject = rej;
      }),
  );
  return (e: Error) => reject(e);
}

/** The layout the settings file holds, which a settings read lands. */
function onDisk(mode: "list" | "tree") {
  vi.mocked(loadSettings).mockImplementation(async () => ({
    ...structuredClone(TREE_SETTINGS),
    changesViewMode: mode,
  }));
}

/** Changes the cached layout the way a settings re-read does: no press. */
function setLayout(client: QueryClient, mode: "list" | "tree") {
  onDisk(mode);
  act(() => {
    client.setQueryData(settingsKeys.settings, {
      ...structuredClone(TREE_SETTINGS),
      changesViewMode: mode,
    });
  });
}

/** List mode by a re-read, with src/a collapsed in tree mode first. */
async function listWithACollapsed(
  user: ReturnType<typeof userEvent.setup>,
  { palette = false } = {},
) {
  const client = renderPanel({ palette });
  const a = await mounted("src/a");
  act(() => a.focus());
  await user.keyboard("{ArrowLeft}");
  await waitFor(() => expect(fileRow("src/a/x.ts")).toBeNull());
  setLayout(client, "list");
  await waitFor(() => expect(fileRow("src/a/x.ts")).not.toBeNull());
  return client;
}

async function ctrlClick(
  user: ReturnType<typeof userEvent.setup>,
  el: HTMLElement,
) {
  await user.keyboard("{Control>}");
  await user.click(el);
  await user.keyboard("{/Control}");
}

/** Stage selected acts on exactly `paths` (sent as literal pathspecs). */
async function stagesOnly(paths: string[]) {
  act(() => {
    expect(dispatchAction("stage-selected-files")).toBe(true);
  });
  await waitFor(() => expect(gitStage).toHaveBeenCalledTimes(1));
  expect(gitStage).toHaveBeenCalledWith(
    REPO,
    paths.map((p) => `:(literal)${p}`),
  );
}

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
}
