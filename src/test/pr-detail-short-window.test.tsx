import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps, ReactNode } from "react";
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
import { landFocus } from "@/components/confirm-swap-focus";
import { checksRerunOffer, jobRerunOffer } from "@/features/actions/status";
import { BranchDiffView } from "@/features/compare/BranchDiffView";
import { LocalPrView } from "@/features/pulls/LocalPrView";
import { PR_SWITCH_LOADING_REASON } from "@/features/pulls/PrMergeabilityBanner";
import { RemotePrView } from "@/features/pulls/RemotePrView";
import { PrDiffFailedNotice } from "@/features/pulls/RemotePrViewParts";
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
import { installFocusRescue } from "@/lib/focus-rescue";
import {
  forgeBbPrTasks,
  forgeCommitComments,
  forgeGlMrMergeState,
  forgePrApprovals,
  forgePrDiff,
  forgePrReviewThreads,
  forgePrTimeline,
  forgePrView,
  forgeStatus,
  gitBranchDiffFiles,
  gitCommitFiles,
  gitCompareBranches,
  gitConflictPreview,
  gitFindRemotePrResolve,
  gitStatus,
} from "@/lib/git/api";
import { prDetailsOptions, repoKeys } from "@/lib/git/queries";
import type {
  ForgeStatus,
  PrCheckOut,
  PrDetails,
  PrTask,
  RepoStatus,
} from "@/lib/git/types";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { ACT_PENDING_REASON } from "@/lib/offline-writes";
import { type LocalPr, listLocalPrs } from "@/lib/pulls/local";
import { addDraft, updateDraft } from "@/lib/pulls/review-drafts";
import { loadSettings, saveSettingsMerged } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { invoke } from "@/lib/tauri/invoke";
import { stubCanvas } from "./canvas-stub";
import { holdExitAnimations } from "./hold-exit-animations";

// A pull request's detail view at a short window: the header, its strips and
// the active section's body form one scrolling column, the footer rows stay
// pinned below it. jsdom lays nothing out, so this pins the tree that makes
// the column scroll; the live drive measures it. Remote harness after
// pr-files-new-head-path.test.tsx, local after local-pr-timeline-order.
const seen = vi.hoisted(() => ({
  surfaceProps: [] as Record<string, unknown>[],
  findOptions: [] as Record<string, unknown>[],
  /** Draws the real conflict takeover instead of nothing. */
  realTakeover: false,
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
  forgeBbPrTasks: vi.fn(async () => {
    throw new Error("not read");
  }),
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
  // The approval's tip read; answered, since cases here wait out every refetch.
  gitLocalPrHeadTip: vi.fn(async () => "e".repeat(40)),
  gitBranchAheadCount: vi.fn(async () => 0),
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
  repoIdentity: async (p: string) => `${p}/.git`,
  repoIdentityStrict: async (p: string) => `${p}/.git`,
  repoIdentityUnmemoized: async (p: string) => `${p}/.git`,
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
vi.mock("@/features/pulls/ResolveRemotePrView", async (importOriginal) => {
  const real =
    await importOriginal<
      typeof import("@/features/pulls/ResolveRemotePrView")
    >();
  const { ResolveRemotePrView } = real;
  return {
    ...real,
    ResolveRemotePrView: (props: ComponentProps<typeof ResolveRemotePrView>) =>
      seen.realTakeover ? <ResolveRemotePrView {...props} /> : null,
  };
});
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

function remoteView(
  c: QueryClient,
  number: number,
  shown = true,
  repo = REPO,
): ReactNode {
  return (
    <QueryClientProvider client={c}>
      <TabPanel active={shown}>
        <RemotePrView repoPath={repo} number={number} />
      </TabPanel>
    </QueryClientProvider>
  );
}

function selectRemote(number: number, repo = REPO) {
  act(() =>
    useUiStore.setState({
      repoPath: repo,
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

  // Control: render a Merge in the column, the footer's renamed; red: the
  // footer containment.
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
    expect(classes(footer)).toContain("border-t");
    // Found on the page, not in the footer, so one moved into the column fails.
    const actions = [
      screen.getByRole("button", { name: /^Close/ }),
      screen.getByRole("button", { name: /^Merge$/ }),
    ];
    for (const button of actions) {
      expect(footer).toContainElement(button);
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

  it("lands a focused diff Retry that moves to the Files line in view, focused without a native scroll", async () => {
    vi.mocked(forgePrDiff).mockRejectedValue(new Error("diff failed"));
    // The moved Retry is 500 px down the column, below its fold.
    const realRect = HTMLElement.prototype.getBoundingClientRect;
    let column: HTMLElement | null = null;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (column === null || !isDiffRetry(this)) return realRect.call(this);
        return DOMRect.fromRect({
          x: 0,
          y: 500 - column.scrollTop,
          width: 80,
          height: 24,
        });
      },
    );
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const user = userEvent.setup();
    const c = client();
    selectRemote(7);
    render(remoteView(c, 7));
    const header = await remoteHeader(7);
    const files = sectionButtons(header).find((l) => /^Files/.test(l));
    await user.click(sectionButton(header, files as string));
    const retry = await diffRetry();
    column = columnOf(header);
    stubColumn(column);
    // jsdom applies no stylesheet: the column scrolls 3000 px of content.
    column.style.overflowY = "auto";
    Object.defineProperty(column, "scrollHeight", {
      value: 3000,
      configurable: true,
    });
    act(() => retry.focus());
    expect(retry).toHaveFocus();
    // A details-only refresh loses the file list; the diff stays failed, so
    // its Retry moves to the Files tab's own line.
    vi.mocked(forgePrView).mockImplementation(
      async (_repo, number) =>
        ({ ...remotePr(number), files: [], filesUnknown: true }) as PrDetails,
    );
    focus.mockClear();
    await act(() =>
      c.refetchQueries({
        queryKey: prDetailsOptions(REPO, 7, "origin").queryKey,
        exact: true,
      }),
    );
    await waitFor(() => expect(retry.isConnected).toBe(false));
    const moved = await diffRetry();
    expect(moved).not.toBe(retry);
    await waitFor(() => expect(moved).toHaveFocus());
    const landings = focus.mock.contexts
      .map((el, i) => [el, focus.mock.calls[i][0]] as const)
      .filter(([el]) => el === moved);
    expect(landings).toEqual([[moved, { preventScroll: true }]]);
    // Revealed through the column: both edges inside the 300 px box.
    expect(column.scrollTop).toBeGreaterThan(0);
    expect(500 - column.scrollTop).toBeGreaterThanOrEqual(0);
    expect(500 + 24 - column.scrollTop).toBeLessThanOrEqual(300);
    // The landing went through landFocus: a repeat of an Enter held from
    // before it is prevented on the moved Retry, and a fresh Enter retries.
    expect(
      fireEvent.keyDown(moved, { key: "Enter", repeat: true }),
      "a held Enter's repeat on the moved Retry is prevented",
    ).toBe(false);
    const reads = vi.mocked(forgePrDiff).mock.calls.length;
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(vi.mocked(forgePrDiff).mock.calls.length).toBeGreaterThan(reads),
    );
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

  describe("a refresh that drops a focused commit", () => {
    const withCommits = (oids: string[]) =>
      vi.mocked(forgePrView).mockImplementation(async (_repo, number) => {
        const pr = remotePr(number);
        return {
          ...pr,
          commits: oids.map((oid) => ({
            ...pr.commits[0],
            oid,
            headline: oid === SECOND ? "Fix a typo" : pr.commits[0].headline,
          })),
        };
      });
    const refetch = (c: QueryClient) =>
      act(() =>
        c.refetchQueries({
          queryKey: prDetailsOptions(REPO, 7, "origin").queryKey,
          exact: true,
        }),
      );
    const frame = () =>
      act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    async function openCommits(c: QueryClient, outside = false) {
      const user = userEvent.setup();
      selectRemote(7);
      render(
        <>
          {outside && <button type="button">Outside</button>}
          {remoteView(c, 7)}
        </>,
      );
      const header = await remoteHeader(7);
      const commits = sectionButtons(header).find((l) => /^Commits/.test(l));
      await user.click(sectionButton(header, commits as string));
      return user;
    }

    // Control: drop the drill-in's leave arm; red: focus stays on <body>.
    it("lands on the list's first row when it was the drilled commit", async () => {
      withCommits([HEAD, SECOND]);
      const c = client();
      const user = await openCommits(c);
      await user.click(
        await screen.findByRole("button", { name: /Fix a typo/ }),
      );
      const back = await screen.findByRole("button", {
        name: "Back to commits",
      });
      act(() => back.focus());
      withCommits([HEAD]);
      await refetch(c);
      await waitFor(() => expect(back.isConnected).toBe(false));
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("data-row")).toBe(HEAD),
      );
    }, 30_000);

    // Control: arm without the lost-focus check; red: the landing takes focus
    // from Outside.
    it("leaves focus placed outside the view where it is", async () => {
      withCommits([HEAD, SECOND]);
      const c = client();
      const user = await openCommits(c, true);
      await user.click(
        await screen.findByRole("button", { name: /Fix a typo/ }),
      );
      const outside = screen.getByRole("button", { name: "Outside" });
      act(() => outside.focus());
      withCommits([HEAD]);
      await refetch(c);
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Back to commits" }),
        ).toBeNull(),
      );
      await frame();
      await frame();
      expect(outside).toHaveFocus();
    }, 30_000);

    // Control: drop the framed host's data-focus-rescue; red: focus stays on
    // <body>.
    it("lands a dropped list row's focus on the view's host", async () => {
      onTestFinished(installFocusRescue());
      withCommits([HEAD, SECOND]);
      const c = client();
      await openCommits(c);
      const row = (
        await screen.findByRole("button", { name: /Fix a typo/ })
      ).closest("[data-row]") as HTMLElement;
      act(() => row.focus());
      withCommits([HEAD]);
      await refetch(c);
      await waitFor(() => expect(row.isConnected).toBe(false));
      const host = (await remoteHeader(7)).closest(
        "[data-focus-rescue]",
      ) as HTMLElement;
      expect(host).not.toBeNull();
      await waitFor(() => expect(host).toHaveFocus());
    }, 30_000);
  });

  // Control: the batch handoff tests `<body>` instead of focusIsLost(); red:
  // focus stays on the view's host, where the rescue landed it.
  it("hands a re-run's focus to the checks summary after the rescue landed", async () => {
    onTestFinished(installFocusRescue());
    const failing: PrCheckOut = {
      name: "build",
      status: "FAILURE",
      runId: "101",
      startedAt: "2026-11-01T10:00:00Z",
      completedAt: "2026-11-01T10:05:00Z",
    };
    const withChecks = (checks: PrCheckOut[]) =>
      vi
        .mocked(forgePrView)
        .mockImplementation(
          async (_repo, number) =>
            ({ ...remotePr(number), checks }) as PrDetails,
        );
    withChecks([failing]);
    const prior = vi.mocked(invoke).getMockImplementation();
    onTestFinished(() => {
      vi.mocked(invoke).mockImplementation(prior as typeof invoke);
    });
    let started: () => void = () => undefined;
    const reruns: string[] = [];
    vi.mocked(invoke).mockImplementation((async (cmd: string) => {
      if (cmd !== "forge_ci_run_rerun")
        throw new Error(`unanswered read: ${cmd}`);
      reruns.push(cmd);
      await new Promise<void>((resolve) => {
        started = resolve;
      });
    }) as typeof invoke);
    const c = client();
    selectRemote(7);
    render(remoteView(c, 7));
    const rerun = (
      await screen.findByText(checksRerunOffer("gitlab", true)?.label as string)
    ).closest("button") as HTMLButtonElement;
    const summary = rerun
      .closest(".justify-between")
      ?.querySelector("button[aria-expanded]") as HTMLButtonElement;
    expect(summary).not.toBeNull();
    await userEvent.setup().click(rerun);
    await waitFor(() => expect(reruns).toHaveLength(1));
    // The run turns running during the await, so the offer leaves under focus.
    withChecks([
      {
        name: "build",
        status: "IN_PROGRESS",
        runId: "101",
        startedAt: "2026-11-01T10:06:00Z",
      },
    ]);
    await act(() =>
      c.refetchQueries({
        queryKey: prDetailsOptions(REPO, 7, "origin").queryKey,
        exact: true,
      }),
    );
    await waitFor(() => expect(rerun.isConnected).toBe(false));
    const host = (await remoteHeader(7)).closest(
      "[data-focus-rescue]",
    ) as HTMLElement;
    await waitFor(() => expect(host).toHaveFocus());
    await act(async () => started());
    await waitFor(() => expect(summary).toHaveFocus());
  }, 30_000);

  // Control: key useCommitRowLanding on hold.shownKey; red: the landing that
  // #8's paint should retire focuses #8's row.
  it("keys the Back landing on the painted pull request, not the selected one", async () => {
    const eights: (() => void)[] = [];
    const paintEight = () => {
      for (const resolve of eights.splice(0)) resolve();
    };
    const withSecond = (number: number) => {
      const pr = remotePr(number);
      return {
        ...pr,
        commits: [
          ...pr.commits,
          { ...pr.commits[0], oid: SECOND, headline: "Fix a typo" },
        ],
      };
    };
    vi.mocked(forgePrView).mockImplementation((_repo, number) =>
      number === 8
        ? new Promise((resolve) => {
            eights.push(() => resolve(withSecond(8)));
          })
        : Promise.resolve(withSecond(number)),
    );
    const user = userEvent.setup();
    const c = client();
    selectRemote(7);
    const { rerender } = render(remoteView(c, 7));
    const header = await remoteHeader(7);
    const commits = sectionButtons(header).find((l) => /^Commits/.test(l));
    await user.click(sectionButton(header, commits as string));
    const back = () => screen.findByRole("button", { name: "Back to commits" });
    try {
      act(() => onlineManager.setOnline(false));
      // #8 is selected but never read: #7 stays painted, its commits listed.
      selectRemote(8);
      rerender(remoteView(c, 8));
      await act(async () => undefined);
      expect(
        screen.getByRole("heading", { name: /Merge request 7/ }),
      ).toBeInTheDocument();
      await user.click(
        await screen.findByRole("button", { name: /Fix a typo/ }),
      );
      await user.click(await back());
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("data-row")).toBe(SECOND),
      );
      // Again, with #8 painting between the Back and its landing frame.
      await user.click(
        await screen.findByRole("button", { name: /Fix a typo/ }),
      );
      const backButton = await back();
      // The Back's commit schedules the landing frame, held until #8 has
      // come online and painted.
      const frames: FrameRequestCallback[] = [];
      const raf = vi
        .spyOn(window, "requestAnimationFrame")
        .mockImplementation((cb) => frames.push(cb));
      try {
        act(() => {
          fireEvent.click(backButton);
        });
      } finally {
        raf.mockRestore();
      }
      expect(frames.length).toBeGreaterThan(0);
      act(() => onlineManager.setOnline(true));
      await waitFor(() => expect(eights).toHaveLength(1));
      await act(async () => paintEight());
      await screen.findByRole("heading", { name: /Merge request 8/ });
      // #8 lists the same commit, so a landing that kept going would find it.
      expect(document.querySelector(`[data-row="${SECOND}"]`)).not.toBeNull();
      act(() => {
        for (const cb of frames.splice(0)) cb(performance.now());
      });
      expect(document.activeElement?.closest("[data-row]") ?? null).toBeNull();
    } finally {
      act(() => onlineManager.setOnline(true));
    }
  }, 30_000);
});

// Offline, the selection moves to #8 while #7 stays painted. #8 then paints
// from an answer written into the cache, with no loading frame in between.
describe("a pull request painted for another one selected offline", () => {
  const listed = (number: number, oids: string[]) => {
    const pr = remotePr(number);
    return {
      ...pr,
      commits: oids.map((oid) => ({
        ...pr.commits[0],
        oid,
        headline: oid === SECOND ? "Fix a typo" : pr.commits[0].headline,
      })),
    };
  };
  const paintEight = (c: QueryClient, oids: string[]) =>
    act(async () => {
      c.setQueryData(
        prDetailsOptions(REPO, 8, "origin").queryKey,
        listed(8, oids),
      );
    });
  /** The numbers the commit-diff reads of `oid` were asked under. */
  const diffNumbers = (c: QueryClient, oid: string) =>
    c
      .getQueryCache()
      .findAll({ queryKey: ["repo", REPO, "pr", "origin"] })
      .map((q) => q.queryKey as unknown[])
      .filter((key) => key[5] === "commit-diff" && key[6] === oid)
      .map((key) => key[4]);
  const frames = () =>
    act(async () => {
      for (let i = 0; i < 3; i++)
        await new Promise((resolve) => requestAnimationFrame(resolve));
    });
  const hostOf = async (number: number) =>
    (await remoteHeader(number)).closest("[data-focus-rescue]") as HTMLElement;
  const backButton = () =>
    screen.findByRole("button", { name: "Back to commits" });

  async function openCommits(
    user: ReturnType<typeof userEvent.setup>,
    c: QueryClient,
  ) {
    vi.mocked(forgePrView).mockImplementation(async (_repo, number) =>
      listed(number, [HEAD, SECOND]),
    );
    selectRemote(7);
    const view = render(remoteView(c, 7));
    const header = await remoteHeader(7);
    const commits = sectionButtons(header).find((l) => /^Commits/.test(l));
    await user.click(sectionButton(header, commits as string));
    await screen.findByRole("button", { name: /Fix a typo/ });
    return (number: number) => {
      selectRemote(number);
      view.rerender(remoteView(c, number));
    };
  }

  /** #7 painted under a selected #8, its second commit drilled into. */
  async function drillOffline(c: QueryClient) {
    const user = userEvent.setup();
    const select = await openCommits(user, c);
    act(() => onlineManager.setOnline(false));
    select(8);
    await act(async () => undefined);
    expect(
      screen.getByRole("heading", { name: /Merge request 7/ }),
    ).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: /Fix a typo/ }));
    const back = await backButton();
    act(() => back.focus());
    return back;
  }

  // Controls: hand the drill-in shownNumber; red: the read's number. Arm the
  // return without the painted-key compare; red: focus on #8's first row.
  it("reads the drilled commit under its own number, and lands the host when the next one lacks it", async () => {
    const c = client();
    const back = await drillOffline(c);
    expect(diffNumbers(c, SECOND)).toEqual([7]);
    await paintEight(c, [HEAD]);
    const host = await hostOf(8);
    expect(back.isConnected).toBe(false);
    await frames();
    expect(document.querySelector(`[data-row="${HEAD}"]`)).not.toBeNull();
    expect(host).toHaveFocus();
  }, 30_000);

  it("keeps the drill-in and its focus when the next one has the commit too, read under that one's number", async () => {
    const c = client();
    const back = await drillOffline(c);
    await paintEight(c, [HEAD, SECOND]);
    await hostOf(8);
    await frames();
    expect(await backButton()).toBe(back);
    expect(back).toHaveFocus();
    expect(diffNumbers(c, SECOND).sort()).toEqual([7, 8]);
  }, 30_000);

  // Control: unkey the commits list; red: the row stays connected.
  it("lands a focused commit row's focus on the host when the next list paints, though both list the commit", async () => {
    const user = userEvent.setup();
    const c = client();
    const select = await openCommits(user, c);
    act(() => onlineManager.setOnline(false));
    select(8);
    await act(async () => undefined);
    const row = document.querySelector<HTMLElement>(`[data-row="${HEAD}"]`);
    act(() => row?.focus());
    expect(row).toHaveFocus();
    await paintEight(c, [HEAD, SECOND]);
    const host = await hostOf(8);
    await frames();
    expect(row?.isConnected).toBe(false);
    expect(host).toHaveFocus();
  }, 30_000);

  // Control: unkey the commits list; red: 120.
  // jsdom scrolls nothing: the offset is the viewport node's own property, so
  // this pins that the next list opens on a fresh viewport.
  it("opens the next pull request's commits list at its top", async () => {
    const user = userEvent.setup();
    const c = client();
    const select = await openCommits(user, c);
    const viewport = () =>
      document
        .querySelector(`[data-row="${HEAD}"]`)
        ?.closest('[data-slot="scroll-area-viewport"]') as HTMLElement;
    scrollTo(viewport(), 120);
    expect(viewport().scrollTop).toBe(120);
    select(8);
    await remoteHeader(8);
    await waitFor(() => expect(viewport()).not.toBeNull());
    expect(viewport().scrollTop).toBe(0);
  }, 30_000);

  describe("a control that writes to the one selected", () => {
    const seedDrafts = (c: QueryClient, number: number, bodies: string[]) =>
      c.setQueryData(
        ["repo", REPO, "pr", "origin", number, "review-drafts"],
        bodies.map((body, i) => ({
          id: `d${number}-${i}`,
          path: "src/a.ts",
          line: 1,
          side: "new",
          body,
          createdAt: "2026-11-01T10:00:00Z",
        })),
      );
    /** Every write asked for so far, parked ones included. */
    const writes = (c: QueryClient) =>
      c
        .getMutationCache()
        .getAll()
        .map((m) => m.state.variables);
    const bar = () => screen.queryByText("Review in progress");

    /** #7 painted online with `label` open; the call selects #8 offline. */
    async function openSection(c: QueryClient, label: string) {
      const user = userEvent.setup();
      selectRemote(7);
      const view = render(remoteView(c, 7));
      const header = await remoteHeader(7);
      const button = [
        ...header.querySelectorAll<HTMLButtonElement>("button[aria-pressed]"),
      ].find((b) => (b.textContent ?? "").startsWith(label));
      await user.click(button as HTMLButtonElement);
      const select = async () => {
        act(() => onlineManager.setOnline(false));
        selectRemote(8);
        view.rerender(remoteView(c, 8));
        await act(async () => undefined);
        expect(
          screen.getByRole("heading", { name: /Merge request 7/ }),
        ).toBeInTheDocument();
      };
      return { user, view, select };
    }
    /** The palette's discard, once the painted drafts have enabled it. */
    const openDiscard = async () => {
      await frames();
      act(() => dispatchAction("discard-pending-review"));
    };
    const land = async (c: QueryClient) => {
      await paintEight(c, [HEAD]);
      act(() => onlineManager.setOnline(true));
      await remoteHeader(8);
    };

    // Controls: hand MrTimeTracking triageReason; red: the disabled field. Test
    // only `held` in either write callback; red: the writes.
    it("holds the time fields with the reason, and tracks time again once it paints", async () => {
      const c = client();
      const { user, select } = await openSection(c, "Conversation");
      c.setQueryData(["repo", REPO, "pr", "origin", 8, "time-stats"], {
        timeEstimate: 10_800,
        totalTimeSpent: 3_600,
        humanTimeEstimate: "3h",
        humanTotalTimeSpent: "1h",
      });
      await select();
      await user.click(screen.getByRole("button", { name: "Time tracking" }));
      const spent = await screen.findByLabelText("Add spent time");
      expect(spent).toBeDisabled();
      expect(screen.getByLabelText("Set time estimate")).toBeDisabled();
      expect(spent.closest("[title]")).toHaveAttribute(
        "title",
        PR_SWITCH_LOADING_REASON,
      );
      await user.click(spent);
      await user.keyboard("45m{Enter}");
      for (const name of ["Clear", "Reset"])
        await user.click(screen.getByRole("button", { name }));
      // Events sent straight to the disabled fields reach the write callbacks.
      const estimate = screen.getByLabelText("Set time estimate");
      fireEvent.change(estimate, { target: { value: "5h" } });
      fireEvent.blur(estimate);
      fireEvent.change(spent, { target: { value: "45m" } });
      fireEvent.keyDown(spent, { key: "Enter" });
      expect(writes(c)).toEqual([]);

      await land(c);
      await waitFor(() =>
        expect(screen.getByLabelText("Add spent time")).toBeEnabled(),
      );
      await user.type(screen.getByLabelText("Add spent time"), "45m{Enter}");
      expect(writes(c)).toEqual([{ number: 8, duration: "45m" }]);
    }, 30_000);

    // Control: pass drafts.data unconditionally AND let the file slot place
    // drafts over a placeholder diff; red: the card's absence. Either gate alone
    // keeps it green.
    it("keeps its pending comments off the painted diff, and shows them once it paints", async () => {
      const c = client();
      const { user, select } = await openSection(c, "Files");
      await screen.findByText("new");
      seedDrafts(c, 8, ["Draft for eight"]);
      await select();
      await frames();
      expect(screen.getByText("new")).toBeInTheDocument();
      expect(screen.queryByText("Draft for eight")).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Delete pending comment" }),
      ).toBeNull();

      await land(c);
      expect(await screen.findByText("Draft for eight")).toBeInTheDocument();
      await user.click(
        screen.getByRole("button", { name: "Delete pending comment" }),
      );
      await user.click(await screen.findByRole("button", { name: "Delete" }));
      await waitFor(() => expect(writes(c)).toEqual(["d8-0"]));
    }, 30_000);

    // Control: render the bar unconditionally; red: its absence, and focus.
    it("shows no pending-review bar for it, and lands focus that was in the painted one's on the host", async () => {
      const c = client();
      const { user, select } = await openSection(c, "Files");
      act(() => {
        seedDrafts(c, 7, ["Draft for seven"]);
        seedDrafts(c, 8, ["One for eight", "Two for eight"]);
      });
      expect(await screen.findByText(/1 pending comment/)).toBeInTheDocument();
      act(() => screen.getByRole("button", { name: "Discard" }).focus());
      await select();
      expect(bar()).toBeNull();
      expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
      expect(
        screen.queryByRole("button", { name: /Submit review/ }),
      ).toBeNull();
      expect(await hostOf(7)).toHaveFocus();

      await land(c);
      expect(await screen.findByText(/2 pending comments/)).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Discard" }));
      await user.click(
        await screen.findByRole("button", { name: "Discard review" }),
      );
      await waitFor(() =>
        expect(writes(c)).toEqual([expect.objectContaining({ number: 8 })]),
      );
    }, 30_000);

    // Control: drop discardPendingReview's refusal; red: a clear for #8.
    it("a discard confirm pressed while it animates out clears nothing", async () => {
      const c = client();
      const { user, select } = await openSection(c, "Conversation");
      act(() => {
        seedDrafts(c, 7, ["Draft for seven"]);
        seedDrafts(c, 8, ["Draft for eight"]);
      });
      await openDiscard();
      const confirm = await screen.findByRole("button", {
        name: "Discard review",
      });
      const exit = holdExitAnimations();
      await select();
      expect(confirm.isConnected, "the closing confirm is still up").toBe(true);
      await act(async () => {
        fireEvent.click(confirm);
      });
      expect(writes(c)).toEqual([]);
      await act(async () => exit.release());

      await land(c);
      await openDiscard();
      await user.click(
        await screen.findByRole("button", { name: "Discard review" }),
      );
      await waitFor(() =>
        expect(writes(c)).toEqual([expect.objectContaining({ number: 8 })]),
      );
    }, 30_000);

    // Controls: offer it whatever the read said; red: the second press. Leave the prompt
    // open; red: the prompt.
    it("the palette offers no discard over pending comments that couldn't be read again, and its prompt closes for good", async () => {
      const c = client();
      await openSection(c, "Conversation");
      act(() => seedDrafts(c, 7, ["One"]));
      await openDiscard();
      const prompt = () => screen.queryByText("Discard pending review?");
      /** Whether the action was enabled, so that it ran. */
      const press = () => {
        let ran = false;
        act(() => {
          ran = dispatchAction("discard-pending-review");
        });
        return ran;
      };
      await waitFor(() => expect(prompt()).toBeInTheDocument());
      // No store answers here, so the read fails over the seeded list.
      const queryKey = ["repo", REPO, "pr", "origin", 7, "review-drafts"];
      await act(() => c.refetchQueries({ queryKey }));
      expect(c.getQueryState(queryKey)).toMatchObject({
        status: "error",
        data: [{ body: "One" }],
      });
      await waitFor(() => expect(prompt()).toBeNull());
      expect(press()).toBe(false);

      act(() => seedDrafts(c, 7, ["One", "Two"]));
      await frames();
      expect(prompt()).toBeNull();
      expect(press()).toBe(true);
      expect(
        await screen.findByText(/deletes all 2 pending comments/),
      ).toBeInTheDocument();
    }, 30_000);

    // Online with both pull requests read, the switch paints #8 at once under
    // the bar's own confirm. Control: drop the bar's refusal; red: a clear for #8.
    it("the bar's discard confirm pressed while it animates out clears nothing", async () => {
      const c = client();
      const user = userEvent.setup();
      selectRemote(7);
      const view = render(remoteView(c, 7));
      await remoteHeader(7);
      const show = async (number: number) => {
        selectRemote(number);
        view.rerender(remoteView(c, number));
        await act(async () => undefined);
      };
      const openFiles = async (number: number) => {
        const header = await remoteHeader(number);
        const files = sectionButtons(header).find((l) => /^Files/.test(l));
        await user.click(sectionButton(header, files as string));
        await screen.findByText("new");
      };
      const pressDiscard = async () => {
        await user.click(
          await screen.findByRole("button", { name: "Discard" }),
        );
        return screen.findByRole("button", { name: "Discard review" });
      };
      await openFiles(7);
      await show(8);
      await openFiles(8);
      await show(7);
      await openFiles(7);
      act(() => {
        seedDrafts(c, 7, ["Draft for seven"]);
        seedDrafts(c, 8, ["Draft for eight"]);
      });
      const confirm = await pressDiscard();
      const exit = holdExitAnimations();
      await show(8);
      expect(
        screen.getByRole("heading", { hidden: true, name: /Merge request 8/ }),
      ).toBeInTheDocument();
      expect(confirm.isConnected, "the closing confirm is still up").toBe(true);
      await act(async () => {
        fireEvent.click(confirm);
      });
      expect(writes(c)).toEqual([]);
      await act(async () => exit.release());

      // No store answers here: each clear fails, and so does the re-read after it, which
      // closes the confirm.
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await user.click(await pressDiscard());
      const discarded = {
        number: 8,
        shown: [expect.objectContaining({ body: "Draft for eight" })],
      };
      await waitFor(() => expect(writes(c)).toEqual([discarded]));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      act(() => seedDrafts(c, 8, ["Draft for eight"]));
      await user.click(await pressDiscard());
      await waitFor(() => expect(writes(c)).toEqual([discarded, discarded]));
    }, 30_000);

    /** The pending comments' file, whose saves wait until they are let go. */
    function draftsFile(disk: Record<string, unknown>) {
      let open: () => void = () => undefined;
      const wait = new Promise<void>((resolve) => {
        open = resolve;
      });
      const file = { disk, saves: 0, land: () => act(async () => open()) };
      let memory = structuredClone(disk);
      mockIPC(async (cmd, payload) => {
        const args = payload as {
          path?: string;
          rid?: number;
          key: string;
          value?: unknown;
        };
        if (cmd === "plugin:store|load")
          return args.path === "pr-review-drafts.json" ? 1 : 2;
        if (args.rid !== 1) throw new Error(`unanswered: ${cmd}`);
        switch (cmd) {
          case "plugin:store|get":
            return [structuredClone(memory[args.key]), args.key in memory];
          case "plugin:store|length":
            return Object.keys(memory).length;
          case "plugin:store|entries":
            return Object.entries(structuredClone(memory));
          case "plugin:store|set":
            memory[args.key] = structuredClone(args.value);
            return null;
          case "plugin:store|reload":
            memory = structuredClone(file.disk);
            return null;
          case "plugin:store|save":
            file.saves++;
            await wait;
            file.disk = structuredClone(memory);
            return null;
          default:
            throw new Error(`unanswered: ${cmd}`);
        }
      });
      onTestFinished(() => {
        open();
        clearMocks();
      });
      return file;
    }

    const SEVEN = {
      id: "one",
      path: "src/a.ts",
      line: 1,
      side: "new" as const,
      body: "Draft for seven",
      createdAt: "2026-11-01T10:00:00Z",
    };
    // Control: clear every stored comment; red: the file's content.
    it.each([
      {
        name: "a comment whose save is on its way",
        write: () => addDraft(REPO, "origin", 7, { ...SEVEN, id: "two" }),
        stays: { ...SEVEN, id: "two" },
      },
      {
        name: "the counted comment as it is being edited",
        write: () => updateDraft(REPO, "origin", 7, "one", "Edited"),
        stays: { ...SEVEN, body: "Edited" },
      },
    ])(
      "the palette's discard leaves $name",
      async ({ write, stays }) => {
        const key = `${REPO}/.git`;
        const file = draftsFile({ [key]: { "origin#7": [SEVEN] } });
        const c = client();
        const { user } = await openSection(c, "Conversation");
        const listed = () =>
          c.getQueryData(["repo", REPO, "pr", "origin", 7, "review-drafts"]);
        await waitFor(() => expect(listed()).toEqual([SEVEN]));
        const written = write();
        await waitFor(() => expect(file.saves).toBe(1));
        await openDiscard();
        await screen.findByText(/deletes all 1 pending comment[.]/);
        await user.click(
          await screen.findByRole("button", { name: "Discard review" }),
        );
        await file.land();
        await written;
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        await waitFor(() => expect(c.isMutating()).toBe(0));
        expect(file.disk).toEqual({ [key]: { "origin#7": [stays] } });
        await waitFor(() => expect(listed()).toEqual([stays]));
      },
      30_000,
    );

    // Control: drop the shared edit hook's owner check; red: an edit of #8 carrying
    // #7's title.
    it("an edit saved while its dialog animates out writes nothing and says so", async () => {
      const error = vi.spyOn(toast, "error");
      onTestFinished(() => error.mockRestore());
      const c = client();
      const { user, select } = await openSection(c, "Conversation");
      await user.click(screen.getByRole("button", { name: "Edit" }));
      const form = (
        await screen.findByRole("button", { name: /^Save/ })
      ).closest("form") as HTMLFormElement;
      const exit = holdExitAnimations();
      await select();
      expect(form.isConnected, "the closing dialog is still up").toBe(true);
      await act(async () => {
        fireEvent.submit(form);
      });
      await waitFor(() => expect(error).toHaveBeenCalled());
      expect(JSON.stringify(error.mock.calls[0])).toContain(
        "Your edit wasn't saved because another merge request was opened meanwhile.",
      );
      expect(writes(c)).toEqual([]);
      await act(async () => exit.release());

      await land(c);
      await user.click(await screen.findByRole("button", { name: "Edit" }));
      await user.click(await screen.findByRole("button", { name: /^Save/ }));
      await waitFor(() =>
        expect(writes(c)).toEqual([
          expect.objectContaining({ number: 8, title: "Merge request 8" }),
        ]),
      );
    }, 30_000);
  });
});

describe("a re-run that hands focus to the checks summary", () => {
  const failing: PrCheckOut = {
    name: "build",
    status: "FAILURE",
    runId: "101",
    jobId: "202",
    startedAt: "2026-11-01T10:00:00Z",
    completedAt: "2026-11-01T10:05:00Z",
  };
  const COMMANDS = { batch: "forge_ci_run_rerun", job: "forge_ci_job_rerun" };

  // Control: focus the summary with .focus(); red: toggles, for each handoff.
  it.each(["batch", "job"] as const)(
    "the Enter held from the %s press doesn't toggle it; a fresh Enter does",
    async (kind) => {
      vi.mocked(forgePrView).mockImplementation(
        async (_repo, number) =>
          ({ ...remotePr(number), checks: [failing] }) as PrDetails,
      );
      const prior = vi.mocked(invoke).getMockImplementation();
      onTestFinished(() => {
        vi.mocked(invoke).mockImplementation(prior as typeof invoke);
      });
      const reruns: string[] = [];
      vi.mocked(invoke).mockImplementation((async (cmd: string) => {
        if (cmd !== COMMANDS[kind]) throw new Error(`unanswered read: ${cmd}`);
        reruns.push(cmd);
      }) as typeof invoke);
      const user = userEvent.setup({ delay: 20 });
      selectRemote(7);
      render(remoteView(client(), 7));
      const batch = (
        await screen.findByText(
          checksRerunOffer("gitlab", true)?.label as string,
        )
      ).closest("button") as HTMLButtonElement;
      const summary = batch
        .closest(".justify-between")
        ?.querySelector("button[aria-expanded]") as HTMLButtonElement;
      // A failed check opens the rows, so the job's own button is up already.
      const button =
        kind === "batch"
          ? batch
          : await screen.findByRole("button", {
              name: `${jobRerunOffer("gitlab")?.label} build`,
            });
      await waitFor(() => expect(button).not.toHaveAttribute("aria-disabled"));
      const expanded = summary.getAttribute("aria-expanded");
      // Counted, not read from aria-expanded: an even number of toggles would
      // leave it as it was.
      let toggles = 0;
      let repeats = 0;
      const onClick = () => {
        toggles += 1;
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.repeat && e.target === summary) repeats += 1;
      };
      summary.addEventListener("click", onClick);
      document.addEventListener("keydown", onKey, true);
      onTestFinished(() =>
        document.removeEventListener("keydown", onKey, true),
      );
      act(() => button.focus());
      await user.keyboard("{Enter>30/}");
      expect(reruns).toHaveLength(1);
      expect(summary).toHaveFocus();
      expect(repeats).toBeGreaterThan(0);
      expect(toggles).toBe(0);
      expect(summary).toHaveAttribute("aria-expanded", expanded as string);
      await user.keyboard("{Enter}");
      expect(toggles).toBe(1);
    },
    30_000,
  );
});

const SECOND = "fedcba9876543210fedcba9876543210fedcba98";

// landFocus's held-Enter guard on the Retry, from a press that lands it; the
// production landing's own pin is the moved-Retry test above. Control: drop
// landFocus's held-Enter guard; red: onRetry's call count.
describe("the diff Retry", () => {
  it("ignores the repeats of an Enter held from the press that put focus on it; a fresh Enter retries", async () => {
    const onRetry = vi.fn();
    const user = userEvent.setup();
    let retry: HTMLButtonElement | null = null;
    render(
      <>
        <button type="button" onClick={() => landFocus(retry)}>
          Before
        </button>
        <PrDiffFailedNotice
          onRetry={onRetry}
          retryRef={(el) => {
            retry = el;
          }}
        />
      </>,
    );
    act(() => screen.getByRole("button", { name: "Before" }).focus());
    let repeats = 0;
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat && e.target === retry) repeats += 1;
    };
    document.addEventListener("keydown", onKey, true);
    await user.keyboard("{Enter>4/}");
    document.removeEventListener("keydown", onKey, true);
    expect(retry).toHaveFocus();
    expect(repeats).toBe(3);
    expect(onRetry).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

/** The diff read's own Retry, in either placement. */
const diffRetry = async () =>
  (
    await screen.findByText("Could not load this diff", undefined, {
      timeout: 10_000,
    })
  ).parentElement?.querySelector("button") as HTMLButtonElement;
const isDiffRetry = (el: HTMLElement) =>
  el.tagName === "BUTTON" &&
  el.textContent === "Retry" &&
  (el.parentElement?.textContent ?? "").includes("Could not load this diff");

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

  // The local drill-in reads its commit from the repository, so a comparison
  // that no longer lists it keeps the drill-in and its focus: nothing leaves
  // without Back. Control: fall back to the list on a hash `ahead` lacks; red:
  // Back is gone.
  it("keeps a local drill-in and its focus when the comparison drops the commit", async () => {
    const commit = {
      hash: HEAD,
      subject: "Add a local line",
      author: "Ada",
      authorEmail: "",
      date: "2026-11-01T10:00:00Z",
      committerDate: "2026-11-01T10:00:00Z",
      tags: [],
    };
    vi.mocked(gitCompareBranches).mockResolvedValue({
      ahead: [commit],
      behind: [],
    } as never);
    const user = userEvent.setup();
    const c = client();
    selectLocal("a");
    render(localView(c, "a"));
    const header = await localHeader("a");
    const commits = sectionButtons(header).find((l) => /^Commits/.test(l));
    await user.click(sectionButton(header, commits as string));
    await user.click(
      await screen.findByRole("button", { name: /Add a local line/ }),
    );
    const back = await screen.findByRole("button", { name: "Back to commits" });
    act(() => back.focus());
    vi.mocked(gitCompareBranches).mockClear();
    vi.mocked(gitCompareBranches).mockResolvedValue({
      ahead: [],
      behind: [],
    } as never);
    await act(() => c.invalidateQueries());
    expect(gitCompareBranches).toHaveBeenCalled();
    await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    expect(back.isConnected).toBe(true);
    expect(back).toHaveFocus();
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

// Bitbucket's open-tasks chip sits in the header the column scrolls, so its
// jump to the Tasks section can scroll the chip itself out of view.
describe("the open-tasks chip's jump", () => {
  /** Renders a pull request with one open task, its column stubbed, the chip
   *  100 px down the column's content and the jump moving the column by
   *  `move` px. */
  async function chipReady(move: number) {
    vi.mocked(forgeBbPrTasks).mockResolvedValue([
      {
        id: "t1",
        state: "UNRESOLVED",
        text: "Rename the helper",
        creator: "Ada",
        createdOn: "2026-11-01T10:00:00Z",
        resolvedBy: null,
      } as unknown as PrTask,
    ]);
    const user = userEvent.setup();
    selectRemote(7);
    render(remoteView(client(), 7));
    const column = columnOf(await remoteHeader(7));
    stubColumn(column);
    const chip = await screen.findByRole("button", {
      name: /1 open task/,
    });
    chip.getBoundingClientRect = () =>
      DOMRect.fromRect({
        x: 0,
        y: 100 - column.scrollTop,
        width: 80,
        height: 20,
      });
    vi.mocked(Element.prototype.scrollIntoView).mockImplementation(function (
      this: Element,
    ) {
      if (this.id === "pr-tasks-section") column.scrollTop += move;
    });
    onTestFinished(() => {
      vi.mocked(Element.prototype.scrollIntoView).mockReset();
    });
    const header = await remoteHeader(7);
    return { user, chip, column, header };
  }

  /** {@link chipReady}, then the chip pressed and its jump landed. */
  async function chipWithJump(move: number) {
    const { user, chip, column } = await chipReady(move);
    await user.click(chip);
    const section = await waitFor(() => {
      const el = document.getElementById("pr-tasks-section");
      expect(el).not.toBeNull();
      expect(column.scrollTop).toBe(move);
      return el as HTMLElement;
    });
    return { chip, section, column };
  }

  /** The section button whose label starts with `name` (counts follow it). */
  function sectionStarting(header: HTMLElement, name: string) {
    const label = sectionButtons(header).find((l) => l.startsWith(name));
    expect(label, name).toBeDefined();
    return sectionButton(header, label as string);
  }

  /** Holds the conversation feed's timeline read unanswered until `release`,
   *  so the Tasks section the chip asks for hasn't mounted yet. */
  function holdFeed() {
    const held = { release: () => undefined as void };
    vi.mocked(forgePrTimeline).mockImplementation(
      () =>
        new Promise((resolve) => {
          held.release = () => resolve([]);
        }),
    );
    onTestFinished(() => {
      vi.mocked(forgePrTimeline).mockImplementation(async () => []);
    });
    return held;
  }

  /** Answers the held feed and waits until the Tasks section mounted and two
   *  frames passed, past the frame a jump would run in. */
  async function releaseFeed(held: { release: () => void }) {
    await act(async () => held.release());
    await waitFor(() =>
      expect(document.getElementById("pr-tasks-section")).not.toBeNull(),
    );
    for (let i = 0; i < 2; i++)
      await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  }

  // Control: drop the chip jump's keep-in-view step; red: focus stays on the
  // hidden chip.
  it("hands focus to the Tasks section when the jump hid the chip", async () => {
    const { chip, section } = await chipWithJump(400);
    expect(chip.getBoundingClientRect().bottom).toBeLessThan(0);
    expect(section).toHaveFocus();
    // Focusable, never a tab stop.
    expect(section.getAttribute("tabindex")).toBe("-1");
  });

  it("leaves focus on the chip when the jump kept it in view", async () => {
    const { chip } = await chipWithJump(50);
    expect(chip).toHaveFocus();
  });

  // The feed can take seconds, so the jump must not move the user's place once
  // they moved on. Control: drop the gesture check; red: the 400 and the focus.
  it("drops a pending jump once the user presses another control", async () => {
    const held = holdFeed();
    const { user, chip, column, header } = await chipReady(400);
    await user.click(chip);
    expect(document.getElementById("pr-tasks-section")).toBeNull();
    const conversation = sectionStarting(header, "Conversation");
    await user.click(conversation);
    await releaseFeed(held);
    expect(column.scrollTop).toBe(0);
    expect(conversation).toHaveFocus();
  });

  it("drops a pending jump once the user presses a key", async () => {
    const held = holdFeed();
    const { user, chip, column } = await chipReady(400);
    await user.click(chip);
    await user.tab({ shift: true });
    const where = document.activeElement;
    expect(where).not.toBe(chip);
    expect(where).not.toBe(document.body);
    await releaseFeed(held);
    expect(column.scrollTop).toBe(0);
    expect(document.activeElement).toBe(where);
  });

  // Control: drop the section check; red: the 400 once back on Conversation.
  it("drops a pending jump once the view leaves the Conversation section", async () => {
    const held = holdFeed();
    const { user, chip, column, header } = await chipReady(400);
    await user.click(chip);
    // Clicks without a press, so no gesture is counted: only the departure
    // can retire the jump.
    fireEvent.click(sectionStarting(header, "Commits"));
    fireEvent.click(sectionStarting(header, "Conversation"));
    await releaseFeed(held);
    expect(column.scrollTop).toBe(0);
    expect(chip).toHaveFocus();
  });

  it("still jumps when the user waited for the feed without acting", async () => {
    const held = holdFeed();
    const { user, chip, column } = await chipReady(400);
    await user.click(chip);
    expect(document.getElementById("pr-tasks-section")).toBeNull();
    await releaseFeed(held);
    expect(column.scrollTop).toBe(400);
    expect(document.getElementById("pr-tasks-section")).toHaveFocus();
  });
});

// An unbroken name has no break opportunity, so without the wrap class it runs
// off the header. Control: put `font-mono` back on a header's source span; red:
// that header's class assertion.
describe("a pull request header with an unbroken branch name", () => {
  const SOURCE = `sourcebranch${"x".repeat(72)}`;
  const TARGET = `targetbranch${"y".repeat(72)}`;

  function expectWrapping(header: HTMLElement) {
    for (const name of [SOURCE, TARGET])
      expect(within(header).getByText(name)).toHaveClass("wrap-anywhere");
  }

  /** Over a conflict view a name keeps two lines at most, and its whole text is
   *  the hover title only while clipped. */
  function expectBounded(header: HTMLElement) {
    expectWrapping(header);
    for (const name of [SOURCE, TARGET]) {
      const span = within(header).getByText(name);
      expect(span).toHaveClass("line-clamp-2", "min-w-0");
      fireEvent.mouseEnter(span);
      expect(span).not.toHaveAttribute("title");
      hoverClamped(span);
      expect(span).toHaveAttribute("title", name);
    }
  }

  /** Hovers `el` while its two shown lines hold more text. */
  function hoverClamped(el: HTMLElement) {
    Object.defineProperty(el, "scrollHeight", {
      value: 64,
      configurable: true,
    });
    Object.defineProperty(el, "clientHeight", {
      value: 32,
      configurable: true,
    });
    fireEvent.mouseEnter(el);
  }

  const longRemote = (number: number): PrDetails => ({
    ...remotePr(number),
    headRefName: SOURCE,
    baseRefName: TARGET,
  });

  it("wraps both names in the loaded remote header", async () => {
    vi.mocked(forgePrView).mockImplementation(async (_repo, number) =>
      longRemote(number),
    );
    selectRemote(7);
    render(remoteView(client(), 7));
    expectWrapping(await remoteHeader(7));
  }, 30_000);

  it("wraps both names in the remote loading frame", async () => {
    vi.mocked(forgePrView).mockImplementation(
      () => new Promise<PrDetails>(() => undefined),
    );
    const c = client();
    c.setQueryData(
      [...repoKeys.prList(REPO), "origin"],
      [
        {
          number: 7,
          title: "Listed request",
          state: "OPEN",
          isDraft: false,
          headRefName: SOURCE,
          baseRefName: TARGET,
        },
      ],
    );
    selectRemote(7);
    render(remoteView(c, 7));
    const span = await screen.findByText(SOURCE, undefined, {
      timeout: 10_000,
    });
    expectWrapping(span.parentElement as HTMLElement);
  }, 30_000);

  // Controls: `CONFLICT_BRANCH_CLASS` back on either name; red: the clamp's
  // classes. A name's `onMouseEnter` off; red: its title. A name's key off;
  // red: the old name's title.
  it("bounds both names in the header over a remote conflict resolution", async () => {
    let suffix = "";
    vi.mocked(forgePrView).mockImplementation(async (_repo, number) => ({
      ...longRemote(number),
      headRefName: SOURCE + suffix,
      baseRefName: TARGET + suffix,
    }));
    vi.mocked(gitFindRemotePrResolve).mockResolvedValue({
      worktreePath: "C:/wt",
      worktreeId: "wt",
    });
    const rejecting = vi.mocked(invoke).getMockImplementation();
    onTestFinished(() => {
      vi.mocked(invoke).mockImplementation(rejecting as typeof invoke);
    });
    vi.mocked(invoke).mockImplementation((async (cmd: string) => {
      if (cmd !== "git_merge_remote_pr")
        throw new Error(`unanswered read: ${cmd}`);
      return {
        status: "conflicts",
        worktreePath: "C:/wt",
        worktreeId: "wt",
        conflicts: ["src/a.ts"],
      };
    }) as typeof invoke);
    const user = userEvent.setup();
    selectRemote(7);
    const c = client();
    render(remoteView(c, 7));
    await user.click(
      await screen.findByRole(
        "button",
        { name: "Continue resolving" },
        { timeout: 10_000 },
      ),
    );
    await waitFor(async () =>
      expect(
        (await remoteHeader(7)).querySelector("button[aria-pressed]"),
      ).toBeNull(),
    );
    const header = await remoteHeader(7);
    expectBounded(header);
    suffix = "-2";
    await act(() => c.invalidateQueries());
    for (const name of [SOURCE, TARGET])
      expect(
        await within(header).findByText(name + suffix),
      ).not.toHaveAttribute("title");
  }, 30_000);

  // Control: the takeover's `onDone` back to `setResolve(null)`; red: the second
  // request's takeover closes with the first one's finish.
  it("a finish that settles late closes only its own request's resolution", async () => {
    vi.mocked(gitFindRemotePrResolve).mockImplementation(
      async (_repo, number) => ({
        worktreePath: `C:/wt-${number}`,
        worktreeId: `wt-${number}`,
      }),
    );
    const rejecting = vi.mocked(invoke).getMockImplementation();
    seen.realTakeover = true;
    onTestFinished(() => {
      seen.realTakeover = false;
      vi.mocked(invoke).mockImplementation(rejecting as typeof invoke);
    });
    let shown = 7;
    const finishes = new Map<unknown, () => void>();
    vi.mocked(invoke).mockImplementation((async (
      cmd: string,
      args?: Record<string, unknown>,
    ) => {
      if (cmd === "git_merge_remote_pr")
        return {
          status: "conflicts",
          worktreePath: `C:/wt-${shown}`,
          worktreeId: `wt-${shown}`,
          conflicts: ["src/a.ts"],
        };
      if (cmd === "git_finish_remote_pr_resolve")
        return new Promise<{ status: string }>((resolve) => {
          finishes.set(args?.worktreePath, () => resolve({ status: "pushed" }));
        });
      throw new Error(`unanswered read: ${cmd}`);
    }) as typeof invoke);
    const user = userEvent.setup();
    const c = client();
    const openAndFinish = async () => {
      await user.click(
        await screen.findByRole(
          "button",
          { name: "Continue resolving" },
          { timeout: 10_000 },
        ),
      );
      const finish = await screen.findByRole("button", {
        name: "Finish & push",
      });
      await waitFor(() =>
        expect(finish).not.toHaveAttribute("aria-disabled", "true"),
      );
      await user.click(finish);
      await waitFor(() => expect(finishes.has(`C:/wt-${shown}`)).toBe(true));
    };
    const settle = (number: number) =>
      act(async () => finishes.get(`C:/wt-${number}`)?.());
    const takeover = () =>
      screen.queryByRole("button", { name: /Finish & push/ });

    selectRemote(7);
    const { rerender } = render(remoteView(c, 7));
    await openAndFinish();
    shown = 8;
    selectRemote(8);
    rerender(remoteView(c, 8));
    await waitFor(() => expect(takeover()).toBeNull());
    await openAndFinish();
    await settle(7);
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(takeover()).toBeInTheDocument();
    await settle(8);
    await waitFor(() => expect(takeover()).toBeNull());
  }, 30_000);

  it.each([
    [
      "Discard",
      "git_abort_remote_pr_resolve",
      (repo: string) => `Resolution discarded in ${repo}`,
    ],
    [
      "Continue resolving",
      "git_merge_remote_pr",
      (repo: string) =>
        `No conflicts after all — merged main into #7 in ${repo} and pushed`,
    ],
  ] as const)(
    "names the repository when %s settles after a switch",
    async (button, command, line) => {
      vi.mocked(gitFindRemotePrResolve).mockResolvedValue({
        worktreePath: "C:/wt",
        worktreeId: "wt",
      });
      const rejecting = vi.mocked(invoke).getMockImplementation();
      const realAsk = useConfirm.getState().ask;
      const success = vi.spyOn(toast, "success");
      onTestFinished(() => {
        vi.mocked(invoke).mockImplementation(rejecting as typeof invoke);
        useConfirm.setState({ ask: realAsk });
        success.mockRestore();
      });
      useConfirm.setState({ ask: async () => true });
      let settle: (() => void) | undefined;
      vi.mocked(invoke).mockImplementation(((cmd: string) =>
        cmd === command
          ? new Promise<{ status: string }>((resolve) => {
              settle = () => resolve({ status: "pushed" });
            })
          : Promise.reject(
              new Error(`unanswered read: ${cmd}`),
            )) as typeof invoke);
      selectRemote(7);
      render(remoteView(client(), 7));
      await userEvent.click(
        await screen.findByRole(
          "button",
          { name: button },
          { timeout: 10_000 },
        ),
      );
      await waitFor(() => expect(settle).toBeDefined());
      act(() => useUiStore.setState({ repoPath: "C:/other" }));
      await act(async () => settle?.());
      const name = REPO.split("/").at(-1) ?? "";
      await waitFor(() => expect(success).toHaveBeenCalledWith(line(name)));
    },
    30_000,
  );

  it("wraps both names in the loaded local header", async () => {
    vi.mocked(listLocalPrs).mockResolvedValue([
      { ...localPr("a"), head: SOURCE, base: TARGET },
    ]);
    selectLocal("a");
    render(localView(client(), "a"));
    expectWrapping(await localHeader("a"));
  }, 30_000);

  // Controls: as the remote header's.
  it("bounds both names in the header over a local conflict resolution", async () => {
    const paused = (id: string, suffix: string): LocalPr => ({
      ...localPr(id),
      head: SOURCE + suffix,
      base: TARGET + suffix,
      pendingMerge: {
        worktreePath: "C:/wt",
        worktreeId: "wt",
      } as LocalPr["pendingMerge"],
    });
    vi.mocked(listLocalPrs).mockResolvedValue([
      paused("a", ""),
      paused("b", "-2"),
    ]);
    selectLocal("a");
    const c = client();
    const view = render(localView(c, "a"));
    const header = await localHeader("a");
    expect(header.querySelector("button[aria-pressed]")).toBeNull();
    expectBounded(header);
    selectLocal("b");
    view.rerender(localView(c, "b"));
    const next = await localHeader("b");
    for (const name of [SOURCE, TARGET])
      expect(within(next).getByText(`${name}-2`)).not.toHaveAttribute("title");
  }, 30_000);
});

// Each pull request's paused resolution sits in its own worktree, and the commands
// that start, finish and discard one stay under the test's hand.
describe("a running Finish & push", () => {
  const OTHER = "C:/other";
  const HELD = "Finishing the resolution…";
  type Settle = (error?: unknown) => Promise<void>;

  function setup() {
    vi.mocked(gitFindRemotePrResolve).mockImplementation(
      async (repo, number) => ({
        worktreePath: `${repo}/wt-${number}`,
        worktreeId: `wt-${number}`,
      }),
    );
    const rejecting = vi.mocked(invoke).getMockImplementation();
    const realAsk = useConfirm.getState().ask;
    const success = vi.spyOn(toast, "success");
    const info = vi.spyOn(toast, "info");
    seen.realTakeover = true;
    onTestFinished(() => {
      seen.realTakeover = false;
      vi.mocked(invoke).mockImplementation(rejecting as typeof invoke);
      useConfirm.setState({ ask: realAsk });
      success.mockRestore();
      info.mockRestore();
    });
    const ask = vi.fn(async () => true);
    useConfirm.setState({ ask });
    const finishes: { path: unknown; settle: Settle }[] = [];
    let minted = (path: string) => path;
    let discards = new Promise<void>(() => undefined);
    const calls = (cmd: string) =>
      vi.mocked(invoke).mock.calls.filter(([name]) => name === cmd).length;
    vi.mocked(invoke).mockImplementation(((
      cmd: string,
      args: Record<string, unknown> = {},
    ) => {
      switch (cmd) {
        case "git_merge_remote_pr":
          return Promise.resolve({
            status: "conflicts",
            worktreePath: minted(`${args.repoPath}/wt-${args.number}`),
            worktreeId: `wt-${args.number}`,
            conflicts: ["src/a.ts"],
          });
        case "git_finish_remote_pr_resolve":
          return new Promise<{ status: string }>((resolve, reject) => {
            finishes.push({
              path: args.worktreePath,
              settle: (error) =>
                act(async () =>
                  error === undefined
                    ? resolve({ status: "pushed" })
                    : reject(error),
                ),
            });
          });
        case "git_abort_remote_pr_resolve":
          return discards;
        default:
          return Promise.reject(new Error(`unanswered read: ${cmd}`));
      }
    }) as typeof invoke);
    const c = client();
    selectRemote(7);
    const view = render(remoteView(c, 7));
    const inView = within(view.container);
    const button = (name: string | RegExp) =>
      inView.findByRole("button", { name }, { timeout: 10_000 });
    const user = userEvent.setup();
    return {
      c,
      user,
      ask,
      info,
      success,
      finishes,
      calls,
      inView,
      button,
      show: (number: number, repo = REPO) => {
        selectRemote(number, repo);
        view.rerender(remoteView(c, number, true, repo));
      },
      /** From here on a start answers in the spelling Windows mints. */
      mintBackslashed: () => {
        minted = (path) => path.replaceAll("/", "\\").replace("wt-", "WT-");
      },
      /** From here on a discard succeeds at once. */
      landDiscards: () => {
        discards = Promise.resolve();
      },
      /** From here on a discard fails at once. */
      refuseDiscards: () => {
        discards = Promise.reject({ kind: "git", message: "in use" });
        discards.catch(() => undefined);
      },
      openAndFinish: async () => {
        await user.click(await button("Continue resolving"));
        const finish = await button("Finish & push");
        await waitFor(() =>
          expect(finish).not.toHaveAttribute("aria-disabled", "true"),
        );
        await user.click(finish);
        await waitFor(() => expect(finishes).toHaveLength(1));
      },
      /** Waits until the banner's two buttons are both held, or both free. */
      banner: (held: boolean) =>
        waitFor(
          () => {
            for (const name of ["Discard", "Continue resolving"]) {
              const el = inView.getByRole("button", { name });
              if (held) {
                expect(el).toHaveAttribute("aria-disabled", "true");
                expect(el).toHaveAccessibleDescription(HELD);
              } else {
                expect(el).not.toHaveAttribute("aria-disabled", "true");
              }
            }
          },
          { timeout: 10_000 },
        ),
    };
  }

  // Controls: drop the finish's key; red: every hold. Drop the banner's, the
  // reason's or the hotkey's term, each alone; red: the line that names it.
  it("holds its own request there and back, and no other's", async () => {
    const t = setup();
    await t.openAndFinish();
    t.show(8);
    await remoteHeader(8);
    await t.banner(false);
    t.show(7);
    await remoteHeader(7);
    await t.banner(true);
    const started = t.calls("git_merge_remote_pr");
    act(() => {
      expect(dispatchAction("pr-resolve-conflicts")).toBe(false);
    });
    await t.user.click(await t.button("Continue resolving"));
    await t.user.click(await t.button("Discard"));
    expect(t.calls("git_merge_remote_pr")).toBe(started);
    expect(t.ask).not.toHaveBeenCalled();

    // The same number in another repository is another pull request.
    t.show(7, OTHER);
    await t.banner(false);
    t.show(7);
    await t.banner(true);

    // The settle's own re-read stays out, so only the finish can say the worktree
    // is gone. Control: drop the finish's cache write; red: the banner's buttons.
    vi.mocked(gitFindRemotePrResolve).mockReturnValue(
      new Promise(() => undefined),
    );
    await t.finishes[0].settle();
    await waitFor(() =>
      expect(t.success.mock.calls).toEqual([
        ["Conflicts resolved — pushed feat"],
      ]),
    );
    expect(t.inView.queryByRole("button", { name: "Discard" })).toBeNull();
    expect(
      t.inView.queryByRole("button", { name: "Continue resolving" }),
    ).toBeNull();
  }, 30_000);

  it("frees the banner again when it fails", async () => {
    const t = setup();
    await t.openAndFinish();
    t.show(8);
    await remoteHeader(8);
    t.show(7);
    await remoteHeader(7);
    await t.banner(true);
    await t.finishes[0].settle({ kind: "git", message: "hook failed" });
    await t.banner(false);
    act(() => {
      expect(dispatchAction("pr-resolve-conflicts")).toBe(true);
    });
    expect(await t.button("Finish & push")).toBeInTheDocument();
  }, 30_000);

  /** The view of `number` beside the first, opened while it is the selected one:
   *  its reads run only then. */
  async function second(c: QueryClient, number: number) {
    act(() => selectRemote(number));
    const { container } = render(remoteView(c, number));
    const inView = within(container);
    const button = (name: string | RegExp) =>
      inView.findByRole("button", { name }, { timeout: 10_000 });
    await button("Continue resolving");
    return button;
  }

  // Controls: read `finish.isPending` again; red: the second takeover. Match every
  // worktree; red: #8's.
  it("holds every takeover over its worktree, and none over another", async () => {
    const t = setup();
    const twin = await second(t.c, 7);
    await t.user.click(await twin("Continue resolving"));
    await twin("Finish & push");
    const other = await second(t.c, 8);
    await t.user.click(await other("Continue resolving"));
    await other("Finish & push");
    act(() => selectRemote(7));
    await t.openAndFinish();
    await waitFor(async () => {
      const held = await twin("Finish & push");
      expect(held).toHaveAttribute("aria-disabled", "true");
      expect(held.querySelector("svg")).not.toBeNull();
    });
    expect(await twin("Discard")).toHaveAttribute("aria-disabled", "true");
    for (const name of ["Finish & push", "Discard"])
      expect(await other(name)).not.toHaveAttribute("aria-disabled", "true");
  }, 30_000);

  // A natively disabled button loses focus in a browser, though not in jsdom, so the
  // held state is what counts here. Controls: drop either button's reason; red.
  it("keeps the pressed Finish focusable through a refusal, both buttons saying why", async () => {
    const t = setup();
    await t.user.click(await t.button("Continue resolving"));
    const finish = await t.button("Finish & push");
    await waitFor(() =>
      expect(finish).not.toHaveAttribute("aria-disabled", "true"),
    );
    act(() => finish.focus());
    await t.user.keyboard("{Enter}");
    await waitFor(() => expect(t.finishes).toHaveLength(1));
    for (const name of ["Finish & push", "Discard"]) {
      const held = await t.button(name);
      expect(held).toHaveAttribute("aria-disabled", "true");
      expect(held).not.toHaveAttribute("disabled");
      expect(held).toHaveAccessibleDescription(ACT_PENDING_REASON);
    }
    expect(finish).toHaveFocus();
    await t.finishes[0].settle({ kind: "git", message: "hook failed" });
    await waitFor(() =>
      expect(finish).not.toHaveAttribute("aria-disabled", "true"),
    );
    expect(finish).toHaveFocus();
  }, 30_000);

  // The settle's re-read stays out, so only the discard can say the worktree is gone.
  // Controls: drop the discard's cache write, compare the raw paths, or clear every
  // lookup; red: landed. Clear before the command answers; red: refused.
  it.each(["landed", "refused"])(
    "a discard that %s speaks for its own worktree's lookup alone",
    async (how) => {
      const t = setup();
      t.mintBackslashed();
      const offer8 = await second(t.c, 8);
      act(() => selectRemote(7));
      await t.user.click(await t.button("Continue resolving"));
      await t.button("Finish & push");
      const lookup = (number: number) =>
        t.c
          .getQueryCache()
          .findAll({
            predicate: (q) =>
              q.queryKey.at(-1) === "resolve-worktree" &&
              q.queryKey.includes(number),
          })
          .map((q) => q.state.data);
      const [eight] = lookup(8);
      expect(eight).toMatchObject({ worktreePath: "C:/repo/wt-8" });
      vi.mocked(gitFindRemotePrResolve).mockReturnValue(
        new Promise(() => undefined),
      );
      if (how === "landed") t.landDiscards();
      else t.refuseDiscards();
      await t.user.click(await t.button("Discard"));
      if (how === "landed") {
        await waitFor(() =>
          expect(t.success.mock.calls).toEqual([["Resolution discarded"]]),
        );
        expect(t.inView.queryByRole("button", { name: "Discard" })).toBeNull();
        expect(
          t.inView.queryByRole("button", { name: "Continue resolving" }),
        ).toBeNull();
        expect(lookup(7)).toEqual([null]);
      } else {
        await waitFor(() =>
          expect(t.calls("git_abort_remote_pr_resolve")).toBe(1),
        );
        const discard = await t.button("Discard");
        await waitFor(() =>
          expect(discard).not.toHaveAttribute("aria-disabled", "true"),
        );
        expect(lookup(7)).toEqual([
          { worktreePath: "C:/repo/wt-7", worktreeId: "wt-7" },
        ]);
        // Two views show #8 by then, so its header is read inside this one.
        for (const number of [8, 7]) {
          t.show(number);
          await t.inView.findByRole(
            "heading",
            { name: new RegExp(`Merge request ${number}`) },
            { timeout: 10_000 },
          );
        }
        await t.banner(false);
      }
      expect(lookup(8)[0]).toBe(eight);
      expect(await offer8("Continue resolving")).toBeInTheDocument();
    },
    30_000,
  );

  // The other view's render predates the finish, so only a live read refuses.
  // Controls: drop each live read alone; red: the line that names it.
  it("refuses presses made before the other view could render the hold", async () => {
    const t = setup();
    const banner = await second(t.c, 7);
    const resolveAgain = await banner("Continue resolving");
    const discard = await banner("Discard");
    await t.user.click(await t.button("Continue resolving"));
    const finish = await t.button("Finish & push");
    await waitFor(() =>
      expect(finish).not.toHaveAttribute("aria-disabled", "true"),
    );
    const takeoverDiscard = await t.button("Discard");
    const started = t.calls("git_merge_remote_pr");
    await act(async () => {
      finish.click();
      finish.click();
      resolveAgain.click();
      discard.click();
      takeoverDiscard.click();
    });
    expect(t.finishes).toHaveLength(1);
    expect(t.calls("git_merge_remote_pr")).toBe(started);
    expect(t.ask).not.toHaveBeenCalled();
    expect(t.info.mock.calls).toEqual([
      ["The resolution is being finished, so nothing was discarded."],
      ["The resolution is being finished, so nothing was discarded."],
    ]);
  }, 30_000);

  // Controls: drop the check after the question in either handler; red: its row.
  it.each(["the banner", "the takeover"])(
    "refuses a Discard asked from %s once it started under the question",
    async (from) => {
      const t = setup();
      let answer!: (ok: boolean) => void;
      t.ask.mockImplementation(
        () => new Promise((resolve) => (answer = resolve)),
      );
      if (from === "the takeover")
        await t.user.click(await t.button("Continue resolving"));
      await t.user.click(await t.button("Discard"));
      expect(t.ask).toHaveBeenCalledTimes(1);
      if (from === "the banner") await t.openAndFinish();
      else {
        await t.user.click(await t.button("Finish & push"));
        await waitFor(() => expect(t.finishes).toHaveLength(1));
      }
      await act(async () => answer(true));
      expect(t.info.mock.calls).toEqual([
        ["The resolution is being finished, so nothing was discarded."],
      ]);
      expect(t.calls("git_abort_remote_pr_resolve")).toBe(0);
    },
    30_000,
  );

  // A fresh start answers with the minted path, the lookup with git's listing. Control:
  // compare the raw paths; red.
  it("reads one worktree under both spellings of its path", async () => {
    const t = setup();
    t.mintBackslashed();
    const banner = await second(t.c, 7);
    let answer!: (ok: boolean) => void;
    t.ask.mockImplementation(
      () => new Promise((resolve) => (answer = resolve)),
    );
    await t.user.click(await banner("Discard"));
    await t.openAndFinish();
    expect(t.finishes[0].path).toBe("C:\\repo\\WT-7");
    await act(async () => answer(true));
    expect(t.info.mock.calls).toEqual([
      ["The resolution is being finished, so nothing was discarded."],
    ]);
    expect(t.calls("git_abort_remote_pr_resolve")).toBe(0);
  }, 30_000);

  // Control: compare the raw paths in the leave; red.
  it("a discard asked under one spelling leaves the takeover opened under the other", async () => {
    const t = setup();
    t.mintBackslashed();
    let answer!: (ok: boolean) => void;
    t.ask.mockImplementation(
      () => new Promise((resolve) => (answer = resolve)),
    );
    await t.user.click(await t.button("Discard"));
    await t.user.click(await t.button("Continue resolving"));
    await t.button("Finish & push");
    t.landDiscards();
    await act(async () => answer(true));
    await waitFor(() =>
      expect(
        t.inView.queryByRole("button", { name: "Finish & push" }),
      ).toBeNull(),
    );
  }, 30_000);

  it("a running discard refuses a second one", async () => {
    const t = setup();
    const discard = await t.button("Discard");
    const answers: ((ok: boolean) => void)[] = [];
    t.ask.mockImplementation(
      () => new Promise((resolve) => answers.push(resolve)),
    );
    await act(async () => {
      discard.click();
      discard.click();
    });
    await act(async () => {
      for (const answer of answers) answer(true);
    });
    expect(t.calls("git_abort_remote_pr_resolve")).toBe(1);
    expect(t.info.mock.calls).toEqual([
      ["The resolution is already being discarded."],
    ]);
  }, 30_000);
});
