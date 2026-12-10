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
import { type LocalIssue, listLocalIssues } from "@/lib/issues/local";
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
}));

const REPO = "C:/repo";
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
      selectedIssue: { kind: "remote", id: "7" },
      pendingIssueAlign: true,
    });
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText("Issue 1");
    await act(async () => undefined);
    const epoch = st().interactionEpoch;
    const group = screen.getByRole("group", { name: "Issue state" });
    // The pick writes the store synchronously inside the click.
    await user.click(within(group).getByRole("button", { name: "Closed" }));
    expect(st().interactionEpoch).toBe(epoch + 1);
    expect(st().pendingIssueAlign).toBe(false);
    expect(st().listFilters.issueState).toBe("closed");
  });
});

describe("an issue opened from outside the list", () => {
  const SEVEN = { kind: "remote", id: "7" } as const;

  it("settles only on a details read issued after the arm", async () => {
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

  it.each(["abc", "0", "-3", "7.5"])(
    "reads nothing for the id %s",
    async (id) => {
      renderPanel();
      await screen.findByText("Issue 1");
      act(() => st().selectIssueWithAlign({ kind: "remote", id }));
      await ticks();
      expect(forgeIssueView).not.toHaveBeenCalled();
      expect(armed()).toBe(true);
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

  it("moves the tab but scrolls nowhere when the search filters the row out", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    vi.mocked(forgeIssueListPage).mockImplementation(async (_r, state) => ({
      rows: state === "closed" ? [row(7, "CLOSED")] : [],
      capped: false,
    }));
    st().setListFilter(REPO, "issueSearch", "no such issue");
    renderPanel();
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("closed");
    await waitFor(() => expect(closedListCalls()).toBeGreaterThan(0));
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

  it("a Jira issue disarms at once and keeps the tab", async () => {
    renderPanel();
    await ticks();
    act(() => st().selectIssueWithAlign({ kind: "jira", id: "PROJ-1" }));
    await waitFor(() => expect(armed()).toBe(false));
    expect(st().listFilters.issueState).toBe("open");
    expect(forgeIssueView).not.toHaveBeenCalled();
  });

  it("a moved settle re-reads the landing tab's cached list", async () => {
    const scrolled = recordScrolls();
    answerDetails("CLOSED");
    let closedCalls = 0;
    vi.mocked(forgeIssueListPage).mockImplementation(async (_r, state) => {
      if (state !== "closed") return { rows: [], capped: false };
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
    await user.click(
      within(screen.getByRole("group", { name: "Issue state" })).getByRole(
        "button",
        { name: "Open" },
      ),
    );
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(st().listFilters.issueState).toBe("closed"));
    await waitFor(() => expect(closedListCalls()).toBe(2));
    await waitFor(() => expect(scrolled).toContain("remote:7"));
  });

  /** The `closed` page loads once without #7, then a refetch of it fails, so
   *  the entry holds data with `status: "error"`; the list is left on Open.
   *  Every later `closed` read waits on the returned `reread`. */
  async function erroredClosedPageWithData() {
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
    await user.click(
      within(screen.getByRole("group", { name: "Issue state" })).getByRole(
        "button",
        { name: "Open" },
      ),
    );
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

  it("a settle that keeps the tab re-reads nothing", async () => {
    answerDetails("CLOSED");
    st().setIssueListState(REPO, "closed");
    renderPanel();
    await waitFor(() => expect(closedListCalls()).toBe(1));
    await ticks();
    act(() => st().selectIssueWithAlign(SEVEN));
    await waitFor(() => expect(armed()).toBe(false));
    await ticks();
    expect(closedListCalls()).toBe(1);
  });
});
