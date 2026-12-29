import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { toast } from "sonner";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { ActionsPanel } from "@/features/actions/ActionsPanel";
import { AgentSidebar } from "@/features/agent/list/AgentSidebar";
import { CodeTodosPanel } from "@/features/code-todos/CodeTodosPanel";
import { useLocalRemoteFilter } from "@/features/conversations/useLocalRemoteFilter";
import { useRemoteListFilter } from "@/features/conversations/useRemoteListFilter";
import { DiscussionsPanel } from "@/features/discussions/DiscussionsPanel";
import { HistoryPanel } from "@/features/history/HistoryPanel";
import { IssuesPanel } from "@/features/issues/IssuesPanel";
import { ProjectsBoardPanel } from "@/features/projects/ProjectsBoardPanel";
import { PullRequestsPanel } from "@/features/pulls/PullRequestsPanel";
import { ChangesPanel } from "@/features/repository/ChangesPanel";
import { DependenciesCard } from "@/features/repository/insights/DependenciesCard";
import { InsightsBoard } from "@/features/repository/insights/InsightsBoard";
import { TabPanel } from "@/features/repository/TabPanel";
import { FindingsPanel } from "@/features/security-findings/FindingsPanel";
import { TagsPanel } from "@/features/tags/TagsPanel";
import {
  forgeGlMrMergeState,
  forgeIssueListPage,
  forgePrListPage,
  forgePrView,
  forgeReleaseList,
  forgeStatus,
  ghDiscussionCategories,
  ghDiscussionList,
  ghProjectFields,
  ghProjectItems,
  ghProjectStatusUpdates,
  ghProjectsAvailable,
  ghProjectViews,
  ghTokenScopes,
  gitFindCommitsByPrefix,
  gitListTags,
  gitLog,
  gitOpState,
  gitRemotes,
  gitRemoteUrl,
  gitStatus,
  gitTag,
  gitTodoScan,
  repoOriginPath,
} from "@/lib/git/api";
import { normPath } from "@/lib/git/path";
import { repoKeys } from "@/lib/git/queries";
import type {
  DiscussionInfo,
  ForgeImplemented,
  ForgeStatus,
  GitLabMrMergeState,
  IssueInfo,
  PrDetails,
  PrListPage,
  RepoDependencies,
} from "@/lib/git/types";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { listLocalPrs } from "@/lib/pulls/local";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { __resetListScrollForTests } from "@/lib/stores/list-scroll";
import { type PrCreate, usePrCreateStore } from "@/lib/stores/pr-create";
import { __resetRepoPlacesForTests } from "@/lib/stores/repo-place";
import {
  DEFAULT_LIST_FILTERS,
  type ListFilters,
  useUiStore,
} from "@/lib/stores/ui";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  forgePrListPage: vi.fn(),
  forgeIssueListPage: vi.fn(),
  forgeGlMrMergeState: vi.fn(),
  forgePrView: vi.fn(),
  gitRemotes: vi.fn(),
  ghDiscussionCategories: vi.fn(),
  ghDiscussionList: vi.fn(),
  ghTokenScopes: vi.fn(),
  gitLog: vi.fn(),
  gitStatus: vi.fn(),
  gitOpState: vi.fn(),
  gitFindCommitsByPrefix: vi.fn(),
  ghProjectsAvailable: vi.fn(),
  ghProjectFields: vi.fn(),
  ghProjectViews: vi.fn(),
  ghProjectItems: vi.fn(),
  ghProjectStatusUpdates: vi.fn(),
  gitRemoteUrl: vi.fn(),
  repoOriginPath: vi.fn(),
  gitTodoScan: vi.fn(),
  gitListTags: vi.fn(),
  gitTag: vi.fn(),
  forgeReleaseList: vi.fn(),
}));
vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
// A read that failed would put a second Retry in the issues list.
vi.mock("@/lib/issues/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/issues/local")>()),
  listLocalIssues: async () => [],
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listLocalPrs: vi.fn(),
}));
// Folders a case lists here have a tab, so the store's own landings save and
// restore their places; every other folder answers as the real store does.
const tabbed = vi.hoisted(() => new Set<string>());
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/repo-tabs/store")>();
  return {
    ...real,
    tabForPath: (path: string | null) =>
      path !== null && tabbed.has(path)
        ? ({ identity: path, path, name: path } as RepoTabEntry)
        : real.tabForPath(path),
  };
});

const A = "C:/repo-a";
const B = "C:/repo-b";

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
  implemented: {
    pullRequests: true,
    issues: true,
    listFilterAuthor: true,
  } as ForgeImplemented,
};

function issues(count: number): IssueInfo[] {
  return Array.from({ length: count }, (_, i) => ({
    number: i + 1,
    url: `https://github.com/owner/repo/issues/${i + 1}`,
    title: `Issue ${i + 1}`,
    state: "OPEN",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    author: null,
    labels: [],
  }));
}

function discussions(count: number): DiscussionInfo[] {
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

const st = () => useUiStore.getState();

// The keys the per-tab cases below exercise; the last case fails on any key of
// DEFAULT_LIST_FILTERS missing here, so a new key needs a case of its own. Each
// case registers its keys on the line above its `it`, when the case is defined,
// so the roster holds them under a name filter too. The trade: it proves a case
// exists for each key, not that the case ran (a skipped case still counts).
const covered = new Set<string>();
const covers = (...keys: (keyof ListFilters)[]) => {
  for (const k of keys) covered.add(k);
};

// What a landing does to the list state, in its one set: the departing tab's
// filters are kept as its place and the arriving tab's come back with `repoPath`
// (the store-level route is pinned in repo-place-store.test.ts). `extra` rides the
// same set, as `openPr`'s arm does.
let saved = new Map<string, ListFilters>();
function landOn(repo: string, extra: Partial<ReturnType<typeof st>> = {}) {
  act(() => {
    const s = st();
    if (s.repoPath) saved.set(s.repoPath, s.listFilters);
    useUiStore.setState({
      repoPath: repo,
      repoVisit: s.repoVisit + 1,
      listFilters: saved.get(repo) ?? useUiStore.getInitialState().listFilters,
      selectedPr: null,
      pendingPrAlign: false,
      ...extra,
    });
  });
}

/** Away to B and back to A in one batch, so a panel fed the live path never
 *  renders B. */
function awayAndBackLive() {
  act(() => {
    const s = st();
    useUiStore.setState({ repoPath: B, repoVisit: s.repoVisit + 1 });
    useUiStore.setState({ repoPath: A, repoVisit: s.repoVisit + 2 });
  });
}

/** Renders `panel` under the store's live path, as RepositoryView passes it. */
function renderLive(panel: (repo: string) => ReactNode) {
  // A list read that sets its own `retry` still retries, at once.
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  function Live() {
    const repo = useUiStore((s) => s.repoPath) ?? "";
    return <>{panel(repo)}</>;
  }
  render(
    <QueryClientProvider client={client}>
      <Live />
    </QueryClientProvider>,
  );
  return client;
}

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

async function ticks(n = 10) {
  for (let i = 0; i < n; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
}

const pressed = (group: string, name: string) =>
  within(screen.getByRole("group", { name: group }))
    .getByRole("button", { name })
    .getAttribute("aria-pressed");

/** How many times `run` changed the stored value of `key`, so a press that wrote
 *  nothing reads as missing even when the end value is the starting one. */
function writesOf(key: keyof ListFilters, run: () => void): number {
  let writes = 0;
  const unsubscribe = useUiStore.subscribe((s, prev) => {
    if (s.listFilters[key] !== prev.listFilters[key]) writes += 1;
  });
  try {
    run();
  } finally {
    unsubscribe();
  }
  return writes;
}

beforeEach(() => {
  saved = new Map();
  vi.clearAllMocks();
  __resetListScrollForTests();
  useUiStore.setState({
    repoPath: A,
    repoVisit: useUiStore.getInitialState().repoVisit,
    listFilters: useUiStore.getInitialState().listFilters,
    listScroll: useUiStore.getInitialState().listScroll,
    selectedPr: null,
    selectedIssue: null,
    selectedDiscussion: null,
    pendingPrAlign: false,
  });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue(READY);
  vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
  vi.mocked(forgePrListPage).mockResolvedValue({ rows: [], capped: false });
  vi.mocked(forgeIssueListPage).mockImplementation(async () => ({
    rows: issues(100),
    capped: false,
  }));
  vi.mocked(listLocalPrs).mockResolvedValue([]);
  vi.mocked(forgePrView).mockImplementation(
    async (_repo, n) => ({ number: n, state: "MERGED" }) as PrDetails,
  );
  vi.mocked(ghDiscussionCategories).mockResolvedValue({
    repoId: "R_1",
    hasDiscussionsEnabled: true,
    categories: [],
  });
  vi.mocked(ghDiscussionList).mockImplementation(async () => discussions(100));
  vi.mocked(ghTokenScopes).mockResolvedValue({
    scopes: ["repo"],
    classic: true,
  });
  vi.mocked(gitLog).mockResolvedValue([]);
  vi.mocked(gitFindCommitsByPrefix).mockResolvedValue([]);
  vi.mocked(gitStatus).mockResolvedValue({
    branch: null,
    entries: [],
  } as never);
  vi.mocked(gitOpState).mockResolvedValue({
    merging: false,
    rebasing: false,
    cherryPicking: false,
    reverting: false,
    editPaused: false,
    rebaseStop: null,
  });
});

afterEach(() => {
  cleanup();
  useUiStore.setState({ selectedPr: null, pendingPrAlign: false });
});

describe("the pull request list keeps its state per tab", () => {
  beforeEach(() => useUiStore.setState({ repoTab: "pulls" }));

  covers("prState", "prSearch");
  it("tab B shows Open while tab A stays on Merged", async () => {
    const user = userEvent.setup();
    renderLive((repo) => <PullRequestsPanel repoPath={repo} />);
    const search = () =>
      screen.getByPlaceholderText<HTMLInputElement>(
        "Search by title, #, author, or label",
      );
    await user.click(
      within(
        screen.getByRole("group", { name: "Pull request state" }),
      ).getByRole("button", { name: "Merged" }),
    );
    await user.type(search(), "alpha");
    expect(st().listFilters).toMatchObject({
      prState: "merged",
      prSearch: "alpha",
    });

    landOn(B);
    expect(pressed("Pull request state", "Open")).toBe("true");
    expect(search().value).toBe("");
    await user.type(search(), "beta");

    landOn(A);
    expect(pressed("Pull request state", "Merged")).toBe("true");
    expect(search().value).toBe("alpha");
    expect(saved.get(B)).toMatchObject({ prState: "open", prSearch: "beta" });
  });

  it("an off-list open aligns the arriving tab only", async () => {
    renderLive((repo) => <PullRequestsPanel repoPath={repo} />);
    await ticks();
    landOn(B, {
      selectedPr: { kind: "remote", id: "7" },
      pendingPrAlign: true,
    });
    await waitFor(() => expect(st().pendingPrAlign).toBe(false));
    expect(st().listFilters.prState).toBe("merged");
    expect(pressed("Pull request state", "Merged")).toBe("true");

    landOn(A);
    expect(st().listFilters.prState).toBe("open");
    expect(pressed("Pull request state", "Open")).toBe("true");
  });

  it("a restored PR outside the tab's filter moves nothing", async () => {
    // #7 is open, so an align that wrongly fired would move B off Merged.
    vi.mocked(forgePrView).mockImplementation(
      async (_repo, n) => ({ number: n, state: "OPEN" }) as PrDetails,
    );
    renderLive((repo) => <PullRequestsPanel repoPath={repo} />);
    await ticks();
    landOn(B);
    // B is left on Merged; the return lands with #7 selected and arms no align.
    act(() =>
      useUiStore.setState({
        listFilters: { ...st().listFilters, prState: "merged" },
      }),
    );
    landOn(A);
    landOn(B, { selectedPr: { kind: "remote", id: "7" } });
    await ticks();
    expect(st().pendingPrAlign).toBe(false);
    expect(st().listFilters.prState).toBe("merged");
    expect(forgePrView).not.toHaveBeenCalled();
  });

  it("a details answer that lands after the tab was left, its selection and arm cleared, moves nothing in either tab", async () => {
    let answer!: (d: PrDetails) => void;
    vi.mocked(forgePrView).mockImplementation(
      () =>
        new Promise<PrDetails>((resolve) => {
          answer = resolve;
        }),
    );
    const client = renderLive((repo) => <PullRequestsPanel repoPath={repo} />);
    useUiStore.setState({
      selectedPr: { kind: "remote", id: "7" },
      pendingPrAlign: true,
    });
    await waitFor(() => expect(forgePrView).toHaveBeenCalledTimes(1));
    landOn(B);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await act(async () => {
      answer({ number: 7, state: "MERGED" } as PrDetails);
    });
    await ticks();
    expect(st().listFilters.prState).toBe("open");
    expect(saved.get(A)?.prState).toBe("open");
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("an align the store refuses at the settle moves, scrolls and refreshes nothing", async () => {
    const scrolled: (string | null)[] = [];
    const proto = Element.prototype;
    const original = Object.getOwnPropertyDescriptor(proto, "scrollIntoView");
    Object.defineProperty(proto, "scrollIntoView", {
      configurable: true,
      writable: true,
      value(this: Element) {
        scrolled.push(this.getAttribute("data-row"));
      },
    });
    const settle = st().settlePrAlign;
    const refused = vi.fn(() => ({ acted: false, moved: false }));
    try {
      let answer!: (d: PrDetails) => void;
      vi.mocked(forgePrView).mockImplementation(
        () =>
          new Promise<PrDetails>((resolve) => {
            answer = resolve;
          }),
      );
      // #7 is drawn on the Open tab too, so a scroll owed by the refused align
      // would land on the tab that stays.
      vi.mocked(forgePrListPage).mockImplementation(async (_r, state) => ({
        rows: [prRow(7, state === "open" ? "OPEN" : "MERGED")],
        capped: false,
      }));
      const client = renderLive((repo) => (
        <PullRequestsPanel repoPath={repo} />
      ));
      act(() =>
        useUiStore.setState({
          selectedPr: { kind: "remote", id: "7" },
          pendingPrAlign: true,
        }),
      );
      await waitFor(() => expect(forgePrView).toHaveBeenCalledTimes(1));
      // The store stays armed on #7 in this repository; only its settle refuses.
      act(() => useUiStore.setState({ settlePrAlign: refused }));
      const invalidate = vi.spyOn(client, "invalidateQueries");
      await act(async () => {
        answer({ number: 7, state: "MERGED" } as PrDetails);
      });
      await ticks();
      expect(refused).toHaveBeenCalledWith(
        { repoPath: A, pr: { kind: "remote", id: "7" } },
        { tab: "merged", revealArchived: false },
      );
      expect(st().repoPath).toBe(A);
      expect(st().listFilters.prState).toBe("open");
      expect(pressed("Pull request state", "Open")).toBe("true");
      expect(scrolled).not.toContain("remote:7");
      expect(invalidate).not.toHaveBeenCalled();
    } finally {
      useUiStore.setState({ settlePrAlign: settle });
      if (original) Object.defineProperty(proto, "scrollIntoView", original);
      else Reflect.deleteProperty(proto, "scrollIntoView");
    }
  });

  // The details answer Closed and the unlocked merge-state read answers Merged,
  // so the settle's tab is not the details' own: only the refusal holds the
  // refresh back.
  it("a GitLab align the store refuses after its merge-state read re-files it refreshes nothing", async () => {
    const UNLOCKED_MERGED: GitLabMrMergeState = {
      autoMergeEnabled: false,
      detailedMergeStatus: "",
      pipelineStatus: "",
      pipelineUrl: "",
      locked: false,
      state: "MERGED",
    };
    vi.mocked(forgeStatus).mockResolvedValue({
      ...READY,
      provider: "gitlab",
      host: "gitlab.com",
    });
    vi.mocked(forgeGlMrMergeState).mockResolvedValue(UNLOCKED_MERGED);
    const settle = st().settlePrAlign;
    const refused = vi.fn(() => ({ acted: false, moved: false }));
    try {
      let answer!: (d: PrDetails) => void;
      vi.mocked(forgePrView).mockImplementation(
        () =>
          new Promise<PrDetails>((resolve) => {
            answer = resolve;
          }),
      );
      const client = renderLive((repo) => (
        <PullRequestsPanel repoPath={repo} />
      ));
      act(() =>
        useUiStore.setState({
          selectedPr: { kind: "remote", id: "7" },
          pendingPrAlign: true,
        }),
      );
      await waitFor(() => expect(forgePrView).toHaveBeenCalledTimes(1));
      act(() => useUiStore.setState({ settlePrAlign: refused }));
      const invalidate = vi.spyOn(client, "invalidateQueries");
      await act(async () => {
        answer({ number: 7, state: "CLOSED" } as PrDetails);
      });
      await waitFor(() => expect(refused).toHaveBeenCalled());
      await ticks();
      expect(forgeGlMrMergeState).toHaveBeenCalled();
      // The merge-state read outranks the details' Closed.
      expect(refused).toHaveBeenCalledWith(
        { repoPath: A, pr: { kind: "remote", id: "7" } },
        { tab: "merged", revealArchived: false },
      );
      expect(st().listFilters.prState).toBe("open");
      expect(invalidate).not.toHaveBeenCalled();
    } finally {
      useUiStore.setState({ settlePrAlign: settle });
    }
  });

  it("a return reads the list under the tab's saved author pick only", async () => {
    // The unfiltered list and alice's answer different rows, so a cached list
    // read under the wrong picks shows the wrong row.
    vi.mocked(forgePrListPage).mockImplementation(async (...args) => ({
      rows: [prRow(args[4]?.authors?.[0] === "alice" ? 2 : 1, "OPEN")],
      capped: false,
    }));
    renderLive((repo) => <PullRequestsPanel repoPath={repo} />);
    await screen.findByText("PR 1");
    act(() => st().toggleListFilterValue(A, "prAuthors", "alice", true));
    await waitFor(() =>
      expect(
        vi
          .mocked(forgePrListPage)
          .mock.calls.some((c) => c[4]?.authors?.[0] === "alice"),
      ).toBe(true),
    );
    landOn(B);
    await ticks();
    const before = vi.mocked(forgePrListPage).mock.calls.length;
    landOn(A);
    await ticks();
    expect(screen.getByText("PR 2")).toBeInTheDocument();
    expect(screen.queryByText("PR 1")).toBeNull();
    const after = vi.mocked(forgePrListPage).mock.calls.slice(before);
    expect(after.every((c) => c[0] === A)).toBe(true);
    expect(after.every((c) => c[4]?.authors?.join() === "alice")).toBe(true);
    expect(after.length).toBeLessThanOrEqual(1);
  });
});

describe("the issue list keeps its state per tab", () => {
  beforeEach(() => useUiStore.setState({ repoTab: "issues" }));

  covers("issueState", "issueSearch", "issueLimit");
  it("restores its state tab, search and depth on return", async () => {
    const user = userEvent.setup();
    renderLive((repo) => <IssuesPanel repoPath={repo} />);
    const more = await screen.findByRole("button", { name: /Load 100 more/ });
    await user.click(more);
    expect(st().listFilters.issueLimit).toBe(200);
    await user.type(
      screen.getByPlaceholderText("Search by title, #, author, or label"),
      "gamma",
    );

    landOn(B);
    await ticks();
    expect(
      screen.getByPlaceholderText<HTMLInputElement>(
        "Search by title, #, author, or label",
      ).value,
    ).toBe("");
    const bReads = vi
      .mocked(forgeIssueListPage)
      .mock.calls.filter((c) => c[0] === B);
    expect(bReads.map((c) => c[2])).toEqual([100]);
    await user.click(
      within(screen.getByRole("group", { name: "Issue state" })).getByRole(
        "button",
        { name: "Closed" },
      ),
    );

    landOn(A);
    expect(st().listFilters).toMatchObject({
      issueState: "open",
      issueSearch: "gamma",
      issueLimit: 200,
    });
    expect(pressed("Issue state", "Open")).toBe("true");
    expect(saved.get(B)?.issueState).toBe("closed");
  });

  it("two Load more presses in one batch add two pages", async () => {
    renderLive((repo) => <IssuesPanel repoPath={repo} />);
    const more = await screen.findByRole("button", { name: /Load 100 more/ });
    act(() => {
      more.click();
      more.click();
    });
    expect(st().listFilters.issueLimit).toBe(300);
  });
});

describe("the discussions list keeps its state per tab", () => {
  beforeEach(() => useUiStore.setState({ repoTab: "discussions" }));

  covers("discussionsSearch", "discussionsCategory", "discussionsLimit");
  it("restores its search, category and depth on return", async () => {
    const user = userEvent.setup();
    vi.mocked(ghDiscussionCategories).mockResolvedValue({
      repoId: "R_1",
      hasDiscussionsEnabled: true,
      categories: [
        { id: "C_1", name: "General", emoji: "", isAnswerable: false },
      ],
    });
    renderLive((repo) => <DiscussionsPanel repoPath={repo} />);
    const search = () =>
      screen.getByPlaceholderText<HTMLInputElement>(
        "Search by title, #, author, or category",
      );
    await user.click(
      await screen.findByRole("button", { name: /Load 100 more/ }),
    );
    await waitFor(() => expect(st().listFilters.discussionsLimit).toBe(200));
    // A category picked in the menu starts over at one page, and its own Load
    // more reads page two under it.
    await user.click(screen.getByRole("button", { name: "All categories" }));
    await user.click(await screen.findByRole("menuitem", { name: "General" }));
    expect(st().listFilters).toMatchObject({
      discussionsCategory: "C_1",
      discussionsLimit: 100,
    });
    await user.click(
      await screen.findByRole("button", { name: /Load 100 more/ }),
    );
    await waitFor(() =>
      expect(vi.mocked(ghDiscussionList)).toHaveBeenCalledWith(A, "C_1", 200),
    );
    await user.type(search(), "delta");

    landOn(B);
    await ticks();
    expect(search().value).toBe("");
    const bReads = vi
      .mocked(ghDiscussionList)
      .mock.calls.filter((c) => c[0] === B);
    expect(bReads.map((c) => [c[1], c[2]])).toEqual([[null, 100]]);

    const before = vi.mocked(ghDiscussionList).mock.calls.length;
    landOn(A);
    await ticks();
    expect(search().value).toBe("delta");
    expect(st().listFilters).toMatchObject({
      discussionsCategory: "C_1",
      discussionsLimit: 200,
    });
    // A's restored read is the one it left on (cached, or read again as is).
    expect(vi.mocked(ghDiscussionList).mock.calls).toContainEqual([
      A,
      "C_1",
      200,
    ]);
    for (const call of vi.mocked(ghDiscussionList).mock.calls.slice(before))
      expect(call).toEqual([A, "C_1", 200]);
  });

  const IDEAS = { id: "C1", name: "Ideas", emoji: "", isAnswerable: false };
  const selectedRow = (name: string) =>
    screen.getByRole("menuitem", { name }).classList.contains("bg-accent");
  async function openCategories(label: string) {
    const user = userEvent.setup();
    await waitFor(() => expect(ghDiscussionList).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: label }));
    await screen.findByRole("menuitem", { name: "All categories" });
  }

  it("a category that no longer exists reads as All categories", async () => {
    vi.mocked(ghDiscussionCategories).mockResolvedValue({
      repoId: "R_1",
      hasDiscussionsEnabled: true,
      categories: [IDEAS],
    });
    act(() => st().setListFilter(A, "discussionsCategory", "gone"));
    renderLive((repo) => <DiscussionsPanel repoPath={repo} />);
    await openCategories("All categories");
    expect(vi.mocked(ghDiscussionList).mock.calls.map((c) => c[1])).toEqual([
      null,
    ]);
    expect(selectedRow("All categories")).toBe(true);
    expect(selectedRow("Ideas")).toBe(false);
    expect(st().listFilters.discussionsCategory).toBe("gone");
  });

  it("a known category still filters, labels and selects its row", async () => {
    vi.mocked(ghDiscussionCategories).mockResolvedValue({
      repoId: "R_1",
      hasDiscussionsEnabled: true,
      categories: [IDEAS],
    });
    act(() => st().setListFilter(A, "discussionsCategory", "C1"));
    renderLive((repo) => <DiscussionsPanel repoPath={repo} />);
    await openCategories("Ideas");
    expect(vi.mocked(ghDiscussionList).mock.calls.map((c) => c[1])).toEqual([
      "C1",
    ]);
    expect(selectedRow("Ideas")).toBe(true);
    expect(selectedRow("All categories")).toBe(false);
  });

  it("nothing reads before the categories answer", async () => {
    vi.mocked(ghDiscussionCategories).mockImplementation(
      () => new Promise(() => undefined),
    );
    act(() => st().setListFilter(A, "discussionsCategory", "gone"));
    renderLive((repo) => <DiscussionsPanel repoPath={repo} />);
    await ticks();
    expect(ghDiscussionList).not.toHaveBeenCalled();
  });

  it.each([
    ["a known one shows its name", "C1", "Ideas"],
    ["an unknown one reads All categories", "gone", "All categories"],
  ])(
    "a stored category reads neutral until the categories answer; then %s",
    async (_, stored, label) => {
      let answer: (
        v: Awaited<ReturnType<typeof ghDiscussionCategories>>,
      ) => void = () => undefined;
      vi.mocked(ghDiscussionCategories).mockImplementation(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      act(() => st().setListFilter(A, "discussionsCategory", stored));
      renderLive((repo) => <DiscussionsPanel repoPath={repo} />);
      await ticks();
      expect(screen.getByRole("button", { name: "Category" })).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: "All categories" }),
      ).toBeNull();
      act(() =>
        answer({
          repoId: "R_1",
          hasDiscussionsEnabled: true,
          categories: [IDEAS],
        }),
      );
      expect(await screen.findByRole("button", { name: label })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Category" })).toBeNull();
    },
  );
});

describe("useRemoteListFilter's picks", () => {
  const opts = (repoPath: string) => ({
    repoPath,
    feature: "pulls" as const,
    lens: "origin" as const,
    canFilterMine: false,
    canFilterTeam: false,
    canFilterAuthor: true,
    canFilterLabel: true,
    canGroupByReview: false,
    tabActive: true,
  });
  const live = () =>
    renderHook(
      () => useRemoteListFilter(opts(useUiStore((s) => s.repoPath) ?? "")),
      { wrapper },
    );

  it("two picks made in one batch both land", () => {
    const { result } = live();
    const toggle = result.current.toggleValue;
    act(() => {
      toggle("author", "a", true);
      toggle("author", "b", true);
    });
    expect(st().listFilters.prAuthors).toEqual(["a", "b"]);
    expect([...result.current.authorFilter]).toEqual(["a", "b"]);
  });

  covers("prAuthors", "prLabels");
  it("tab A's author pick is back after a visit to tab B", () => {
    const { result } = live();
    act(() => result.current.toggleValue("author", "alice", true));
    act(() => result.current.toggleValue("label", "bug", true));
    landOn(B);
    expect(result.current.authorFilter.size).toBe(0);
    expect(result.current.labelFilter.size).toBe(0);
    landOn(A);
    expect([...result.current.authorFilter]).toEqual(["alice"]);
    expect([...result.current.labelFilter]).toEqual(["bug"]);
    expect(st().listFilters.issueAuthors).toEqual([]);
  });

  covers("issueAuthors", "issueLabels");
  it("the issue list's picks follow the tab too", () => {
    const { result } = renderHook(
      () =>
        useRemoteListFilter({
          ...opts(useUiStore((s) => s.repoPath) ?? ""),
          feature: "issues",
        }),
      { wrapper },
    );
    act(() => result.current.toggleValue("author", "alice", true));
    act(() => result.current.toggleValue("label", "bug", true));
    landOn(B);
    expect(result.current.authorFilter.size).toBe(0);
    expect(result.current.labelFilter.size).toBe(0);
    act(() => result.current.toggleValue("author", "bob", true));
    landOn(A);
    expect([...result.current.authorFilter]).toEqual(["alice"]);
    expect([...result.current.labelFilter]).toEqual(["bug"]);
    expect(st().listFilters.prAuthors).toEqual([]);
    expect(saved.get(B)).toMatchObject({
      issueAuthors: ["bob"],
      issueLabels: [],
    });
  });

  it("the All preset clears both pick lists of its own list", () => {
    const { result } = live();
    act(() => {
      result.current.toggleValue("author", "alice", true);
      result.current.toggleValue("label", "bug", true);
    });
    act(() => st().toggleListFilterValue(A, "issueAuthors", "carol", true));
    act(() => result.current.setPreset("all"));
    expect(st().listFilters).toMatchObject({
      prAuthors: [],
      prLabels: [],
      issueAuthors: ["carol"],
    });
  });
});

describe("useLocalRemoteFilter serves both lists", () => {
  const opts = (feature: "pulls" | "issues") => ({
    feature,
    repoPath: A,
    locals: [],
    remotes: [],
    stateFilter: "open" as const,
    remotesArePlaceholder: false,
    authorFilter: new Set<string>(),
    labelFilter: new Set<string>(),
    mineActive: false,
    labelsServerSide: true,
  });

  it("reads and writes each list's own search and archived keys", () => {
    const { result } = renderHook(
      () => ({
        pulls: useLocalRemoteFilter(opts("pulls")),
        issues: useLocalRemoteFilter(opts("issues")),
      }),
      { wrapper },
    );
    act(() => result.current.issues.setFilterText("epsilon"));
    expect(result.current.issues.filterText).toBe("epsilon");
    expect(result.current.pulls.filterText).toBe("");
    act(() => result.current.pulls.toggleArchived());
    expect(result.current.pulls.showArchived).toBe(true);
    expect(result.current.issues.showArchived).toBe(false);
    expect(st().listFilters).toMatchObject({
      prSearch: "",
      issueSearch: "epsilon",
      prArchived: true,
      issueArchived: false,
    });
  });

  it("an archived toggle pressed twice in one batch is back off", () => {
    const { result } = renderHook(() => useLocalRemoteFilter(opts("issues")), {
      wrapper,
    });
    const toggle = result.current.toggleArchived;
    const writes = writesOf("issueArchived", () =>
      act(() => {
        toggle();
        toggle();
      }),
    );
    expect(writes).toBe(2);
    expect(st().listFilters.issueArchived).toBe(false);
  });

  covers("prArchived", "issueArchived");
  it("each list's archived flag follows the tab", () => {
    const { result } = renderHook(
      () => {
        const repoPath = useUiStore((s) => s.repoPath) ?? "";
        return {
          pulls: useLocalRemoteFilter({ ...opts("pulls"), repoPath }),
          issues: useLocalRemoteFilter({ ...opts("issues"), repoPath }),
        };
      },
      { wrapper },
    );
    act(() => result.current.pulls.toggleArchived());
    act(() => result.current.issues.toggleArchived());
    landOn(B);
    expect(result.current.pulls.showArchived).toBe(false);
    expect(result.current.issues.showArchived).toBe(false);
    act(() => result.current.issues.toggleArchived());
    landOn(A);
    expect(result.current.pulls.showArchived).toBe(true);
    expect(result.current.issues.showArchived).toBe(true);
    expect(saved.get(B)).toMatchObject({
      prArchived: false,
      issueArchived: true,
    });
  });

  it("a write for a repository that is no longer live sets nothing", () => {
    const { result } = renderHook(() => useLocalRemoteFilter(opts("pulls")), {
      wrapper,
    });
    const set = result.current.setFilterText;
    landOn(B);
    const before = st().listFilters;
    act(() => set("late"));
    expect(st().listFilters).toBe(before);
  });
});

/** A refusal the issue list never retries, so a failure settles at once. */
const REFUSED = { kind: "invalidArgument", message: "refused" };

/** A create the forge answered and the list has not listed yet. */
function heldCreate(title: string): PrCreate {
  return {
    head: "feat",
    base: "main",
    startedAt: 1,
    title,
    draft: false,
    lens: "origin",
    noun: "pull request",
    phase: "created",
    number: 42,
    url: "https://github.com/owner/repo/pull/42",
    guardReleased: true,
    armed: true,
  };
}

function prRow(n: number, state: string): PrListPage["rows"][number] {
  return {
    number: n,
    title: `PR ${n}`,
    state,
    url: `https://github.com/owner/repo/pull/${n}`,
    author: { login: "me" },
    labels: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    isDraft: false,
    headRefName: `b${n}`,
    baseRefName: "main",
  } as unknown as PrListPage["rows"][number];
}

describe("a selected PR outside the tab's filter", () => {
  beforeEach(() => useUiStore.setState({ repoTab: "pulls" }));
  afterEach(() => usePrCreateStore.setState({ byRepo: {} }));

  it("a tab on Merged draws no pending-create strip while another tab on Open still draws it", async () => {
    usePrCreateStore.setState({
      byRepo: {
        [normPath(A)]: { feat: heldCreate("Held in A") },
        [normPath(B)]: { feat: heldCreate("Held in B") },
      },
    });
    const user = userEvent.setup();
    renderLive((repo) => <PullRequestsPanel repoPath={repo} />);
    await screen.findByText("Held in A");
    await user.click(
      within(
        screen.getByRole("group", { name: "Pull request state" }),
      ).getByRole("button", { name: "Merged" }),
    );
    act(() => useUiStore.setState({ selectedPr: { kind: "remote", id: "7" } }));
    expect(screen.queryByText("Held in A")).toBeNull();

    landOn(B);
    await screen.findByText("Held in B");
    expect(pressed("Pull request state", "Open")).toBe("true");

    landOn(A, { selectedPr: { kind: "remote", id: "7" } });
    await ticks();
    expect(pressed("Pull request state", "Merged")).toBe("true");
    expect(screen.queryByText("Held in A")).toBeNull();
    expect(screen.queryByText("Held in B")).toBeNull();
    expect(st().pendingPrAlign).toBe(false);
  });
});

describe("the load-more depth against the guard", () => {
  beforeEach(() => useUiStore.setState({ repoTab: "issues" }));

  it("a Load more failed notice does not survive a tab round trip", async () => {
    vi.mocked(forgeIssueListPage).mockImplementation(
      async (repo, _s, limit) => {
        if (repo === A && limit === 200) throw REFUSED;
        return { rows: issues(100), capped: false };
      },
    );
    const user = userEvent.setup();
    renderLive((repo) => <IssuesPanel repoPath={repo} />);
    await user.click(
      await screen.findByRole("button", { name: /Load 100 more/ }),
    );
    await screen.findByText(/Couldn't load more/);
    await waitFor(() => expect(st().listFilters.issueLimit).toBe(100));

    landOn(B);
    await ticks();
    expect(screen.queryByText(/Couldn't load more/)).toBeNull();

    const before = vi.mocked(forgeIssueListPage).mock.calls.length;
    landOn(A);
    await ticks();
    expect(screen.queryByText(/Couldn't load more/)).toBeNull();
    expect(st().listFilters.issueLimit).toBe(100);
    for (const c of vi.mocked(forgeIssueListPage).mock.calls.slice(before))
      expect([c[0], c[2]]).toEqual([A, 100]);
  });

  // Away and back in one batch, the panel's path held at A, the depth reset as
  // an untabbed landing resets it: a panel hidden under Activity may never
  // render the other repository, only the store's repoVisit.
  it("a Load more failed notice does not survive a return the panel never rendered", async () => {
    vi.mocked(forgeIssueListPage).mockImplementation(
      async (repo, _s, limit) => {
        if (repo === A && limit === 200) throw REFUSED;
        return { rows: issues(100), capped: false };
      },
    );
    const user = userEvent.setup();
    render(<IssuesPanel repoPath={A} />, { wrapper });
    await user.click(
      await screen.findByRole("button", { name: /Load 100 more/ }),
    );
    await screen.findByText(/Couldn't load more/);
    await waitFor(() => expect(st().listFilters.issueLimit).toBe(100));

    act(() => {
      const visit = st().repoVisit;
      const defaults = useUiStore.getInitialState().listFilters;
      useUiStore.setState({
        repoPath: B,
        repoVisit: visit + 1,
        listFilters: defaults,
      });
      useUiStore.setState({
        repoPath: A,
        repoVisit: visit + 2,
        listFilters: defaults,
      });
    });
    await ticks();
    expect(screen.queryByText(/Couldn't load more/)).toBeNull();
  });

  it("a first-read failure on return is the list's own error with Retry, not a rollback", async () => {
    const user = userEvent.setup();
    const client = renderLive((repo) => <IssuesPanel repoPath={repo} />);
    await user.click(
      await screen.findByRole("button", { name: /Load 100 more/ }),
    );
    await waitFor(() =>
      expect(
        vi
          .mocked(forgeIssueListPage)
          .mock.calls.some((c) => c[0] === A && c[2] === 200),
      ).toBe(true),
    );
    await ticks();

    landOn(B);
    await ticks();
    client.removeQueries({ queryKey: repoKeys.issueList(A) });
    vi.mocked(forgeIssueListPage).mockImplementation(async (repo) => {
      // A plain failure: retried, then the list's own error, Retry offered.
      if (repo === A) throw new Error("boom");
      return { rows: issues(100), capped: false };
    });
    const before = vi.mocked(forgeIssueListPage).mock.calls.length;
    landOn(A);
    await screen.findByRole("button", { name: /Retry/ });
    expect(screen.queryByText(/Couldn't load more/)).toBeNull();
    expect(st().listFilters.issueLimit).toBe(200);
    const after = vi.mocked(forgeIssueListPage).mock.calls.slice(before);
    expect(after.length).toBeGreaterThan(0);
    for (const c of after) expect([c[0], c[2]]).toEqual([A, 200]);
  });
});

describe("author picks against the scope gate", () => {
  beforeEach(() => useUiStore.setState({ repoTab: "pulls" }));

  it("a return with the forge status unanswered reads only under the saved picks, once", async () => {
    let answer!: (s: ForgeStatus) => void;
    const held = new Promise<ForgeStatus>((resolve) => {
      answer = resolve;
    });
    vi.mocked(forgeStatus).mockImplementation(async (repo) =>
      repo === A ? held : READY,
    );
    useUiStore.setState({ repoPath: B });
    saved.set(A, {
      ...useUiStore.getInitialState().listFilters,
      prAuthors: ["alice"],
    });
    renderLive((repo) => <PullRequestsPanel repoPath={repo} />);
    await waitFor(() => expect(forgePrListPage).toHaveBeenCalled());

    const before = vi.mocked(forgePrListPage).mock.calls.length;
    landOn(A);
    await ticks();
    const readsOfA = () =>
      vi
        .mocked(forgePrListPage)
        .mock.calls.slice(before)
        .filter((c) => c[0] === A);
    expect(readsOfA()).toEqual([]);

    await act(async () => answer(READY));
    await waitFor(() => expect(readsOfA().length).toBeGreaterThan(0));
    await ticks();
    expect(readsOfA().length).toBe(1);
    expect(readsOfA()[0][4]?.authors).toEqual(["alice"]);
  });
});

describe("a PR-link pick off the list", () => {
  beforeEach(() => useUiStore.setState({ repoTab: "pulls" }));

  it("selectPrWithAlign moves only this tab's state to the PR's and scrolls to its row", async () => {
    const scrolled: (string | null)[] = [];
    const proto = Element.prototype;
    const original = Object.getOwnPropertyDescriptor(proto, "scrollIntoView");
    Object.defineProperty(proto, "scrollIntoView", {
      configurable: true,
      writable: true,
      value(this: Element) {
        scrolled.push(this.getAttribute("data-row"));
      },
    });
    try {
      vi.mocked(forgePrListPage).mockImplementation(async (_r, state) => ({
        rows: state === "merged" ? [prRow(7, "MERGED")] : [],
        capped: false,
      }));
      useUiStore.setState({ repoPath: B });
      renderLive((repo) => <PullRequestsPanel repoPath={repo} />);
      await ticks();
      act(() => st().setPrListState(B, "unmerged"));
      landOn(A);
      await ticks();
      expect(pressed("Pull request state", "Open")).toBe("true");

      act(() => st().selectPrWithAlign({ kind: "remote", id: "7" }));
      await waitFor(() => expect(st().pendingPrAlign).toBe(false));
      expect(st().listFilters.prState).toBe("merged");
      await waitFor(() => expect(scrolled).toContain("remote:7"));
      expect(pressed("Pull request state", "Merged")).toBe("true");
      expect(saved.get(B)?.prState).toBe("unmerged");
    } finally {
      if (original) Object.defineProperty(proto, "scrollIntoView", original);
      else Reflect.deleteProperty(proto, "scrollIntoView");
    }
  });
});

describe("History search keeps its text per tab", () => {
  const grepIn = (repo: string) =>
    vi
      .mocked(gitLog)
      .mock.calls.filter((c) => c[0] === repo && c[3])
      .map((c) => c[3]);
  const historyFilter = () =>
    screen.getByPlaceholderText<HTMLInputElement>(
      "Filter loaded commits, or search all history",
    );

  // Both tabs search all history with text of their own: with either missing,
  // B's search is inactive and no read could carry the wrong text.
  beforeEach(() => {
    const defaults = useUiStore.getInitialState().listFilters;
    useUiStore.setState({
      repoTab: "history",
      listFilters: {
        ...defaults,
        historySearch: "alpha",
        historySearchAll: true,
      },
    });
    saved.set(B, {
      ...defaults,
      historySearch: "beta",
      historySearchAll: true,
    });
    // A loaded log, so the panel draws its filter rather than its empty state.
    const head = {
      hash: "abcdef0123".repeat(4),
      subject: "Head",
      author: "Ada",
      authorEmail: "",
      date: "2026-11-01T10:00:00Z",
      committerDate: "2026-11-01T10:00:00Z",
      tags: [],
      isMerge: false,
    };
    vi.mocked(gitLog).mockImplementation(async (_r, _limit, _skip, q) =>
      q ? [] : [head],
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  covers("historySearch");
  it("no search runs with the departing tab's text", async () => {
    renderLive((repo) => <HistoryPanel repoPath={repo} />);
    await waitFor(() => expect(grepIn(A)).toEqual(["alpha"]));

    landOn(B);
    expect(historyFilter().value).toBe("beta");
    await act(() => new Promise((r) => setTimeout(r, 400)));
    expect(grepIn(B)).not.toContain("alpha");
    expect(grepIn(B)).toEqual(["beta"]);

    landOn(A);
    expect(historyFilter().value).toBe("alpha");
    expect(saved.get(B)).toMatchObject({
      historySearch: "beta",
      historySearchAll: true,
    });
  });

  it("typing after a switch reads the restored text until the debounce settles", async () => {
    renderLive((repo) => <HistoryPanel repoPath={repo} />);
    await waitFor(() => expect(grepIn(A)).toEqual(["alpha"]));
    vi.useFakeTimers();
    // Testing Library flushes its async wrapper on a setTimeout it advances only
    // through a jest global; without one, faked timers never fire it.
    vi.stubGlobal("jest", { advanceTimersByTime: vi.advanceTimersByTime });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

    landOn(B);
    // B's log lands with no time passing; until then the box is a disabled copy.
    for (let i = 0; i < 3; i++) await act(() => vi.advanceTimersByTimeAsync(0));
    expect(historyFilter()).not.toBeDisabled();
    await user.type(historyFilter(), "x");
    await act(() => vi.advanceTimersByTimeAsync(200));
    await user.type(historyFilter(), "y");
    await act(() => vi.advanceTimersByTimeAsync(299));
    // No read per keystroke, and none with A's text.
    expect(grepIn(B)).toEqual(["beta"]);

    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(grepIn(B)).toEqual(["beta", "betaxy"]);
    expect(grepIn(A)).toEqual(["alpha"]);
  });

  covers("historySearchAll");
  // B settles on "foo" and types on; A, restored to "foo" with its mode off,
  // types and presses the CTA; B is back before either debounce settles. The
  // stamp A minted then matches B's settled text in everything but its repo.
  it("a Search all history stamp minted just before a switch is not used in the arriving tab", async () => {
    const defaults = useUiStore.getInitialState().listFilters;
    useUiStore.setState({
      repoPath: B,
      listFilters: {
        ...defaults,
        historySearch: "foo",
        historySearchAll: true,
      },
    });
    saved = new Map([
      [A, { ...defaults, historySearch: "foo", historySearchAll: false }],
    ]);
    renderLive((repo) => <HistoryPanel repoPath={repo} />);
    await waitFor(() => expect(grepIn(B)).toEqual(["foo"]));
    await waitFor(() => expect(historyFilter()).not.toBeDisabled());
    vi.useFakeTimers();
    vi.stubGlobal("jest", { advanceTimersByTime: vi.advanceTimersByTime });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.type(historyFilter(), "b");
    expect(st().listFilters.historySearch).toBe("foob");

    landOn(A);
    for (let i = 0; i < 3; i++) await act(() => vi.advanceTimersByTimeAsync(0));
    // A's own mode, off, beside B's saved one, on.
    expect(st().listFilters.historySearchAll).toBe(false);
    expect(saved.get(B)?.historySearchAll).toBe(true);
    await user.type(historyFilter(), "x");
    await user.click(
      screen.getByRole("button", { name: 'Search all history for "foox"' }),
    );
    for (let i = 0; i < 3; i++) await act(() => vi.advanceTimersByTimeAsync(0));
    expect(grepIn(A)).toEqual(["foox"]);

    landOn(B);
    for (let i = 0; i < 3; i++) await act(() => vi.advanceTimersByTimeAsync(0));
    expect(historyFilter().value).toBe("foob");
    expect(grepIn(B)).not.toContain("foox");

    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(grepIn(B)).toContain("foob");
    expect(grepIn(B)).not.toContain("foox");
  });

  // "foo" settles in A, "foox" is typed, and A is left and returned to inside the
  // debounce: the earlier visit's settled text is never read again.
  it("a quick return never searches the earlier visit's text", async () => {
    // jsdom lays nothing out; a fixed client size gives the virtualized list a
    // viewport, so the rows shown can be read.
    for (const k of ["clientWidth", "clientHeight"])
      Object.defineProperty(HTMLElement.prototype, k, {
        configurable: true,
        get: () => 600,
      });
    try {
      const commit = (subject: string, digit: string) => ({
        hash: digit.repeat(40),
        subject,
        author: "Ada",
        authorEmail: "",
        date: "2026-11-01T10:00:00Z",
        committerDate: "2026-11-01T10:00:00Z",
        tags: [],
        isMerge: false,
      });
      const answers: Record<string, ReturnType<typeof commit>[]> = {
        foo: [commit("Foo match", "1")],
        foox: [commit("Foox match", "2")],
      };
      vi.mocked(gitLog).mockImplementation(async (_r, _limit, _skip, q) =>
        q ? (answers[q] ?? []) : [commit("Head", "a")],
      );
      act(() => st().setListFilter(A, "historySearch", "foo"));
      renderLive((repo) => <HistoryPanel repoPath={repo} />);
      expect(await screen.findByText("Foo match")).toBeInTheDocument();
      vi.useFakeTimers();
      vi.stubGlobal("jest", { advanceTimersByTime: vi.advanceTimersByTime });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await user.type(historyFilter(), "x");
      expect(st().listFilters.historySearch).toBe("foox");

      landOn(B);
      for (let i = 0; i < 3; i++)
        await act(() => vi.advanceTimersByTimeAsync(0));
      const before = grepIn(A).length;
      landOn(A);
      for (let i = 0; i < 3; i++)
        await act(() => vi.advanceTimersByTimeAsync(0));
      expect(historyFilter().value).toBe("foox");
      expect(screen.getByText("Foox match")).toBeInTheDocument();
      expect(screen.queryByText("Foo match")).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(grepIn(A).slice(before)).toEqual(["foox"]);
      expect(screen.queryByText("Foo match")).toBeNull();
    } finally {
      for (const k of ["clientWidth", "clientHeight"])
        Reflect.deleteProperty(HTMLElement.prototype, k);
    }
  });

  // Away and back in one batch, the panel's path held at A: a panel hidden under
  // Activity may never render the other repository, only the store's repoVisit.
  function awayAndBack(back: Partial<ListFilters> = {}) {
    act(() => {
      const left = st().listFilters;
      useUiStore.setState({
        repoPath: B,
        repoVisit: st().repoVisit + 1,
        listFilters: saved.get(B) ?? useUiStore.getInitialState().listFilters,
      });
      useUiStore.setState({
        repoPath: A,
        repoVisit: st().repoVisit + 1,
        listFilters: { ...left, ...back },
      });
    });
  }

  it("a return the panel never rendered never searches the earlier visit's text", async () => {
    for (const k of ["clientWidth", "clientHeight"])
      Object.defineProperty(HTMLElement.prototype, k, {
        configurable: true,
        get: () => 600,
      });
    try {
      const commit = (subject: string, digit: string) => ({
        hash: digit.repeat(40),
        subject,
        author: "Ada",
        authorEmail: "",
        date: "2026-11-01T10:00:00Z",
        committerDate: "2026-11-01T10:00:00Z",
        tags: [],
        isMerge: false,
      });
      const answers: Record<string, ReturnType<typeof commit>[]> = {
        foo: [commit("Foo match", "1")],
        foox: [commit("Foox match", "2")],
      };
      vi.mocked(gitLog).mockImplementation(async (_r, _limit, _skip, q) =>
        q ? (answers[q] ?? []) : [commit("Head", "a")],
      );
      act(() => st().setListFilter(A, "historySearch", "foo"));
      render(<HistoryPanel repoPath={A} />, { wrapper });
      expect(await screen.findByText("Foo match")).toBeInTheDocument();
      vi.useFakeTimers();
      vi.stubGlobal("jest", { advanceTimersByTime: vi.advanceTimersByTime });
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await user.type(historyFilter(), "x");
      expect(st().listFilters.historySearch).toBe("foox");

      const before = grepIn(A).length;
      awayAndBack();
      for (let i = 0; i < 3; i++)
        await act(() => vi.advanceTimersByTimeAsync(0));
      expect(historyFilter().value).toBe("foox");
      expect(screen.getByText("Foox match")).toBeInTheDocument();
      expect(screen.queryByText("Foo match")).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(grepIn(A).slice(before)).toEqual(["foox"]);
      expect(screen.queryByText("Foo match")).toBeNull();
    } finally {
      for (const k of ["clientWidth", "clientHeight"])
        Reflect.deleteProperty(HTMLElement.prototype, k);
    }
  });

  it("after an away-and-back the panel never rendered, the search reads the restored text and runs only the searches it should", async () => {
    act(() =>
      st().patchListFilters(A, {
        historySearch: "foo",
        historySearchAll: false,
      }),
    );
    render(<HistoryPanel repoPath={A} />, { wrapper });
    await waitFor(() => expect(historyFilter()).not.toBeDisabled());
    vi.useFakeTimers();
    vi.stubGlobal("jest", { advanceTimersByTime: vi.advanceTimersByTime });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.type(historyFilter(), "x");
    await user.click(
      screen.getByRole("button", { name: 'Search all history for "foox"' }),
    );
    for (let i = 0; i < 3; i++) await act(() => vi.advanceTimersByTimeAsync(0));
    expect(grepIn(A)).toEqual(["foox"]);

    // The tab's place comes back on other text, and typing goes on inside the
    // debounce: the search reads the restored text, never the stamp's.
    awayAndBack({ historySearch: "bar" });
    for (let i = 0; i < 3; i++) await act(() => vi.advanceTimersByTimeAsync(0));
    await user.type(historyFilter(), "y");
    for (let i = 0; i < 3; i++) await act(() => vi.advanceTimersByTimeAsync(0));
    expect(grepIn(A)).toEqual(["foox", "bar"]);
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(grepIn(A)).toEqual(["foox", "bar", "bary"]);
  });

  it("an away-and-back the panel never rendered drops the multi-selection", async () => {
    for (const k of ["clientWidth", "clientHeight"])
      Object.defineProperty(HTMLElement.prototype, k, {
        configurable: true,
        get: () => 600,
      });
    try {
      const commit = (subject: string, digit: string) => ({
        hash: digit.repeat(40),
        subject,
        author: "Ada",
        authorEmail: "",
        date: "2026-11-01T10:00:00Z",
        committerDate: "2026-11-01T10:00:00Z",
        tags: [],
        isMerge: false,
      });
      vi.mocked(gitLog).mockResolvedValue([
        commit("Second", "2"),
        commit("First", "1"),
      ]);
      act(() =>
        st().patchListFilters(A, {
          historySearch: "",
          historySearchAll: false,
        }),
      );
      const { container } = render(<HistoryPanel repoPath={A} />, {
        wrapper,
      });
      const marked = () =>
        container.querySelectorAll("[data-hash].bg-accent").length;
      const user = userEvent.setup();
      await user.click(await screen.findByText("Second"));
      await user.keyboard("{Control>}");
      await user.click(screen.getByText("First"));
      await user.keyboard("{/Control}");
      await waitFor(() => expect(marked()).toBe(2));

      // Back with no detail selection, so no row is marked on its account.
      act(() => {
        st().openRepo({ root: B, name: "b" });
        st().openRepo({ root: A, name: "a" });
        useUiStore.setState({ selectedCommitHash: null });
      });
      await ticks(3);
      expect(screen.getByText("Second")).toBeInTheDocument();
      expect(screen.getByText("First")).toBeInTheDocument();
      expect(marked()).toBe(0);
    } finally {
      for (const k of ["clientWidth", "clientHeight"])
        Reflect.deleteProperty(HTMLElement.prototype, k);
    }
  });

  it("a switch to a repository whose log lists some of the selected commits selects nothing there", async () => {
    for (const k of ["clientWidth", "clientHeight"])
      Object.defineProperty(HTMLElement.prototype, k, {
        configurable: true,
        get: () => 600,
      });
    try {
      const commit = (subject: string, digit: string) => ({
        hash: digit.repeat(40),
        subject,
        author: "Ada",
        authorEmail: "",
        date: "2026-11-01T10:00:00Z",
        committerDate: "2026-11-01T10:00:00Z",
        tags: [],
        isMerge: false,
      });
      // B's log lists two of A's commits; A's own commit is the one it drops.
      vi.mocked(gitLog).mockImplementation(async (repo) =>
        repo === A
          ? [commit("Own", "3"), commit("Second", "2"), commit("First", "1")]
          : [commit("Second", "2"), commit("First", "1")],
      );
      act(() =>
        st().patchListFilters(A, {
          historySearch: "",
          historySearchAll: false,
        }),
      );
      saved.set(B, useUiStore.getInitialState().listFilters);
      renderLive((repo) => <HistoryPanel repoPath={repo} />);
      const marked = () =>
        document.querySelectorAll("[data-hash].bg-accent").length;
      expect(await screen.findByText("Own")).toBeInTheDocument();
      // B's log is cached, so the switch below lands it in the switch's render.
      landOn(B, { selectedCommitHash: null });
      expect(await screen.findByText("Second")).toBeInTheDocument();
      expect(screen.queryByText("Own")).toBeNull();
      landOn(A, { selectedCommitHash: null });
      const user = userEvent.setup();
      await user.click(await screen.findByText("Own"));
      await user.keyboard("{Control>}");
      await user.click(screen.getByText("Second"));
      await user.click(screen.getByText("First"));
      await user.keyboard("{/Control}");
      await waitFor(() => expect(marked()).toBe(3));

      act(() => {
        st().openRepo({ root: B, name: "b" });
        useUiStore.setState({ selectedCommitHash: null });
      });
      expect(screen.queryByText("Own")).toBeNull();
      await ticks(3);
      expect(marked()).toBe(0);
    } finally {
      for (const k of ["clientWidth", "clientHeight"])
        Reflect.deleteProperty(HTMLElement.prototype, k);
    }
  });

  it("an away-and-back the panel never rendered closes the commit menu, and the next right-click opens it whole", async () => {
    for (const k of ["clientWidth", "clientHeight"])
      Object.defineProperty(HTMLElement.prototype, k, {
        configurable: true,
        get: () => 600,
      });
    try {
      const commit = (subject: string, digit: string) => ({
        hash: digit.repeat(40),
        subject,
        author: "Ada",
        authorEmail: "",
        date: "2026-11-01T10:00:00Z",
        committerDate: "2026-11-01T10:00:00Z",
        tags: [],
        isMerge: false,
      });
      vi.mocked(gitLog).mockResolvedValue([
        commit("Second", "2"),
        commit("First", "1"),
      ]);
      act(() =>
        st().patchListFilters(A, {
          historySearch: "",
          historySearchAll: false,
        }),
      );
      const { container } = render(<HistoryPanel repoPath={A} />, {
        wrapper,
      });
      await screen.findByText("Second");
      const row = () => {
        const el = container.querySelector(`[data-hash="${"2".repeat(40)}"]`);
        if (!el) throw new Error("no row");
        return el;
      };
      fireEvent.contextMenu(row());
      expect(await screen.findByRole("menu")).toBeInTheDocument();

      awayAndBack();
      await ticks(3);
      expect(screen.queryByRole("menu")).toBeNull();
      expect(document.activeElement?.isConnected).toBe(true);

      fireEvent.contextMenu(row());
      const menu = await screen.findByRole("menu");
      expect(within(menu).getAllByRole("menuitem").length).toBeGreaterThan(0);
    } finally {
      for (const k of ["clientWidth", "clientHeight"])
        Reflect.deleteProperty(HTMLElement.prototype, k);
    }
  });
});

describe("the Dependencies card keeps its filter per tab", () => {
  const DATA: RepoDependencies = {
    available: true,
    total: 2,
    packages: [
      { ecosystem: "npm", name: "left-pad", version: "1.0.0", direct: true },
      { ecosystem: "npm", name: "right-pad", version: "1.0.0", direct: false },
    ],
  };
  const box = () =>
    screen.getByRole<HTMLInputElement>("textbox", {
      name: "Filter dependencies",
    });
  const direct = () => screen.getByRole("button", { name: "Direct only" });

  covers("depsSearch", "depsDirectOnly");
  it("its search and Direct only follow the tab", async () => {
    const user = userEvent.setup();
    renderLive((repo) => <DependenciesCard data={DATA} repoPath={repo} />);
    await user.type(box(), "left");
    await user.click(direct());
    expect(st().listFilters).toMatchObject({
      depsSearch: "left",
      depsDirectOnly: true,
    });

    landOn(B);
    expect(box().value).toBe("");
    expect(direct().getAttribute("aria-pressed")).toBe("false");

    landOn(A);
    expect(box().value).toBe("left");
    expect(direct().getAttribute("aria-pressed")).toBe("true");
  });

  it("Direct only flipped twice in one batch is back off", () => {
    renderLive((repo) => <DependenciesCard data={DATA} repoPath={repo} />);
    const btn = direct();
    const writes = writesOf("depsDirectOnly", () =>
      act(() => {
        btn.click();
        btn.click();
      }),
    );
    expect(writes).toBe(2);
    expect(st().listFilters.depsDirectOnly).toBe(false);
  });
});

describe("the pull request list keeps its depth per tab", () => {
  beforeEach(() => {
    useUiStore.setState({ repoTab: "pulls" });
    // A full page at whatever depth the list asks for, so Load more stays.
    vi.mocked(forgePrListPage).mockImplementation(async (_r, _s, limit) => ({
      rows: Array.from({ length: limit ?? 100 }, (_, i) =>
        prRow(i + 1, "OPEN"),
      ),
      capped: false,
    }));
  });

  covers("prLimit");
  it("Load more in A leaves B at the first page", async () => {
    const user = userEvent.setup();
    renderLive((repo) => <PullRequestsPanel repoPath={repo} />);
    await user.click(
      await screen.findByRole("button", { name: /Load 100 more/ }),
    );
    expect(st().listFilters.prLimit).toBe(200);

    landOn(B);
    await ticks();
    const bReads = vi
      .mocked(forgePrListPage)
      .mock.calls.filter((c) => c[0] === B);
    expect(bReads.map((c) => c[2])).toEqual([100]);
    expect(st().listFilters.prLimit).toBe(100);
    await user.click(
      await screen.findByRole("button", { name: /Load 100 more/ }),
    );
    await user.click(
      await screen.findByRole("button", { name: /Load 100 more/ }),
    );

    landOn(A);
    expect(st().listFilters.prLimit).toBe(200);
    expect(saved.get(B)?.prLimit).toBe(300);
  });
});

/** Types in A, checks B arrives empty and types there, then checks A's text is
 *  back and B's place kept B's. */
async function textPerTab(
  box: () => Promise<HTMLInputElement>,
  key: keyof ListFilters,
) {
  const user = userEvent.setup();
  await user.type(await box(), "alpha");
  expect(st().listFilters[key]).toBe("alpha");
  landOn(B);
  expect((await box()).value).toBe("");
  await user.type(await box(), "beta");
  landOn(A);
  expect((await box()).value).toBe("alpha");
  expect(saved.get(B)?.[key]).toBe("beta");
}

const byPlaceholder = (text: string) => () =>
  screen.findByPlaceholderText<HTMLInputElement>(text);

describe("the Actions list keeps its search per tab", () => {
  beforeEach(() => {
    vi.mocked(gitStatus).mockResolvedValue({
      branch: { name: "main" },
      entries: [],
    } as never);
  });

  covers("actionsSearch");
  it("its filter text follows the tab", async () => {
    renderLive((repo) => <ActionsPanel repoPath={repo} active />);
    await screen.findByPlaceholderText("Filter loaded runs");
    await textPerTab(byPlaceholder("Filter loaded runs"), "actionsSearch");
  });
});

describe("the Actions run filters are kept per tab", () => {
  beforeEach(() => {
    vi.mocked(gitStatus).mockResolvedValue({
      branch: { name: "main" },
      entries: [],
    } as never);
  });

  const thisBranch = () =>
    screen.findByRole<HTMLButtonElement>("button", { name: "This branch" });
  /** This branch once HEAD's branch is read, so a press is not refused. */
  async function readyToggle() {
    const toggle = await thisBranch();
    await waitFor(() => expect(toggle).toBeEnabled());
    return toggle;
  }
  const chipNames = () => {
    const row = screen.queryByRole("group", { name: "Active run filters" });
    return row
      ? within(row)
          .getAllByRole("button", { name: /^Remove filter / })
          .map((b) => b.getAttribute("aria-label"))
      : [];
  };
  // Every kind at once, the branch picked by name.
  const EVERY_KIND = {
    workflow: { id: 7, name: "CI" },
    event: "push",
    status: "failure",
    branch: { name: "dev" },
    actor: { name: "octo", id: "42" },
  };

  covers("actionsFacets");
  it("they follow the tab, and an untabbed repository starts with none", async () => {
    const user = userEvent.setup();
    saved.set(B, { ...DEFAULT_LIST_FILTERS, actionsFacets: EVERY_KIND });
    renderLive((repo) => <ActionsPanel repoPath={repo} active />);
    await user.click(await readyToggle());
    expect(st().listFilters.actionsFacets).toEqual({
      branch: { current: true },
    });
    expect(chipNames()).toEqual([]);

    landOn(B);
    expect((await thisBranch()).getAttribute("aria-pressed")).toBe("false");
    await waitFor(() => expect(chipNames()).toHaveLength(5));
    const event = chipNames().find((n) => n?.startsWith("Remove filter Event"));
    await user.click(screen.getByRole("button", { name: event ?? "" }));
    expect(chipNames()).toHaveLength(4);

    landOn(A);
    expect((await thisBranch()).getAttribute("aria-pressed")).toBe("true");
    expect(chipNames()).toEqual([]);
    expect(saved.get(B)?.actionsFacets.event).toBeUndefined();
    expect(saved.get(B)?.actionsFacets.actor).toEqual(EVERY_KIND.actor);

    landOn("C:/repo-c");
    expect((await thisBranch()).getAttribute("aria-pressed")).toBe("false");
    expect(chipNames()).toEqual([]);
  });

  // Every departure and return is the store's own landing, so the places live in
  // the store's saved-place map, all nine of them at once before the returns.
  it("nine repositories each keep theirs", async () => {
    const repos = Array.from({ length: 9 }, (_, i) => `C:/repo-n${i}`);
    for (const repo of [A, ...repos]) tabbed.add(repo);
    const open = (root: string) =>
      act(() => st().openRepo({ root, name: root }));
    try {
      renderLive((repo) => <ActionsPanel repoPath={repo} active />);
      for (const [i, repo] of repos.entries()) {
        open(repo);
        act(() =>
          st().setListFilter(repo, "actionsFacets", { event: `e${i}` }),
        );
      }
      open(A);
      expect(st().listFilters.actionsFacets).toEqual({});
      for (const [i, repo] of repos.entries()) {
        open(repo);
        await waitFor(() => expect(chipNames()).toHaveLength(1));
        expect(chipNames()[0]).toContain(`e${i}`);
      }
    } finally {
      // Unmounted first, so no mounted panel renders the store's reset.
      cleanup();
      tabbed.clear();
      __resetRepoPlacesForTests();
      useUiStore.setState(useUiStore.getInitialState(), true);
    }
  });

  it("the run filters survive the panel's remount", async () => {
    const user = userEvent.setup();
    renderLive((repo) => <ActionsPanel repoPath={repo} active />);
    await user.click(await readyToggle());
    cleanup();
    renderLive((repo) => <ActionsPanel repoPath={repo} active />);
    expect((await thisBranch()).getAttribute("aria-pressed")).toBe("true");
    expect(st().listFilters.actionsFacets).toEqual({
      branch: { current: true },
    });
  });

  it("This branch pressed twice in one batch is back off", async () => {
    renderLive((repo) => <ActionsPanel repoPath={repo} active />);
    const toggle = await readyToggle();
    const writes = writesOf("actionsFacets", () =>
      act(() => {
        toggle.click();
        toggle.click();
      }),
    );
    expect(writes).toBe(2);
    expect(st().listFilters.actionsFacets).toEqual({});
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });
});

describe("the Insights period is kept per tab", () => {
  const weeks = /^\d+ weeks$/;

  covers("insightsAllTime");
  it("the Insights period follows the tab and survives the board's remount", async () => {
    const user = userEvent.setup();
    const board = (repo: string) => <InsightsBoard repoPath={repo} active />;
    renderLive(board);
    await user.click(await screen.findByRole("button", { name: "All time" }));
    expect(st().listFilters.insightsAllTime).toBe(true);
    expect(pressed("Time window", "All time")).toBe("true");

    landOn(B);
    expect(pressed("Time window", "All time")).toBe("false");
    await user.click(screen.getByRole("button", { name: weeks }));

    landOn(A);
    expect(pressed("Time window", "All time")).toBe("true");
    expect(saved.get(B)?.insightsAllTime).toBe(false);

    cleanup();
    renderLive(board);
    expect(
      (await screen.findByRole("button", { name: "All time" })).getAttribute(
        "aria-pressed",
      ),
    ).toBe("true");
    await user.click(screen.getByRole("button", { name: weeks }));
    expect(st().listFilters.insightsAllTime).toBe(false);
  });
});

describe("the Tags list keeps its search per tab", () => {
  covers("tagsSearch");
  it("its filter text follows the tab", async () => {
    renderLive((repo) => <TagsPanel repoPath={repo} />);
    await screen.findByPlaceholderText("Filter tags");
    await textPerTab(byPlaceholder("Filter tags"), "tagsSearch");
  });
});

// Controls: drop the away part of the line, or report through toastError; red: that
// away row.
describe.each([
  ["home", "", undefined],
  ["away", " in repo-a", "In repo-a"],
])("a new tag that settles with the user %s", (where, away, note) => {
  it.each(["lands", "fails"])("%s", async (how) => {
    vi.mocked(gitListTags).mockResolvedValue([]);
    vi.mocked(gitStatus).mockResolvedValue({
      branch: { name: "main", oid: "abcdef0123" },
      entries: [],
    } as never);
    const success = vi.spyOn(toast, "success");
    const error = vi.spyOn(toast, "error");
    onTestFinished(() => {
      success.mockRestore();
      error.mockRestore();
    });
    let settle!: () => void;
    vi.mocked(gitTag).mockReturnValueOnce(
      new Promise((resolve, reject) => {
        settle = () =>
          how === "lands"
            ? resolve()
            : reject({ kind: "git", message: "boom" });
      }),
    );
    const user = userEvent.setup();
    renderLive((repo) => <TagsPanel repoPath={repo} />);
    await user.click(await screen.findByRole("button", { name: /^New/ }));
    await user.click(await screen.findByRole("menuitem", { name: /^New tag/ }));
    await user.type(await screen.findByPlaceholderText("v1.2.0"), "v9");
    await user.click(screen.getByRole("button", { name: "Create tag" }));
    await waitFor(() => expect(gitTag).toHaveBeenCalled());
    if (where === "away") act(() => useUiStore.setState({ repoPath: B }));
    await act(async () => settle());
    await ticks(2);
    expect(success.mock.calls).toEqual(
      how === "lands" ? [[`Created tag v9${away}`]] : [],
    );
    expect(error.mock.calls.map(([, o]) => o?.description)).toEqual(
      how === "lands" ? [] : [note],
    );
  });
});

describe("the Findings list keeps its search per tab", () => {
  const PLACEHOLDER =
    "Filter by package, rule, secret type, summary, GHSA, or CVE";

  covers("findingsSearch");
  it("its filter text follows the tab", async () => {
    renderLive((repo) => <FindingsPanel repoPath={repo} active />);
    await screen.findByPlaceholderText(PLACEHOLDER);
    await textPerTab(byPlaceholder(PLACEHOLDER), "findingsSearch");
  });
});

describe("the Code TODOs list keeps its search and markers per tab", () => {
  const chip = (marker: string) => screen.getByRole("button", { name: marker });

  covers("todosSearch");
  it("its filter text follows the tab", async () => {
    renderLive((repo) => <CodeTodosPanel repoPath={repo} active />);
    await screen.findByPlaceholderText("Filter by text or path");
    await textPerTab(byPlaceholder("Filter by text or path"), "todosSearch");
  });

  covers("todoMarkersOff");
  it("its marker chips follow the tab", async () => {
    const user = userEvent.setup();
    renderLive((repo) => <CodeTodosPanel repoPath={repo} active />);
    await user.click(chip("FIXME"));
    expect(chip("FIXME").getAttribute("aria-pressed")).toBe("false");

    landOn(B);
    expect(chip("FIXME").getAttribute("aria-pressed")).toBe("true");
    await user.click(chip("HACK"));

    landOn(A);
    expect(chip("FIXME").getAttribute("aria-pressed")).toBe("false");
    expect(chip("HACK").getAttribute("aria-pressed")).toBe("true");
    expect(saved.get(B)?.todoMarkersOff).toEqual(["HACK"]);
  });

  it("a marker chip flipped twice in one batch is back on", () => {
    renderLive((repo) => <CodeTodosPanel repoPath={repo} active />);
    const todo = chip("TODO");
    const writes = writesOf("todoMarkersOff", () =>
      act(() => {
        todo.click();
        todo.click();
      }),
    );
    expect(writes).toBe(2);
    expect(st().listFilters.todoMarkersOff).toEqual([]);
    expect(chip("TODO").getAttribute("aria-pressed")).toBe("true");
  });
});

describe("the Changes list keeps its search and kinds per tab", () => {
  beforeEach(() => {
    vi.mocked(gitStatus).mockResolvedValue({
      branch: {},
      entries: [{ path: "a.ts", staged: null, unstaged: "modified" }],
    } as never);
  });
  const kinds = () => screen.findByRole("button", { name: /^Filter options/ });

  covers("changesSearch");
  it("its filter text follows the tab", async () => {
    renderLive((repo) => <ChangesPanel repoPath={repo} active />);
    await screen.findByPlaceholderText("Filter");
    await textPerTab(byPlaceholder("Filter"), "changesSearch");
  });

  covers("changesKinds");
  it("its kind chips follow the tab", async () => {
    const user = userEvent.setup();
    renderLive((repo) => <ChangesPanel repoPath={repo} active />);
    await user.click(await kinds());
    await user.click(
      await screen.findByRole("checkbox", { name: /New files/ }),
    );
    expect(await kinds()).toHaveAccessibleName("Filter options (1 active)");

    // B's status loads behind its own skeleton, which closes the popup.
    landOn(B);
    expect(await kinds()).toHaveAccessibleName("Filter options");
    await user.click(await kinds());
    await user.click(
      await screen.findByRole("checkbox", { name: /Modified files/ }),
    );

    landOn(A);
    expect(await kinds()).toHaveAccessibleName("Filter options (1 active)");
    expect(st().listFilters.changesKinds).toEqual(["new"]);
    expect(saved.get(B)?.changesKinds).toEqual(["modified"]);
  });

  it("an away-and-back the panel never rendered expands its sections on a fresh list", async () => {
    for (const k of ["clientWidth", "clientHeight"])
      Object.defineProperty(HTMLElement.prototype, k, {
        configurable: true,
        get: () => 600,
      });
    try {
      const user = userEvent.setup();
      renderLive((repo) => <ChangesPanel repoPath={repo} active />);
      const section = () => screen.getByRole("button", { name: "Changes (1)" });
      await user.click(
        await screen.findByRole("button", { name: "Changes (1)" }),
      );
      await waitFor(() =>
        expect(section()).toHaveAttribute("aria-expanded", "false"),
      );
      const collapsed = section();

      awayAndBackLive();
      await ticks(3);
      expect(section()).toHaveAttribute("aria-expanded", "true");
      // A new header node: the list remounted, so its virtualizer starts at 0.
      expect(section()).not.toBe(collapsed);
    } finally {
      for (const k of ["clientWidth", "clientHeight"])
        Reflect.deleteProperty(HTMLElement.prototype, k);
    }
  });
});

describe("the Projects board keeps its archived toggle per tab", () => {
  beforeEach(() => {
    useUiStore.setState({ repoTab: "projects" });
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
    vi.mocked(ghProjectViews).mockResolvedValue({
      views: [],
      truncated: false,
    });
    vi.mocked(ghProjectStatusUpdates).mockResolvedValue({
      updates: [],
      totalCount: 0,
      truncated: false,
    });
    vi.mocked(ghProjectItems).mockResolvedValue({
      items: [],
      totalCount: 0,
      truncated: false,
      endCursor: null,
    });
    vi.mocked(gitRemoteUrl).mockResolvedValue(
      "https://github.com/owner/repo.git",
    );
    vi.mocked(repoOriginPath).mockResolvedValue({
      host: "github.com",
      authority: "github.com",
      path: "owner/repo",
      provider: "github",
    });
  });
  // Each landing reloads the board, which closes View options; reopen it.
  const user = userEvent.setup();
  const archived = async () => {
    const open = screen.queryByRole("checkbox", {
      name: "Show archived cards",
    });
    if (open) return open;
    await user.click(
      await screen.findByRole("button", { name: "View options" }),
    );
    return screen.findByRole("checkbox", { name: "Show archived cards" });
  };

  covers("projectsArchived");
  it("Show archived cards follows the tab", async () => {
    renderLive((repo) => <ProjectsBoardPanel repoPath={repo} active />);
    await user.click(await archived());
    expect(st().listFilters.projectsArchived).toBe(true);

    landOn(B);
    await ticks();
    expect(await archived()).not.toBeChecked();
    await user.click(await archived());

    landOn(A);
    await ticks();
    expect(await archived()).toBeChecked();
    await user.click(await archived());
    expect(st().listFilters.projectsArchived).toBe(false);

    landOn(B);
    await ticks();
    expect(await archived()).toBeChecked();
    expect(saved.get(A)?.projectsArchived).toBe(false);
  });

  it("an away-and-back the panel never rendered closes New project", async () => {
    renderLive((repo) => <ProjectsBoardPanel repoPath={repo} active />);
    await user.click(
      await screen.findByRole("button", { name: "Project actions" }),
    );
    await user.click(
      await screen.findByRole("menuitem", { name: "New project…" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "New project" }),
    ).toBeInTheDocument();

    awayAndBackLive();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "New project" })).toBeNull(),
    );
  });

  it("toggle-archived-cards dispatched twice in one batch is back off", async () => {
    renderLive((repo) => <ProjectsBoardPanel repoPath={repo} active />);
    // The action is live once a board is on screen.
    await screen.findByRole("button", { name: "View options" });
    act(() => {
      dispatchAction("toggle-archived-cards");
      dispatchAction("toggle-archived-cards");
    });
    expect(st().listFilters.projectsArchived).toBe(false);

    act(() => {
      dispatchAction("toggle-archived-cards");
    });
    expect(st().listFilters.projectsArchived).toBe(true);
  });
});

describe("the agent session list keeps its search per tab", () => {
  covers("sessionsSearch");
  it("its search follows the tab", async () => {
    renderLive((repo) => <AgentSidebar repoPath={repo} />);
    const box = () =>
      screen.findByRole<HTMLInputElement>("textbox", {
        name: "Search sessions",
      });
    await box();
    await textPerTab(box, "sessionsSearch");
  });
});

/** Both repositories have tabs, so the store's own landings save and restore
 *  their places, list scroll included; the view is the repository view, where
 *  the list scroll hook acts. */
function scrollSetup(start: string) {
  tabbed.add(A);
  tabbed.add(B);
  useUiStore.setState({ view: "repo", repoPath: start });
}
function scrollTeardown() {
  // Unmounted first, so no mounted panel renders the store's reset.
  cleanup();
  tabbed.clear();
  __resetRepoPlacesForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
}
const openRepo = (root: string) =>
  act(() => st().openRepo({ root, name: root }));

/** jsdom lays nothing out and has no `Element.scrollTo`: the virtualized lists
 *  get a 600px viewport, a long scroll range, 32px rows (a row that measured 0
 *  would put every reveal at the top), and a `scrollTo` that records each write
 *  and applies it, as virtual-core writes through it. */
function layoutShims() {
  const calls: { el: Element; top: number }[] = [];
  const undo: (() => void)[] = [];
  const define = (proto: object, key: string, desc: PropertyDescriptor) => {
    const original = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, { configurable: true, ...desc });
    undo.push(() => {
      if (original) Object.defineProperty(proto, key, original);
      else Reflect.deleteProperty(proto, key);
    });
  };
  define(Element.prototype, "scrollTo", {
    writable: true,
    value(this: Element, options?: ScrollToOptions) {
      if (typeof options?.top !== "number") return;
      calls.push({ el: this, top: options.top });
      this.scrollTop = options.top;
    },
  });
  define(HTMLElement.prototype, "clientHeight", { get: () => 600 });
  define(HTMLElement.prototype, "clientWidth", { get: () => 300 });
  define(HTMLElement.prototype, "scrollHeight", { get: () => 100_000 });
  define(HTMLElement.prototype, "offsetHeight", {
    get(this: HTMLElement) {
      return this.hasAttribute("data-index") ? 32 : 0;
    },
  });
  return {
    calls,
    restore: () => {
      for (const u of undo.reverse()) u();
    },
  };
}

describe("the pull request list keeps its scroll per tab", () => {
  beforeEach(() => {
    scrollSetup(A);
    useUiStore.setState({ repoTab: "pulls" });
    vi.mocked(forgePrListPage).mockImplementation(async (repo) => ({
      rows: Array.from({ length: repo === A ? 60 : 2 }, (_, i) =>
        prRow(i + 1, "OPEN"),
      ),
      capped: false,
    }));
  });
  afterEach(scrollTeardown);

  /** The list's viewport, once A's rows are drawn: the commit that draws them
   *  runs the visit's pass, so a scroll after it is the user's. */
  async function viewportWithRows() {
    await waitFor(() =>
      expect(document.querySelector('[data-row="remote:60"]')).not.toBeNull(),
    );
    const viewport = document
      .querySelector('[data-row="remote:60"]')
      ?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (!viewport) throw new Error("no list viewport");
    return viewport;
  }

  // B's top is asserted before any store read, so without the hook the shared
  // node's 300 fails it first.
  it("a return to A lands A's offset on the node B scrolled", async () => {
    renderLive((repo) => <PullRequestsPanel repoPath={repo} />);
    const viewport = await viewportWithRows();
    viewport.scrollTop = 300;
    fireEvent.scroll(viewport);

    openRepo(B);
    // B's list draws into the same node, which B's visit starts at the top.
    await waitFor(() =>
      expect(document.querySelector('[data-row="remote:2"]')).not.toBeNull(),
    );
    expect(document.querySelector('[data-row="remote:3"]')).toBeNull();
    await waitFor(() => expect(viewport.scrollTop).toBe(0));
    viewport.scrollTop = 20;
    fireEvent.scroll(viewport);
    expect(st().listScroll.pulls).toBe(20);

    openRepo(A);
    await waitFor(() => expect(viewport.scrollTop).toBe(300));
    expect(st().listScroll.pulls).toBe(300);
  });

  it("an open from outside lands the top and aligns its row, not the stored offset", async () => {
    vi.mocked(forgePrView).mockImplementation(
      async (_repo, n) => ({ number: n, state: "OPEN" }) as PrDetails,
    );
    const scrolled: (string | null)[] = [];
    // The viewport's offset when each align began; the align then moves it to a row.
    const startedAt: number[] = [];
    const proto = Element.prototype;
    const original = Object.getOwnPropertyDescriptor(proto, "scrollIntoView");
    Object.defineProperty(proto, "scrollIntoView", {
      configurable: true,
      writable: true,
      value(this: Element) {
        scrolled.push(this.getAttribute("data-row"));
        const port = this.closest<HTMLElement>(
          '[data-slot="scroll-area-viewport"]',
        );
        if (!port) return;
        startedAt.push(port.scrollTop);
        port.scrollTop = 640;
        fireEvent.scroll(port);
      },
    });
    try {
      renderLive((repo) => <PullRequestsPanel repoPath={repo} />);
      const viewport = await viewportWithRows();
      viewport.scrollTop = 300;
      fireEvent.scroll(viewport);
      openRepo(B);
      await waitFor(() => expect(viewport.scrollTop).toBe(0));
      viewport.scrollTop = 20;
      fireEvent.scroll(viewport);

      act(() =>
        st().openPr({
          kind: "remote",
          repoPath: A,
          repoName: A,
          ref: "40",
          section: null,
        }),
      );
      await waitFor(() => expect(st().repoPath).toBe(A));
      await waitFor(() => expect(scrolled).toContain("remote:40"));
      expect(startedAt[scrolled.lastIndexOf("remote:40")]).toBe(0);
      // Later commits leave the row offset alone, in the DOM and the store.
      await act(async () => undefined);
      expect(viewport.scrollTop).toBe(640);
      expect(st().listScroll.pulls).toBe(640);
    } finally {
      if (original) Object.defineProperty(proto, "scrollIntoView", original);
      else Reflect.deleteProperty(proto, "scrollIntoView");
    }
  });
});

describe("the Tags list keeps its scroll per tab", () => {
  beforeEach(() => {
    scrollSetup(A);
    useUiStore.setState({ repoTab: "tags", listScroll: { tags: 300 } });
    vi.mocked(forgeStatus).mockResolvedValue({
      ...READY,
      implemented: { ...READY.implemented, releases: true },
    });
    vi.mocked(forgeReleaseList).mockResolvedValue(
      Array.from({ length: 60 }, (_, i) => ({
        tagName: `v${i}`,
        name: `Release ${i}`,
        publishedAt: "2026-11-01T10:00:00Z",
        isDraft: false,
        isPrerelease: false,
        isLatest: false,
      })) as never,
    );
  });
  afterEach(scrollTeardown);

  const viewport = () => {
    const port = document.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    );
    if (!port) throw new Error("no list viewport");
    return port;
  };

  it("restores over the release rows when the first tag read failed", async () => {
    vi.mocked(gitListTags).mockRejectedValue(new Error("tags unreadable"));
    renderLive((repo) => <TagsPanel repoPath={repo} />);
    await waitFor(() =>
      expect(document.querySelector('[data-row="v59"]')).not.toBeNull(),
    );
    await waitFor(() => expect(viewport().scrollTop).toBe(300));
  });

  it("restores nothing while the tag read is pending", async () => {
    vi.mocked(gitListTags).mockReturnValue(new Promise<never>(() => undefined));
    renderLive((repo) => <TagsPanel repoPath={repo} />);
    await waitFor(() => expect(forgeReleaseList).toHaveBeenCalled());
    await ticks(3);
    expect(viewport().scrollTop).toBe(0);
    expect(st().listScroll.tags).toBe(300);
  });
});

/** A's list, scrolled to 300 with a row far below selected, is left for B and
 *  back with both repositories' reads warm. Returns the shim's writes from the
 *  return on, and the list's scroller. */
async function virtualReturn(
  shims: ReturnType<typeof layoutShims>,
  rowsDrawn: (repo: string) => void,
  selectFar: () => void,
) {
  await waitFor(() => rowsDrawn(B));
  openRepo(A);
  await waitFor(() => rowsDrawn(A));
  shims.calls.length = 0;
  act(selectFar);
  // The reveal's own write, so a return that kept 300 is told from one the
  // reveal moved.
  await waitFor(() => expect(shims.calls.length).toBeGreaterThan(0));
  const scroller = shims.calls[0].el;
  expect(shims.calls.at(-1)?.top).toBeGreaterThan(1000);
  scroller.scrollTop = 300;
  fireEvent.scroll(scroller);
  await waitFor(() => expect(scroller.scrollTop).toBe(300));

  openRepo(B);
  await waitFor(() => rowsDrawn(B));
  shims.calls.length = 0;
  openRepo(A);
  await waitFor(() => rowsDrawn(A));
  await ticks(3);
  // The last connected element written: a remount can hand the list a new one.
  const live = shims.calls.filter((c) => c.el.isConnected).at(-1)?.el;
  return { scroller: live ?? scroller };
}

/** Clicks the last row the virtualizer drew, by its label's innermost element:
 *  the window runs past the viewport, so a pick there reveals it. */
function pickRow(label: (i: number) => string) {
  const leaves = [...document.body.querySelectorAll("*")].filter(
    (e) => e.childElementCount === 0,
  );
  for (let i = 199; i >= 0; i--) {
    const leaf = leaves.find((e) => e.textContent?.trim() === label(i));
    if (leaf) {
      act(() => fireEvent.click(leaf));
      return;
    }
  }
  throw new Error(`no row drawn for ${label(0)}`);
}

describe("the code TODOs list keeps its scroll per tab", () => {
  let shims: ReturnType<typeof layoutShims>;
  beforeEach(() => {
    shims = layoutShims();
    scrollSetup(B);
    useUiStore.setState({ repoTab: "code-todos" });
    vi.mocked(gitTodoScan).mockImplementation(async (repo) => ({
      // Ten items per file, so every eleventh row is a file header.
      items: Array.from({ length: 200 }, (_, i) => ({
        path: `${repo === A ? "a" : "b"}/file${Math.floor(i / 10)}.ts`,
        line: (i % 10) + 1,
        marker: "TODO",
        text: `${repo === A ? "A" : "B"} todo ${i}`,
      })),
      truncated: false,
    }));
  });
  afterEach(() => {
    scrollTeardown();
    shims.restore();
  });
  const drawn = (repo: string) =>
    expect(screen.getByText(`${repo === A ? "A" : "B"} todo 0`)).toBeTruthy();

  it("a return keeps the offset, and a later pick still reveals", async () => {
    renderLive((repo) => <CodeTodosPanel repoPath={repo} active />);
    const { scroller } = await virtualReturn(shims, drawn, () =>
      st().setSelectedTodo({
        path: "a/file18.ts",
        line: 5,
        marker: "TODO",
        text: "A todo 184",
      }),
    );
    expect(scroller.scrollTop).toBe(300);
    expect(shims.calls.map((c) => c.top)).toContain(300);

    const before = shims.calls.length;
    pickRow((i) => `A todo ${i}`);
    await waitFor(() => expect(shims.calls.length).toBeGreaterThan(before));
  });
});

describe("History's commit list keeps its scroll per tab", () => {
  /** The store's commit as a restored place sets it: no pick, and no reveal armed. */
  const setCommit = (hash: string) =>
    useUiStore.setState({ selectedCommitHash: hash, commitPicks: null });
  let shims: ReturnType<typeof layoutShims>;
  const hashOf = (repo: string, i: number) =>
    `${repo === A ? "a" : "b"}${String(i).padStart(39, "0")}`;
  beforeEach(() => {
    shims = layoutShims();
    scrollSetup(B);
    useUiStore.setState({ repoTab: "history" });
    vi.mocked(gitLog).mockImplementation(async (repo, _limit, skip, q) =>
      q || skip
        ? []
        : Array.from({ length: 150 }, (_, i) => ({
            hash: hashOf(repo, i),
            subject: `${repo === A ? "A" : "B"} commit ${i}`,
            author: "Ada",
            authorEmail: "",
            date: "2026-11-01T10:00:00Z",
            committerDate: "2026-11-01T10:00:00Z",
            tags: [],
            isMerge: false,
          })),
    );
  });
  afterEach(() => {
    scrollTeardown();
    shims.restore();
  });
  const drawn = (repo: string) =>
    expect(screen.getByText(`${repo === A ? "A" : "B"} commit 0`)).toBeTruthy();

  it("a return keeps the offset, and a later pick still reveals", async () => {
    renderLive((repo) => <HistoryPanel repoPath={repo} />);
    const { scroller } = await virtualReturn(shims, drawn, () =>
      setCommit(hashOf(A, 140)),
    );
    expect(scroller.scrollTop).toBe(300);
    expect(shims.calls.map((c) => c.top)).toContain(300);

    const before = shims.calls.length;
    pickRow((i) => `A commit ${i}`);
    await waitFor(() => expect(shims.calls.length).toBeGreaterThan(before));
  });

  /** History in a TabPanel shown only while History is the store's tab, as
   *  RepositoryView mounts it, so a return that lands on another tab leaves the
   *  list's pass to History's first show. */
  function ShownOnHistory({ repo }: { repo: string }) {
    const shown = useUiStore((s) => s.repoTab === "history");
    return (
      <TabPanel active={shown}>
        <HistoryPanel repoPath={repo} />
      </TabPanel>
    );
  }

  /** A's list scrolled to 300 with row 140 selected, left on Changes for B and back:
   *  the return lands on Changes, so History has not shown in A's new visit yet. */
  async function returnOnChanges() {
    const client = renderLive((repo) => <ShownOnHistory repo={repo} />);
    await waitFor(() => drawn(B));
    openRepo(A);
    act(() => st().setRepoTab("history"));
    await waitFor(() => drawn(A));
    shims.calls.length = 0;
    act(() => setCommit(hashOf(A, 140)));
    await waitFor(() => expect(shims.calls.length).toBeGreaterThan(0));
    const scroller = shims.calls[0].el;
    scroller.scrollTop = 300;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(st().listScroll.history).toBe(300));
    act(() => st().setRepoTab("changes"));

    openRepo(B);
    await waitFor(() => drawn(B));
    openRepo(A);
    await waitFor(() => expect(st().repoPath).toBe(A));
    await ticks(3);
    expect(st().repoTab).toBe("changes");
    expect(st().selectedCommitHash).toBe(hashOf(A, 140));
    expect(st().listScroll.history).toBe(300);
    shims.calls.length = 0;
    return client;
  }

  /** The list scrolled far from 300 to the opened row: jsdom fires no scroll event
   *  for the write, so one is sent, which the list records and the virtualizer draws
   *  the window from; the row is then drawn inside the 600px viewport. */
  async function expectRevealed(hash: string) {
    const writtenPort = () =>
      shims.calls.filter((c) => c.el.isConnected).at(-1)?.el;
    await waitFor(() => expect(writtenPort()?.scrollTop).toBeGreaterThan(1000));
    const port = writtenPort();
    if (!port) throw new Error("no scroll write after the open");
    // Read before the event: the redraw it causes measures rows, and the
    // virtualizer's adjustment for them fires no event in jsdom.
    const revealedAt = port.scrollTop;
    act(() => fireEvent.scroll(port));
    expect(st().listScroll.history).toBe(revealedAt);
    expect(st().pendingCommitReveal).toBeNull();
    await waitFor(() => {
      const row = port.querySelector<HTMLElement>(`[data-hash="${hash}"]`);
      if (!row) throw new Error("the opened row is not drawn");
      const start = Number(
        /translateY\((\d+)px\)/.exec(row.style.transform)?.[1],
      );
      expect(start).toBeGreaterThanOrEqual(port.scrollTop - 1);
      expect(start + 32).toBeLessThanOrEqual(port.scrollTop + 600 + 1);
    });
  }

  it("an explicit open on History's first show of a visit reveals its row", async () => {
    await returnOnChanges();
    act(() => st().openCommit(hashOf(A, 100)));
    await expectRevealed(hashOf(A, 100));
  });

  it("re-opening the already-selected commit on History's first show reveals it", async () => {
    await returnOnChanges();
    act(() => st().openCommit(hashOf(A, 140)));
    await expectRevealed(hashOf(A, 140));
  });

  // The skeleton's commit mounts the scroller and the rows together, so the rows'
  // first effects run before the list has a scroll element.
  it("an explicit open while History's log loads reveals its row once the list mounts", async () => {
    const client = await returnOnChanges();
    let land: (v: void) => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      land = resolve;
    });
    const loaded = vi.mocked(gitLog).getMockImplementation();
    vi.mocked(gitLog).mockImplementation(async (...args) => {
      await held;
      return loaded ? loaded(...args) : [];
    });
    act(() => client.removeQueries({ queryKey: repoKeys.log(A) }));

    act(() => st().openCommit(hashOf(A, 100)));
    await screen.findByText("Loading commits…");
    expect(st().pendingCommitReveal).toBe(hashOf(A, 100));
    await act(async () => land());
    await expectRevealed(hashOf(A, 100));
  });

  it("an ordinary first show after the return keeps the offset, the selected row off screen", async () => {
    await returnOnChanges();
    act(() => st().setRepoTab("history"));
    await ticks(3);
    const port = shims.calls.filter((c) => c.el.isConnected).at(-1)?.el;
    expect(port?.scrollTop).toBe(300);
    expect(shims.calls.at(-1)?.top).toBe(300);
    expect(st().listScroll.history).toBe(300);
    expect(st().selectedCommitHash).toBe(hashOf(A, 140));
  });
});

describe("the Changes list keeps its scroll per tab", () => {
  let shims: ReturnType<typeof layoutShims>;
  const fileOf = (repo: string, i: number) =>
    `${repo === A ? "a" : "b"}${String(i).padStart(3, "0")}.ts`;
  beforeEach(() => {
    shims = layoutShims();
    scrollSetup(B);
    useUiStore.setState({ repoTab: "changes" });
    vi.mocked(gitStatus).mockImplementation(
      async (repo) =>
        ({
          branch: {},
          entries: Array.from({ length: 150 }, (_, i) => ({
            path: fileOf(repo, i),
            staged: null,
            unstaged: "modified",
          })),
        }) as never,
    );
  });
  afterEach(() => {
    scrollTeardown();
    shims.restore();
  });
  const drawn = (repo: string) =>
    expect(screen.getByText(fileOf(repo, 0))).toBeTruthy();

  it("a return keeps the offset, and a later pick still reveals", async () => {
    renderLive((repo) => <ChangesPanel repoPath={repo} active />);
    const { scroller } = await virtualReturn(shims, drawn, () =>
      st().selectFile({
        path: fileOf(A, 140),
        staged: false,
        untracked: false,
      }),
    );
    expect(scroller.scrollTop).toBe(300);
    expect(shims.calls.map((c) => c.top)).toContain(300);

    // A pick through the store: a jsdom click on a drawn file row moved no
    // cursor scroll here.
    const before = shims.calls.length;
    act(() =>
      st().selectFile({ path: fileOf(A, 60), staged: false, untracked: false }),
    );
    await waitFor(() => expect(shims.calls.length).toBeGreaterThan(before));
  });
});

describe("every list key has a per-tab case", () => {
  it("each key of DEFAULT_LIST_FILTERS was exercised by a case above", () => {
    const missing = Object.keys(DEFAULT_LIST_FILTERS).filter(
      (k) => !covered.has(k),
    );
    expect(missing).toEqual([]);
    expect(covered.size).toBe(Object.keys(DEFAULT_LIST_FILTERS).length);
  });
});
