import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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
import { LANDING_RING_CLASS } from "@/features/conversations/ConversationListPanel";
import { ProjectsBoardPanel } from "@/features/projects/ProjectsBoardPanel";
import {
  forgeStatus,
  ghProjectFields,
  ghProjectItems,
  ghProjectStatusUpdates,
  ghProjectsAvailable,
  ghProjectViews,
  ghTokenScopes,
  gitRemotes,
  gitRemoteUrl,
  repoOriginPath,
} from "@/lib/git/api";
import type {
  BoardItem,
  BoardItems,
  ForgeImplemented,
  ForgeStatus,
} from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";

import { watchHeldEnter } from "./held-enter";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  ghTokenScopes: vi.fn(),
  ghProjectsAvailable: vi.fn(),
  ghProjectFields: vi.fn(),
  ghProjectViews: vi.fn(),
  ghProjectItems: vi.fn(),
  ghProjectStatusUpdates: vi.fn(),
  gitRemotes: vi.fn(),
  gitRemoteUrl: vi.fn(),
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

function item(n: number): BoardItem {
  return {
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
  };
}

function page(from: number, count: number, more: boolean): BoardItems {
  return {
    items: Array.from({ length: count }, (_, i) => item(from + i)),
    totalCount: 6,
    truncated: more,
    endCursor: more ? "c1" : null,
  };
}

beforeEach(() => {
  useUiStore.setState({
    listFilters: useUiStore.getInitialState().listFilters,
  });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue(READY);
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
  vi.mocked(ghProjectStatusUpdates).mockResolvedValue({
    updates: [],
    totalCount: 0,
    truncated: false,
  });
  vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
  vi.mocked(gitRemoteUrl).mockResolvedValue(
    "https://github.com/owner/repo.git",
  );
  vi.mocked(repoOriginPath).mockReset().mockResolvedValue({
    host: "github.com",
    authority: "github.com",
    path: "owner/repo",
    provider: "github",
  });
  useUiStore.setState({ repoPath: REPO, repoTab: "projects" });
});

afterEach(() => {
  cleanup();
  vi.mocked(ghProjectItems).mockReset();
});

/** The first page answers with more to come; the next waits for the test. */
function lastPagePending() {
  let answer!: (p: BoardItems) => void;
  const next = new Promise<BoardItems>((resolve) => {
    answer = resolve;
  });
  vi.mocked(ghProjectItems).mockImplementation(async (_r, _p, after) =>
    after === "c1" ? next : page(1, 3, true),
  );
  return { answer };
}

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ProjectsBoardPanel repoPath={REPO} active />
    </QueryClientProvider>,
  );
}

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

describe("Projects board Load more keeps keyboard focus", () => {
  it("lands on the board when the last page unmounts Load more", async () => {
    const last = lastPagePending();
    const user = userEvent.setup();
    renderPanel();
    const button = await screen.findByRole("button", { name: "Load more" });
    const board = screen.getByRole("region", { name: "Project board" });
    // The board root is its own frame, positioned for the ring's overlay.
    expect(board).toHaveClass("relative", ...LANDING_RING_CLASS.split(" "));
    button.focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(
        vi.mocked(ghProjectItems).mock.calls.some((c) => c[2] === "c1"),
      ).toBe(true),
    );
    expect(document.activeElement).toBe(button);
    await act(async () => last.answer(page(4, 3, false)));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Load more" })).toBeNull(),
    );
    expect(document.activeElement).toBe(board);
  });

  it("an Enter held while the next page lands asks for that page only", async () => {
    let land!: () => void;
    const second = new Promise<BoardItems>((resolve) => {
      land = () =>
        resolve({ ...page(4, 3, true), endCursor: "c2", totalCount: 9 });
    });
    vi.mocked(ghProjectItems).mockImplementation(async (_r, _p, after) => {
      if (after === "c1") return second;
      if (after === "c2") return page(7, 3, false);
      return { ...page(1, 3, true), totalCount: 9 };
    });
    const cursors = () =>
      vi
        .mocked(ghProjectItems)
        .mock.calls.map((c) => c[2])
        .filter((after) => after != null);
    const user = userEvent.setup({ delay: 50 });
    renderPanel();
    const button = await screen.findByRole("button", { name: "Load more" });
    button.focus();
    const hold = watchHeldEnter(button, () => land());
    try {
      await user.keyboard("{Enter>6}");
    } finally {
      hold.stop();
    }
    // The busy hold rendered under the key, then a repeat reached the re-enabled
    // button.
    expect(hold.states[0]).toBe("true");
    expect(hold.liveAfterBusy()).toBe(true);
    expect(cursors()).toEqual(["c1"]);
    expect(document.activeElement).toBe(button);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(cursors()).toEqual(["c1", "c2"]));
  });
});

describe("Projects board origin authority", () => {
  it("reads the checkout's origin with no recents, for the cards' web links", async () => {
    expect(DEFAULT_SETTINGS.recentRepos).toEqual([]);
    vi.mocked(ghProjectItems).mockImplementation(async () => page(1, 3, false));
    renderPanel();
    await waitFor(() =>
      expect(repoOriginPath).toHaveBeenCalledWith(REPO, "origin"),
    );
  });
});

describe("Projects board forge Retry keeps keyboard focus", () => {
  it("lands on the board when Retry swaps the error card", async () => {
    vi.mocked(forgeStatus).mockRejectedValueOnce({
      kind: "io",
      message: "network down",
    });
    vi.mocked(ghProjectItems).mockImplementation(async () => page(1, 3, false));
    const user = userEvent.setup();
    renderPanel();
    const retry = await screen.findByRole("button", { name: "Retry" });
    const board = screen.getByRole("region", { name: "Project board" });
    retry.focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull(),
    );
    expect(document.activeElement).toBe(board);
  });
});
