import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssuesPanel } from "@/features/issues/IssuesPanel";
import {
  DEFAULT_CONVERSATION_FILTER_PREFS,
  loadConversationFilterPrefs,
} from "@/lib/conversation-filters/store";
import {
  forgeIssueListPage,
  forgeIssueView,
  forgeStatus,
  gitRemotes,
} from "@/lib/git/api";
import { repoKeys } from "@/lib/git/queries";
import type { ForgeImplemented, ForgeStatus } from "@/lib/git/types";
import { listLocalIssues } from "@/lib/issues/local";
import {
  jiraIssueCreate,
  jiraIssueList,
  jiraIssueView,
  jiraPermissions,
} from "@/lib/jira/api";
import {
  jiraIssueDetailOptions,
  jiraLinkOptions,
  useJiraCreateIssue,
} from "@/lib/jira/queries";
import { getJiraLink, type JiraLink } from "@/lib/jira/store";
import type {
  JiraIssueDetails,
  JiraIssueInfo,
  JiraPermissions,
  JiraStatusCategory,
} from "@/lib/jira/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { recordScrolls, restoreScrolls } from "./record-scrolls";

// The Issues list's align for a Jira issue opened from outside the list: the
// panel reads the issue's detail, moves the shared Open/Closed tab by its status
// category and scrolls to its row in the Jira section. The opens arm through the
// store here; the callers' own wiring is pinned with each caller.

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/conversation-filters/store", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/conversation-filters/store")>();
  return {
    ...actual,
    loadConversationFilterPrefs: vi.fn(actual.loadConversationFilterPrefs),
  };
});
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  forgeIssueListPage: vi.fn(),
  forgeIssueView: vi.fn(),
  gitRemotes: vi.fn(),
}));
vi.mock("@/lib/issues/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/issues/local")>()),
  listLocalIssues: vi.fn(),
}));
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(),
}));
vi.mock("@/lib/jira/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/api")>()),
  jiraIssueCreate: vi.fn(),
  jiraIssueList: vi.fn(),
  jiraIssueView: vi.fn(),
  jiraPermissions: vi.fn(),
}));
// The hosted create dialogs only read the drafter's running flag; nothing
// generates.
vi.mock("@/features/issues/useGenerateIssueDraft", () => ({
  useGenerateIssueDraft: () => ({
    generate: vi.fn(async () => undefined),
    cancel: vi.fn(),
    generating: false,
  }),
}));

const REPO = "C:/repo";
const SITE = "acme.atlassian.net";
const LINK: JiraLink = {
  siteHost: SITE,
  projectKey: "PROJ",
  projectName: "Project",
};
const st = () => useUiStore.getState();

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
  // Only the list read: every side read stays gated off.
  implemented: { issues: true } as ForgeImplemented,
};

function jiraRow(
  key: string,
  statusCategory: JiraStatusCategory,
): JiraIssueInfo {
  return {
    key,
    summary: `Summary ${key}`,
    statusName: statusCategory === "done" ? "Done" : "In Progress",
    statusCategory,
    issueTypeName: "Task",
    issueTypeIconUrl: "",
    priorityName: "Medium",
    assignee: null,
    labels: [],
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    url: `https://${SITE}/browse/${key}`,
    storyPoints: null,
    sprintName: null,
    sprintState: null,
    parent: null,
    components: [],
    fixVersions: [],
  };
}

const details = (key: string, statusCategory: JiraStatusCategory) =>
  jiraRow(key, statusCategory) as JiraIssueDetails;

type JiraState = "open" | "closed";

/** Per state, the list read's answers in order; the last one repeats. */
function answerLists(pages: Record<JiraState, JiraIssueInfo[][]>) {
  const calls: Record<JiraState, number> = { open: 0, closed: 0 };
  vi.mocked(jiraIssueList).mockImplementation(
    async (_site, _project, state) => {
      const s: JiraState = state === "closed" ? "closed" : "open";
      const list = pages[s];
      const n = Math.min(calls[s]++, list.length - 1);
      return list[n] ?? [];
    },
  );
}

/** Answers each Open read `n` with `immediate[n]` at once, and any other only
 *  when `answer(n, rows)` runs; Closed reads answer empty. The stamp is strict,
 *  so a re-read a test waits on is answered after a real tick. */
function deferOpenReads(immediate: Record<number, JiraIssueInfo[]>) {
  const waiting: ((rows: JiraIssueInfo[]) => void)[] = [];
  let calls = 0;
  vi.mocked(jiraIssueList).mockImplementation(async (_s, _p, state) => {
    if (state === "closed") return [];
    const n = calls++;
    const now = immediate[n];
    if (now) return now;
    return new Promise<JiraIssueInfo[]>((resolve) => {
      waiting[n] = resolve;
    });
  });
  return {
    answer: (n: number, rows: JiraIssueInfo[]) =>
      act(async () => {
        const resolve = waiting[n];
        if (!resolve) throw new Error(`open read ${n} is not waiting`);
        resolve(rows);
      }),
  };
}

/** Every detail read answers at once under its requested key. */
function answerDetail(statusCategory: JiraStatusCategory) {
  vi.mocked(jiraIssueView).mockImplementation(async (_site, key) =>
    details(key, statusCategory),
  );
}

/** The detail read answers or fails only when the test says so. */
function deferDetail() {
  let answer!: (d: JiraIssueDetails) => void;
  let fail!: (e: unknown) => void;
  vi.mocked(jiraIssueView).mockImplementation(
    () =>
      new Promise<JiraIssueDetails>((resolve, reject) => {
        answer = resolve;
        fail = reject;
      }),
  );
  return {
    answer: (key: string, statusCategory: JiraStatusCategory) =>
      act(async () => answer(details(key, statusCategory))),
    fail: () => act(async () => fail({ kind: "network", message: "offline" })),
  };
}

/** Holds the filter prefs read, which the remote list read waits on, until
 *  `release` answers the defaults; later reads answer at once. */
function holdPrefs() {
  const waiting: (() => void)[] = [];
  vi.mocked(loadConversationFilterPrefs).mockImplementation(
    () =>
      new Promise((resolve) => {
        waiting.push(() => resolve(DEFAULT_CONVERSATION_FILTER_PREFS));
      }),
  );
  return {
    started: () => waiting.length > 0,
    release: () =>
      act(async () => {
        vi.mocked(loadConversationFilterPrefs).mockResolvedValue(
          DEFAULT_CONVERSATION_FILTER_PREFS,
        );
        for (const resolve of waiting) resolve();
      }),
  };
}

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ view: "repo", repoPath: REPO, repoTab: "issues" });
  vi.mocked(loadSettings).mockResolvedValue({
    ...DEFAULT_SETTINGS,
    recentRepos: [
      {
        path: REPO,
        name: "repo",
        lastOpenedAt: "2026-01-01T00:00:00Z",
        provider: "github",
      },
    ],
  });
  vi.mocked(forgeStatus).mockResolvedValue(READY);
  vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
  vi.mocked(listLocalIssues).mockResolvedValue([]);
  vi.mocked(forgeIssueView).mockImplementation(
    () => new Promise(() => undefined),
  );
  vi.mocked(forgeIssueListPage).mockResolvedValue({ rows: [], capped: false });
  vi.mocked(getJiraLink).mockResolvedValue(LINK);
  vi.mocked(jiraPermissions).mockResolvedValue({
    createIssues: false,
  } as JiraPermissions);
  answerLists({ open: [[]], closed: [[]] });
  // Unanswered unless a test answers it.
  vi.mocked(jiraIssueView).mockImplementation(
    () => new Promise(() => undefined),
  );
});

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  for (const fn of [
    forgeIssueListPage,
    forgeIssueView,
    forgeStatus,
    listLocalIssues,
    getJiraLink,
    jiraIssueCreate,
    jiraIssueList,
    jiraIssueView,
    jiraPermissions,
    loadConversationFilterPrefs,
  ])
    vi.mocked(fn).mockReset();
  restoreScrolls();
  useUiStore.setState(useUiStore.getInitialState(), true);
});

const armed = () => st().pendingIssueAlign;
/** Real macrotask turns: react-query notifies its observers on a timer, which
 *  a microtask-only `act` never reaches. */
const ticks = async (n = 6) => {
  for (let i = 0; i < n; i++)
    await act(() => new Promise((r) => setTimeout(r, 0)));
};
const jiraListCalls = (state: JiraState) =>
  vi.mocked(jiraIssueList).mock.calls.filter((c) => c[2] === state).length;
const pick = (user: ReturnType<typeof userEvent.setup>, name: string) =>
  user.click(
    within(screen.getByRole("group", { name: "Issue state" })).getByRole(
      "button",
      { name },
    ),
  );
const arm = (key: string) =>
  act(() => st().selectIssueWithAlign({ kind: "jira", id: key }));
const detailKey = (key: string) =>
  jiraIssueDetailOptions(REPO, SITE, key).queryKey;

/** `staleTime` sets the client's default for every query. */
function renderPanel(seed?: (client: QueryClient) => void, staleTime?: number) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime } },
  });
  seed?.(client);
  render(
    <QueryClientProvider client={client}>
      <IssuesPanel repoPath={REPO} />
    </QueryClientProvider>,
  );
  return client;
}

/** Starts on Closed so that tab's page is cached, then picks Open: the list
 *  ends on Open with both pages younger than their stale time. */
async function cacheClosedThenOpen(user: ReturnType<typeof userEvent.setup>) {
  st().setIssueListState(REPO, "closed");
  const client = renderPanel();
  await waitFor(() => expect(jiraListCalls("closed")).toBe(1));
  await ticks();
  await pick(user, "Open");
  await waitFor(() => expect(jiraListCalls("open")).toBe(1));
  await ticks();
  return client;
}

describe("a Jira issue opened from outside the list", () => {
  it("a Done issue opened with the list on Open moves to Closed and scrolls to its row", async () => {
    const scrolled = recordScrolls();
    answerDetail("done");
    answerLists({ open: [[]], closed: [[jiraRow("PROJ-7", "done")]] });
    renderPanel();
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("closed");
    await waitFor(() => expect(scrolled).toContain("jira:PROJ-7"));
  });

  it.each(["indeterminate", "new", ""] as const)(
    "an open issue (category %j) opened with the list on Closed moves to Open",
    async (category) => {
      const scrolled = recordScrolls();
      answerDetail(category);
      answerLists({ open: [[jiraRow("PROJ-7", category)]], closed: [[]] });
      st().setIssueListState(REPO, "closed");
      renderPanel();
      await waitFor(() => expect(jiraListCalls("closed")).toBe(1));
      await ticks();
      await arm("PROJ-7");
      await waitFor(() => expect(armed()).toBe(false));
      expect(st().listFilters.issueState).toBe("open");
      await waitFor(() => expect(scrolled).toContain("jira:PROJ-7"));
    },
  );

  it("a cached state never settles while its read is in flight", async () => {
    const detail = deferDetail();
    // A cached answer minted before the arm, contradicting Jira.
    renderPanel((c) =>
      c.setQueryData(detailKey("PROJ-7"), details("PROJ-7", "done")),
    );
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await ticks();
    await arm("PROJ-7");
    await ticks();
    expect(armed()).toBe(true);
    expect(jiraIssueView).toHaveBeenCalledTimes(1);
    expect(jiraIssueView).toHaveBeenCalledWith(SITE, "PROJ-7");
    expect(st().listFilters.issueState).toBe("open");
    await detail.answer("PROJ-7", "indeterminate");
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("open");
  });

  it("the arm reads even when the client keeps data fresh", async () => {
    answerDetail("indeterminate");
    // Guards a client default that would serve the cached state unread.
    renderPanel(
      (c) => c.setQueryData(detailKey("PROJ-7"), details("PROJ-7", "done")),
      60_000,
    );
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await ticks();
    await arm("PROJ-7");
    await ticks();
    expect(jiraIssueView).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("open");
  });

  it("settles nothing from a cached state while its read is paused offline", async () => {
    answerDetail("indeterminate");
    renderPanel((c) =>
      c.setQueryData(detailKey("PROJ-7"), details("PROJ-7", "done")),
    );
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await ticks();
    act(() => onlineManager.setOnline(false));
    await arm("PROJ-7");
    await ticks();
    expect(armed()).toBe(true);
    expect(jiraIssueView).not.toHaveBeenCalled();
    expect(st().listFilters.issueState).toBe("open");
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(armed()).toBe(false));
    expect(jiraIssueView).toHaveBeenCalledTimes(1);
    expect(st().listFilters.issueState).toBe("open");
  });

  it("reads nothing and settles nothing off the Issues tab, then settles once it is shown", async () => {
    answerDetail("indeterminate");
    useUiStore.setState({ repoTab: "pulls" });
    renderPanel((c) =>
      c.setQueryData(detailKey("PROJ-7"), details("PROJ-7", "done")),
    );
    await ticks();
    await arm("PROJ-7");
    await ticks();
    expect(jiraIssueView).not.toHaveBeenCalled();
    expect(armed()).toBe(true);
    act(() => useUiStore.setState({ repoTab: "issues" }));
    await waitFor(() => expect(armed()).toBe(false));
    expect(jiraIssueView).toHaveBeenCalledWith(SITE, "PROJ-7");
    expect(st().listFilters.issueState).toBe("open");
  });

  it("reads nothing while the link read is unanswered, and settles once it answers", async () => {
    answerDetail("done");
    let answerLink!: (link: JiraLink | null) => void;
    vi.mocked(getJiraLink).mockImplementation(
      () =>
        new Promise<JiraLink | null>((resolve) => {
          answerLink = resolve;
        }),
    );
    renderPanel();
    await ticks();
    await arm("PROJ-7");
    await ticks();
    expect(jiraIssueView).not.toHaveBeenCalled();
    expect(armed()).toBe(true);
    await act(async () => answerLink(LINK));
    await waitFor(() => expect(armed()).toBe(false));
    expect(jiraIssueView).toHaveBeenCalledWith(SITE, "PROJ-7");
    expect(st().listFilters.issueState).toBe("closed");
  });

  it("a link that couldn't be read keeps the align armed, and settles it once it is", async () => {
    answerDetail("done");
    vi.mocked(getJiraLink).mockRejectedValue(new Error("held"));
    const client = renderPanel();
    await ticks();
    await arm("PROJ-7");
    await ticks();
    expect(armed()).toBe(true);
    vi.mocked(getJiraLink).mockResolvedValue(LINK);
    await act(() =>
      client.refetchQueries({ queryKey: jiraLinkOptions(REPO).queryKey }),
    );
    await waitFor(() => expect(armed()).toBe(false));
    expect(jiraIssueView).toHaveBeenCalledWith(SITE, "PROJ-7");
    expect(st().listFilters.issueState).toBe("closed");
  });

  it("an unlinked repository disarms and keeps the tab", async () => {
    answerDetail("done");
    vi.mocked(getJiraLink).mockResolvedValue(null);
    renderPanel();
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(armed()).toBe(false));
    await ticks();
    expect(st().listFilters.issueState).toBe("open");
    expect(jiraIssueView).not.toHaveBeenCalled();
  });

  it("stays armed through a failed read, and a later read of the same key settles it", async () => {
    const detail = deferDetail();
    const client = renderPanel();
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await ticks();
    await arm("PROJ-7");
    await ticks();
    expect(armed()).toBe(true);
    expect(jiraIssueView).toHaveBeenCalledTimes(1);
    await detail.fail();
    await ticks();
    expect(armed()).toBe(true);
    expect(st().listFilters.issueState).toBe("open");
    const later = deferDetail();
    await act(async () => {
      void client.refetchQueries({ queryKey: detailKey("PROJ-7") });
    });
    await waitFor(() => expect(jiraIssueView).toHaveBeenCalledTimes(2));
    await later.answer("PROJ-7", "done");
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("closed");
  });

  // `MY_PROJ-99` contains the linked key once the scan allows its underscore.
  it.each(["OTHER-3", "MY_PROJ-99"])(
    "another project's key %s disarms and reads nothing",
    async (key) => {
      answerDetail("done");
      renderPanel();
      await waitFor(() => expect(jiraListCalls("open")).toBe(1));
      await ticks();
      await arm(key);
      await waitFor(() => expect(armed()).toBe(false));
      await ticks();
      expect(jiraIssueView).not.toHaveBeenCalled();
      expect(st().listFilters.issueState).toBe("open");
    },
  );

  it("a moved settle re-reads the landing tab's cached list once, and the scroll waits for it; the departed tab reads again on the user's pick", async () => {
    const scrolled = recordScrolls();
    answerDetail("done");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let closedCalls = 0;
    vi.mocked(jiraIssueList).mockImplementation(async (_s, _p, state) => {
      if (state !== "closed") return [];
      closedCalls += 1;
      if (closedCalls === 1) return [];
      await held;
      return [jiraRow("PROJ-7", "done")];
    });
    const user = userEvent.setup();
    await cacheClosedThenOpen(user);
    await arm("PROJ-7");
    await waitFor(() => expect(st().listFilters.issueState).toBe("closed"));
    await waitFor(() => expect(jiraListCalls("closed")).toBe(2));
    await ticks();
    expect(scrolled).not.toContain("jira:PROJ-7");
    await act(async () => release());
    await waitFor(() => expect(scrolled).toContain("jira:PROJ-7"));
    await ticks();
    expect(jiraListCalls("closed")).toBe(2);
    // The Open page is younger than its stale time; the settle marked it stale.
    const before = jiraListCalls("open");
    await pick(user, "Open");
    await waitFor(() => expect(jiraListCalls("open")).toBe(before + 1));
  });

  it("a settle that moves the tab re-reads the landing list though the departing page lists the issue under the landing category", async () => {
    recordScrolls();
    answerDetail("done");
    // The Open page already files PROJ-7 as done, as after an optimistic
    // transition; the Closed page was cached without it.
    answerLists({
      open: [[jiraRow("PROJ-7", "done")]],
      closed: [[], [jiraRow("PROJ-7", "done")]],
    });
    const user = userEvent.setup();
    await cacheClosedThenOpen(user);
    await arm("PROJ-7");
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("closed");
    await waitFor(() => expect(jiraListCalls("closed")).toBe(2));
  });

  it("a settle that keeps the tab scrolls to the row and re-reads nothing while the page lists the issue", async () => {
    const scrolled = recordScrolls();
    answerDetail("indeterminate");
    answerLists({ open: [[jiraRow("PROJ-7", "indeterminate")]], closed: [[]] });
    renderPanel();
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(scrolled).toContain("jira:PROJ-7"));
    await ticks();
    expect(jiraListCalls("open")).toBe(1);
    expect(armed()).toBe(false);
    expect(st().listFilters.issueState).toBe("open");
  });

  // A just-created issue: the active page predates it, and only the landing
  // re-read reads an active list (the mark-only pass reads nothing).
  it("a settle that keeps the tab re-reads the list once when the loaded page lacks the issue, and scrolls once that read lists it", async () => {
    const scrolled = recordScrolls();
    answerDetail("indeterminate");
    answerLists({
      open: [[], [jiraRow("PROJ-7", "indeterminate")]],
      closed: [[]],
    });
    renderPanel();
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("open");
    await waitFor(() => expect(jiraListCalls("open")).toBe(2));
    await waitFor(() => expect(scrolled).toContain("jira:PROJ-7"));
    expect(jiraListCalls("closed")).toBe(0);
  });

  it("a settle that keeps the tab re-reads when the loaded page lists the issue under the other category", async () => {
    recordScrolls();
    answerDetail("indeterminate");
    answerLists({
      open: [[jiraRow("PROJ-7", "done")], [jiraRow("PROJ-7", "indeterminate")]],
      closed: [[]],
    });
    renderPanel();
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("open");
    await waitFor(() => expect(jiraListCalls("open")).toBe(2));
  });

  it("a settle that keeps the tab re-reads when the loaded page lists only other issues", async () => {
    recordScrolls();
    answerDetail("indeterminate");
    answerLists({
      open: [
        [jiraRow("PROJ-9", "indeterminate")],
        [jiraRow("PROJ-7", "indeterminate")],
      ],
      closed: [[]],
    });
    renderPanel();
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("open");
    await waitFor(() => expect(jiraListCalls("open")).toBe(2));
  });

  // Jira may answer a moved issue's old key with the issue under its new key.
  it.each([
    { answered: "OTHER-7", tab: "open" },
    { answered: "PROJ-4", tab: "open" },
    { answered: "proj-3", tab: "closed" },
  ])(
    "an answer under the key $answered lands the list on $tab",
    async ({ answered, tab }) => {
      vi.mocked(jiraIssueView).mockResolvedValue(details(answered, "done"));
      renderPanel();
      await waitFor(() => expect(jiraListCalls("open")).toBe(1));
      await ticks();
      await arm("PROJ-3");
      await waitFor(() => expect(armed()).toBe(false));
      expect(st().listFilters.issueState).toBe(tab);
    },
  );

  // Jira's search lags a create by seconds; the list mock never catches up.
  it.each(["open", "closed"] as const)(
    "a created issue the list never returns is drawn and scrolled to after it opens (list on %s)",
    async (tab) => {
      const scrolled = recordScrolls();
      answerDetail("new");
      answerLists({
        open: [[jiraRow("PROJ-9", "indeterminate")]],
        closed: [[]],
      });
      st().setIssueListState(REPO, tab);
      const client = renderPanel();
      await waitFor(() => expect(jiraListCalls(tab)).toBe(1));
      await ticks();
      vi.mocked(jiraIssueCreate).mockResolvedValueOnce({
        key: "PROJ-12",
        url: `https://${SITE}/browse/PROJ-12`,
      });
      const { result } = renderHook(() => useJiraCreateIssue(REPO, LINK), {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      });
      await act(() =>
        result.current.mutateAsync({ issueTypeId: "10001", summary: "New" }),
      );
      await arm("PROJ-12");
      await waitFor(() => expect(scrolled).toContain("jira:PROJ-12"));
      expect(st().listFilters.issueState).toBe("open");
    },
  );

  // The remote section sits above the Jira section, so its first page moves
  // a Jira row already on screen.
  it("a Jira row's scroll waits for the remote list's first load, then scrolls once", async () => {
    const scrolled = recordScrolls();
    answerDetail("indeterminate");
    answerLists({ open: [[jiraRow("PROJ-7", "indeterminate")]], closed: [[]] });
    const pending: (() => void)[] = [];
    vi.mocked(forgeIssueListPage).mockImplementation(
      () =>
        new Promise((resolve) => {
          pending.push(() => resolve({ rows: [], capped: false }));
        }),
    );
    renderPanel();
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await waitFor(() => expect(forgeIssueListPage).toHaveBeenCalled());
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(armed()).toBe(false));
    await ticks();
    expect(scrolled).not.toContain("jira:PROJ-7");
    await act(async () => {
      for (const release of pending) release();
    });
    await waitFor(() => expect(scrolled).toContain("jira:PROJ-7"));
    await ticks();
    expect(scrolled.filter((r) => r === "jira:PROJ-7")).toHaveLength(1);
  });

  // The departing tab's remote page stands in as a placeholder while the
  // landing tab's first page loads.
  it("a Jira row's scroll after a tab move waits for the landing tab's remote page behind a placeholder", async () => {
    const scrolled = recordScrolls();
    answerDetail("done");
    answerLists({ open: [[]], closed: [[jiraRow("PROJ-7", "done")]] });
    const pending: (() => void)[] = [];
    vi.mocked(forgeIssueListPage).mockImplementation(async (_r, state) => {
      if (state !== "closed") return { rows: [], capped: false };
      return new Promise((resolve) => {
        pending.push(() => resolve({ rows: [], capped: false }));
      });
    });
    renderPanel();
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(st().listFilters.issueState).toBe("closed"));
    await waitFor(() => expect(armed()).toBe(false));
    await waitFor(() => expect(pending.length).toBeGreaterThan(0));
    await waitFor(() =>
      expect(document.querySelector('[data-row="jira:PROJ-7"]')).not.toBeNull(),
    );
    await ticks();
    expect(scrolled).not.toContain("jira:PROJ-7");
    await act(async () => {
      for (const release of pending) release();
    });
    await waitFor(() => expect(scrolled).toContain("jira:PROJ-7"));
    await ticks();
    expect(scrolled.filter((r) => r === "jira:PROJ-7")).toHaveLength(1);
  });

  it("a Jira landing read without the row retires the scroll while the remote first load is held", async () => {
    const scrolled = recordScrolls();
    answerDetail("indeterminate");
    const open = deferOpenReads({
      0: [],
      2: [jiraRow("PROJ-7", "indeterminate")],
    });
    const pending: (() => void)[] = [];
    vi.mocked(forgeIssueListPage).mockImplementation(
      () =>
        new Promise((resolve) => {
          pending.push(() => resolve({ rows: [], capped: false }));
        }),
    );
    const client = renderPanel();
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await waitFor(() => expect(forgeIssueListPage).toHaveBeenCalled());
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(armed()).toBe(false));
    await waitFor(() => expect(jiraListCalls("open")).toBe(2));
    await ticks();
    await open.answer(1, []);
    await ticks();
    await act(async () => {
      void client.refetchQueries({ queryKey: ["repo", REPO, "jira-issues"] });
    });
    await waitFor(() =>
      expect(document.querySelector('[data-row="jira:PROJ-7"]')).not.toBeNull(),
    );
    await ticks();
    await act(async () => {
      for (const release of pending) release();
    });
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .findAll({ queryKey: repoKeys.issueList(REPO) })
          .some((q) => q.state.status === "success"),
      ).toBe(true),
    );
    await ticks();
    expect(scrolled).not.toContain("jira:PROJ-7");
  });

  it("a collapsed remote section does not hold a Jira row's scroll", async () => {
    const scrolled = recordScrolls();
    const settings = await loadSettings();
    vi.mocked(loadSettings).mockResolvedValue({
      ...settings,
      collapsedConversationSections: ["issues:remote"],
    });
    answerDetail("indeterminate");
    answerLists({ open: [[jiraRow("PROJ-7", "indeterminate")]], closed: [[]] });
    vi.mocked(forgeIssueListPage).mockImplementation(
      () => new Promise(() => undefined),
    );
    renderPanel();
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await waitFor(() => expect(forgeIssueListPage).toHaveBeenCalled());
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(armed()).toBe(false));
    await waitFor(() => expect(scrolled).toContain("jira:PROJ-7"));
  });

  // The remote read waits on the prefs, then loads above the Jira section.
  it("a Jira row's scroll waits while the filter prefs are unread, then for the remote first load", async () => {
    const scrolled = recordScrolls();
    const prefs = holdPrefs();
    answerDetail("indeterminate");
    answerLists({ open: [[jiraRow("PROJ-7", "indeterminate")]], closed: [[]] });
    const pending: (() => void)[] = [];
    vi.mocked(forgeIssueListPage).mockImplementation(
      () =>
        new Promise((resolve) => {
          pending.push(() => resolve({ rows: [], capped: false }));
        }),
    );
    renderPanel();
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await waitFor(() => expect(forgeStatus).toHaveBeenCalled());
    await waitFor(() => expect(prefs.started()).toBe(true));
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(armed()).toBe(false));
    await waitFor(() =>
      expect(document.querySelector('[data-row="jira:PROJ-7"]')).not.toBeNull(),
    );
    await ticks();
    expect(forgeIssueListPage).not.toHaveBeenCalled();
    expect(scrolled).not.toContain("jira:PROJ-7");
    await prefs.release();
    await waitFor(() => expect(forgeIssueListPage).toHaveBeenCalled());
    await ticks();
    expect(scrolled).not.toContain("jira:PROJ-7");
    await act(async () => {
      for (const release of pending) release();
    });
    await waitFor(() => expect(scrolled).toContain("jira:PROJ-7"));
    await ticks();
    expect(scrolled.filter((r) => r === "jira:PROJ-7")).toHaveLength(1);
  });

  it("a forge that is not ready holds no Jira row's scroll while the filter prefs are unread", async () => {
    const scrolled = recordScrolls();
    const prefs = holdPrefs();
    vi.mocked(forgeStatus).mockResolvedValue({
      ...READY,
      authenticated: false,
    });
    answerDetail("indeterminate");
    answerLists({ open: [[jiraRow("PROJ-7", "indeterminate")]], closed: [[]] });
    renderPanel();
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await waitFor(() => expect(forgeStatus).toHaveBeenCalled());
    await waitFor(() => expect(prefs.started()).toBe(true));
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(armed()).toBe(false));
    await waitFor(() => expect(scrolled).toContain("jira:PROJ-7"));
    expect(prefs.started()).toBe(true);
    expect(forgeIssueListPage).not.toHaveBeenCalled();
  });

  it("a collapsed remote section holds no Jira row's scroll while the filter prefs are unread", async () => {
    const scrolled = recordScrolls();
    const prefs = holdPrefs();
    const settings = await loadSettings();
    vi.mocked(loadSettings).mockResolvedValue({
      ...settings,
      collapsedConversationSections: ["issues:remote"],
    });
    answerDetail("indeterminate");
    answerLists({ open: [[jiraRow("PROJ-7", "indeterminate")]], closed: [[]] });
    renderPanel();
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await waitFor(() => expect(forgeStatus).toHaveBeenCalled());
    await waitFor(() => expect(prefs.started()).toBe(true));
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(armed()).toBe(false));
    await waitFor(() => expect(scrolled).toContain("jira:PROJ-7"));
    expect(forgeIssueListPage).not.toHaveBeenCalled();
  });

  it("a remote read parked offline does not hold a Jira row's scroll", async () => {
    const scrolled = recordScrolls();
    answerDetail("indeterminate");
    answerLists({ open: [[jiraRow("PROJ-7", "indeterminate")]], closed: [[]] });
    act(() => onlineManager.setOnline(false));
    // The Jira reads run offline here, so only the remote read parks.
    const client = renderPanel((c) => {
      for (const ns of ["jira-issues", "jira-issue"])
        c.setQueryDefaults(["repo", REPO, ns], { networkMode: "always" });
    });
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .findAll({ queryKey: repoKeys.issueList(REPO) })
          .some(
            (q) =>
              q.state.status === "pending" && q.state.fetchStatus === "paused",
          ),
      ).toBe(true),
    );
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(armed()).toBe(false));
    await waitFor(() => expect(scrolled).toContain("jira:PROJ-7"));
    expect(forgeIssueListPage).not.toHaveBeenCalled();
  });

  it("a landing re-read that lacks the issue retires the scroll, and a later read that lists it scrolls nothing", async () => {
    const scrolled = recordScrolls();
    answerDetail("indeterminate");
    const open = deferOpenReads({
      0: [],
      2: [jiraRow("PROJ-7", "indeterminate")],
    });
    const client = renderPanel();
    await waitFor(() => expect(jiraListCalls("open")).toBe(1));
    await ticks();
    await arm("PROJ-7");
    await waitFor(() => expect(armed()).toBe(false));
    await waitFor(() => expect(jiraListCalls("open")).toBe(2));
    await ticks();
    await open.answer(1, []);
    await ticks();
    await act(async () => {
      void client.refetchQueries({ queryKey: ["repo", REPO, "jira-issues"] });
    });
    await waitFor(() =>
      expect(document.querySelector('[data-row="jira:PROJ-7"]')).not.toBeNull(),
    );
    await ticks();
    expect(scrolled).not.toContain("jira:PROJ-7");
  });
});
