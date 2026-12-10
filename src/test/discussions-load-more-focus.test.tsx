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
import { LANDING_RING_CLASS } from "@/features/conversations/ConversationListPanel";
import { DiscussionsPanel } from "@/features/discussions/DiscussionsPanel";
import {
  forgeStatus,
  ghDiscussionCategories,
  ghDiscussionList,
  ghTokenScopes,
} from "@/lib/git/api";
import type {
  DiscussionInfo,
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
  ghDiscussionCategories: vi.fn(),
  ghDiscussionList: vi.fn(),
  ghTokenScopes: vi.fn(),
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

function rows(count: number): DiscussionInfo[] {
  return Array.from({ length: count }, (_, i) => ({
    number: i + 1,
    title: `Discussion ${i + 1}`,
    url: `https://github.com/owner/repo/discussions/${i + 1}`,
    createdAt: "2026-01-01T00:00:00Z",
    isAnswered: false,
    closed: false,
    stateReason: null,
    categoryName: "General",
    categoryEmoji: "",
    author: "me",
    commentCount: 0,
    upvoteCount: 0,
    labels: [],
  }));
}

/** The first page answers full; the grown read waits for the test. */
function growable() {
  let answer!: (page: DiscussionInfo[]) => void;
  const grown = new Promise<DiscussionInfo[]>((resolve) => {
    answer = resolve;
  });
  vi.mocked(ghDiscussionList).mockImplementation(async (_r, _c, limit) =>
    limit === 200 ? grown : rows(100),
  );
  return { answer };
}

beforeEach(() => {
  useUiStore.setState({
    listFilters: useUiStore.getInitialState().listFilters,
  });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue(READY);
  vi.mocked(ghDiscussionCategories).mockResolvedValue({
    repoId: "R_1",
    hasDiscussionsEnabled: true,
    categories: [],
  });
  vi.mocked(ghTokenScopes).mockResolvedValue({
    scopes: ["repo"],
    classic: true,
  });
  useUiStore.setState({
    repoPath: REPO,
    repoTab: "discussions",
    selectedDiscussion: null,
  });
});

afterEach(() => {
  cleanup();
  vi.mocked(ghDiscussionList).mockReset();
});

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <DiscussionsPanel repoPath={REPO} />
    </QueryClientProvider>,
  );
}

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

describe("Discussions Load more keeps keyboard focus", () => {
  it("holds busy on the press and lands on the list when the list ends", async () => {
    const grown = growable();
    const user = userEvent.setup();
    renderPanel();
    const button = await screen.findByRole("button", { name: /Load 100 more/ });
    const host = button.closest('[tabindex="-1"]');
    expect(host).not.toBeNull();
    expect(host).toHaveAttribute("data-landing-host");
    expect(host?.closest('[data-slot="scroll-area"]')).toHaveClass(
      ...LANDING_RING_CLASS.split(" "),
    );
    button.focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(button).toHaveAttribute("aria-disabled", "true"),
    );
    expect(button).not.toHaveAttribute("disabled");
    expect(document.activeElement).toBe(button);
    expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(
      false,
    );
    await act(async () => grown.answer(rows(150)));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Load|Loading/ })).toBeNull(),
    );
    expect(document.activeElement).toBe(host);
  });

  it("leaves focus on a list row when the row leaves", async () => {
    const grown = growable();
    const user = userEvent.setup();
    renderPanel();
    const button = await screen.findByRole("button", { name: /Load 100 more/ });
    button.focus();
    await user.keyboard("{Enter}");
    const row = screen.getByText("Discussion 2").closest("button");
    expect(row).not.toBeNull();
    row?.focus();
    await act(async () => grown.answer(rows(150)));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Load|Loading/ })).toBeNull(),
    );
    expect(document.activeElement).toBe(row);
  });
});

describe("Discussions list Retry keeps keyboard focus", () => {
  it("lands on the list when Retry swaps the error card for skeletons", async () => {
    let reads = 0;
    vi.mocked(ghDiscussionList).mockImplementation(async () => {
      reads += 1;
      if (reads === 1) throw { kind: "io", message: "network down" };
      return new Promise<DiscussionInfo[]>(() => undefined);
    });
    const user = userEvent.setup();
    renderPanel();
    const retry = await screen.findByRole("button", { name: "Retry" });
    const host = retry.closest('[tabindex="-1"]');
    expect(host).not.toBeNull();
    retry.focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull(),
    );
    expect(document.activeElement).toBe(host);
  });
});
