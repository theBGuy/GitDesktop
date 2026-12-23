import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { BOARD_COLUMN_WIDTH_CLASS } from "@/features/projects/BoardColumn";
import { ProjectsBoardPanel } from "@/features/projects/ProjectsBoardPanel";
import { ChangesPanel } from "@/features/repository/ChangesPanel";
import {
  forgeStatus,
  getSecret,
  ghProjectFields,
  ghProjectItems,
  ghProjectStatusUpdates,
  ghProjectsAvailable,
  ghProjectViews,
  ghTokenScopes,
  gitDefaultBranch,
  gitOpState,
  gitRemotes,
  gitRemoteUrl,
  gitStashCount,
  gitStatus,
  gitWorkingLineStats,
  repoOriginPath,
} from "@/lib/git/api";
import { repoKeys } from "@/lib/git/queries";
import type {
  BoardItem,
  BoardItems,
  FileEntry,
  ForgeImplemented,
  ForgeStatus,
  RepoStatus,
} from "@/lib/git/types";
import { formatBinding } from "@/lib/hotkeys/binding";
import { loadSettings, saveSettingsMerged } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsMerged: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  getSecret: vi.fn(),
  ghTokenScopes: vi.fn(),
  ghProjectsAvailable: vi.fn(),
  ghProjectFields: vi.fn(),
  ghProjectViews: vi.fn(),
  ghProjectItems: vi.fn(),
  ghProjectStatusUpdates: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitOpState: vi.fn(),
  gitRemotes: vi.fn(),
  gitRemoteUrl: vi.fn(),
  gitStashCount: vi.fn(),
  gitStatus: vi.fn(),
  gitWorkingLineStats: vi.fn(),
  repoOriginPath: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (p: string) => p,
  repoIdentityStrict: async (p: string) => p,
}));

const REPO = "C:/repo";

const READY: ForgeStatus = {
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "owner/repo",
  host: "github.com",
  login: "me",
  capabilities: {
    pullRequests: true,
    draftPrs: true,
    issues: true,
    labels: true,
    milestones: true,
    reactions: true,
    discussions: true,
    stars: true,
    ci: true,
    webhooks: true,
    approvals: true,
    securityFindings: true,
  },
  implemented: {} as ForgeImplemented,
};

const item = (n: number): BoardItem => ({
  itemId: `I${n}`,
  isArchived: false,
  content: {
    kind: "draft",
    id: `D${n}`,
    title: `Card ${n}`,
    body: "",
    assignees: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
  fieldValues: [],
  addedAt: "2026-01-01T00:00:00Z",
});
const items = (count: number): BoardItems => ({
  items: Array.from({ length: count }, (_, i) => item(i + 1)),
  totalCount: count,
  truncated: false,
  endCursor: null,
});

/** The settings the mocked store holds: a save writes it, a load reads it. */
let stored: typeof DEFAULT_SETTINGS;
let entries: FileEntry[];

const changed = (path: string): FileEntry =>
  ({ path, staged: null, unstaged: "modified" }) as FileEntry;

beforeEach(() => {
  stored = structuredClone(DEFAULT_SETTINGS);
  entries = [];
  vi.mocked(loadSettings).mockImplementation(async () => stored);
  vi.mocked(saveSettingsMerged)
    .mockReset()
    .mockImplementation(async (next) => {
      stored = next;
      return next;
    });
  vi.mocked(forgeStatus).mockResolvedValue(READY);
  vi.mocked(getSecret).mockResolvedValue(null);
  vi.mocked(ghTokenScopes).mockResolvedValue({
    scopes: ["repo", "project"],
    classic: true,
  });
  vi.mocked(ghProjectsAvailable).mockResolvedValue({
    projects: [
      {
        id: "P1",
        title: "Roadmap",
        number: 1,
        closed: false,
        viewerCanUpdate: true,
        viewerCanClose: true,
        viewerCanReopen: true,
      },
    ],
    truncated: false,
    repositoryId: "R1",
    repositoryNameWithOwner: "owner/repo",
    ownerId: "O1",
    ownerLogin: "owner",
  });
  vi.mocked(ghProjectFields).mockResolvedValue({
    fields: [],
    truncated: false,
  });
  vi.mocked(ghProjectViews).mockResolvedValue({ views: [], truncated: false });
  vi.mocked(ghProjectItems).mockReset().mockResolvedValue(items(3));
  vi.mocked(ghProjectStatusUpdates).mockResolvedValue({
    updates: [],
    totalCount: 0,
    truncated: false,
  });
  vi.mocked(gitDefaultBranch).mockResolvedValue(null);
  vi.mocked(gitOpState).mockResolvedValue({
    merging: false,
    rebasing: false,
    cherryPicking: false,
    reverting: false,
    editPaused: false,
    rebaseStop: null,
  });
  vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
  vi.mocked(gitRemoteUrl).mockResolvedValue(
    "https://github.com/owner/repo.git",
  );
  vi.mocked(gitStashCount).mockResolvedValue(0);
  vi.mocked(gitStatus).mockImplementation(
    async (): Promise<RepoStatus> => ({
      branch: {} as RepoStatus["branch"],
      entries,
    }),
  );
  vi.mocked(gitWorkingLineStats).mockResolvedValue({
    staged: [],
    unstaged: [],
  });
  vi.mocked(repoOriginPath).mockResolvedValue({
    host: "github.com",
    authority: "github.com",
    path: "owner/repo",
    provider: "github",
  });
  // A laid-out viewport (what the virtualizers read), so the lists render rows.
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

afterAll(() => expect(unmockedCommands).toEqual([]));

function renderWith(panel: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, stored);
  const view = render(
    <QueryClientProvider client={client}>{panel}</QueryClientProvider>,
  );
  return { ...view, client };
}

const MOD = formatBinding("mod");
const sentence = (noun: string) =>
  `${MOD}-click to select ${noun}s individually, Shift-click for a range.`;
const dismiss = () =>
  screen.queryByRole("button", { name: "Don't show again" });
const reservation = (container: HTMLElement) =>
  container.querySelector(
    '[class~="@container/selection-hint"] > [aria-hidden="true"]',
  );
const strips = (container: HTMLElement) =>
  container.querySelectorAll('[class~="@container/selection-hint"] > div');

describe("the Changes list's selection hint", () => {
  const renderChanges = () =>
    renderWith(<ChangesPanel repoPath={REPO} active />);

  it("shows with two changed files and not with one", async () => {
    entries = [changed("a.ts"), changed("b.ts")];
    renderChanges();
    expect(await screen.findByText(sentence("file"))).toBeTruthy();
    cleanup();

    entries = [changed("a.ts")];
    const { container } = renderChanges();
    await screen.findByRole("button", { name: "Stage a.ts" });
    expect(dismiss()).toBeNull();
    expect(strips(container)).toHaveLength(0);
  });

  it("writes its own setting on a dismiss and lands focus on its sink", async () => {
    entries = [changed("a.ts"), changed("b.ts")];
    renderChanges();
    await screen.findByText(sentence("file"));
    await userEvent.setup().click(dismiss() as HTMLElement);
    await waitFor(() => expect(saveSettingsMerged).toHaveBeenCalledTimes(1));
    expect(vi.mocked(saveSettingsMerged).mock.calls[0][0]).toMatchObject({
      showSelectionHint: false,
      showBoardSelectionHint: true,
    });
    await waitFor(() => expect(dismiss()).toBeNull());
    expect(document.activeElement).toHaveClass("sr-only");
    expect(document.activeElement).toHaveAttribute("tabindex", "-1");
  });

  it.each([
    {
      from: "More's popup",
      focus: async (user: ReturnType<typeof userEvent.setup>) => {
        await user.click(
          screen.getByRole("button", {
            name: "More about selecting several files",
          }),
        );
        const popup = await screen.findByRole("dialog");
        await waitFor(() =>
          expect(popup.contains(document.activeElement)).toBe(true),
        );
      },
    },
    {
      from: "the dismiss button",
      focus: async () => act(() => dismiss()?.focus()),
    },
  ])(
    "lands focus from $from on its sink when a refresh empties the list",
    async ({ focus }) => {
      entries = [changed("a.ts"), changed("b.ts")];
      const { client, container } = renderChanges();
      await screen.findByText(sentence("file"));
      const user = userEvent.setup();
      await focus(user);
      const held = document.activeElement;
      expect(held).not.toBe(document.body);

      entries = [];
      await act(() =>
        client.invalidateQueries({ queryKey: repoKeys.status(REPO) }),
      );
      const title = await screen.findByText("No local changes");
      expect(held?.isConnected).toBe(false);
      expect(dismiss()).toBeNull();
      const sink = container.querySelector(
        '[class~="@container/selection-hint"] > span.sr-only[tabindex="-1"]',
      );
      expect(sink).not.toBeNull();
      expect(document.activeElement).toBe(sink);
      expect(sink?.parentElement?.textContent).toBe("");
      expect(strips(container)).toHaveLength(0);

      await user.tab();
      const empty = title.closest<HTMLElement>("[data-slot=empty]");
      expect(
        within(empty as HTMLElement).getAllByRole("button")[0],
      ).toHaveFocus();
    },
  );
});

describe("the Projects board's selection hint", () => {
  beforeEach(() => {
    useUiStore.setState({ repoTab: "projects" });
  });
  const renderBoard = () =>
    renderWith(<ProjectsBoardPanel repoPath={REPO} active />);

  it("writes its own setting on a dismiss", async () => {
    renderBoard();
    // By role: the loading reservation already holds the sentence, hidden.
    await userEvent
      .setup()
      .click(await screen.findByRole("button", { name: "Don't show again" }));
    await waitFor(() => expect(saveSettingsMerged).toHaveBeenCalledTimes(1));
    expect(vi.mocked(saveSettingsMerged).mock.calls[0][0]).toMatchObject({
      showSelectionHint: true,
      showBoardSelectionHint: false,
    });
    await waitFor(() => expect(dismiss()).toBeNull());
  });

  it("shows nothing over a single card", async () => {
    vi.mocked(ghProjectItems).mockResolvedValue(items(1));
    const { container } = renderBoard();
    await screen.findByText("Card 1");
    expect(dismiss()).toBeNull();
    expect(strips(container)).toHaveLength(0);
  });

  it("hides once a second card is selected", async () => {
    const user = userEvent.setup();
    renderBoard();
    const first = await screen.findByRole("option", { name: /Card 1/ });
    await screen.findByRole("button", { name: "Don't show again" });
    await user.keyboard("{Control>}");
    await user.click(first);
    expect(first).toHaveAttribute("aria-selected", "true");
    expect(dismiss()).not.toBeNull();
    await user.click(screen.getByRole("option", { name: /Card 2/ }));
    await user.keyboard("{/Control}");
    await waitFor(() => expect(dismiss()).toBeNull());
    expect(screen.getAllByRole("option", { selected: true })).toHaveLength(2);
  });

  it("says rows over a table layout", async () => {
    vi.mocked(ghProjectViews).mockResolvedValue({
      views: [
        {
          id: "V1",
          name: "Table",
          layout: "table",
          filter: null,
          groupFieldIds: [],
          verticalGroupFieldIds: [],
          sortBy: [],
          visibleFieldIds: [],
        },
      ],
      truncated: false,
    });
    const user = userEvent.setup();
    renderBoard();
    await screen.findByText("Card 1");
    await user.click(screen.getByRole("button", { name: /^View options/ }));
    const options = await screen.findByRole("dialog");
    await user.click(
      await within(options).findByText("Table", { selector: "label span" }),
    );
    await user.keyboard("{Escape}");
    expect(await screen.findByText(sentence("row"))).toBeTruthy();
  });

  it("holds the strip's place while the board loads, then swaps in one real hint", async () => {
    let answer: (page: BoardItems) => void = () => undefined;
    vi.mocked(ghProjectItems).mockReturnValue(
      new Promise<BoardItems>((resolve) => {
        answer = resolve;
      }),
    );
    const { container } = renderBoard();
    await waitFor(() => expect(ghProjectItems).toHaveBeenCalled());
    const held = reservation(container);
    expect(held).toHaveTextContent(sentence("card"));
    expect(strips(container)).toHaveLength(1);
    expect(dismiss()).toBeNull();
    // Three skeleton columns, as wide as the real one that replaces them.
    const shells = Array.from(
      container.querySelectorAll("[aria-busy] > .border"),
    );
    expect(shells).toHaveLength(3);
    for (const shell of shells)
      expect(shell).toHaveClass(...BOARD_COLUMN_WIDTH_CLASS.split(" "));

    await act(async () => answer(items(3)));
    await waitFor(() => expect(dismiss()).not.toBeNull());
    expect(reservation(container)).toBeNull();
    expect(container.querySelector("section[data-column-index]")).toHaveClass(
      ...BOARD_COLUMN_WIDTH_CLASS.split(" "),
    );
    expect(strips(container)).toHaveLength(1);
    expect(
      within(strips(container)[0] as HTMLElement).getByText(sentence("card")),
    ).toBeTruthy();
  });
});
