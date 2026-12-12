import { CaretDownIcon, CaretRightIcon } from "@phosphor-icons/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
  forgeStatus,
  getSecret,
  gitDefaultBranch,
  gitOpState,
  gitStashCount,
  gitStatus,
  gitWorkingLineStats,
} from "@/lib/git/api";
import type { FileEntry, RepoStatus } from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// Characterizes the Changes list's tree mode at the sites that share their
// spelling with the file rails (src/lib/path-tree.ts and
// src/components/path-tree-folder-row.tsx): the folder row's box, name and
// content, the file row's indent, and Left/Right from a focused row.

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  getSecret: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitOpState: vi.fn(),
  gitStashCount: vi.fn(),
  gitStatus: vi.fn(),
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
  vi.mocked(gitStashCount).mockResolvedValue(0);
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

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, structuredClone(TREE_SETTINGS));
  render(
    <QueryClientProvider client={client}>
      <ChangesPanel repoPath={REPO} active />
    </QueryClientProvider>,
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
  it("AC-3: the shared folder-row class is the Changes class byte for byte", () => {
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
});
