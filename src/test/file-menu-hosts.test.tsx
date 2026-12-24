// Which diffs offer the working-tree items on their file rows: only a diff of
// the checked-out branch, and only once the rows are that diff's own.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFileFilterStore } from "@/components/use-file-list-filter";
import { BranchDiffView } from "@/features/compare/BranchDiffView";
import { CommitDetailView } from "@/features/history/CommitDetailView";
import { LocalPrView } from "@/features/pulls/LocalPrView";
import { PrCommitDetail } from "@/features/pulls/PrCommitDetail";
import {
  gitBranchDiffFiles,
  gitCommitFiles,
  gitMergeBase,
  gitStatus,
} from "@/lib/git/api";
import type { DiffStatEntry, FileDiff, RepoStatus } from "@/lib/git/types";
import type { LocalPr } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  commitOnRemote: vi.fn(async () => false),
  forgeCommitComments: vi.fn(async () => []),
  forgeCommitFirstParent: vi.fn(async () => null),
  forgePrCommitDiff: vi.fn(
    async () =>
      "diff --git a/pr.ts b/pr.ts\n--- a/pr.ts\n+++ b/pr.ts\n@@ -1 +1 @@\n-o\n+n\n",
  ),
  // Never answered: no forge surface is under test.
  forgeStatus: vi.fn(() => new Promise(() => undefined)),
  ghCommitAuthorAvatars: vi.fn(async () => []),
  gitBranchDiffFiles: vi.fn(),
  gitBranchFileDiff: vi.fn(
    async (_r: string, _b: string, _c: string, path: string) => diffOf(path),
  ),
  gitBranches: vi.fn(() => new Promise(() => undefined)),
  gitCommitDetails: vi.fn(async (_r: string, hash: string) => ({
    hash,
    subject: `subject ${hash.slice(0, 4)}`,
    body: "",
    author: "Ada",
    authorEmail: "ada@example.com",
    date: "2026-11-01T10:00:00Z",
    committerDate: "2026-11-01T10:00:00Z",
  })),
  gitCommitFileDiff: vi.fn(async (_r: string, _h: string, path: string) =>
    diffOf(path),
  ),
  gitCommitFiles: vi.fn(),
  gitCompareBranches: vi.fn(async () => ({ ahead: [], behind: [] })),
  gitConflictPreview: vi.fn(async () => ({ status: "clean", conflicts: [] })),
  gitDefaultBranch: vi.fn(async () => "main"),
  gitLog: vi.fn(async () => []),
  gitMergeBase: vi.fn(),
  gitObjectsPresent: vi.fn(async () => false),
  gitStatus: vi.fn(),
  pathKind: vi.fn(async () => "file"),
  readRepoBranchRules: vi.fn(async () => null),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listLocalPrs: vi.fn(async () => [LOCAL_PR]),
}));
vi.mock("@/lib/jira/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/jira/store")>()),
  getJiraLink: vi.fn(async () => null),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
}));
vi.mock("@/lib/branch-rules/store", async (importOriginal) => {
  const { EMPTY_BRANCH_RULES } = await import("@/lib/branch-rules/types");
  return {
    ...(await importOriginal<typeof import("@/lib/branch-rules/store")>()),
    loadBranchRules: vi.fn(async () => EMPTY_BRANCH_RULES),
    loadSharedBranchRules: vi.fn(async () => EMPTY_BRANCH_RULES),
  };
});
// A wide row, so the rail is expanded.
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, 900],
}));
vi.mock("@/features/diff/DiffSurfaceLazy", () => {
  const Pane = () => null;
  return { DiffSurface: Pane, DiffContent: Pane };
});

Element.prototype.scrollIntoView = vi.fn();

const REPO = "/repo";
/** Non-zero hex, so the oid-width guard never reads a zero run. */
const A = "abcdef0123".repeat(4);
const B = `b${A.slice(1)}`;
const HEAD = `d${A.slice(1)}`;
const LOCAL_PR: LocalPr = {
  id: "a",
  title: "Record a",
  body: "",
  base: "main",
  head: "feature",
  status: "open",
  approved: false,
  labels: [],
  comments: [],
  createdAt: "2026-01-01T00:00:00Z",
};
const diffOf = (path: string): FileDiff => ({
  filePath: path,
  isBinary: false,
  isTruncated: false,
  text: `diff --git a/${path} b/${path}\n`,
});
const entry = (path: string): DiffStatEntry => ({
  path,
  added: 1,
  deleted: 1,
  isBinary: false,
  binaryKind: null,
});
const statusOn = (name: string | null) =>
  ({
    branch: { name, detached: name === null, oid: HEAD },
    entries: [],
  }) as unknown as RepoStatus;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function mount(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrap = (node: ReactNode) => (
    <QueryClientProvider client={client}>{node}</QueryClientProvider>
  );
  const view = render(wrap(ui));
  return { show: (node: ReactNode) => view.rerender(wrap(node)) };
}

const settle = () => act(() => new Promise((r) => setTimeout(r, 5)));
const row = (path: string) =>
  waitFor(() => {
    const el = document.querySelector(`[data-path="${path}"]`);
    if (!el) throw new Error(`no row ${path}`);
    return el;
  });
async function openMenuOn(path: string) {
  fireEvent.contextMenu(await row(path));
  await screen.findByRole("menuitem", { name: "Copy file path" });
  await settle();
}
const hasGroup = () =>
  screen.queryByRole("group", { name: "In your working tree" }) !== null;

beforeEach(() => {
  vi.clearAllMocks();
  unmockedCommands.length = 0;
  useFileFilterStore.setState({ texts: {} });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitStatus).mockResolvedValue(statusOn("feature"));
  vi.mocked(gitMergeBase).mockResolvedValue({ mergeBase: A, compareRev: HEAD });
});

afterEach(() => expect(unmockedCommands).toEqual([]));

describe("a branch comparison", () => {
  const compare = (base: string, workingTree?: boolean) => (
    <BranchDiffView
      repoPath={REPO}
      base={base}
      compare="feature"
      filterSurface="compare"
      workingTree={workingTree}
    />
  );
  beforeEach(() => {
    vi.mocked(gitBranchDiffFiles).mockImplementation(async (_r, base) => [
      entry(`${base}.ts`),
    ]);
  });

  it("shows the group only when its host says the branch is checked out", async () => {
    const { show } = mount(compare("one", true));
    await openMenuOn("one.ts");
    expect(hasGroup()).toBe(true);
    show(compare("one"));
    expect(hasGroup()).toBe(false);
  });

  it("withholds it over the previous comparison's rows, through their menu's life", async () => {
    const next = deferred<DiffStatEntry[]>();
    vi.mocked(gitBranchDiffFiles).mockImplementation((_r, base) =>
      base === "two" ? next.promise : Promise.resolve([entry(`${base}.ts`)]),
    );
    const { show } = mount(compare("one", true));
    await row("one.ts");
    show(compare("two", true));
    await openMenuOn("one.ts");
    expect(hasGroup()).toBe(false);
    await act(async () => next.resolve([entry("two.ts")]));
    await row("two.ts");
    expect(hasGroup()).toBe(false);
    await openMenuOn("two.ts");
    expect(hasGroup()).toBe(true);
  });
});

describe("a commit", () => {
  const commit = (hash: string) => (
    <CommitDetailView repoPath={REPO} hash={hash} />
  );
  /** Reaches the list with the pointer, as a right-click does first. */
  const reach = async (path: string) => {
    fireEvent.pointerMove(await row(path));
    await settle();
  };
  beforeEach(() => {
    vi.mocked(gitCommitFiles).mockImplementation(async (_r, hash) => [
      entry(`${hash.slice(0, 1)}.ts`),
    ]);
  });

  it("reads nothing until the list is reached, then shows the group for one in HEAD's history", async () => {
    mount(commit(A));
    await row("a.ts");
    await settle();
    expect(gitMergeBase).not.toHaveBeenCalled();
    await reach("a.ts");
    expect(gitMergeBase).toHaveBeenCalledExactlyOnceWith(
      REPO,
      `${A}^{commit}`,
      `${HEAD}^{commit}`,
    );
    await openMenuOn("a.ts");
    expect(hasGroup()).toBe(true);
  });

  it.each([
    [
      "outside HEAD's history",
      async () => ({ mergeBase: B, compareRev: HEAD }),
    ],
    ["whose read failed", () => Promise.reject(new Error("no merge base"))],
    ["whose read is pending", () => new Promise<never>(() => undefined)],
  ])("leaves it out for one %s", async (_name, answer) => {
    vi.mocked(gitMergeBase).mockImplementation(answer);
    mount(commit(A));
    await reach("a.ts");
    await openMenuOn("a.ts");
    expect(gitMergeBase).toHaveBeenCalled();
    expect(hasGroup()).toBe(false);
  });

  it("withholds it over the previous commit's files and asks again for the next commit", async () => {
    const next = deferred<DiffStatEntry[]>();
    // Every commit is in HEAD's history, so only the rows can withhold it.
    vi.mocked(gitMergeBase).mockImplementation(async (_r, base) => ({
      mergeBase: base.slice(0, A.length),
      compareRev: HEAD,
    }));
    vi.mocked(gitCommitFiles).mockImplementation((_r, hash) =>
      hash === B ? next.promise : Promise.resolve([entry("a.ts")]),
    );
    const { show } = mount(commit(A));
    await reach("a.ts");
    show(commit(B));
    await reach("a.ts");
    expect(gitMergeBase).toHaveBeenCalledTimes(2);
    await openMenuOn("a.ts");
    expect(hasGroup()).toBe(false);
    await act(async () => next.resolve([entry("b.ts")]));
    await row("b.ts");
    await settle();
    expect(hasGroup()).toBe(false);
    await openMenuOn("b.ts");
    expect(hasGroup()).toBe(true);
  });
});

describe("a local pull request's Files", () => {
  it.each([
    ["its head is checked out", "feature", true],
    ["another branch is checked out", "main", false],
    ["no branch is checked out", null, false],
  ])("follow the checkout: %s", async (_name, branch, shown) => {
    vi.mocked(gitStatus).mockResolvedValue(statusOn(branch));
    vi.mocked(gitBranchDiffFiles).mockResolvedValue([entry("l.ts")]);
    mount(<LocalPrView repoPath={REPO} id="a" />);
    fireEvent.click(await screen.findByRole("button", { name: /^Files/ }));
    await openMenuOn("l.ts");
    expect(hasGroup()).toBe(shown);
  });
});

describe("a pull request commit", () => {
  it.each([true, false, undefined])(
    "takes its host's answer: %s",
    async (workingTree) => {
      mount(
        <PrCommitDetail
          repoPath={REPO}
          number={7}
          commit={{
            oid: A,
            headline: "headline",
            date: "2026-11-01T10:00:00Z",
            author: "Ada",
            messageBody: "",
          }}
          onBack={() => undefined}
          canCommentCommits={false}
          remoteLabel="GitHub"
          lens="origin"
          workingTree={workingTree}
        />,
      );
      await openMenuOn("pr.ts");
      expect(hasGroup()).toBe(workingTree === true);
    },
  );
});
