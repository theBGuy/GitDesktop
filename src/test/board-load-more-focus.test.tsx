import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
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
import { ProjectsBoardPanel } from "@/features/projects/ProjectsBoardPanel";
import {
  forgeStatus,
  ghProjectFields,
  ghProjectItems,
  ghProjectsAvailable,
  ghProjectViews,
  ghTokenScopes,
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
  if (unmockedCommands.length > 0)
    console.warn(`unmocked commands: ${unmockedCommands.join(", ")}`);
});

describe("Projects board Load more keeps keyboard focus", () => {
  it("lands on the board when the last page unmounts Load more", async () => {
    const last = lastPagePending();
    const user = userEvent.setup();
    renderPanel();
    const button = await screen.findByRole("button", { name: "Load more" });
    const board = screen.getByRole("region", { name: "Project board" });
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

  it("ignores a repeated Enter on Load more", async () => {
    lastPagePending();
    renderPanel();
    const button = await screen.findByRole("button", { name: "Load more" });
    button.focus();
    expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(
      false,
    );
    expect(
      vi.mocked(ghProjectItems).mock.calls.some((c) => c[2] === "c1"),
    ).toBe(false);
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
