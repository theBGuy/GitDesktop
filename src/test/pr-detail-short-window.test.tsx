import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { BranchDiffView } from "@/features/compare/BranchDiffView";
import { LocalPrView } from "@/features/pulls/LocalPrView";
import { RemotePrView } from "@/features/pulls/RemotePrView";
import { TabPanel } from "@/features/repository/TabPanel";
import {
  loadBranchRules,
  loadSharedBranchRules,
} from "@/lib/branch-rules/store";
import { EMPTY_BRANCH_RULES } from "@/lib/branch-rules/types";
import {
  DETAIL_BODY_MIN_CLASS,
  DETAIL_SCROLL_CLASS,
} from "@/lib/detail-column";
import {
  forgeCommitComments,
  forgeGlMrMergeState,
  forgePrApprovals,
  forgePrDiff,
  forgePrReviewThreads,
  forgePrView,
  forgeStatus,
  gitBranchDiffFiles,
  gitCommitFiles,
  gitCompareBranches,
  gitConflictPreview,
  gitFindRemotePrResolve,
  gitStatus,
} from "@/lib/git/api";
import type { ForgeStatus, PrDetails, RepoStatus } from "@/lib/git/types";
import { type LocalPr, listLocalPrs } from "@/lib/pulls/local";
import { loadSettings, saveSettingsMerged } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { stubCanvas } from "./canvas-stub";

// A pull request's detail view at a short window: the header, its strips and
// the active section's body form one scrolling column, the footer rows stay
// pinned below it. jsdom lays nothing out, so this pins the tree that makes
// the column scroll; the live drive measures it. Remote harness after
// pr-files-new-head-path.test.tsx, local after local-pr-timeline-order.
const seen = vi.hoisted(() => ({
  surfaceProps: [] as Record<string, unknown>[],
  findOptions: [] as Record<string, unknown>[],
}));

// The local Files diff draws nothing; the stub records what BranchDiffView
// hands it. The remote panes' DiffContent stays real.
vi.mock("@/features/diff/DiffSurfaceLazy", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/features/diff/DiffSurfaceLazy")>();
  const { useReportPaneSettled } = await import(
    "@/features/diff/diff-pane-hold"
  );
  function DiffSurface(props: Record<string, unknown>) {
    seen.surfaceProps.push(props);
    useReportPaneSettled(true);
    return null;
  }
  return { ...real, DiffSurface };
});
// Records each find scope's options.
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
vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: vi.fn(async (cmd: string) => {
    throw new Error(`unanswered read: ${cmd}`);
  }),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsMerged: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  forgePrView: vi.fn(),
  forgePrApprovals: vi.fn(),
  forgePrReviewThreads: vi.fn(),
  forgeGlMrMergeState: vi.fn(),
  forgePrDiff: vi.fn(),
  forgePrDiffAt: vi.fn(
    async (
      repo: string,
      number: number,
      lens: import("@/lib/git/types").RemoteLens,
    ) => ({
      diff: await (await import("@/lib/git/api")).forgePrDiff(
        repo,
        number,
        lens,
      ),
      headProof: "proven" as const,
    }),
  ),
  forgePrMergeMessageDefaults: vi.fn(async () => ({
    commits: [],
    reason: null,
  })),
  forgePrTimeline: vi.fn(async () => []),
  forgePrMergeability: vi.fn(async () => {
    throw new Error("not read");
  }),
  gitConflictPreview: vi.fn(),
  gitCompareBranches: vi.fn(),
  gitBranchDiffFiles: vi.fn(async () => []),
  gitMergeBase: vi.fn(() => new Promise(() => undefined)),
  gitFindRemotePrResolve: vi.fn(),
  gitFetch: vi.fn(async () => undefined),
  gitObjectsPresent: vi.fn(async () => false),
  forgePrReactions: vi.fn(async () => ({ body: [], comments: {} })),
  forgeRepoWriteAccess: vi.fn(async () => ({
    canPush: true,
    canTriage: true,
    role: null,
    repo: null,
    unknownReason: null,
  })),
  forgeIssueList: vi.fn(() => new Promise(() => undefined)),
  forgeIssueView: vi.fn(() => new Promise(() => undefined)),
  getSecret: vi.fn(async () => null),
  gitBranches: vi.fn(async () => []),
  gitDefaultBranch: vi.fn(async () => "main"),
  gitRemotes: vi.fn(async () => ["origin"]),
  gitStatus: vi.fn(),
  readRepoBranchRules: vi.fn(async () => null),
  // The local commit drill-in's reads.
  commitOnRemote: vi.fn(async () => true),
  forgeCommitComments: vi.fn(async () => []),
  ghCommitAuthorAvatars: vi.fn(async () => []),
  gitCommitDetails: vi.fn(async (_repo: string, hash: string) => ({
    hash,
    subject: "Add a local line",
    body: "",
    author: "Ada",
    authorEmail: "",
    date: "2026-11-01T10:00:00Z",
    committerDate: "2026-11-01T10:00:00Z",
  })),
  gitCommitFiles: vi.fn(async () => []),
  gitLog: vi.fn(async () => []),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (p: string) => p,
  repoIdentityStrict: async (p: string) => p,
  repoIdentityUnmemoized: async (p: string) => p,
}));
vi.mock("@/features/pulls/useGeneratePrDescription", () => ({
  useGeneratePrDescription: () => ({
    generate: vi.fn(),
    generateFromDiff: vi.fn(),
    cancel: vi.fn(),
    generating: false,
    pickingLabels: false,
  }),
}));
vi.mock("@/lib/attachments/use-attachment-support", () => ({
  useAttachmentSupport: () => null,
}));
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(async () => null),
}));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, 900],
}));
vi.mock("@/features/pulls/ResolveRemotePrView", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/pulls/ResolveRemotePrView")
  >()),
  ResolveRemotePrView: () => null,
}));
// Plugin-store reads bypass the rejecting transport, so each is mocked here.
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listLocalPrs: vi.fn(),
  updateLocalPr: vi.fn(),
}));
vi.mock("@/lib/branch-rules/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/branch-rules/store")>()),
  loadBranchRules: vi.fn(),
  loadSharedBranchRules: vi.fn(),
}));

Element.prototype.scrollIntoView = vi.fn();

const REPO = "C:/repo";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const ALL_ON = new Proxy({}, { get: () => true });
const GITLAB = {
  provider: "gitlab",
  installed: true,
  authenticated: true,
  repo: "owner/repo",
  host: "gitlab.com",
  login: "me",
  capabilities: {},
  implemented: ALL_ON,
} as unknown as ForgeStatus;

const classes = (el: Element | null | undefined) =>
  (el?.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
const tokens = (s: string) => s.split(/\s+/);

function remotePr(number: number): PrDetails {
  return {
    id: `PR_${number}`,
    number,
    title: `Merge request ${number}`,
    body: "",
    author: "someone",
    authorAvatarUrl: "",
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: "feat",
    additions: 1,
    deletions: 1,
    url: `https://gitlab.com/owner/repo/-/merge_requests/${number}`,
    commits: [
      {
        oid: HEAD,
        headline: "Add a line",
        date: "2026-11-01T10:00:00Z",
        author: "Ada",
        messageBody: "",
      },
    ],
    files: [{ path: "src/a.ts", additions: 1, deletions: 1 }],
    reviews: [],
    comments: [],
    checks: [],
    checksUnknown: false,
    checksTruncated: false,
    commentsUnknown: false,
    commentsTruncated: false,
    commitsUnknown: false,
    commitsTruncated: false,
    headSha: HEAD,
    filesUnknown: false,
    filesTruncated: false,
    reviewersUnknown: false,
    labels: [],
    assignees: [],
    reviewers: [],
    completedReviewers: [],
    mergeCommitAllowed: null,
    squashMergeAllowed: null,
    rebaseMergeAllowed: null,
    stackMembers: [],
    stackUnknown: false,
    membersUnknown: false,
  } as unknown as PrDetails;
}

const localPr = (id: string): LocalPr => ({
  id,
  title: `PR ${id.toUpperCase()}`,
  body: "",
  base: "main",
  head: "feature",
  status: "open",
  approved: false,
  labels: [],
  comments: [],
  createdAt: "2026-11-01T10:00:00Z",
});

const clients: QueryClient[] = [];
function client() {
  const c = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(c);
  return c;
}

beforeEach(() => {
  vi.clearAllMocks();
  seen.surfaceProps.length = 0;
  seen.findOptions.length = 0;
  vi.mocked(gitBranchDiffFiles).mockResolvedValue([]);
  stubCanvas();
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(saveSettingsMerged).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue(GITLAB);
  vi.mocked(forgePrView).mockImplementation(async (_repo, number) =>
    remotePr(number),
  );
  vi.mocked(forgePrDiff).mockResolvedValue(
    "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
  );
  vi.mocked(forgePrApprovals).mockResolvedValue({
    viewerHasApproved: false,
    approvedBy: [],
    approvalsRequired: 0,
    approvalsLeft: 0,
    viewerRequestedChanges: false,
  });
  vi.mocked(forgePrReviewThreads).mockResolvedValue({
    threads: [],
    threadsTruncated: false,
  });
  vi.mocked(gitFindRemotePrResolve).mockResolvedValue(null);
  vi.mocked(forgeGlMrMergeState).mockResolvedValue({
    autoMergeEnabled: false,
    detailedMergeStatus: "mergeable",
    pipelineStatus: null,
  } as never);
  vi.mocked(loadBranchRules).mockResolvedValue(EMPTY_BRANCH_RULES);
  vi.mocked(loadSharedBranchRules).mockResolvedValue(EMPTY_BRANCH_RULES);
  vi.mocked(gitConflictPreview).mockResolvedValue({
    status: "clean",
    conflicts: [],
  });
  vi.mocked(gitCompareBranches).mockResolvedValue({ ahead: [], behind: [] });
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { name: "feature" },
    entries: [],
  } as unknown as RepoStatus);
  vi.mocked(listLocalPrs).mockResolvedValue([localPr("a"), localPr("b")]);
});

afterEach(() => {
  cleanup();
  for (const c of clients.splice(0)) c.clear();
  onlineManager.setOnline(true);
});

/** The column holding `header`, checked for the contract's shape. */
function columnOf(header: HTMLElement) {
  const column = header.parentElement as HTMLElement;
  expect(classes(column)).toEqual(
    expect.arrayContaining([...tokens(DETAIL_SCROLL_CLASS), "outline-none"]),
  );
  // Find's close lands focus here without adding a tab stop.
  expect(column.getAttribute("tabindex")).toBe("-1");
  return column;
}

/** The column's direct children carrying the body minimum: the active
 *  section's body, never one nested deeper. */
const bodiesOf = (column: HTMLElement) =>
  [...column.children].filter((el) =>
    tokens(DETAIL_BODY_MIN_CLASS).every((t) => el.classList.contains(t)),
  );

/** The section buttons in the header's tab row, by label. */
const sectionButtons = (header: HTMLElement) =>
  [...header.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].map(
    (b) => b.textContent ?? "",
  );
const sectionButton = (header: HTMLElement, label: string) =>
  [...header.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find(
    (b) => b.textContent === label,
  ) as HTMLButtonElement;

/** Clicks `label` and checks it took: the button reads pressed and the
 *  column's one body is new, never another section's left in place. */
async function pickAndCheck(
  user: ReturnType<typeof userEvent.setup>,
  header: HTMLElement,
  column: HTMLElement,
  label: string,
  shown: Map<string, Element>,
) {
  // By the label's leading word: a count beside it can change as reads land.
  const word = label.match(/^[A-Za-z]+/)?.[0] ?? label;
  const button = [
    ...header.querySelectorAll<HTMLButtonElement>("button[aria-pressed]"),
  ].find((b) => (b.textContent ?? "").startsWith(word));
  expect(button).toBeDefined();
  await user.click(button as HTMLButtonElement);
  expect(button).toHaveAttribute("aria-pressed", "true");
  await waitFor(() => expect(bodiesOf(column)).toHaveLength(1));
  const [body] = bodiesOf(column);
  for (const [other, node] of shown)
    if (other !== label) expect(body).not.toBe(node);
  // Per-section markers where the section has one of its own: the
  // conversation's body is its scroll area's root, the review panel's a
  // focus host.
  if (/^Conversation/.test(label))
    expect(body.querySelector(':scope > [data-slot="scroll-area"]')).not.toBe(
      null,
    );
  if (/^Review/.test(label)) expect(body.getAttribute("tabindex")).toBe("-1");
  shown.set(label, body);
}

/** Stubs `column` as a 300 px client box at the top of the viewport. */
function stubColumn(column: HTMLElement) {
  scrollTo(column, 0);
  Object.defineProperty(column, "clientHeight", {
    value: 300,
    configurable: true,
  });
  Object.defineProperty(column, "clientTop", { value: 0, configurable: true });
  column.getBoundingClientRect = () =>
    DOMRect.fromRect({ x: 0, y: 0, width: 400, height: 300 });
}

/** Places `el` 500 px down the column's content, below its fold. */
function belowTheFold(el: HTMLElement, column: HTMLElement) {
  el.getBoundingClientRect = () =>
    DOMRect.fromRect({
      x: 0,
      y: 500 - column.scrollTop,
      width: 80,
      height: 24,
    });
}

/** A scroll offset jsdom keeps on the node, as if the user had scrolled. */
const scrollTo = (el: HTMLElement, top: number) =>
  Object.defineProperty(el, "scrollTop", {
    value: top,
    writable: true,
    configurable: true,
  });

function remoteView(c: QueryClient, number: number, shown = true): ReactNode {
  return (
    <QueryClientProvider client={c}>
      <TabPanel active={shown}>
        <RemotePrView repoPath={REPO} number={number} />
      </TabPanel>
    </QueryClientProvider>
  );
}

function selectRemote(number: number) {
  act(() =>
    useUiStore.setState({
      repoPath: REPO,
      repoTab: "pulls",
      selectedPr: { kind: "remote", id: String(number) },
    }),
  );
}

async function remoteHeader(number: number) {
  const heading = await screen.findByRole(
    "heading",
    { name: new RegExp(`Merge request ${number}`) },
    { timeout: 10_000 },
  );
  return heading.closest("header") as HTMLElement;
}

describe("the remote pull request view on a short window", () => {
  it("scrolls the header and every section's body as one column, the footer pinned outside", async () => {
    const user = userEvent.setup();
    selectRemote(7);
    render(remoteView(client(), 7));
    const header = await remoteHeader(7);
    const column = columnOf(header);
    // The details notice sits first in the column, the header after it.
    expect(column.firstElementChild?.nextElementSibling).toBe(header);
    const footer = column.nextElementSibling as HTMLElement;
    expect(classes(footer)).toContain("border-t");
    expect(footer.querySelector("button")).not.toBeNull();
    const labels = sectionButtons(header);
    expect(labels.length).toBeGreaterThanOrEqual(3);
    const shown = new Map<string, Element>();
    for (const label of [...labels, labels[0]]) {
      // The section's body keeps its minimum as the column's own child (the
      // conversation's is its scroll area's root).
      await pickAndCheck(user, header, column, label, shown);
      // One header and one column across every section: nothing remounts.
      expect(document.querySelector("header")).toBe(header);
      expect(header.parentElement).toBe(column);
      expect(column.nextElementSibling).toBe(footer);
      expect(column.contains(footer)).toBe(false);
    }
    expect(tokens(DETAIL_BODY_MIN_CLASS)).toEqual(["min-h-64", "flex-1"]);
  }, 30_000);

  it("keeps the review panel inside the column and the footer's controls outside both", async () => {
    const user = userEvent.setup();
    selectRemote(7);
    render(remoteView(client(), 7));
    const header = await remoteHeader(7);
    const column = columnOf(header);
    const review = sectionButton(header, "Review");
    expect(review).toBeDefined();
    await user.click(review);
    const panel = await waitFor(() => {
      const el = column.querySelector<HTMLElement>(
        '[tabindex="-1"].min-h-64.flex-1',
      );
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(panel.parentElement).toBe(column);
    const footer = column.nextElementSibling as HTMLElement;
    for (const button of footer.querySelectorAll("button")) {
      expect(column.contains(button)).toBe(false);
      expect(panel.contains(button)).toBe(false);
    }
    expect(panel.contains(footer)).toBe(false);
    expect(footer.contains(panel)).toBe(false);
  }, 30_000);

  it("keeps the column's offset across a section switch and a tab hide, and opens another pull request at the top", async () => {
    const user = userEvent.setup();
    const c = client();
    selectRemote(7);
    const { rerender } = render(remoteView(c, 7));
    const header = await remoteHeader(7);
    const column = columnOf(header);
    scrollTo(column, 120);
    await user.click(sectionButton(header, sectionButtons(header)[1]));
    expect(column.scrollTop).toBe(120);
    rerender(remoteView(c, 7, false));
    await act(async () => undefined);
    rerender(remoteView(c, 7, true));
    await act(async () => undefined);
    expect(columnOf(header)).toBe(column);
    expect(column.scrollTop).toBe(120);
    selectRemote(8);
    rerender(remoteView(c, 8));
    await remoteHeader(8);
    // The same column node, reset by the shown pull request's change.
    expect(columnOf(document.querySelector("header") as HTMLElement)).toBe(
      column,
    );
    expect(column.scrollTop).toBe(0);
  }, 30_000);

  it("resets the column before a stack hop lands focus on the member's row", async () => {
    vi.mocked(forgePrView).mockImplementation(async (_repo, number) => ({
      ...remotePr(number),
      stack: { id: "mr-7", position: number - 6, size: 2 },
      stackMembers: [7, 8].map((n) => ({
        number: n,
        title: `Merge request ${n}`,
        state: "open",
        position: n - 6,
        headRefName: `feat-${n}`,
        baseRefName: n === 7 ? "main" : "feat-7",
      })),
    }));
    const user = userEvent.setup();
    const c = client();
    selectRemote(7);
    const { rerender } = render(remoteView(c, 7));
    const column = columnOf(await remoteHeader(7));
    // Every write to the column's offset and every focus a member row takes,
    // in the order they happen.
    const order: string[] = [];
    let top = 120;
    Object.defineProperty(column, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (value: number) => {
        top = value;
        order.push(`scrollTop=${value}`);
      },
    });
    const realFocus = HTMLElement.prototype.focus;
    const focus = vi
      .spyOn(HTMLElement.prototype, "focus")
      .mockImplementation(function (this: HTMLElement, options) {
        if (this.dataset.row) order.push(`focus #${this.dataset.row}`);
        realFocus.call(this, options);
      });
    try {
      const row = await waitFor(() => {
        const el = column.querySelector<HTMLElement>('[data-row="8"]');
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });
      await user.click(row);
      // The click's own focus is not the landing.
      order.length = 0;
      selectRemote(8);
      rerender(remoteView(c, 8));
      await remoteHeader(8);
      await waitFor(() => expect(order).toContain("focus #8"));
      expect(document.activeElement?.getAttribute("data-row")).toBe("8");
      expect(order.indexOf("scrollTop=0")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("scrollTop=0")).toBeLessThan(
        order.indexOf("focus #8"),
      );
    } finally {
      focus.mockRestore();
    }
  }, 30_000);

  it("opens a commit inside the column's commits box, the footer pinned, and Back returns to the list", async () => {
    const user = userEvent.setup();
    selectRemote(7);
    render(remoteView(client(), 7));
    const header = await remoteHeader(7);
    const column = columnOf(header);
    const footer = column.nextElementSibling as HTMLElement;
    const commits = sectionButtons(header).find((l) => /^Commits/.test(l));
    await user.click(sectionButton(header, commits as string));
    await user.click(await screen.findByRole("button", { name: /Add a line/ }));
    const back = await screen.findByRole("button", { name: "Back to commits" });
    const [box] = bodiesOf(column);
    expect(bodiesOf(column)).toHaveLength(1);
    expect(box).toContainElement(back);
    expect(column.nextElementSibling).toBe(footer);
    expect(column.contains(footer)).toBe(false);
    await user.click(back);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Back to commits" }),
      ).toBeNull(),
    );
    expect(
      await screen.findByRole("button", { name: /Add a line/ }),
    ).toBeInTheDocument();
  }, 30_000);

  it("registers its conversation's find scope to reveal through the column", async () => {
    selectRemote(7);
    render(remoteView(client(), 7));
    await remoteHeader(7);
    // On the conversation section the view's own scope is the only one that
    // is not a diff pane's.
    const own = seen.findOptions.filter((o) => o.diffPane !== true);
    expect(own.length).toBeGreaterThan(0);
    for (const options of own) expect(options.revealInScrollHost).toBe(true);
  }, 30_000);

  it("keeps a focused column control in view when another pull request resets the column", async () => {
    const user = userEvent.setup();
    const c = client();
    // Both pull requests answered first, so each switch below is cached.
    selectRemote(8);
    const { rerender } = render(remoteView(c, 8));
    await remoteHeader(8);
    selectRemote(7);
    rerender(remoteView(c, 7));
    const header = await remoteHeader(7);
    const column = columnOf(header);
    const files = sectionButtons(header).find((l) => /^Files/.test(l));
    await user.click(sectionButton(header, files as string));
    const field = await screen.findByRole(
      "textbox",
      { name: "Filter changed files" },
      { timeout: 10_000 },
    );
    stubColumn(column);
    belowTheFold(field, column);
    // Focus outside the column: the reset leaves it at the top.
    const outside = (column.nextElementSibling as HTMLElement).querySelector(
      "button",
    ) as HTMLButtonElement;
    act(() => outside.focus());
    scrollTo(column, 90);
    selectRemote(8);
    rerender(remoteView(c, 8));
    await remoteHeader(8);
    await waitFor(() => expect(column.scrollTop).toBe(0));
    // The Files filter keeps focus through a visible cached switch, below the
    // fold: the column moves the least that shows it.
    act(() => field.focus());
    selectRemote(7);
    rerender(remoteView(c, 7));
    await remoteHeader(7);
    expect(document.activeElement).toBe(field);
    await waitFor(() => expect(column.scrollTop).toBe(224));
  }, 30_000);

  it("keeps the painted pull request's place while offline, and opens the next at the top once it paints", async () => {
    const c = client();
    selectRemote(7);
    const { rerender } = render(remoteView(c, 7));
    const column = columnOf(await remoteHeader(7));
    const [thread] = bodiesOf(column);
    scrollTo(column, 120);
    try {
      act(() => onlineManager.setOnline(false));
      // #8 was never read: its details park, and #7 stays painted.
      selectRemote(8);
      rerender(remoteView(c, 8));
      await act(async () => undefined);
      expect(
        screen.getByRole("heading", { name: /Merge request 7/ }),
      ).toBeInTheDocument();
      expect(column.scrollTop, "the painted pull request keeps its place").toBe(
        120,
      );
      expect(bodiesOf(column)[0], "its thread is not remounted").toBe(thread);
      scrollTo(column, 200);
      act(() => onlineManager.setOnline(true));
      await remoteHeader(8);
      await waitFor(() => expect(column.scrollTop).toBe(0));
      expect(bodiesOf(column)[0]).not.toBe(thread);
    } finally {
      act(() => onlineManager.setOnline(true));
    }
  }, 30_000);

  it("lands Back from a commit on that commit's row in the list", async () => {
    vi.mocked(forgePrView).mockImplementation(async (_repo, number) => {
      const pr = remotePr(number);
      return {
        ...pr,
        commits: [
          ...pr.commits,
          { ...pr.commits[0], oid: SECOND, headline: "Fix a typo" },
        ],
      };
    });
    const user = userEvent.setup();
    selectRemote(7);
    render(remoteView(client(), 7));
    const header = await remoteHeader(7);
    const commits = sectionButtons(header).find((l) => /^Commits/.test(l));
    await user.click(sectionButton(header, commits as string));
    await user.click(await screen.findByRole("button", { name: /Fix a typo/ }));
    await user.click(
      await screen.findByRole("button", { name: "Back to commits" }),
    );
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-row")).toBe(SECOND),
    );
  }, 30_000);
});

const SECOND = "fedcba9876543210fedcba9876543210fedcba98";

function localView(c: QueryClient, id: string, shown = true): ReactNode {
  return (
    <QueryClientProvider client={c}>
      <TabPanel active={shown}>
        <LocalPrView repoPath={REPO} id={id} />
      </TabPanel>
    </QueryClientProvider>
  );
}

function selectLocal(id: string) {
  act(() =>
    useUiStore.setState({
      repoPath: REPO,
      selectedPr: { kind: "local", id },
    }),
  );
}

async function localHeader(id: string) {
  const heading = await screen.findByRole(
    "heading",
    { name: new RegExp(`PR ${id.toUpperCase()}`) },
    { timeout: 10_000 },
  );
  return heading.closest("header") as HTMLElement;
}

describe("the local pull request view on a short window", () => {
  it("scrolls the header and every section's body as one column, the action bar pinned outside", async () => {
    const user = userEvent.setup();
    selectLocal("a");
    render(localView(client(), "a"));
    const header = await localHeader("a");
    const column = columnOf(header);
    expect(column.firstElementChild).toBe(header);
    const bar = column.nextElementSibling as HTMLElement;
    expect(classes(bar)).toContain("border-t");
    const labels = sectionButtons(header);
    expect(labels.length).toBeGreaterThanOrEqual(3);
    const shown = new Map<string, Element>();
    for (const label of [...labels, labels[0]]) {
      await pickAndCheck(user, header, column, label, shown);
      expect(document.querySelector("header")).toBe(header);
      expect(header.parentElement).toBe(column);
      expect(column.nextElementSibling).toBe(bar);
    }
  }, 30_000);

  it("keeps the column's offset across a section switch and a tab hide, and opens another local PR at the top", async () => {
    const user = userEvent.setup();
    const c = client();
    selectLocal("a");
    const { rerender } = render(localView(c, "a"));
    const header = await localHeader("a");
    const column = columnOf(header);
    scrollTo(column, 120);
    await user.click(sectionButton(header, sectionButtons(header)[1]));
    expect(column.scrollTop).toBe(120);
    rerender(localView(c, "a", false));
    await act(async () => undefined);
    rerender(localView(c, "a", true));
    await act(async () => undefined);
    expect(column.scrollTop).toBe(120);
    selectLocal("b");
    rerender(localView(c, "b"));
    await localHeader("b");
    expect(columnOf(document.querySelector("header") as HTMLElement)).toBe(
      column,
    );
    expect(column.scrollTop).toBe(0);
  }, 30_000);

  it("registers its conversation's find scope to reveal through the column, and its Files diff too", async () => {
    vi.mocked(gitBranchDiffFiles).mockResolvedValue([
      {
        path: "src/a.ts",
        added: 1,
        deleted: 1,
        isBinary: false,
        binaryKind: null,
      },
    ]);
    const user = userEvent.setup();
    selectLocal("a");
    render(localView(client(), "a"));
    const header = await localHeader("a");
    const own = seen.findOptions.filter((o) => o.diffPane !== true);
    expect(own.length).toBeGreaterThan(0);
    for (const options of own) expect(options.revealInScrollHost).toBe(true);
    const files = sectionButtons(header).find((l) => /^Files/.test(l));
    await user.click(sectionButton(header, files as string));
    await waitFor(() => expect(seen.surfaceProps.length).toBeGreaterThan(0));
    expect(seen.surfaceProps.at(-1)?.revealInScrollHost).toBe(true);
  }, 30_000);

  it("leaves the Compare tab's branch diff at its own scroll host", async () => {
    vi.mocked(gitBranchDiffFiles).mockResolvedValue([
      {
        path: "src/a.ts",
        added: 1,
        deleted: 1,
        isBinary: false,
        binaryKind: null,
      },
    ]);
    render(
      <QueryClientProvider client={client()}>
        <BranchDiffView
          repoPath={REPO}
          base="main"
          compare="feature"
          filterSurface="compare"
        />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(seen.surfaceProps.length).toBeGreaterThan(0));
    expect(seen.surfaceProps.at(-1)?.revealInScrollHost).toBe(false);
  }, 30_000);

  it("opens a local commit inside the commits box: the back row, then a slot that holds the commit's column", async () => {
    vi.mocked(gitCompareBranches).mockResolvedValue({
      ahead: [
        {
          hash: HEAD,
          subject: "Add a local line",
          author: "Ada",
          authorEmail: "",
          date: "2026-11-01T10:00:00Z",
          committerDate: "2026-11-01T10:00:00Z",
          tags: [],
        },
      ],
      behind: [],
    } as never);
    const user = userEvent.setup();
    selectLocal("a");
    render(localView(client(), "a"));
    const header = await localHeader("a");
    const column = columnOf(header);
    const commits = sectionButtons(header).find((l) => /^Commits/.test(l));
    await user.click(sectionButton(header, commits as string));
    await user.click(
      await screen.findByRole("button", { name: /Add a local line/ }),
    );
    const back = await screen.findByRole("button", { name: "Back to commits" });
    const subject = await screen.findByRole("heading", {
      name: "Add a local line",
    });
    const detail = subject.closest(
      "[data-commit-detail-focus-host]",
    ) as HTMLElement;
    expect(column).toContainElement(detail);
    // The commits box is the column's one body: its back row, then the slot.
    const [box] = bodiesOf(column);
    expect(bodiesOf(column)).toHaveLength(1);
    expect(classes(box)).toEqual(expect.arrayContaining(["flex", "flex-col"]));
    expect(box.children).toHaveLength(2);
    expect(box.firstElementChild).toContainElement(back);
    const slot = box.lastElementChild as HTMLElement;
    expect(slot).toContainElement(detail);
    // The slot shrinks inside the box, so the commit's own column scrolls.
    expect(classes(slot)).toEqual(
      expect.arrayContaining(["min-h-0", "flex-1"]),
    );
    expect(classes(detail)).toEqual(
      expect.arrayContaining(tokens(DETAIL_SCROLL_CLASS)),
    );
  }, 30_000);

  it("a comment's file link in a local commit keeps the focused row inside both columns", async () => {
    vi.mocked(gitCompareBranches).mockResolvedValue({
      ahead: [
        {
          hash: HEAD,
          subject: "Add a local line",
          author: "Ada",
          authorEmail: "",
          date: "2026-11-01T10:00:00Z",
          committerDate: "2026-11-01T10:00:00Z",
          tags: [],
        },
      ],
      behind: [],
    } as never);
    const file = { path: "src/a.ts", added: 1, deleted: 0, isBinary: false };
    vi.mocked(gitCommitFiles).mockResolvedValue([
      file,
      { ...file, path: "src/b.ts" },
    ] as never);
    vi.mocked(forgeCommitComments).mockResolvedValue([
      {
        id: "line",
        author: "octo",
        body: "a line note",
        createdAt: "2026-01-01T00:00:00Z",
        viewerDidAuthor: false,
        path: "src/b.ts",
        line: 1,
        startLine: null,
        position: null,
      },
    ]);
    onTestFinished(() => {
      vi.mocked(gitCommitFiles).mockImplementation(async () => []);
      vi.mocked(forgeCommitComments).mockImplementation(async () => []);
    });
    // The PR column and the commit column each 200 px tall over 1000 px, the
    // commit column 150 px down the PR column, the diff 300 px and the row
    // 520 px down the commit column. A box's top is its base offset less the
    // scroll of every column above it; anything else is 1200 px wide, so the
    // rail draws rows.
    const hosts: HTMLElement[] = [];
    let diff: Element | null = null;
    const isRow = (el: Element) => el.matches('[data-path="src/b.ts"]');
    const base = (el: Element) =>
      el === hosts[0] ? 0 : el === hosts[1] ? 150 : el === diff ? 450 : 670;
    const measured = (el: Element) =>
      hosts.includes(el as HTMLElement) || el === diff || isRow(el);
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (!measured(this)) return DOMRect.fromRect({ width: 1200 });
        const above = hosts
          .filter((h) => h !== this && h.contains(this))
          .reduce((sum, h) => sum + h.scrollTop, 0);
        return DOMRect.fromRect({
          y: base(this) - above,
          width: 1200,
          height: this === diff ? 400 : isRow(this) ? 28 : 200,
        });
      });
    onTestFinished(() => rect.mockRestore());
    const user = userEvent.setup();
    selectLocal("a");
    render(localView(client(), "a"));
    const header = await localHeader("a");
    const column = columnOf(header);
    const commits = sectionButtons(header).find((l) => /^Commits/.test(l));
    await user.click(sectionButton(header, commits as string));
    await user.click(
      await screen.findByRole("button", { name: /Add a local line/ }),
    );
    const link = await screen.findByTitle(/^Open src.b[.]ts.* in the diff$/);
    const detail = link.closest(
      "[data-commit-detail-focus-host]",
    ) as HTMLElement;
    expect(column).toContainElement(detail);
    diff = detail.querySelector("main");
    expect(diff).not.toBeNull();
    hosts.push(column, detail);
    // jsdom computes no class styles: both columns scroll by inline style.
    for (const el of hosts) {
      el.style.overflowY = "auto";
      for (const [key, value] of Object.entries({
        clientHeight: 200,
        scrollHeight: 1000,
        clientWidth: 1200,
        scrollWidth: 1200,
        clientTop: 0,
        clientLeft: 0,
      }))
        Object.defineProperty(el, key, { value, configurable: true });
      scrollTo(el, 0);
    }
    act(() => link.focus());
    act(() => link.click());
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-path")).toBe(
        "src/b.ts",
      ),
    );
    const row = (document.activeElement as HTMLElement).getBoundingClientRect();
    for (const host of hosts) {
      const hostTop = host.getBoundingClientRect().top;
      expect(row.top).toBeGreaterThanOrEqual(hostTop);
      expect(row.bottom).toBeLessThanOrEqual(hostTop + host.clientHeight);
    }
  }, 30_000);

  it("keeps a focused column control in view when another local PR resets the column", async () => {
    const c = client();
    selectLocal("a");
    const { rerender } = render(localView(c, "a"));
    const header = await localHeader("a");
    const column = columnOf(header);
    stubColumn(column);
    const target = sectionButton(header, sectionButtons(header)[1]);
    belowTheFold(target, column);
    act(() => target.focus());
    scrollTo(column, 90);
    selectLocal("b");
    rerender(localView(c, "b"));
    await localHeader("b");
    expect(column.scrollTop).toBe(224);
    // A header control survives the switch, so the landing leaves it alone.
    expect(document.activeElement).toBe(target);
    // Focus outside the column: the reset leaves it at the top.
    act(() => (document.activeElement as HTMLElement).blur());
    scrollTo(column, 90);
    selectLocal("a");
    rerender(localView(c, "a"));
    await localHeader("a");
    expect(column.scrollTop).toBe(0);
  }, 30_000);

  it("gives each local PR a fresh conversation thread and lands focus that fell out of it on the view", async () => {
    const c = client();
    selectLocal("a");
    // A first mount takes no focus.
    const { rerender } = render(localView(c, "a"));
    const header = await localHeader("a");
    const column = columnOf(header);
    expect(document.activeElement).toBe(document.body);
    const viewport = () =>
      column.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');
    const first = viewport() as HTMLElement;
    expect(first).not.toBeNull();
    scrollTo(first, 50);
    // A same-PR render and a hide and show keep the thread.
    rerender(localView(c, "a"));
    await act(async () => undefined);
    expect(viewport()).toBe(first);
    rerender(localView(c, "a", false));
    await act(async () => undefined);
    rerender(localView(c, "a", true));
    await act(async () => undefined);
    expect(viewport()).toBe(first);
    expect(first.scrollTop).toBe(50);
    // Focus inside the thread falls with it on a switch, onto the view's sink.
    first.tabIndex = -1;
    act(() => first.focus());
    expect(document.activeElement).toBe(first);
    selectLocal("b");
    rerender(localView(c, "b"));
    await localHeader("b");
    const next = viewport() as HTMLElement;
    expect(next).not.toBe(first);
    expect(next.scrollTop).toBe(0);
    expect(document.activeElement).toBe(
      screen.getByRole("group", { name: "Pull request" }),
    );
  }, 30_000);

  it("lands Back from a local commit on its row, or the first row once it left the list", async () => {
    const ahead = (subjects: [string, string][]) => ({
      ahead: subjects.map(([hash, subject]) => ({
        hash,
        subject,
        author: "Ada",
        authorEmail: "",
        date: "2026-11-01T10:00:00Z",
        committerDate: "2026-11-01T10:00:00Z",
        tags: [],
      })),
      behind: [],
    });
    vi.mocked(gitCompareBranches).mockResolvedValue(
      ahead([
        [HEAD, "Add a local line"],
        [SECOND, "Fix a local typo"],
      ]) as never,
    );
    const user = userEvent.setup();
    const c = client();
    selectLocal("a");
    render(localView(c, "a"));
    const header = await localHeader("a");
    const commits = sectionButtons(header).find((l) => /^Commits/.test(l));
    await user.click(sectionButton(header, commits as string));
    const open = async (subject: RegExp) => {
      await user.click(await screen.findByRole("button", { name: subject }));
      return screen.findByRole("button", { name: "Back to commits" });
    };
    await user.click(await open(/Fix a local typo/));
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-row")).toBe(SECOND),
    );
    // The opened commit drops out of the list while its detail shows.
    const back = await open(/Fix a local typo/);
    vi.mocked(gitCompareBranches).mockResolvedValue(
      ahead([[HEAD, "Add a local line"]]) as never,
    );
    await act(() => c.invalidateQueries());
    await user.click(back);
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-row")).toBe(HEAD),
    );
  }, 30_000);
});
