// A Changes row's menu and the dialogs it opens belong to the repository visit
// they were opened in.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FileVersion } from "@/features/files/view-offer";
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
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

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
// Each dialog prints the repository and the props it was opened with.
vi.mock("@/features/files/FileViewerDialog", () => ({
  FileViewerDialog: ({
    repoPath,
    path,
    version,
    hasHistory,
  }: {
    repoPath: string;
    path: string;
    version: FileVersion;
    hasHistory?: boolean;
  }) => (
    <div role="dialog" aria-label={`View ${path}`}>
      {JSON.stringify({ repoPath, version, hasHistory })}
    </div>
  ),
}));
vi.mock("@/features/history/BlameDialog", () => ({
  BlameDialog: ({ repoPath, path }: { repoPath: string; path: string }) => (
    <div role="dialog" aria-label={`Blame ${path}`}>
      {repoPath}
    </div>
  ),
}));
vi.mock("@/features/history/FileHistoryDialog", () => ({
  FileHistoryDialog: ({
    repoPath,
    path,
  }: {
    repoPath: string;
    path: string;
  }) => (
    <div role="dialog" aria-label={`History ${path}`}>
      {repoPath}
    </div>
  ),
}));

Element.prototype.scrollIntoView ??= () => undefined;

const REPO = "C:/repos/demo";
const OTHER = "C:/repos/other";
const ENTRIES: FileEntry[] = [
  { path: "a.ts", staged: null, unstaged: "modified" },
  { path: "new.ts", staged: null, unstaged: "untracked" },
];

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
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
});

afterEach(() => vi.restoreAllMocks());
afterAll(() => expect(unmockedCommands).toEqual([]));

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
  const ui = (repoPath: string) => (
    <QueryClientProvider client={client}>
      <ChangesPanel repoPath={repoPath} active />
    </QueryClientProvider>
  );
  const view = render(ui(REPO));
  return { show: (repoPath: string) => view.rerender(ui(repoPath)) };
}

/** Opens the menu of the row at `path`. */
async function openMenu(path: string) {
  const row = await waitFor(() => {
    const el = document.querySelector(`[data-row="unstaged:${path}"]`);
    if (!el) throw new Error(`no row ${path}`);
    return el;
  });
  fireEvent.contextMenu(row);
  await screen.findByRole("menu");
}
/** Picks `name` from it. */
async function pick(path: string, name: string) {
  await openMenu(path);
  fireEvent.click(await screen.findByRole("menuitem", { name }));
}

const DIALOGS = [
  ["Blame…", "Blame a.ts"],
  ["View file history…", "History a.ts"],
  ["View file", "View a.ts"],
];

it("the open menu of a row closes when another repository is visited, for good", async () => {
  const { show } = mount();
  const visit = (repoPath: string) => {
    act(() =>
      useUiStore.setState((s) => ({ repoPath, repoVisit: s.repoVisit + 1 })),
    );
    show(repoPath);
  };
  const drawn = () =>
    waitFor(() =>
      expect(document.querySelector('[data-row="unstaged:a.ts"]')).toBeTruthy(),
    );
  // Both have been read before: a switch then draws the other's list at once,
  // with no empty one in between to take the menu away.
  visit(OTHER);
  await drawn();
  visit(REPO);
  await openMenu("a.ts");
  visit(OTHER);
  expect(screen.queryByRole("menu")).toBeNull();
  await drawn();
  expect(document.body).toHaveFocus();
  visit(REPO);
  await act(() => new Promise((r) => setTimeout(r, 20)));
  expect(screen.queryByRole("menu")).toBeNull();
  // The next one is the row's own again.
  await pick("a.ts", "View file");
  expect(
    await screen.findByRole("dialog", { name: "View a.ts" }),
  ).toHaveTextContent(REPO);
});

it.each(DIALOGS)(
  "%s opened from a row closes when another repository is visited, for good",
  async (name, dialog) => {
    const { show } = mount();
    await pick("a.ts", name);
    expect(
      await screen.findByRole("dialog", { name: dialog }),
    ).toHaveTextContent(REPO);
    act(() =>
      useUiStore.setState((s) => ({
        repoPath: OTHER,
        repoVisit: s.repoVisit + 1,
      })),
    );
    show(OTHER);
    expect(screen.queryByRole("dialog", { name: dialog })).toBeNull();
    act(() =>
      useUiStore.setState((s) => ({
        repoPath: REPO,
        repoVisit: s.repoVisit + 1,
      })),
    );
    show(REPO);
    expect(screen.queryByRole("dialog", { name: dialog })).toBeNull();
  },
);

it.each(DIALOGS)(
  "%s opened from a row closes when the same repository is visited again",
  async (name, dialog) => {
    mount();
    await pick("a.ts", name);
    await screen.findByRole("dialog", { name: dialog });
    act(() => useUiStore.setState((s) => ({ repoVisit: s.repoVisit + 2 })));
    expect(screen.queryByRole("dialog", { name: dialog })).toBeNull();
  },
);

it.each([
  ["a.ts", true],
  ["new.ts", false],
])(
  "View file opens %s from the working tree, over the last commit",
  async (path, hasHistory) => {
    mount();
    await pick(path, "View file");
    const dialog = await screen.findByRole("dialog", { name: `View ${path}` });
    expect(JSON.parse(dialog.textContent ?? "")).toEqual({
      repoPath: REPO,
      version: {
        rev: null,
        olderRev: "HEAD",
        source: "local",
        deletedIn: "workingTree",
      },
      hasHistory,
    });
  },
);
