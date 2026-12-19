// Issue, Jira issue, local issue and discussion details scroll as one column:
// the header, the body and the comment composer sit in the detail column, the
// action rows stay pinned after it, and a newly shown entity opens the column
// at its top.
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiscussionView } from "@/features/discussions/DiscussionView";
import { JiraIssueView } from "@/features/issues/JiraIssueView";
import { LocalIssueView } from "@/features/issues/LocalIssueView";
import { RemoteIssueView } from "@/features/issues/RemoteIssueView";
import { IssueLoadingFrame } from "@/features/issues/RemoteIssueViewParts";
import { TabPanel } from "@/features/repository/TabPanel";
import {
  DETAIL_BODY_MIN_CLASS,
  DETAIL_SCROLL_CLASS,
} from "@/lib/detail-column";
import {
  forgeIssueView,
  forgeStatus,
  ghDiscussionReactions,
  ghDiscussionView,
} from "@/lib/git/api";
import type {
  DiscussionDetails,
  ForgeStatus,
  IssueDetails,
} from "@/lib/git/types";
import { type LocalIssue, listLocalIssues } from "@/lib/issues/local";
import { jiraIssueView, jiraPermissions } from "@/lib/jira/api";
import { getJiraLink } from "@/lib/jira/store";
import type { JiraIssueDetails, JiraPermissions } from "@/lib/jira/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";

const seen = vi.hoisted(() => ({
  findOptions: [] as Record<string, unknown>[],
}));

// Records each find scope's options, so the real wrapper's forwarding shows.
vi.mock("@/features/find/use-find-scope", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/features/find/use-find-scope")>();
  return {
    ...real,
    useFindScope: (options: Parameters<typeof real.useFindScope>[0]) => {
      seen.findOptions.push(options as unknown as Record<string, unknown>);
      return real.useFindScope(options);
    },
  };
});
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  forgeIssueView: vi.fn(),
  ghDiscussionView: vi.fn(),
  ghDiscussionReactions: vi.fn(),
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
  jiraIssueView: vi.fn(),
  jiraPermissions: vi.fn(),
}));

const REPO = "C:/repo";

function issue(number: number): IssueDetails {
  return {
    id: `I_${number}`,
    number,
    title: `Issue ${number}`,
    body: "",
    author: "someone",
    authorAvatarUrl: "",
    state: "OPEN",
    createdAt: "2026-01-01T00:00:00Z",
    url: `https://github.com/owner/repo/issues/${number}`,
    assignees: [],
    milestone: null,
    issueType: null,
    isPinned: false,
    locked: false,
    lockUnknown: false,
    activeLockReason: null,
    confidential: false,
    dueDate: null,
    comments: [],
    labels: [],
  };
}

/** A ready GitLab repo whose viewer can change an issue's state but not
 *  comment on it, so the view docks the state bar alone. */
const STATE_ONLY: ForgeStatus = {
  provider: "gitlab",
  installed: true,
  authenticated: true,
  repo: "owner/repo",
  host: "gitlab.com",
  login: "me",
  capabilities: {},
  implemented: { issueState: true, issueComment: false },
} as unknown as ForgeStatus;

const LOCAL: LocalIssue = {
  id: "L1",
  title: "Local one",
  body: "Local words",
  status: "open",
  labels: [],
  comments: [{ id: "c1", body: "A note", createdAt: "2026-01-01T00:00:00Z" }],
  createdAt: "2026-01-01T00:00:00Z",
};

const JIRA: JiraIssueDetails = {
  key: "PROJ-7",
  summary: "Jira seven",
  statusName: "In Progress",
  statusCategory: "indeterminate",
  issueTypeName: "Task",
  issueTypeIconUrl: "",
  priorityName: "Medium",
  assignee: null,
  labels: [],
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  url: "https://acme.atlassian.net/browse/PROJ-7",
  storyPoints: null,
  sprintName: null,
  sprintState: null,
  parent: null,
  components: [],
  fixVersions: [],
  reporter: null,
  dueDate: null,
  resolutionName: null,
  descriptionMd: "Jira words",
  comments: [],
  viewerAccountId: null,
  timeTracking: null,
  worklogs: [],
  worklogsTotal: 0,
};

const DISCUSSION: DiscussionDetails = {
  id: "D_7",
  number: 7,
  title: "Discussion seven",
  body: "Discussion words",
  url: "https://github.com/owner/repo/discussions/7",
  author: "someone",
  createdAt: "2026-01-01T00:00:00Z",
  categoryName: "General",
  categoryEmoji: "",
  isAnswerable: false,
  isAnswered: false,
  upvoteCount: 0,
  viewerHasUpvoted: false,
  locked: false,
  activeLockReason: null,
  closed: false,
  stateReason: null,
  labels: [],
  comments: [],
};

beforeEach(() => {
  seen.findOptions.length = 0;
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  // Never answers: GitHub keeps its write controls (comment + close).
  vi.mocked(forgeStatus).mockImplementation(() => new Promise(() => undefined));
  vi.mocked(forgeIssueView).mockImplementation(async (_repo, number) =>
    issue(number),
  );
  vi.mocked(ghDiscussionView).mockResolvedValue(DISCUSSION);
  vi.mocked(ghDiscussionReactions).mockImplementation(
    () => new Promise(() => undefined),
  );
  vi.mocked(listLocalIssues).mockResolvedValue([LOCAL]);
  vi.mocked(getJiraLink).mockResolvedValue({
    siteHost: "acme.atlassian.net",
    projectKey: "PROJ",
    projectName: "Project",
  });
  vi.mocked(jiraIssueView).mockResolvedValue(JIRA);
  vi.mocked(jiraPermissions).mockResolvedValue({
    addComments: true,
  } as JiraPermissions);
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

const hasTokens = (el: Element | null, tokens: string) =>
  el !== null && tokens.split(" ").every((t) => el.classList.contains(t));

/** The one detail column the render holds. */
function theColumn(root: ParentNode = document.body): HTMLElement {
  const cols = Array.from(root.querySelectorAll<HTMLElement>("div")).filter(
    (el) => hasTokens(el, DETAIL_SCROLL_CLASS),
  );
  if (cols.length !== 1) throw new Error(`${cols.length} detail columns`);
  return cols[0];
}

/** The column's body: its child carrying the body minimum. */
function theBody(column: HTMLElement): HTMLElement {
  const bodies = Array.from(column.children).filter((el) =>
    hasTokens(el, DETAIL_BODY_MIN_CLASS),
  );
  if (bodies.length !== 1) throw new Error(`${bodies.length} bodies`);
  return bodies[0] as HTMLElement;
}

/** The view's tabIndex -1 host: the root its wrapper renders. */
const host = () => {
  const el = screen.getByTestId("view").firstElementChild;
  if (!el) throw new Error("no host");
  return el;
};

function mount(view: ReactNode, qc = client()) {
  return render(
    <QueryClientProvider client={qc}>
      <div data-testid="view">{view}</div>
    </QueryClientProvider>,
  );
}

/** Every structural claim shared by the four views. */
function expectColumnShape(composerName: string) {
  const column = theColumn();
  const body = theBody(column);
  expect(host()).toHaveAttribute("tabindex", "-1");
  expect(host().contains(column)).toBe(true);
  expect(column.querySelector("header")).not.toBeNull();
  expect(
    body.querySelector('[data-slot="scroll-area"]'),
    "the thread's scroll area sits in the body",
  ).not.toBeNull();
  const box = screen.getByRole("textbox", { name: composerName });
  expect(column.contains(box), "the composer is in the column").toBe(true);
  return { column, body, box };
}

/** CommentComposer's own root, found by its signature (the element toast
 *  clearance measures), which must be a child of the column itself. */
function composerRoot(column: HTMLElement, box: HTMLElement) {
  let root: HTMLElement | null = box;
  while (root && !(root.tagName === "DIV" && root.className === "border-t p-3"))
    root = root.parentElement;
  if (!root) throw new Error("no composer root above the textbox");
  expect(root.parentElement, "the composer's root is a column child").toBe(
    column,
  );
  return root;
}

/** The thread's scroll viewport inside the column's body. */
function threadViewport(): HTMLElement {
  const viewport = theBody(theColumn()).querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  );
  if (!viewport) throw new Error("no thread viewport");
  return viewport;
}

/** Every find scope the view registered reveals through the detail column. */
function expectRevealOptIn() {
  expect(seen.findOptions.length).toBeGreaterThan(0);
  for (const options of seen.findOptions)
    expect(options.revealInScrollHost, "the scope opts in").toBe(true);
}

/** The stacked (narrow) layout's floor: the body yields its box and the thread
 *  column carries the minimum itself. */
function expectStackedFloor(body: Element, name: string) {
  expect(hasTokens(body, DETAIL_BODY_MIN_CLASS), "side-by-side unchanged").toBe(
    true,
  );
  expect(body.classList.contains(`@max-2xl/${name}:contents`)).toBe(true);
  const thread = body.firstElementChild;
  expect(thread?.classList.contains(`@max-2xl/${name}:min-h-64`)).toBe(true);
  expect(thread?.classList.contains(`@max-2xl/${name}:min-h-0`)).toBe(false);
  expect(
    body.querySelector(":scope > aside"),
    "the rail is in the body",
  ).not.toBe(null);
}

describe("RemoteIssueView detail column", () => {
  it("holds the header, the body and the composer, inside the held frame", async () => {
    mount(<RemoteIssueView repoPath={REPO} number={7} />);
    await screen.findByRole("heading", { name: /Issue 7/ });
    const { column, body, box } = expectColumnShape("Leave a comment");
    expect(body.querySelector("aside"), "the rail sits in the body").not.toBe(
      null,
    );
    const root = composerRoot(column, box);
    expect(root.previousElementSibling).toBe(body);
    expect(column.lastElementChild).toBe(root);
    // Close rides the composer here, so it scrolls with the column.
    expect(
      column.contains(screen.getByRole("button", { name: /^Close issue/ })),
    ).toBe(true);
    const frame = host().querySelector(":scope > div");
    expect(column.parentElement, "the column is HeldFrame's child").toBe(frame);
    expectStackedFloor(body, "issue-detail");
    expectRevealOptIn();
  });

  it("pins the state bar after the column when the viewer cannot comment", async () => {
    vi.mocked(forgeStatus).mockResolvedValue(STATE_ONLY);
    mount(<RemoteIssueView repoPath={REPO} number={7} />);
    const close = await screen.findByRole("button", { name: /^Close issue/ });
    const column = theColumn();
    expect(screen.queryByRole("textbox", { name: "Leave a comment" })).toBe(
      null,
    );
    expect(column.contains(close)).toBe(false);
    expect(column.parentElement?.contains(close)).toBe(true);
  });
});

describe("IssueLoadingFrame detail column", () => {
  function frame(composer: "comment" | "bar") {
    const { container } = mount(
      <IssueLoadingFrame number={7} title="Issue 7" composer={composer} />,
    );
    const column = theColumn(container);
    const [status, header, body, stub] = Array.from(column.children);
    return { container, column, status, header, body, stub };
  }

  it("holds the status, the header, the body and the composer stub in order", () => {
    const { column, status, header, body, stub } = frame("comment");
    expect(status).toHaveAttribute("role", "status");
    expect(header.tagName).toBe("HEADER");
    expect(hasTokens(body, DETAIL_BODY_MIN_CLASS)).toBe(true);
    expect(stub).toHaveAttribute("aria-hidden");
    expect(column.children).toHaveLength(4);
    expectStackedFloor(body, "issue-detail");
  });

  it("pins the state bar's stub after the column", () => {
    const { column, stub } = frame("bar");
    expect(stub).toBeUndefined();
    const after = column.nextElementSibling;
    expect(after).toHaveAttribute("aria-hidden");
    expect(after?.className).toContain("border-t");
  });
});

describe("LocalIssueView detail column", () => {
  it("holds the header, the body and the composer, and pins the action bar", async () => {
    mount(<LocalIssueView repoPath={REPO} id="L1" />);
    await screen.findByRole("heading", { name: /Local one/ });
    const { column, body, box } = expectColumnShape("Leave a note");
    expect(composerRoot(column, box).previousElementSibling).toBe(body);
    const del = screen.getByRole("button", { name: "Delete" });
    expect(column.contains(del), "the action bar is pinned").toBe(false);
    expect(column.nextElementSibling?.contains(del)).toBe(true);
    expectRevealOptIn();
  });
});

describe("JiraIssueView detail column", () => {
  it("holds the header, the body with its rail, and the composer", async () => {
    mount(<JiraIssueView repoPath={REPO} issueKey="PROJ-7" />);
    await screen.findByRole("heading", { name: /Jira seven/ });
    const box = await screen.findByRole("textbox", {
      name: "Leave a comment",
    });
    const { column, body } = expectColumnShape("Leave a comment");
    expect(body.querySelector("aside")).not.toBeNull();
    const root = composerRoot(column, box);
    expect(root.previousElementSibling).toBe(body);
    expect(column.lastElementChild).toBe(root);
    expectStackedFloor(body, "jira-detail");
    expectRevealOptIn();
  });
});

describe("DiscussionView detail column", () => {
  it("holds the header, the body, the scope hint and the composer in order", async () => {
    mount(<DiscussionView repoPath={REPO} number={7} />);
    await screen.findByRole("heading", { name: /Discussion seven/ });
    const { column, body, box } = expectColumnShape("Add to the discussion");
    const root = composerRoot(column, box);
    const hint = root.previousElementSibling;
    expect(
      hint?.className,
      "the scope hint sits before the composer",
    ).toContain("empty:hidden");
    expect(hint?.previousElementSibling).toBe(body);
    expect(column.lastElementChild).toBe(root);
    expectRevealOptIn();
  });
});

describe("the detail column's scroll reset", () => {
  function Tabs({
    number,
    shown,
    qc,
  }: {
    number: number;
    shown: boolean;
    qc: QueryClient;
  }) {
    return (
      <QueryClientProvider client={qc}>
        <TabPanel active={!shown}>
          <button type="button">card</button>
        </TabPanel>
        <TabPanel active={shown}>
          <div data-testid="view">
            <RemoteIssueView repoPath={REPO} number={number} />
          </div>
        </TabPanel>
      </QueryClientProvider>
    );
  }

  /** Stubs the column's scroll offset, which jsdom never lays out. */
  function stubScroll(column: HTMLElement, top: number) {
    Object.defineProperty(column, "scrollTop", {
      configurable: true,
      writable: true,
      value: top,
    });
  }

  it("goes back to the top for another issue and keeps its place otherwise", async () => {
    const qc = client();
    // Both issues answered first, so the switch lands without a loading arm.
    const { rerender } = render(<Tabs number={8} shown qc={qc} />);
    await screen.findByRole("heading", { name: /Issue 8/ });
    rerender(<Tabs number={7} shown qc={qc} />);
    await screen.findByRole("heading", { name: /Issue 7/ });
    const column = theColumn();
    stubScroll(column, 120);

    rerender(<Tabs number={7} shown qc={qc} />);
    expect(column.scrollTop, "same issue re-rendered").toBe(120);

    rerender(<Tabs number={7} shown={false} qc={qc} />);
    rerender(<Tabs number={7} shown qc={qc} />);
    expect(column.scrollTop, "an Activity hide and show").toBe(120);

    rerender(<Tabs number={8} shown qc={qc} />);
    await screen.findByRole("heading", { name: /Issue 8/ });
    await waitFor(() => expect(theColumn()).toBe(column));
    expect(column.scrollTop, "another issue").toBe(0);
  });

  it("keeps the painted issue's place while offline, and opens the next at the top once it paints", async () => {
    const qc = client();
    const { rerender } = render(<Tabs number={7} shown qc={qc} />);
    await screen.findByRole("heading", { name: /Issue 7/ });
    const column = theColumn();
    const viewport = threadViewport();
    stubScroll(column, 120);
    try {
      act(() => onlineManager.setOnline(false));
      // #8 was never read: its details park, and #7 stays painted.
      rerender(<Tabs number={8} shown qc={qc} />);
      await act(async () => undefined);
      expect(screen.getByRole("heading", { name: /Issue 7/ })).toBeVisible();
      expect(column.scrollTop, "the painted issue keeps its place").toBe(120);
      expect(threadViewport(), "its thread is not remounted").toBe(viewport);
      stubScroll(column, 200);
      act(() => onlineManager.setOnline(true));
      await screen.findByRole("heading", { name: /Issue 8/ });
      await waitFor(() => expect(column.scrollTop).toBe(0));
      expect(threadViewport()).not.toBe(viewport);
    } finally {
      act(() => onlineManager.setOnline(true));
    }
  });

  /** Two entities per view: `a` and `b` select one, `heading` names it, and
   *  `holdNext` makes `b`'s read wait on the gate. */
  type Case = {
    name: string;
    view: (which: "a" | "b") => ReactNode;
    heading: (which: "a" | "b") => RegExp;
    holdNext?: (gate: Promise<void>) => void;
  };
  const JIRA_EIGHT: JiraIssueDetails = {
    ...JIRA,
    key: "PROJ-8",
    summary: "Jira eight",
    url: "https://acme.atlassian.net/browse/PROJ-8",
  };
  const DISCUSSION_EIGHT: DiscussionDetails = {
    ...DISCUSSION,
    id: "D_8",
    number: 8,
    title: "Discussion eight",
  };
  const LOCAL_CASE: Case = {
    name: "LocalIssueView",
    view: (w) => (
      <LocalIssueView repoPath={REPO} id={w === "a" ? "L1" : "L2"} />
    ),
    heading: (w) => (w === "a" ? /Local one/ : /Local two/),
  };
  const JIRA_CASE: Case = {
    name: "JiraIssueView",
    view: (w) => (
      <JiraIssueView
        repoPath={REPO}
        issueKey={w === "a" ? "PROJ-7" : "PROJ-8"}
      />
    ),
    heading: (w) => (w === "a" ? /Jira seven/ : /Jira eight/),
    holdNext: (gate) =>
      vi.mocked(jiraIssueView).mockImplementation(async (_site, key) => {
        if (key === "PROJ-7") return JIRA;
        await gate;
        return JIRA_EIGHT;
      }),
  };
  const DISCUSSION_CASE: Case = {
    name: "DiscussionView",
    view: (w) => <DiscussionView repoPath={REPO} number={w === "a" ? 7 : 8} />,
    heading: (w) => (w === "a" ? /Discussion seven/ : /Discussion eight/),
    holdNext: (gate) =>
      vi.mocked(ghDiscussionView).mockImplementation(async (_repo, number) => {
        if (number === 7) return DISCUSSION;
        await gate;
        return DISCUSSION_EIGHT;
      }),
  };

  function CaseTabs({
    c,
    which,
    shown,
    qc,
  }: {
    c: Case;
    which: "a" | "b";
    shown: boolean;
    qc: QueryClient;
  }) {
    return (
      <QueryClientProvider client={qc}>
        <TabPanel active={!shown}>
          <button type="button">card</button>
        </TabPanel>
        <TabPanel active={shown}>
          <div data-testid="view">{c.view(which)}</div>
        </TabPanel>
      </QueryClientProvider>
    );
  }

  beforeEach(() => {
    vi.mocked(listLocalIssues).mockResolvedValue([
      LOCAL,
      { ...LOCAL, id: "L2", title: "Local two" },
    ]);
    vi.mocked(jiraIssueView).mockImplementation(async (_site, key) =>
      key === "PROJ-7" ? JIRA : JIRA_EIGHT,
    );
    vi.mocked(ghDiscussionView).mockImplementation(async (_repo, number) =>
      number === 7 ? DISCUSSION : DISCUSSION_EIGHT,
    );
  });

  it.each([LOCAL_CASE, JIRA_CASE, DISCUSSION_CASE])(
    "$name goes back to the top for another entity and keeps its place otherwise",
    async (c) => {
      const qc = client();
      // Both entities answered first, so the switch lands without a loading arm.
      const { rerender } = render(<CaseTabs c={c} which="b" shown qc={qc} />);
      await screen.findByRole("heading", { name: c.heading("b") });
      rerender(<CaseTabs c={c} which="a" shown qc={qc} />);
      await screen.findByRole("heading", { name: c.heading("a") });
      const column = theColumn();
      stubScroll(column, 120);

      rerender(<CaseTabs c={c} which="a" shown qc={qc} />);
      expect(column.scrollTop, "same entity re-rendered").toBe(120);

      rerender(<CaseTabs c={c} which="a" shown={false} qc={qc} />);
      rerender(<CaseTabs c={c} which="a" shown qc={qc} />);
      expect(column.scrollTop, "a tab hide and show").toBe(120);

      rerender(<CaseTabs c={c} which="b" shown qc={qc} />);
      await screen.findByRole("heading", { name: c.heading("b") });
      await waitFor(() => expect(theColumn()).toBe(column));
      expect(column.scrollTop, "another entity").toBe(0);
    },
  );

  it.each([JIRA_CASE, DISCUSSION_CASE])(
    "$name keeps a placeholder's place and resets when the next entity paints",
    async (c) => {
      const qc = client();
      const { rerender } = render(<CaseTabs c={c} which="a" shown qc={qc} />);
      await screen.findByRole("heading", { name: c.heading("a") });
      const column = theColumn();
      stubScroll(column, 120);

      // The next entity's read waits, so its predecessor paints as placeholder.
      let answer: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        answer = resolve;
      });
      c.holdNext?.(gate);
      rerender(<CaseTabs c={c} which="b" shown qc={qc} />);
      expect(
        screen.getByRole("heading", { name: c.heading("a") }),
      ).toBeInTheDocument();
      expect(column.scrollTop, "the placeholder keeps its place").toBe(120);

      answer();
      await screen.findByRole("heading", { name: c.heading("b") });
      await waitFor(() => expect(theColumn()).toBe(column));
      expect(column.scrollTop, "the next entity opens at its top").toBe(0);
    },
  );

  it.each([LOCAL_CASE, JIRA_CASE, DISCUSSION_CASE])(
    "$name remounts its thread for another entity and keeps it otherwise",
    async (c) => {
      const qc = client();
      const { rerender } = render(<CaseTabs c={c} which="b" shown qc={qc} />);
      await screen.findByRole("heading", { name: c.heading("b") });
      rerender(<CaseTabs c={c} which="a" shown qc={qc} />);
      await screen.findByRole("heading", { name: c.heading("a") });
      const viewport = threadViewport();

      rerender(<CaseTabs c={c} which="a" shown qc={qc} />);
      expect(threadViewport(), "same entity re-rendered").toBe(viewport);
      rerender(<CaseTabs c={c} which="a" shown={false} qc={qc} />);
      rerender(<CaseTabs c={c} which="a" shown qc={qc} />);
      expect(threadViewport(), "a tab hide and show").toBe(viewport);

      rerender(<CaseTabs c={c} which="b" shown qc={qc} />);
      await screen.findByRole("heading", { name: c.heading("b") });
      await waitFor(() =>
        expect(threadViewport(), "another entity").not.toBe(viewport),
      );
      expect(viewport.isConnected).toBe(false);
    },
  );

  it("LocalIssueView lands focus the thread's remount dropped on its root", async () => {
    const qc = client();
    const { rerender } = render(
      <CaseTabs c={LOCAL_CASE} which="a" shown qc={qc} />,
    );
    await screen.findByRole("heading", { name: /Local one/ });
    const viewport = threadViewport();
    viewport.tabIndex = -1;
    viewport.focus();
    expect(document.activeElement).toBe(viewport);

    rerender(<CaseTabs c={LOCAL_CASE} which="b" shown qc={qc} />);
    await screen.findByRole("heading", { name: /Local two/ });
    expect(document.activeElement, "never <body>").toBe(host());
  });

  it.each([JIRA_CASE, DISCUSSION_CASE])(
    "$name keeps its thread through a placeholder and lands focus when the next entity paints",
    async (c) => {
      const qc = client();
      const { rerender } = render(<CaseTabs c={c} which="a" shown qc={qc} />);
      await screen.findByRole("heading", { name: c.heading("a") });
      const viewport = threadViewport();

      let answer: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        answer = resolve;
      });
      c.holdNext?.(gate);
      rerender(<CaseTabs c={c} which="b" shown qc={qc} />);
      expect(
        screen.getByRole("heading", { name: c.heading("a") }),
      ).toBeInTheDocument();
      expect(threadViewport(), "the placeholder keeps the thread").toBe(
        viewport,
      );
      viewport.tabIndex = -1;
      viewport.focus();
      expect(document.activeElement).toBe(viewport);

      answer();
      await screen.findByRole("heading", { name: c.heading("b") });
      await waitFor(() => expect(threadViewport()).not.toBe(viewport));
      expect(document.activeElement, "never <body>").toBe(host());
    },
  );

  /** Lays the column out: its client box spans 0-400, and `el` sits at
   *  600-640, below the fold whatever the column's offset. */
  function stubBelowFold(column: HTMLElement, el: HTMLElement) {
    stubScroll(column, 0);
    Object.defineProperty(column, "clientHeight", {
      configurable: true,
      value: 400,
    });
    el.getBoundingClientRect = () =>
      ({ top: 600, bottom: 640, height: 40, left: 0, right: 10 }) as DOMRect;
  }

  it.each([
    {
      name: "RemoteIssueView",
      view: (n: 7 | 8) => <RemoteIssueView repoPath={REPO} number={n} />,
      heading: (n: 7 | 8) => new RegExp(`Issue ${n}`),
    },
    {
      name: "LocalIssueView",
      view: (n: 7 | 8) => (
        <LocalIssueView repoPath={REPO} id={n === 7 ? "L1" : "L2"} />
      ),
      heading: (n: 7 | 8) => (n === 7 ? /Local one/ : /Local two/),
    },
  ])(
    "$name keeps a focused column descendant in view through the reset",
    async (c) => {
      const qc = client();
      const tabs = (n: 7 | 8) => (
        <QueryClientProvider client={qc}>
          <div data-testid="view">{c.view(n)}</div>
        </QueryClientProvider>
      );
      const { rerender } = render(tabs(8));
      await screen.findByRole("heading", { name: c.heading(8) });
      rerender(tabs(7));
      await screen.findByRole("heading", { name: c.heading(7) });
      const column = theColumn();
      const header = column.querySelector("header");
      if (!header) throw new Error("no header");
      stubBelowFold(column, header);
      header.tabIndex = -1;
      header.focus();

      rerender(tabs(8));
      await screen.findByRole("heading", { name: c.heading(8) });
      expect(document.activeElement).toBe(header);
      expect(column.scrollTop, "the least that shows it").toBe(240);

      // Focus outside the column: the reset stays at the top.
      const outside = document.createElement("button");
      document.body.append(outside);
      outside.focus();
      stubScroll(column, 90);
      rerender(tabs(7));
      await screen.findByRole("heading", { name: c.heading(7) });
      expect(column.scrollTop, "focus outside").toBe(0);
    },
  );
});
