import type { UseQueryResult } from "@tanstack/react-query";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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
import type { FileFilterSurface } from "@/components/use-file-list-filter";
import { DiffSurface as RealDiffSurface } from "@/features/diff/DiffSurface";
import {
  outermostScrollHostOrPane,
  revealElement,
} from "@/features/find/find-dom";
import { CommitDetailView } from "@/features/history/CommitDetailView";
import { TabPanel } from "@/features/repository/TabPanel";
import {
  DETAIL_BODY_MIN_CLASS,
  DETAIL_SCROLL_CLASS,
} from "@/lib/detail-column";
import {
  commitOnRemote,
  forgeCommitComments,
  forgeCommitDiff,
  forgeStatus,
  ghCommitAuthorAvatars,
  gitCommitDetails,
  gitCommitFileDiff,
  gitCommitFiles,
  gitLog,
  gitStatus,
  readRepoBranchRules,
} from "@/lib/git/api";
import type {
  CommitCommentOut,
  CommitDetails,
  DiffStatEntry,
  FileDiff,
  ForgeStatus,
  RepoStatus,
} from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { unmockedCommands } from "./setup";

const seen = vi.hoisted(() => ({
  surfaceProps: [] as Record<string, unknown>[],
  findOptions: [] as Record<string, unknown>[],
}));
// Records every edge reveal, the real one still running.
const reveals = vi.hoisted((): unknown[][] => []);

vi.mock("@/features/find/find-dom", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/features/find/find-dom")>();
  return {
    ...real,
    revealElementEdge: (...args: Parameters<typeof real.revealElementEdge>) => {
      reveals.push(args);
      real.revealElementEdge(...args);
    },
  };
});

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  commitOnRemote: vi.fn(),
  forgeCommitComments: vi.fn(),
  forgeCommitDiff: vi.fn(),
  forgeStatus: vi.fn(),
  ghCommitAuthorAvatars: vi.fn(),
  gitCommitDetails: vi.fn(),
  gitCommitFileDiff: vi.fn(),
  gitCommitFiles: vi.fn(),
  gitLog: vi.fn(),
  gitStatus: vi.fn(),
  readRepoBranchRules: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
// The view's diff draws nothing; the stub records what History hands it.
vi.mock("@/features/diff/DiffSurfaceLazy", async () => {
  const { useReportPaneSettled } = await import(
    "@/features/diff/diff-pane-hold"
  );
  function DiffSurface(props: Record<string, unknown>) {
    seen.surfaceProps.push(props);
    useReportPaneSettled(true);
    return null;
  }
  return { DiffSurface, DiffContent: () => null };
});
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

const REPO = "/repo";
const A = "abcdef0123".repeat(4);
const B = `b${A.slice(1)}`;
const ALL_ON = new Proxy({}, { get: () => true });
const details = (hash: string): CommitDetails => ({
  hash,
  subject: `subject ${hash.slice(0, 4)}`,
  body: "",
  author: "Ada",
  authorEmail: "ada@example.com",
  date: "2026-11-01T10:00:00Z",
  committerDate: "2026-11-01T10:00:00Z",
});
const WHOLE: CommitCommentOut = {
  id: "whole",
  author: "octo",
  body: "a whole-commit note",
  createdAt: "2026-01-01T00:00:00Z",
  viewerDidAuthor: false,
  path: null,
  line: null,
  startLine: null,
  position: null,
};
const FILE: DiffStatEntry = {
  path: "src/a.ts",
  added: 1,
  deleted: 1,
  isBinary: false,
  binaryKind: null,
};

const hasTokens = (el: Element | null | undefined, cls: string) =>
  !!el && cls.split(/\s+/).every((t) => el.classList.contains(t));

/** The element carrying every column token that holds `el`. */
function columnOf(el: Element): HTMLElement {
  let node: Element | null = el;
  while (node && !hasTokens(node, DETAIL_SCROLL_CLASS))
    node = node.parentElement;
  expect(node).not.toBeNull();
  return node as HTMLElement;
}

const newClient = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, DEFAULT_SETTINGS);
  return client;
};

beforeEach(() => {
  unmockedCommands.length = 0;
  vi.clearAllMocks();
  seen.surfaceProps.length = 0;
  seen.findOptions.length = 0;
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue({
    provider: "gitlab",
    installed: true,
    authenticated: true,
    repo: "octo/repo",
    host: "gitlab.com",
    login: "octo",
    capabilities: ALL_ON,
    implemented: ALL_ON,
  } as unknown as ForgeStatus);
  vi.mocked(commitOnRemote).mockResolvedValue(true);
  vi.mocked(forgeCommitComments).mockResolvedValue([WHOLE]);
  vi.mocked(forgeCommitDiff).mockResolvedValue("");
  vi.mocked(readRepoBranchRules).mockResolvedValue(null);
  vi.mocked(ghCommitAuthorAvatars).mockResolvedValue([]);
  vi.mocked(gitLog).mockResolvedValue([]);
  vi.mocked(gitStatus).mockResolvedValue({
    branch: null,
    entries: [],
  } as unknown as RepoStatus);
  vi.mocked(gitCommitDetails).mockImplementation(async (_r, h) => details(h));
  vi.mocked(gitCommitFiles).mockResolvedValue([]);
  vi.mocked(gitCommitFileDiff).mockResolvedValue({
    filePath: "x",
    text: "",
    isBinary: false,
    isTruncated: false,
  });
});

afterEach(() => {
  cleanup();
  expect(unmockedCommands).toEqual([]);
});

/** The local PR drill-in as LocalPrView builds it: the PR's scrolling column,
 *  the commits section's floored box, its back row and the drill-in's slot. */
function inLocalPr(detail: ReactNode) {
  return (
    <div data-testid="pr-column" className={DETAIL_SCROLL_CLASS}>
      <div className={`flex flex-col ${DETAIL_BODY_MIN_CLASS}`}>
        <div className="border-b px-4 py-2">
          <button type="button" aria-label="Back to commits">
            Commits
          </button>
        </div>
        <div data-testid="drill-in" className="min-h-0 flex-1">
          {detail}
        </div>
      </div>
    </div>
  );
}

const SURFACES: FileFilterSurface[] = [
  "history",
  "compare",
  "local-pr-commits",
];

describe("the commit detail column at a short window height", () => {
  it.each(SURFACES)(
    "%s: header, file rail and comments scroll as one column",
    async (surface) => {
      const client = newClient();
      const detail = (
        <CommitDetailView repoPath={REPO} hash={A} filterSurface={surface} />
      );
      const { container } = render(
        <QueryClientProvider client={client}>
          {surface === "local-pr-commits" ? inLocalPr(detail) : detail}
        </QueryClientProvider>,
      );
      await screen.findByText("a whole-commit note");
      const subject = screen.getByRole("heading", { name: "subject abcd" });
      const column = columnOf(subject);
      const rail = container.querySelector('[aria-label="Changed files"]');
      const comments = screen.getByRole("group", { name: "Commit comments" });
      expect(column).toContainElement(rail as HTMLElement);
      expect(column).toContainElement(comments);
      expect(column.getAttribute("tabindex")).toBe("-1");
      expect(column.classList.contains("outline-none")).toBe(true);
      expect(column.matches("[data-commit-detail-focus-host]")).toBe(true);
      // The rail row's wrapper keeps the body's minimum.
      const railRow = [...column.children].find((c) => c.contains(rail));
      expect(hasTokens(railRow, DETAIL_BODY_MIN_CLASS)).toBe(true);
      if (surface === "local-pr-commits")
        expect(screen.getByTestId("drill-in")).toContainElement(column);
      client.clear();
    },
  );

  it("keeps the not-on-remote footer pinned outside the column", async () => {
    vi.mocked(commitOnRemote).mockResolvedValue(false);
    const client = newClient();
    render(
      <QueryClientProvider client={client}>
        <CommitDetailView repoPath={REPO} hash={A} />
      </QueryClientProvider>,
    );
    const footer = await screen.findByText(/isn't on GitLab yet/);
    const column = columnOf(
      screen.getByRole("heading", { name: "subject abcd" }),
    );
    expect(column).not.toContainElement(footer);
    expect(column.parentElement).toContainElement(footer);
    client.clear();
  });

  it("opens each commit at the column's top, and only on a commit switch", async () => {
    const client = newClient();
    // Records every write to the column's scroll offset, the mount's included.
    const writes: number[] = [];
    const real = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "scrollTop",
    );
    const set = vi
      .spyOn(Element.prototype, "scrollTop", "set")
      .mockImplementation(function (this: Element, v: number) {
        if (hasTokens(this, DETAIL_SCROLL_CLASS)) writes.push(v);
        real?.set?.call(this, v);
      });
    onTestFinished(() => set.mockRestore());
    const view = (h: string) => (
      <QueryClientProvider client={client}>
        <TabPanel active>
          <CommitDetailView repoPath={REPO} hash={h} />
        </TabPanel>
      </QueryClientProvider>
    );
    const { rerender } = render(view(A));
    const column = columnOf(
      await screen.findByRole("heading", { name: "subject abcd" }),
    );
    // The first load lands on a fresh column; the reset may zero it, never move it.
    expect(writes.every((v) => v === 0)).toBe(true);
    // jsdom lays nothing out, so the column carries its own scroll offset.
    Object.defineProperty(column, "scrollTop", { value: 30, writable: true });
    // A rerender of the same commit leaves it where it is.
    rerender(view(A));
    await act(async () => undefined);
    expect(column.scrollTop).toBe(30);
    // A hide and show keeps the node and its offset.
    rerender(
      <QueryClientProvider client={client}>
        <TabPanel active={false}>
          <CommitDetailView repoPath={REPO} hash={A} />
        </TabPanel>
      </QueryClientProvider>,
    );
    await act(async () => undefined);
    rerender(view(A));
    await act(async () => undefined);
    expect(
      columnOf(screen.getByRole("heading", { name: "subject abcd" })),
    ).toBe(column);
    expect(column.scrollTop).toBe(30);
    // Another commit keeps the node and opens it at the top.
    rerender(view(B));
    await screen.findByRole("heading", { name: "subject bbcd" });
    expect(
      columnOf(screen.getByRole("heading", { name: "subject bbcd" })),
    ).toBe(column);
    expect(column.scrollTop).toBe(0);
    client.clear();
  });

  it("local-pr-commits: find reveals through the commit column and the PR column", async () => {
    const client = newClient();
    render(
      <QueryClientProvider client={client}>
        {inLocalPr(
          <CommitDetailView
            repoPath={REPO}
            hash={A}
            filterSurface="local-pr-commits"
          />,
        )}
      </QueryClientProvider>,
    );
    await screen.findByText("a whole-commit note");
    const column = columnOf(
      screen.getByRole("heading", { name: "subject abcd" }),
    );
    const prColumn = screen.getByTestId("pr-column");
    // The diff pane is stubbed; the rail shares its row inside the column.
    const rail = document.querySelector(
      '[aria-label="Changed files"]',
    ) as HTMLElement;
    // jsdom computes no class styles and lays nothing out: both columns scroll
    // by inline style, 200 px tall over 1000 px of content, and each box's top
    // is its base offset less the scroll of every column above it.
    const hosts = [prColumn, column];
    const base = new Map<Element, number>([
      [prColumn, 0],
      [column, 150],
      [rail, 700],
    ]);
    const height = (el: Element) => (el === rail ? 30 : 200);
    for (const el of hosts) {
      el.style.overflowY = "auto";
      for (const [key, value] of Object.entries({
        clientHeight: 200,
        scrollHeight: 1000,
        clientWidth: 100,
        scrollWidth: 100,
        clientTop: 0,
        clientLeft: 0,
      }))
        Object.defineProperty(el, key, { value, configurable: true });
      Object.defineProperty(el, "scrollTop", {
        value: 0,
        writable: true,
        configurable: true,
      });
    }
    const rect = (el: Element) => {
      const top =
        (base.get(el) ?? 0) -
        hosts
          .filter((h) => h !== el && h.contains(el))
          .reduce((sum, h) => sum + h.scrollTop, 0);
      return DOMRect.fromRect({ x: 0, y: top, width: 100, height: height(el) });
    };
    for (const el of [...hosts, rail])
      el.getBoundingClientRect = () => rect(el);
    // The stop is the PR column, past the commit column nearest the pane.
    expect(outermostScrollHostOrPane(rail)).toBe(prColumn);
    revealElement(rail, outermostScrollHostOrPane(rail), 0);
    expect(column.scrollTop).toBeGreaterThan(0);
    expect(prColumn.scrollTop).toBeGreaterThan(0);
    for (const host of hosts) {
      expect(rect(rail).top).toBeGreaterThanOrEqual(rect(host).top);
      expect(rect(rail).bottom).toBeLessThanOrEqual(rect(host).bottom);
    }
    client.clear();
  });

  it("a comment's file link opens its file on the file's row and shows the diff", async () => {
    const B_FILE = { ...FILE, path: "src/b.ts" };
    vi.mocked(gitCommitFiles).mockResolvedValue([FILE, B_FILE]);
    vi.mocked(forgeCommitComments).mockResolvedValue([
      WHOLE,
      { ...WHOLE, id: "line", body: "a line note", path: "src/b.ts", line: 1 },
    ]);
    // Nested geometry as the local PR drill-in lays it out: the PR column and
    // the commit column each 200 px tall over 1000 px, the commit column 150
    // px down the PR column, the diff 300 px and the row 520 px down the
    // commit column. A box's top is its base offset less the scroll of every
    // column above it; anything else is 1200 px wide, so the rail draws rows.
    const B_ROW = '[data-path="src/b.ts"]';
    const isPr = (el: Element) =>
      el.getAttribute("data-testid") === "pr-column";
    const isColumn = (el: Element) =>
      !isPr(el) && hasTokens(el, DETAIL_SCROLL_CLASS);
    let diffPane: Element | null = null;
    const isDiff = (el: Element) => el === diffPane;
    const isRow = (el: Element) => el.matches(B_ROW);
    const base = (el: Element) =>
      isPr(el) ? 0 : isColumn(el) ? 150 : isDiff(el) ? 450 : 670;
    const height = (el: Element) => (isDiff(el) ? 400 : isRow(el) ? 28 : 200);
    const scrolled = (el: Element) => {
      let sum = 0;
      for (let p = el.parentElement; p; p = p.parentElement)
        if (isPr(p) || isColumn(p)) sum += p.scrollTop;
      return sum;
    };
    const measured = (el: Element) =>
      isPr(el) || isColumn(el) || isDiff(el) || isRow(el);
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (!measured(this)) return DOMRect.fromRect({ width: 1200 });
        return DOMRect.fromRect({
          y: base(this) - scrolled(this),
          width: 1200,
          height: height(this),
        });
      });
    onTestFinished(() => rect.mockRestore());
    const client = newClient();
    render(
      <QueryClientProvider client={client}>
        {inLocalPr(<CommitDetailView repoPath={REPO} hash={A} />)}
      </QueryClientProvider>,
    );
    const link = await screen.findByTitle(/^Open src.b[.]ts.* in the diff$/);
    const column = columnOf(link);
    const prColumn = screen.getByTestId("pr-column");
    const diff = column.querySelector("main") as HTMLElement;
    expect(diff).not.toBeNull();
    diffPane = diff;
    // jsdom computes no class styles: both columns scroll by inline style.
    for (const el of [prColumn, column]) {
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
      Object.defineProperty(el, "scrollTop", {
        value: 0,
        writable: true,
        configurable: true,
      });
    }
    reveals.length = 0;
    act(() => link.focus());
    act(() => link.click());
    // Like a rail pick: the picked file's row holds focus.
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-path")).toBe(
        "src/b.ts",
      ),
    );
    const row = document.activeElement as HTMLElement;
    expect(row.getAttribute("aria-current")).toBe("true");
    expect(
      reveals.some(([el, , edge]) => el === diff && edge === "start"),
    ).toBe(true);
    // The focused row ends inside both columns' visible boxes.
    const box = row.getBoundingClientRect();
    for (const host of [prColumn, column]) {
      const hostTop = host.getBoundingClientRect().top;
      expect(box.top).toBeGreaterThanOrEqual(hostTop);
      expect(box.bottom).toBeLessThanOrEqual(hostTop + host.clientHeight);
    }
    // The diff's top shows as far as the row leaves room: only the row's
    // overhang past the commit column's bottom is scrolled past.
    expect(diff.getBoundingClientRect().top).toBe(-48);
    client.clear();
  });

  it("a comment's file link lands on the column while the rail draws no rows", async () => {
    vi.mocked(gitCommitFiles).mockResolvedValue([
      FILE,
      { ...FILE, path: "src/b.ts" },
    ]);
    vi.mocked(forgeCommitComments).mockResolvedValue([
      { ...WHOLE, id: "line", body: "a line note", path: "src/b.ts", line: 1 },
    ]);
    const client = newClient();
    // jsdom measures the row 0 px wide, so the rail renders collapsed.
    render(
      <QueryClientProvider client={client}>
        <CommitDetailView repoPath={REPO} hash={A} />
      </QueryClientProvider>,
    );
    const link = await screen.findByTitle(/^Open src.b[.]ts.* in the diff$/);
    const column = columnOf(link);
    expect(column.querySelector("[data-path]")).toBeNull();
    act(() => link.focus());
    act(() => link.click());
    await waitFor(() => expect(document.activeElement).toBe(column));
    client.clear();
  });

  it("History's diff reveals through the scrolling column", async () => {
    vi.mocked(gitCommitFiles).mockResolvedValue([FILE]);
    const client = newClient();
    render(
      <QueryClientProvider client={client}>
        <CommitDetailView repoPath={REPO} hash={A} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(seen.surfaceProps.length).toBeGreaterThan(0));
    expect(seen.surfaceProps.at(-1)?.revealInScrollHost).toBe(true);
    client.clear();
  });
});

describe("the DiffSurface wrapper", () => {
  const diff = {
    data: { filePath: "a.ts", text: "", isBinary: false, isTruncated: false },
    isPending: false,
    isError: false,
    isPaused: false,
    isFetching: false,
    isPlaceholderData: false,
    refetch: () => Promise.resolve(),
  } as unknown as UseQueryResult<FileDiff>;
  const diffScopes = () => seen.findOptions.filter((o) => o.diffPane === true);

  it.each([true, false])(
    "hands revealInScrollHost=%s to its diff's find scope",
    async (reveal) => {
      const client = newClient();
      render(
        <QueryClientProvider client={client}>
          <RealDiffSurface
            filePath="a.ts"
            diff={diff}
            repoPath={REPO}
            revealInScrollHost={reveal}
          />
        </QueryClientProvider>,
      );
      await waitFor(() => expect(diffScopes().length).toBeGreaterThan(0));
      expect(diffScopes().at(-1)?.revealInScrollHost).toBe(reveal);
      client.clear();
    },
  );
});
