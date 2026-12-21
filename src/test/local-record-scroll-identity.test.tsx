// Worktrees of one repository share local records, so a local issue or pull
// request can stay on screen through a repository switch: its thread stays
// mounted, keeping an open comment edit, and opens at its top. jsdom lays
// nothing out, so scrollers carry stubbed offsets and rects.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { LocalIssueView } from "@/features/issues/LocalIssueView";
import { LocalPrView } from "@/features/pulls/LocalPrView";
import {
  loadBranchRules,
  loadSharedBranchRules,
} from "@/lib/branch-rules/store";
import { EMPTY_BRANCH_RULES } from "@/lib/branch-rules/types";
import { DETAIL_SCROLL_CLASS } from "@/lib/detail-column";
import {
  gitCompareBranches,
  gitConflictPreview,
  gitDefaultBranch,
  gitStatus,
} from "@/lib/git/api";
import type { CommitSummary, RepoStatus } from "@/lib/git/types";
import { type LocalIssue, listLocalIssues } from "@/lib/issues/local";
import { getJiraLink } from "@/lib/jira/store";
import { type LocalPr, listLocalPrs } from "@/lib/pulls/local";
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
  gitConflictPreview: vi.fn(),
  gitCompareBranches: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitStatus: vi.fn(),
  gitBranchDiffFiles: vi.fn(async () => []),
  // The closed Promote dialog's read and the forge probe; never answered.
  gitBranches: vi.fn(() => new Promise(() => undefined)),
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
}));
// Plugin-store reads bypass the rejecting transport, so each is mocked here.
vi.mock("@/lib/issues/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/issues/local")>()),
  listLocalIssues: vi.fn(),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listLocalPrs: vi.fn(),
}));
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
}));
vi.mock("@/lib/branch-rules/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/branch-rules/store")>()),
  loadBranchRules: vi.fn(),
  loadSharedBranchRules: vi.fn(),
}));

// jsdom lays nothing out, so it has no scrollIntoView for the editor to call.
Element.prototype.scrollIntoView ??= () => undefined;

const MAIN = "C:/repo";
const WORKTREE = "C:/repo-worktree";
const CREATED = "2026-01-01T00:00:00Z";
const COMMENTS = [{ id: "c1", body: "first note", createdAt: CREATED }];

const issue = (id: string): LocalIssue => ({
  id,
  title: `Record ${id}`,
  body: "",
  status: "open",
  labels: [],
  comments: COMMENTS,
  createdAt: CREATED,
});
const pull = (id: string): LocalPr => ({
  id,
  title: `Record ${id}`,
  body: "",
  base: "main",
  head: `feature-${id}`,
  status: "open",
  approved: false,
  labels: [],
  comments: COMMENTS,
  createdAt: CREATED,
});
const commit = (i: number) =>
  ({
    hash: String(i).padStart(40, "0"),
    subject: `commit ${i}`,
    author: "me",
    date: CREATED,
    committerDate: CREATED,
  }) as unknown as CommitSummary;

beforeEach(() => {
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(listLocalIssues).mockResolvedValue([issue("a"), issue("b")]);
  vi.mocked(listLocalPrs).mockResolvedValue([pull("a"), pull("b")]);
  vi.mocked(getJiraLink).mockResolvedValue(null);
  vi.mocked(loadBranchRules).mockResolvedValue(EMPTY_BRANCH_RULES);
  vi.mocked(loadSharedBranchRules).mockResolvedValue(EMPTY_BRANCH_RULES);
  vi.mocked(gitConflictPreview).mockResolvedValue({
    status: "clean",
    conflicts: [],
  });
  vi.mocked(gitCompareBranches).mockResolvedValue({
    ahead: [commit(1), commit(2)],
    behind: [],
  });
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitStatus).mockResolvedValue({
    branch: { name: "main" },
    entries: [],
  } as unknown as RepoStatus);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

type Show = (repo: string, id?: string) => Promise<void>;

/** Shows record "a" of the main checkout, the worktree's reads cached first so
 *  a later switch paints at once. */
async function open(
  view: (repo: string, id: string) => ReactNode,
): Promise<Show> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  onTestFinished(() => client.clear());
  const ui = (repo: string, id: string) => (
    <QueryClientProvider client={client}>{view(repo, id)}</QueryClientProvider>
  );
  act(() => useUiStore.setState({ repoPath: WORKTREE }));
  const { rerender } = render(ui(WORKTREE, "a"));
  await screen.findByRole("heading", { name: "Record a" });
  await act(() => new Promise((r) => setTimeout(r, 20)));
  const show: Show = async (repo, id = "a") => {
    act(() => useUiStore.setState({ repoPath: repo }));
    rerender(ui(repo, id));
    await screen.findByRole("heading", { name: `Record ${id}` });
    await act(() => new Promise((r) => setTimeout(r, 20)));
  };
  await show(MAIN);
  return show;
}

/** The scroll viewport holding `el`. */
function viewportOf(el: Element): HTMLElement {
  const viewport = el.closest<HTMLElement>(
    '[data-slot="scroll-area-viewport"]',
  );
  if (!viewport) throw new Error("no scroll viewport");
  return viewport;
}

function columnOf(el: Element): HTMLElement {
  const column = el.closest<HTMLElement>(
    `.${DETAIL_SCROLL_CLASS.split(" ").join(".")}`,
  );
  if (!column) throw new Error("no detail column");
  return column;
}

/** A scroller `height` px tall over 2000 px, scrolled to `start`. */
function stubScroll(el: HTMLElement, height: number, start: number) {
  let scrolled = start;
  el.style.overflowY = "auto";
  Object.defineProperties(el, {
    clientHeight: { value: height, configurable: true },
    scrollHeight: { value: 2000, configurable: true },
    scrollTop: {
      get: () => scrolled,
      set: (v: number) => {
        scrolled = Math.max(0, Math.min(2000 - height, v));
      },
      configurable: true,
    },
  });
}

/** Opens the first comment's editor and types into it. */
async function editComment() {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Comment actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
  const box = await screen.findByRole("textbox", { name: "Edit comment" });
  await user.type(box, ", unsaved");
  return box as HTMLTextAreaElement;
}

describe.each([
  [
    "a local issue",
    (repo: string, id: string) => <LocalIssueView repoPath={repo} id={id} />,
  ],
  [
    "a local pull request",
    (repo: string, id: string) => <LocalPrView repoPath={repo} id={id} />,
  ],
])("%s shown under another repository path", (_name, view) => {
  // Control: drop the view's showTop call; red: the offset.
  it("opens its thread at the top and keeps an open comment edit", async () => {
    const show = await open(view);
    const box = await editComment();
    const thread = viewportOf(box);
    stubScroll(thread, 300, 700);
    await show(WORKTREE);
    expect(thread.isConnected).toBe(true);
    expect(thread.scrollTop).toBe(0);
    expect(box.isConnected).toBe(true);
    expect(box).toHaveValue("first note, unsaved");
    expect(box).toHaveFocus();
  });

  // Control: drop the view's keep-in-view step; red: the editor stays below
  // the thread's fold.
  it("keeps a focused editor in the thread visible", async () => {
    const show = await open(view);
    const box = await editComment();
    const thread = viewportOf(box);
    const column = columnOf(box);
    stubScroll(column, 400, 0);
    stubScroll(thread, 300, 700);
    // The thread 50 px down the column, the editor 800 px down the thread.
    const threadTop = () => 50 - column.scrollTop;
    const boxTop = () => threadTop() + 800 - thread.scrollTop;
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this === column) return new DOMRect(0, 0, 300, 400);
        if (this === thread) return new DOMRect(0, threadTop(), 300, 300);
        if (this === box) return new DOMRect(0, boxTop(), 300, 60);
        return new DOMRect();
      });
    onTestFinished(() => rect.mockRestore());
    await show(WORKTREE);
    expect(box).toHaveFocus();
    expect(boxTop()).toBeGreaterThanOrEqual(threadTop());
    expect(boxTop() + 60).toBeLessThanOrEqual(threadTop() + 300);
    // The least move from the top, not the offset the other checkout left.
    expect(thread.scrollTop).toBeLessThan(700);
  });

  it("opens another record's thread at the top", async () => {
    const show = await open(view);
    const thread = viewportOf(screen.getByText("first note"));
    stubScroll(thread, 300, 700);
    await show(MAIN, "b");
    const next = viewportOf(screen.getByText("first note"));
    expect(next).not.toBe(thread);
    expect(next.scrollTop).toBe(0);
  });
});

describe("a local pull request's commits list", () => {
  // Control: drop the list's key; red: the offset, and focus stays on the row.
  it.each([
    ["another repository path", WORKTREE, "a"],
    ["another pull request", MAIN, "b"],
  ])("starts at its top for %s", async (_name, repo, id) => {
    const show = await open((r, i) => <LocalPrView repoPath={r} id={i} />);
    await userEvent.click(screen.getByRole("button", { name: /^Commits/ }));
    const row = await screen.findByRole("button", { name: /commit 1/ });
    stubScroll(viewportOf(row), 300, 700);
    act(() => row.focus());
    // No thread is mounted in this section, so showing its top does nothing.
    await show(repo, id);
    const again = await screen.findByRole("button", { name: /commit 1/ });
    expect(viewportOf(again).scrollTop).toBe(0);
    // The dropped focus lands on the view's own stop, never <body>.
    await waitFor(() =>
      expect(screen.getByRole("group", { name: "Pull request" })).toHaveFocus(),
    );
  });
});
