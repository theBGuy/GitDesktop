import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IssuesPanel } from "@/features/issues/IssuesPanel";
import {
  forgeIssueListPage,
  forgeIssueView,
  forgeStatus,
  gitRemotes,
} from "@/lib/git/api";
import { issueDetailsOptions, repoKeys } from "@/lib/git/queries";
import type { ForgeImplemented, ForgeStatus, IssueInfo } from "@/lib/git/types";
import {
  createLocalIssue,
  type LocalIssue,
  listLocalIssues,
} from "@/lib/issues/local";
import { getJiraLink } from "@/lib/jira/store";
import {
  applyRepoLens,
  cachedRepoLens,
  lensKey,
} from "@/lib/repo-lens/queries";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { __resetListScrollForTests } from "@/lib/stores/list-scroll";
import { useUiStore } from "@/lib/stores/ui";

// The Issues list's one-shot align as the panel drives it: the user's own
// Open/Closed pick retires a pending align; an open from outside the list reads
// the issue's state, moves the tab to the one that lists it and scrolls to it.

type IssueDetails = Awaited<ReturnType<typeof forgeIssueView>>;

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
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
  createLocalIssue: vi.fn(),
}));
// The real loader runs unless a test answers the link.
vi.mock("@/lib/jira/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/jira/store")>();
  return { ...actual, getJiraLink: vi.fn(actual.getJiraLink) };
});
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
const SEVEN = { kind: "remote", id: "7" } as const;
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

function row(number: number, state: string): IssueInfo {
  return {
    number,
    url: `https://github.com/owner/repo/issues/${number}`,
    title: `Issue ${number}`,
    state,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    author: null,
    labels: [],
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
  // Unanswered unless a test answers it.
  vi.mocked(forgeIssueView).mockImplementation(
    () => new Promise(() => undefined),
  );
  vi.mocked(forgeIssueListPage).mockImplementation(async (_repo, state) => ({
    rows: [row(1, state === "closed" ? "CLOSED" : "OPEN")],
    capped: false,
  }));
});

afterEach(() => {
  cleanup();
  vi.mocked(forgeIssueListPage).mockReset();
  vi.mocked(forgeIssueView).mockReset();
  vi.mocked(forgeStatus).mockReset();
  vi.mocked(listLocalIssues).mockReset();
  vi.mocked(createLocalIssue).mockReset();
  vi.mocked(getJiraLink).mockReset();
  restoreScroll?.();
  restoreScroll = undefined;
  useUiStore.setState(useUiStore.getInitialState(), true);
});

/** Puts back the prototype's own `scrollIntoView` after a `recordScrolls`. */
let restoreScroll: (() => void) | undefined;
/** Records the `data-row` of every element scrolled into view (jsdom has no
 *  `scrollIntoView`); the afterEach above restores the prototype. */
function recordScrolls() {
  const scrolled: (string | null)[] = [];
  const proto = Element.prototype;
  const original = Object.getOwnPropertyDescriptor(proto, "scrollIntoView");
  restoreScroll = () => {
    if (original) Object.defineProperty(proto, "scrollIntoView", original);
    else Reflect.deleteProperty(proto, "scrollIntoView");
  };
  Object.defineProperty(proto, "scrollIntoView", {
    configurable: true,
    writable: true,
    value(this: Element) {
      scrolled.push(this.getAttribute("data-row"));
    },
  });
  return scrolled;
}

const armed = () => st().pendingIssueAlign;
/** Real macrotask turns: react-query notifies its observers on a timer, which
 *  a microtask-only `act` never reaches. */
const ticks = async (n = 6) => {
  for (let i = 0; i < n; i++)
    await act(() => new Promise((r) => setTimeout(r, 0)));
};
const pressed = (name: "Open" | "Closed") =>
  within(screen.getByRole("group", { name: "Issue state" }))
    .getByRole("button", { name })
    .getAttribute("aria-pressed");
const closedListCalls = () =>
  vi.mocked(forgeIssueListPage).mock.calls.filter((c) => c[1] === "closed")
    .length;
const openListCalls = () =>
  vi.mocked(forgeIssueListPage).mock.calls.filter((c) => c[1] === "open")
    .length;
const pick = (user: ReturnType<typeof userEvent.setup>, name: string) =>
  user.click(
    within(screen.getByRole("group", { name: "Issue state" })).getByRole(
      "button",
      { name },
    ),
  );

type IssuePage = Awaited<ReturnType<typeof forgeIssueListPage>>;

/** Answers every non-`closed` page with `open` at once, the first `closed`
 *  reads with `immediate` in order, and each later `closed` read only when
 *  `answer(n, rows)` runs (`n` counts `closed` reads from 0). The stamp is
 *  strict, so a re-read a test waits on is answered after a real tick. */
function deferClosedReads(open: IssueInfo[], immediate: IssueInfo[][] = []) {
  const waiting: ((rows: IssueInfo[]) => void)[] = [];
  let calls = 0;
  vi.mocked(forgeIssueListPage).mockImplementation(async (_r, state) => {
    if (state !== "closed") return { rows: open, capped: false };
    const n = calls++;
    const now = immediate[n];
    if (now) return { rows: now, capped: false };
    return new Promise<IssuePage>((resolve) => {
      waiting[n] = (rows) => resolve({ rows, capped: false });
    });
  });
  return {
    answer: (n: number, rows: IssueInfo[]) =>
      act(async () => {
        const resolve = waiting[n];
        if (!resolve) throw new Error(`closed read ${n} is not waiting`);
        resolve(rows);
      }),
  };
}

type ListState = "open" | "closed";

/** Per state, answers that state's first reads with `immediate` in order and
 *  holds each later read until `answer(state, n, rows)` runs (`n` counts that
 *  state's reads from 0). */
function deferReads(immediate: Partial<Record<ListState, IssueInfo[][]>>) {
  const waiting: Record<ListState, ((rows: IssueInfo[]) => void)[]> = {
    open: [],
    closed: [],
  };
  const calls: Record<ListState, number> = { open: 0, closed: 0 };
  vi.mocked(forgeIssueListPage).mockImplementation(async (_r, state) => {
    const s: ListState = state === "closed" ? "closed" : "open";
    const n = calls[s]++;
    const now = immediate[s]?.[n];
    if (now) return { rows: now, capped: false };
    return new Promise<IssuePage>((resolve) => {
      waiting[s][n] = (rows) => resolve({ rows, capped: false });
    });
  });
  return {
    answer: (s: ListState, n: number, rows: IssueInfo[]) =>
      act(async () => {
        const resolve = waiting[s][n];
        if (!resolve) throw new Error(`${s} read ${n} is not waiting`);
        resolve(rows);
      }),
  };
}

/** Holds the continuation of every `cancelQueries` (the real cancel runs at
 *  once) until the returned release; counts the held calls. */
function holdCancels(client: QueryClient) {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const cancel = client.cancelQueries.bind(client);
  const held = { calls: 0 };
  client.cancelQueries = ((...args: Parameters<typeof cancel>) => {
    held.calls += 1;
    return cancel(...args).then(() => gate);
  }) as typeof client.cancelQueries;
  const release = () => act(async () => open());
  return { held, release };
}

/** The details read answers only when the returned function runs. */
function deferDetails() {
  let answer!: (d: IssueDetails) => void;
  let fail!: (e: unknown) => void;
  vi.mocked(forgeIssueView).mockImplementation(
    () =>
      new Promise<IssueDetails>((resolve, reject) => {
        answer = resolve;
        fail = reject;
      }),
  );
  return {
    answer: (state: string) =>
      act(async () => answer({ number: 7, state } as IssueDetails)),
    fail: () => act(async () => fail(new Error("offline"))),
  };
}

/** Every details read waits until the test answers its index (reads counted
 *  from 0 after this runs). */
function deferEachDetails() {
  const answers: ((d: IssueDetails) => void)[] = [];
  vi.mocked(forgeIssueView).mockImplementation(
    () =>
      new Promise<IssueDetails>((resolve) => {
        answers.push(resolve);
      }),
  );
  return {
    answer: (i: number, state: string) =>
      act(async () => {
        const answer = answers[i];
        if (!answer) throw new Error(`details read ${i} is not waiting`);
        answer({ number: 7, state } as IssueDetails);
      }),
  };
}

function answerDetails(state: string) {
  vi.mocked(forgeIssueView).mockImplementation(
    async (_repo, number) => ({ number, state }) as IssueDetails,
  );
}

function localIssue(id: string, status: "open" | "closed"): LocalIssue {
  return {
    id,
    title: `Local ${id}`,
    body: "",
    status,
    labels: [],
    comments: [],
    createdAt: "2026-01-01T00:00:00Z",
  };
}

function renderPanel(seed?: (client: QueryClient) => void) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  seed?.(client);
  render(
    <QueryClientProvider client={client}>
      <IssuesPanel repoPath={REPO} />
    </QueryClientProvider>,
  );
  return client;
}

describe("the user's Open/Closed pick", () => {
  it("bumps the epoch first and retires a pending align", async () => {
    useUiStore.setState({
      selectedIssue: SEVEN,
      pendingIssueAlign: true,
    });
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText("Issue 1");
    await act(async () => undefined);
    const epoch = st().interactionEpoch;
    // The epoch each tab change landed under: the bump must already be there.
    const seen: number[] = [];
    const unsubscribe = useUiStore.subscribe((s, prev) => {
      if (s.listFilters.issueState !== prev.listFilters.issueState)
        seen.push(s.interactionEpoch);
    });
    try {
      // The pick writes the store synchronously inside the click.
      await pick(user, "Closed");
    } finally {
      unsubscribe();
    }
    expect(seen).toEqual([epoch + 1]);
    expect(st().interactionEpoch).toBe(epoch + 1);
    expect(st().pendingIssueAlign).toBe(false);
    expect(st().listFilters.issueState).toBe("closed");
  });
});

describe("an issue opened from outside the list", () => {
  it("a cached answer never settles while its read is in flight", async () => {
    const details = deferDetails();
    st().setIssueListState(REPO, "closed");
    // A cached answer minted before the arm, contradicting the forge.
    renderPanel((c) =>
      c.setQueryData(issueDetailsOptions(REPO, 7, "origin").queryKey, {
        number: 7,
        state: "CLOSED",
      } as IssueDetails),
    );
    await screen.findByText("Issue 1");
    act(() => st().selectIssueWithAlign(SEVEN));
    await ticks();
    expect(armed()).toBe(true);
    expect(forgeIssueView).toHaveBeenCalledTimes(1);
    expect(forgeIssueView).toHaveBeenCalledWith(REPO, 7, "origin");
    expect(st().listFilters.issueState).toBe("closed");
    await details.answer("OPEN");
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("open");
  });

  it("reads nothing off the Issues tab, and settles once it is shown", async () => {
    answerDetails("OPEN");
    useUiStore.setState({ repoTab: "pulls" });
    renderPanel();
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await ticks();
    expect(forgeIssueView).not.toHaveBeenCalled();
    expect(armed()).toBe(true);
    act(() => useUiStore.setState({ repoTab: "issues" }));
    await waitFor(() => expect(armed()).toBe(false));
    expect(forgeIssueView).toHaveBeenCalledWith(REPO, 7, "origin");
  });

  it("reads nothing while the forge status never answers", async () => {
    vi.mocked(forgeStatus).mockImplementation(
      () => new Promise(() => undefined),
    );
    renderPanel();
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await ticks();
    expect(forgeIssueView).not.toHaveBeenCalled();
    expect(armed()).toBe(true);
  });

  // " 7" is an id the detail view still reads as issue 7.
  it.each(["abc", "0", "07", "-3", "7.5", " 7", "9".repeat(400)])(
    "reads nothing for the id %s and retires the align",
    async (id) => {
      renderPanel();
      await screen.findByText("Issue 1");
      act(() => st().selectIssueWithAlign({ kind: "remote", id }));
      await waitFor(() => expect(armed()).toBe(false));
      await ticks();
      expect(forgeIssueView).not.toHaveBeenCalled();
      expect(st().listFilters.issueState).toBe("open");
    },
  );

  it("moves the tab to the one that lists the issue and scrolls to its row", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    vi.mocked(forgeIssueListPage).mockImplementation(async (_r, state) => ({
      rows: state === "closed" ? [row(7, "CLOSED")] : [],
      capped: false,
    }));
    renderPanel();
    await ticks();
    expect(pressed("Open")).toBe("true");
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("closed");
    await waitFor(() => expect(scrolled).toContain("remote:7"));
    expect(pressed("Closed")).toBe("true");
  });

  it("moves the tab but scrolls nowhere when the search filters the row out, and stays put once the search is cleared", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    const closed = deferClosedReads([]);
    st().setListFilter(REPO, "issueSearch", "no such issue");
    renderPanel();
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("closed");
    await waitFor(() => expect(closedListCalls()).toBe(1));
    await ticks();
    await closed.answer(0, [row(7, "CLOSED")]);
    await ticks();
    expect(scrolled).not.toContain("remote:7");
    act(() => st().setListFilter(REPO, "issueSearch", ""));
    await screen.findByText("Issue 7");
    await ticks();
    expect(scrolled).not.toContain("remote:7");
  });

  it("owns the list's first position while armed", async () => {
    deferDetails();
    __resetListScrollForTests();
    useUiStore.setState({
      repoVisit: 1,
      listScroll: { issues: 300 },
      selectedIssue: SEVEN,
      pendingIssueAlign: true,
    });
    try {
      renderPanel();
      await screen.findByText("Issue 1");
      await ticks();
      expect(st().listScroll.issues).toBe(0);
    } finally {
      __resetListScrollForTests();
    }
  });

  it("an id the align cannot read never owns the list's first position", async () => {
    __resetListScrollForTests();
    useUiStore.setState({
      repoVisit: 1,
      listScroll: { issues: 300 },
      selectedIssue: { kind: "remote", id: "07" },
      pendingIssueAlign: true,
    });
    try {
      renderPanel();
      await screen.findByText("Issue 1");
      await ticks();
      expect(armed()).toBe(false);
      expect(st().listScroll.issues).toBe(300);
    } finally {
      __resetListScrollForTests();
    }
  });

  it("stays armed through a failed read, and a later read of the same key settles it", async () => {
    const details = deferDetails();
    st().setIssueListState(REPO, "closed");
    const client = renderPanel();
    await screen.findByText("Issue 1");
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(forgeIssueView).toHaveBeenCalledTimes(1));
    await details.fail();
    await ticks();
    expect(armed()).toBe(true);
    expect(st().listFilters.issueState).toBe("closed");
    answerDetails("OPEN");
    // The detail view's Retry re-reads the shared entry.
    await act(async () => {
      await client.refetchQueries({
        queryKey: issueDetailsOptions(REPO, 7, "origin").queryKey,
      });
    });
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("open");
  });

  it("refuses an answer that lands after another issue was picked", async () => {
    const details = deferDetails();
    renderPanel();
    await screen.findByText("Issue 1");
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(forgeIssueView).toHaveBeenCalledTimes(1));
    act(() => st().selectIssue({ kind: "remote", id: "8" }));
    await details.answer("CLOSED");
    await ticks();
    expect(st().listFilters.issueState).toBe("open");
  });

  it("refuses an answer that lands after the repository moved", async () => {
    const details = deferDetails();
    renderPanel();
    await screen.findByText("Issue 1");
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(forgeIssueView).toHaveBeenCalledTimes(1));
    act(() => useUiStore.setState({ repoPath: "C:/other" }));
    await details.answer("CLOSED");
    await ticks();
    expect(st().listFilters.issueState).toBe("open");
  });

  it("an align the store refuses at the settle moves, scrolls and refreshes nothing", async () => {
    const scrolled = recordScrolls();
    const settle = st().settleIssueAlign;
    const refused = vi.fn(() => ({ acted: false, moved: false }));
    try {
      const details = deferDetails();
      // #7 is drawn on the Open tab too, so a scroll owed by the refused align
      // would land on the tab that stays.
      vi.mocked(forgeIssueListPage).mockImplementation(async (_r, state) => ({
        rows: [row(7, state === "open" ? "OPEN" : "CLOSED")],
        capped: false,
      }));
      const client = renderPanel();
      await screen.findByText("Issue 7");
      act(() => st().selectIssueWithAlign(SEVEN));
      await waitFor(() => expect(forgeIssueView).toHaveBeenCalledTimes(1));
      // The store stays armed on #7 in this repository; only its settle refuses.
      act(() => useUiStore.setState({ settleIssueAlign: refused }));
      const invalidate = vi.spyOn(client, "invalidateQueries");
      await details.answer("CLOSED");
      await waitFor(() =>
        expect(refused).toHaveBeenCalledWith(
          { repoPath: REPO, issue: SEVEN },
          { tab: "closed" },
        ),
      );
      await ticks();
      expect(st().listFilters.issueState).toBe("open");
      expect(scrolled).not.toContain("remote:7");
      expect(invalidate).not.toHaveBeenCalled();
    } finally {
      useUiStore.setState({ settleIssueAlign: settle });
    }
  });

  it("an align the store refuses at the settle re-reads nothing though the page lacks the issue", async () => {
    const scrolled = recordScrolls();
    const settle = st().settleIssueAlign;
    const refused = vi.fn(() => ({ acted: false, moved: false }));
    try {
      const details = deferDetails();
      // The details answer CLOSED, so an acted settle would move to Closed,
      // mark the Open page stale and re-read the Closed page.
      const client = renderPanel();
      await screen.findByText("Issue 1");
      act(() => st().selectIssueWithAlign(SEVEN));
      await waitFor(() => expect(forgeIssueView).toHaveBeenCalledTimes(1));
      act(() => useUiStore.setState({ settleIssueAlign: refused }));
      const invalidate = vi.spyOn(client, "invalidateQueries");
      await details.answer("CLOSED");
      await waitFor(() =>
        expect(refused).toHaveBeenCalledWith(
          { repoPath: REPO, issue: SEVEN },
          { tab: "closed" },
        ),
      );
      await ticks();
      expect(invalidate).not.toHaveBeenCalled();
      expect(st().listFilters.issueState).toBe("open");
      expect(scrolled).not.toContain("remote:7");
    } finally {
      useUiStore.setState({ settleIssueAlign: settle });
    }
  });

  it("a local issue moves the tab by its record's status", async () => {
    const scrolled = recordScrolls();
    vi.mocked(listLocalIssues).mockResolvedValue([localIssue("L1", "closed")]);
    renderPanel();
    await ticks();
    act(() => st().selectIssueWithAlign({ kind: "local", id: "L1" }));
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("closed");
    await waitFor(() => expect(scrolled).toContain("local:L1"));
    expect(forgeIssueView).not.toHaveBeenCalled();
  });

  it("a local issue with no record disarms and keeps the tab", async () => {
    vi.mocked(listLocalIssues).mockResolvedValue([localIssue("L1", "closed")]);
    renderPanel();
    await ticks();
    act(() => st().selectIssueWithAlign({ kind: "local", id: "gone" }));
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("open");
  });

  it("a local issue created with the list on Closed lands on Open and scrolls to its row", async () => {
    const scrolled = recordScrolls();
    const created = localIssue("L9", "open");
    // The list answers empty until the create, then with the new record.
    vi.mocked(listLocalIssues).mockResolvedValue([]);
    vi.mocked(createLocalIssue).mockImplementation(async () => {
      vi.mocked(listLocalIssues).mockResolvedValue([created]);
      return created;
    });
    const user = userEvent.setup();
    st().setIssueListState(REPO, "closed");
    renderPanel();
    await screen.findByText("Issue 1");
    act(() => st().requestCreate("local-issue"));
    await user.type(
      await screen.findByRole("textbox", { name: "Title" }),
      "New",
    );
    await user.click(
      screen.getByRole("button", { name: /Create local issue$/ }),
    );
    await waitFor(() =>
      expect(st().selectedIssue).toEqual({ kind: "local", id: "L9" }),
    );
    await waitFor(() => expect(st().listFilters.issueState).toBe("open"));
    await waitFor(() => expect(scrolled).toContain("local:L9"));
    expect(armed()).toBe(false);
  });

  it("a Jira issue in a repository with no Jira link disarms and keeps the tab", async () => {
    vi.mocked(getJiraLink).mockResolvedValue(null);
    st().setIssueListState(REPO, "closed");
    renderPanel();
    await waitFor(() => expect(getJiraLink).toHaveBeenCalledWith(REPO));
    await ticks();
    act(() => st().selectIssueWithAlign({ kind: "jira", id: "PROJ-1" }));
    await waitFor(() => expect(armed()).toBe(false));
    await ticks();
    expect(st().listFilters.issueState).toBe("closed");
    expect(forgeIssueView).not.toHaveBeenCalled();
  });

  it("a moved settle re-reads the landing tab's cached list", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    let closedCalls = 0;
    vi.mocked(forgeIssueListPage).mockImplementation(async (_r, state) => {
      // The departing Open page holds #7 already filed as closed, so the row
      // test reads it as held and only the move requests the re-read.
      if (state !== "closed")
        return { rows: [row(7, "CLOSED")], capped: false };
      closedCalls++;
      return {
        rows: closedCalls === 1 ? [] : [row(7, "CLOSED")],
        capped: false,
      };
    });
    const user = userEvent.setup();
    st().setIssueListState(REPO, "closed");
    renderPanel();
    await waitFor(() => expect(closedListCalls()).toBe(1));
    await ticks();
    await pick(user, "Open");
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(st().listFilters.issueState).toBe("closed"));
    await waitFor(() => expect(closedListCalls()).toBe(2));
    await waitFor(() => expect(scrolled).toContain("remote:7"));
  });

  /** The `closed` page loads once without #7, then a refetch of it fails, so
   *  the entry holds data with `status: "error"`; the list is left on Open
   *  unless `stay`. Every later `closed` read waits on the returned `reread`. */
  async function erroredClosedPageWithData(stay = false) {
    let closedCalls = 0;
    let answer!: (rows: IssueInfo[]) => void;
    let fail!: (e: unknown) => void;
    vi.mocked(forgeIssueListPage).mockImplementation(async (_r, state) => {
      if (state !== "closed") return { rows: [], capped: false };
      closedCalls++;
      if (closedCalls === 1) return { rows: [], capped: false };
      // A kind the list's retry rule refuses, so each failure is one read.
      if (closedCalls === 2)
        throw { kind: "invalidArgument", message: "refused" };
      return new Promise((resolve, reject) => {
        answer = (rows) => resolve({ rows, capped: false });
        fail = reject;
      });
    });
    const user = userEvent.setup();
    st().setIssueListState(REPO, "closed");
    const client = renderPanel();
    await waitFor(() => expect(closedListCalls()).toBe(1));
    await ticks();
    const closedKey = [...repoKeys.issueList(REPO), "origin", "closed"];
    await act(async () => {
      await client.refetchQueries({ queryKey: closedKey });
    });
    if (!stay) await pick(user, "Open");
    await ticks();
    const entries = client.getQueryCache().findAll({ queryKey: closedKey });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.state.status).toBe("error");
    expect(entries[0]?.state.data).toBeDefined();
    return {
      client,
      closedKey,
      reread: {
        answer: (rows: IssueInfo[]) => act(async () => answer(rows)),
        fail: () =>
          act(async () =>
            fail({ kind: "invalidArgument", message: "refused" }),
          ),
      },
    };
  }

  it("keeps the scroll owed while the landing tab's errored page re-reads", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    const { reread } = await erroredClosedPageWithData();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(closedListCalls()).toBe(3));
    await ticks();
    expect(armed()).toBe(false);
    expect(st().listFilters.issueState).toBe("closed");
    expect(scrolled).not.toContain("remote:7");
    await reread.answer([row(7, "CLOSED")]);
    await waitFor(() => expect(scrolled).toContain("remote:7"));
  });

  it("retires the owed scroll once that re-read fails", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    const { client, closedKey, reread } = await erroredClosedPageWithData();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(closedListCalls()).toBe(3));
    await ticks();
    expect(armed()).toBe(false);
    await reread.fail();
    await ticks();
    // A row that lands on a later read is no longer owed a scroll.
    vi.mocked(forgeIssueListPage).mockImplementation(async (_r, state) => ({
      rows: state === "closed" ? [row(7, "CLOSED")] : [],
      capped: false,
    }));
    await act(async () => {
      await client.refetchQueries({ queryKey: closedKey });
    });
    await screen.findByText("Issue 7");
    await ticks();
    expect(scrolled).not.toContain("remote:7");
  });

  it("an errored page at rest does not retire the scroll before the re-read starts", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    // Kept on Closed, so no tab move remounts the read: the errored page
    // stays at rest while the cancel is held.
    const { client, reread } = await erroredClosedPageWithData(true);
    const { held, release } = holdCancels(client);
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(armed()).toBe(false));
    await ticks();
    expect(held.calls).toBeGreaterThan(0);
    expect(closedListCalls()).toBe(2);
    expect(scrolled).not.toContain("remote:7");
    await release();
    await waitFor(() => expect(closedListCalls()).toBe(3));
    await ticks();
    await reread.answer([row(7, "CLOSED")]);
    await waitFor(() => expect(scrolled).toContain("remote:7"));
  });

  it("a settle that re-reads leaves the page the issue left stale", async () => {
    recordScrolls();
    answerDetails("CLOSED");
    vi.mocked(forgeIssueListPage).mockImplementation(async (_r, state) => ({
      rows: [row(7, state === "closed" ? "CLOSED" : "OPEN")],
      capped: false,
    }));
    const user = userEvent.setup();
    const client = renderPanel();
    await screen.findByText("Issue 7");
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(st().listFilters.issueState).toBe("closed"));
    await waitFor(() => expect(closedListCalls()).toBeGreaterThan(0));
    await ticks();
    // The Open page is younger than its stale time and still lists #7 as open.
    expect(openPageInvalidated(client)).toEqual([true]);
    const before = openListCalls();
    await pick(user, "Open");
    await waitFor(() => expect(openListCalls()).toBe(before + 1));
  });

  it("a read of the departing page that answers after the settle leaves that page stale", async () => {
    recordScrolls();
    answerDetails("CLOSED");
    const reads = deferReads({ closed: [[row(7, "CLOSED")]] });
    const user = userEvent.setup();
    const client = renderPanel();
    await waitFor(() => expect(openListCalls()).toBe(1));
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(st().listFilters.issueState).toBe("closed"));
    await screen.findByText("Issue 7");
    await ticks();
    // The Open read was in flight at the settle; its answer lists #7 as open.
    await reads.answer("open", 0, [row(7, "OPEN")]);
    await ticks();
    expect(
      client
        .getQueriesData<IssuePage>({
          queryKey: [...repoKeys.issueList(REPO), "origin", "open"],
        })
        .map(([, page]) => page?.rows.map((r) => [r.number, r.state])),
    ).toEqual([[[7, "OPEN"]]]);
    expect(openPageInvalidated(client)).toEqual([true]);
    const before = openListCalls();
    await pick(user, "Open");
    await waitFor(() => expect(openListCalls()).toBe(before + 1));
  });

  it("a settle that keeps the tab re-reads nothing while the page lists the issue", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    vi.mocked(forgeIssueListPage).mockImplementation(async (_r, state) => ({
      rows: state === "closed" ? [row(7, "CLOSED")] : [],
      capped: false,
    }));
    st().setIssueListState(REPO, "closed");
    renderPanel();
    await waitFor(() => expect(closedListCalls()).toBe(1));
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(armed()).toBe(false));
    await ticks();
    expect(closedListCalls()).toBe(1);
    expect(scrolled).toContain("remote:7");
  });

  it("a settle that keeps the tab re-reads the page once when it lacks the issue, and the scroll waits for that read", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    const closed = deferClosedReads([], [[row(1, "CLOSED")]]);
    st().setIssueListState(REPO, "closed");
    const client = renderPanel();
    await screen.findByText("Issue 1");
    await ticks();
    const { held, release } = holdCancels(client);
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(armed()).toBe(false));
    await ticks();
    expect(held.calls).toBeGreaterThan(0);
    expect(closedListCalls()).toBe(1);
    expect(scrolled).not.toContain("remote:7");
    await release();
    await waitFor(() => expect(closedListCalls()).toBe(2));
    await ticks();
    await closed.answer(1, [row(1, "CLOSED"), row(7, "CLOSED")]);
    await waitFor(() => expect(scrolled).toContain("remote:7"));
    await ticks();
    expect(closedListCalls()).toBe(2);
  });

  it("a settle that keeps the tab re-reads the page once when it lacks the issue, and retires the scroll when that read comes back without it", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    const closed = deferClosedReads([], [[row(1, "CLOSED")]]);
    st().setIssueListState(REPO, "closed");
    const client = renderPanel();
    await screen.findByText("Issue 1");
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(closedListCalls()).toBe(2));
    await ticks();
    await closed.answer(1, [row(1, "CLOSED")]);
    await ticks();
    expect(closedListCalls()).toBe(2);
    // A row that lands on a later read is no longer owed a scroll.
    vi.mocked(forgeIssueListPage).mockImplementation(async (_r, state) => ({
      rows: state === "closed" ? [row(1, "CLOSED"), row(7, "CLOSED")] : [],
      capped: false,
    }));
    await act(async () => {
      await client.refetchQueries({
        queryKey: [...repoKeys.issueList(REPO), "origin", "closed"],
      });
    });
    await screen.findByText("Issue 7");
    await ticks();
    expect(scrolled).not.toContain("remote:7");
  });

  it("a first landing read in flight at the settle is not the read that answers", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    const closed = deferClosedReads([]);
    const user = userEvent.setup();
    st().setIssueListState(REPO, "closed");
    renderPanel();
    await waitFor(() => expect(closedListCalls()).toBe(1));
    await pick(user, "Open");
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(st().listFilters.issueState).toBe("closed"));
    await waitFor(() => expect(closedListCalls()).toBe(2));
    await ticks();
    await closed.answer(0, []);
    await ticks();
    expect(scrolled).not.toContain("remote:7");
    await closed.answer(1, [row(7, "CLOSED")]);
    await waitFor(() => expect(scrolled).toContain("remote:7"));
  });

  it("a placeholder page never counts as holding the issue", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    // The Open page holds #7 already filed as closed, so only the placeholder
    // term keeps it from reading as held on the Closed tab.
    const closed = deferClosedReads([row(7, "CLOSED")]);
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => expect(forgeIssueListPage).toHaveBeenCalledTimes(1));
    await ticks();
    await pick(user, "Closed");
    await waitFor(() => expect(closedListCalls()).toBe(1));
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("closed");
    await waitFor(() => expect(closedListCalls()).toBe(2));
    await ticks();
    expect(scrolled).toEqual([]);
    await closed.answer(1, [row(7, "CLOSED")]);
    await waitFor(() => expect(scrolled).toContain("remote:7"));
  });

  it("the user's own tab pick drops a scroll still owed to a re-read", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    const reads = deferReads({ open: [[]], closed: [[row(1, "CLOSED")]] });
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => expect(openListCalls()).toBe(1));
    await ticks();
    await pick(user, "Closed");
    await screen.findByText("Issue 1");
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(closedListCalls()).toBe(2));
    await ticks();
    // The settle marked the Open page stale, so the press reads it again; that
    // read stays held, so no answer on Open can retire the scroll.
    await pick(user, "Open");
    await waitFor(() => expect(openListCalls()).toBe(2));
    await ticks();
    await pick(user, "Closed");
    await ticks();
    await reads.answer("closed", 1, [row(1, "CLOSED"), row(7, "CLOSED")]);
    await screen.findByText("Issue 7");
    await ticks();
    expect(scrolled).not.toContain("remote:7");
  });

  it("a row the page holds under another tab's state is re-read", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    // #7 is in the Closed page but files on Open, so the list hides it.
    const closed = deferClosedReads([], [[row(1, "CLOSED"), row(7, "OPEN")]]);
    st().setIssueListState(REPO, "closed");
    renderPanel();
    await screen.findByText("Issue 1");
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(closedListCalls()).toBe(2));
    await ticks();
    await closed.answer(1, [row(1, "CLOSED"), row(7, "CLOSED")]);
    await waitFor(() => expect(scrolled).toContain("remote:7"));
  });

  const closedKey = () => [...repoKeys.issueList(REPO), "origin", "closed"];
  /** Whether each cached Open page is marked stale. */
  const openPageInvalidated = (client: QueryClient) =>
    client
      .getQueryCache()
      .findAll({ queryKey: [...repoKeys.issueList(REPO), "origin", "open"] })
      .map((q) => q.state.isInvalidated);
  /** A manual write to the Closed page, as a close or reopen re-file makes:
   *  it re-dates the page and leaves the read's fetch status alone. Waits a
   *  few milliseconds first, so the write is dated after the settle's stamp. */
  async function writeClosedPage(client: QueryClient) {
    await act(() => new Promise((r) => setTimeout(r, 5)));
    act(() => {
      client.setQueriesData<IssuePage>({ queryKey: closedKey() }, (page) =>
        page ? { ...page } : undefined,
      );
    });
    await ticks();
  }

  it("a cache write during the re-read does not retire the scroll", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    const closed = deferClosedReads([], [[row(1, "CLOSED")]]);
    st().setIssueListState(REPO, "closed");
    const client = renderPanel();
    await screen.findByText("Issue 1");
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(closedListCalls()).toBe(2));
    await ticks();
    await writeClosedPage(client);
    expect(scrolled).not.toContain("remote:7");
    await closed.answer(1, [row(1, "CLOSED"), row(7, "CLOSED")]);
    await waitFor(() => expect(scrolled).toContain("remote:7"));
  });

  it("a cache write while the re-read is parked does not retire the scroll", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    const closed = deferClosedReads([], [[row(1, "CLOSED")]]);
    st().setIssueListState(REPO, "closed");
    const client = renderPanel();
    await screen.findByText("Issue 1");
    await ticks();
    const { release } = holdCancels(client);
    try {
      act(() => st().selectIssueWithAlign(SEVEN));
      await waitFor(() => expect(armed()).toBe(false));
      await ticks();
      // Offline before the re-read starts, so it parks instead of fetching.
      act(() => onlineManager.setOnline(false));
      await release();
      await ticks();
      expect(closedListCalls()).toBe(1);
      expect(
        client
          .getQueryCache()
          .findAll({ queryKey: closedKey() })
          .map((q) => q.state.fetchStatus),
      ).toEqual(["paused"]);
      await writeClosedPage(client);
      expect(scrolled).not.toContain("remote:7");
      act(() => onlineManager.setOnline(true));
      await waitFor(() => expect(closedListCalls()).toBe(2));
      await ticks();
      await closed.answer(1, [row(1, "CLOSED"), row(7, "CLOSED")]);
      await waitFor(() => expect(scrolled).toContain("remote:7"));
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("a settle over a page being refreshed waits for that refresh", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    // #7 is in the page under a title the search hides, so it is not drawn.
    const closed = deferClosedReads([], [[row(1, "CLOSED"), row(7, "CLOSED")]]);
    st().setListFilter(REPO, "issueSearch", "fresh");
    st().setIssueListState(REPO, "closed");
    const client = renderPanel();
    await waitFor(() => expect(closedListCalls()).toBe(1));
    await ticks();
    act(() => {
      void client.refetchQueries({ queryKey: closedKey() });
    });
    await waitFor(() => expect(closedListCalls()).toBe(2));
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(armed()).toBe(false));
    await ticks();
    expect(closedListCalls()).toBe(2);
    expect(scrolled).not.toContain("remote:7");
    await closed.answer(1, [
      row(1, "CLOSED"),
      { ...row(7, "CLOSED"), title: "Issue 7 fresh" },
    ]);
    await waitFor(() => expect(scrolled).toContain("remote:7"));
  });

  it("a row the page holds and a search hides needs no re-read", async () => {
    answerDetails("CLOSED");
    vi.mocked(forgeIssueListPage).mockImplementation(async (_r, state) => ({
      rows: state === "closed" ? [row(1, "CLOSED"), row(7, "CLOSED")] : [],
      capped: false,
    }));
    st().setListFilter(REPO, "issueSearch", "Issue 1");
    st().setIssueListState(REPO, "closed");
    renderPanel();
    await screen.findByText("Issue 1");
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(armed()).toBe(false));
    await ticks();
    expect(closedListCalls()).toBe(1);
  });

  it("a press on the active tab also drops a scroll still owed", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    const closed = deferClosedReads([], [[row(1, "CLOSED")]]);
    const user = userEvent.setup();
    st().setIssueListState(REPO, "closed");
    renderPanel();
    await screen.findByText("Issue 1");
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(closedListCalls()).toBe(2));
    await ticks();
    await pick(user, "Closed");
    await ticks();
    await closed.answer(1, [row(1, "CLOSED"), row(7, "CLOSED")]);
    await screen.findByText("Issue 7");
    await ticks();
    expect(scrolled).not.toContain("remote:7");
  });
});

describe("an open settles only on a details read started after it", () => {
  const key = issueDetailsOptions(REPO, 7, "origin").queryKey;

  it("a read in flight at the open never settles it; the open reads once more", async () => {
    const details = deferEachDetails();
    st().setIssueListState(REPO, "closed");
    const client = renderPanel();
    await screen.findByText("Issue 1");
    // The hover card's shape: an imperative read with no observer.
    void client.fetchQuery(issueDetailsOptions(REPO, 7, "origin"));
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await ticks();
    expect(forgeIssueView).toHaveBeenCalledTimes(1);
    await details.answer(0, "OPEN");
    await ticks();
    expect(armed()).toBe(true);
    expect(st().listFilters.issueState).toBe("closed");
    expect(forgeIssueView).toHaveBeenCalledTimes(2);
    await details.answer(1, "CLOSED");
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("closed");
  });

  it("an app write over a cancelled read never settles it", async () => {
    const details = deferEachDetails();
    st().setIssueListState(REPO, "closed");
    const client = renderPanel((c) =>
      c.setQueryData(key, {
        number: 7,
        state: "OPEN",
        title: "Before",
      } as IssueDetails),
    );
    await screen.findByText("Issue 1");
    // Seeded data is fresh by the factory's window, so the read is forced.
    client
      .fetchQuery({ ...issueDetailsOptions(REPO, 7, "origin"), staleTime: 0 })
      .catch(() => undefined);
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await ticks();
    expect(forgeIssueView).toHaveBeenCalledTimes(1);
    // The Edit save's shape: cancel with revert, then patch the title.
    await act(async () => {
      await client.cancelQueries({ queryKey: key, exact: true });
      client.setQueryData(key, {
        number: 7,
        state: "OPEN",
        title: "Edited",
      } as IssueDetails);
    });
    await ticks();
    expect(armed()).toBe(true);
    expect(st().listFilters.issueState).toBe("closed");
    expect(forgeIssueView).toHaveBeenCalledTimes(2);
    await details.answer(1, "CLOSED");
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("closed");
  });

  it("a gate flicker during the open's read keeps the align on that read", async () => {
    const details = deferEachDetails();
    renderPanel();
    await screen.findByText("Issue 1");
    act(() => st().selectIssueWithAlign(SEVEN));
    await ticks();
    expect(forgeIssueView).toHaveBeenCalledTimes(1);
    // The tab term closes the gate and leaves the align pending.
    act(() => useUiStore.setState({ repoTab: "pulls" }));
    await ticks();
    expect(armed()).toBe(true);
    act(() => useUiStore.setState({ repoTab: "issues" }));
    await ticks();
    await details.answer(0, "CLOSED");
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("closed");
    await ticks();
    expect(forgeIssueView).toHaveBeenCalledTimes(1);
  });

  it("an open with no earlier read settles with exactly one request", async () => {
    answerDetails("CLOSED");
    renderPanel();
    await screen.findByText("Issue 1");
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("closed");
    await ticks();
    expect(forgeIssueView).toHaveBeenCalledTimes(1);
  });

  it("a second open of a settled issue waits for a read of its own", async () => {
    answerDetails("OPEN");
    const client = renderPanel();
    await screen.findByText("Issue 1");
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(armed()).toBe(false));
    await ticks();
    expect(forgeIssueView).toHaveBeenCalledTimes(1);
    // Dated ahead of the clock, so the second open's observer reads nothing.
    act(() => {
      client.setQueryData(key, { number: 7, state: "OPEN" } as IssueDetails, {
        updatedAt: Date.now() + 60_000,
      });
    });
    const details = deferEachDetails();
    act(() => st().selectIssueWithAlign(SEVEN));
    await ticks();
    expect(armed()).toBe(true);
    expect(forgeIssueView).toHaveBeenCalledTimes(2);
    await details.answer(0, "OPEN");
    await waitFor(() => expect(armed()).toBe(false));
    await ticks();
    expect(forgeIssueView).toHaveBeenCalledTimes(2);
  });
});

describe("a promote's lens write followed by its armed select", () => {
  it("a lens write followed by an armed select in one task reads only under the new lens", async () => {
    vi.mocked(gitRemotes).mockResolvedValue(["origin", "upstream"]);
    answerDetails("OPEN");
    const client = renderPanel((c) =>
      c.setQueryData(lensKey(REPO), "upstream"),
    );
    await screen.findByText("Issue 1");
    await ticks();
    // The panel is under the Upstream lens before the write.
    expect(cachedRepoLens(client, REPO)).toBe("upstream");
    // The promote's `setLens("origin")` cache write, then its select, in one task.
    act(() => {
      applyRepoLens(client, REPO, "origin", {
        clearSelections: true,
        persist: false,
      });
      st().selectIssueWithAlign(SEVEN);
    });
    await waitFor(() => expect(armed()).toBe(false));
    await ticks();
    const lenses = vi.mocked(forgeIssueView).mock.calls.map((c) => c[2]);
    expect(lenses.filter((l) => l === "upstream")).toHaveLength(0);
    expect(lenses).toContain("origin");
  });
});
