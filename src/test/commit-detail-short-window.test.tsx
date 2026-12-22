import type { UseQueryResult } from "@tanstack/react-query";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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
    // One file, so the view hands its diff the find options it opts into.
    vi.mocked(gitCommitFiles).mockResolvedValue([FILE]);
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
    // The diff's find scope reveals up to the outermost host only when the view
    // opts in (find-store's reveal stop), so the stop comes from what the view
    // hands its diff; without the opt-in it is the pane itself.
    await waitFor(() => expect(seen.surfaceProps.length).toBeGreaterThan(0));
    const optIn = seen.surfaceProps.at(-1)?.revealInScrollHost === true;
    revealElement(rail, optIn ? outermostScrollHostOrPane(rail) : rail, 0);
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

  // Control: drop the land callback's live commit check; red: the reveals.
  it("a comment's file link armed on one commit doesn't land once another commit shows", async () => {
    // B opens on the linked file by default, so only the commit tells the two
    // apart.
    vi.mocked(gitCommitFiles).mockImplementation(async (_r, h) =>
      h === B
        ? [{ ...FILE, path: "src/b.ts" }]
        : [FILE, { ...FILE, path: "src/b.ts" }],
    );
    vi.mocked(forgeCommitComments).mockResolvedValue([
      { ...WHOLE, id: "line", body: "a line note", path: "src/b.ts", line: 1 },
    ]);
    const client = newClient();
    const view = (hash: string) => (
      <QueryClientProvider client={client}>
        <CommitDetailView repoPath={REPO} hash={hash} />
      </QueryClientProvider>
    );
    // B answered first, so the switch below paints at once.
    const { rerender } = render(view(B));
    await screen.findByRole("heading", { name: "subject bbcd" });
    await screen.findByTitle(/^Open src.b[.]ts.* in the diff$/);
    rerender(view(A));
    await screen.findByRole("heading", { name: "subject abcd" });
    const link = await screen.findByTitle(/^Open src.b[.]ts.* in the diff$/);
    const column = columnOf(link);
    reveals.length = 0;
    act(() => link.focus());
    act(() => link.click());
    // The pick committed and its frame is owed; B shows before that frame.
    rerender(view(B));
    await screen.findByRole("heading", { name: "subject bbcd" });
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
    expect(reveals).toEqual([]);
    expect(document.activeElement).not.toBe(column);
    client.clear();
  });

  // Control: key the reset on the hash alone; red: the offset.
  it("opens one SHA at the column's top when another repository shows it", async () => {
    const OTHER = "/repo-worktree";
    const client = newClient();
    const view = (repo: string) => (
      <QueryClientProvider client={client}>
        <CommitDetailView repoPath={repo} hash={A} />
      </QueryClientProvider>
    );
    // The other repository answered first, so the switch below paints at once.
    const { rerender } = render(view(OTHER));
    await screen.findByRole("heading", { name: "subject abcd" });
    rerender(view(REPO));
    await waitFor(() => expect(gitCommitDetails).toHaveBeenCalledWith(REPO, A));
    const column = columnOf(
      await screen.findByRole("heading", { name: "subject abcd" }),
    );
    Object.defineProperty(column, "scrollTop", { value: 30, writable: true });
    rerender(view(OTHER));
    await act(async () => undefined);
    expect(
      columnOf(screen.getByRole("heading", { name: "subject abcd" })),
    ).toBe(column);
    expect(column.scrollTop).toBe(0);
    client.clear();
  });

  // Controls: drop the mount arm of the focus-host landing; red: the drill-in
  // case stays on <body>. Land on every mount; red: History's case.
  it.each([
    ["a drill-in lands focus the opening took on its focus host", true, true],
    ["History takes no focus on mount", false, true],
    ["a drill-in leaves focus that stayed elsewhere alone", true, false],
  ] as const)("%s", async (_name, landsOnMount, rowHeldFocus) => {
    const client = newClient();
    // The opening row unmounts in the commit that mounts the view, as a
    // keyboard open from the commits list does.
    const view = (open: boolean) => (
      <QueryClientProvider client={client}>
        <button type="button">elsewhere</button>
        {open ? (
          <CommitDetailView
            repoPath={REPO}
            hash={A}
            landsOnMount={landsOnMount || undefined}
          />
        ) : (
          <button type="button">commit row</button>
        )}
      </QueryClientProvider>
    );
    const { rerender } = render(view(false));
    const start = screen.getByRole("button", {
      name: rowHeldFocus ? "commit row" : "elsewhere",
    });
    act(() => start.focus());
    rerender(view(true));
    // Read in the mount's own commit: the loading arm's later swap to the
    // content has a focus rescue of its own.
    const host = document.querySelector("[data-commit-detail-focus-host]");
    expect(host).not.toBeNull();
    if (!rowHeldFocus) expect(document.activeElement).toBe(start);
    else if (landsOnMount) expect(document.activeElement).toBe(host);
    else expect(document.activeElement).toBe(document.body);
    await screen.findByRole("heading", { name: "subject abcd" });
    if (!rowHeldFocus) expect(document.activeElement).toBe(start);
    client.clear();
  });

  /** The paths the diff pane was handed since the last clear. */
  const openedPaths = () =>
    new Set(seen.surfaceProps.map((props) => props.filePath));
  const HELD = "Loading this commit…";

  // Control: drop the button's hold; red: the reason and disabled state. Either
  // that hold or the handler's guard keeps src/b.ts closed; both dropped opens it.
  it("holds a comment's file link while the painted commit's details are the previous commit's", async () => {
    const info = vi.spyOn(toast, "info");
    onTestFinished(() => info.mockRestore());
    // Both commits contain the linked file, and both open on src/a.ts.
    vi.mocked(gitCommitFiles).mockResolvedValue([
      FILE,
      { ...FILE, path: "src/b.ts" },
    ]);
    vi.mocked(forgeCommitComments).mockResolvedValue([
      { ...WHOLE, id: "line", body: "a line note", path: "src/b.ts", line: 1 },
    ]);
    let answerB: () => void = () => undefined;
    vi.mocked(gitCommitDetails).mockImplementation((_r, h) =>
      h === B
        ? new Promise((resolve) => {
            answerB = () => resolve(details(h));
          })
        : Promise.resolve(details(h)),
    );
    const client = newClient();
    const view = (hash: string) => (
      <QueryClientProvider client={client}>
        <CommitDetailView repoPath={REPO} hash={hash} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(A));
    const link = await screen.findByRole("button", { name: "src/b.ts:1" });
    expect(link).not.toHaveAttribute("aria-disabled");
    expect(link).not.toHaveAccessibleDescription(HELD);
    act(() => link.focus());
    // B is selected while A's details and comments still paint.
    rerender(view(B));
    await act(async () => undefined);
    screen.getByRole("heading", { name: "subject abcd" });
    expect(screen.getByRole("button", { name: "src/b.ts:1" })).toBe(link);
    expect(link).toHaveFocus();
    expect(link).toHaveAttribute("aria-disabled", "true");
    expect(link).toHaveAccessibleDescription(HELD);
    expect(link.parentElement).toHaveAttribute("title", HELD);
    reveals.length = 0;
    seen.surfaceProps.length = 0;
    act(() => link.click());
    expect(link).toHaveFocus();
    await act(async () => answerB());
    await screen.findByRole("heading", { name: "subject bbcd" });
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
    expect(openedPaths()).toEqual(new Set(["src/a.ts"]));
    expect(reveals).toEqual([]);
    expect(info).not.toHaveBeenCalled();
    // B's own link works.
    const own = await screen.findByRole("button", { name: "src/b.ts:1" });
    expect(own).not.toHaveAttribute("aria-disabled");
    act(() => own.click());
    await waitFor(() => expect(openedPaths()).toContain("src/b.ts"));
    client.clear();
  });

  // Controls: as above.
  it("holds a comment's file link while the file list is the previous commit's", async () => {
    const info = vi.spyOn(toast, "info");
    onTestFinished(() => info.mockRestore());
    const shared = [FILE, { ...FILE, path: "src/b.ts" }];
    let answerB: () => void = () => undefined;
    vi.mocked(gitCommitFiles).mockImplementation((_r, h) =>
      h === B
        ? new Promise((resolve) => {
            answerB = () => resolve([...shared, { ...FILE, path: "src/c.ts" }]);
          })
        : Promise.resolve(shared),
    );
    const line = { ...WHOLE, body: "a line note", line: 1 };
    vi.mocked(forgeCommitComments).mockResolvedValue([
      { ...line, id: "in-both", path: "src/b.ts" },
      { ...line, id: "in-b-alone", path: "src/c.ts" },
    ]);
    const client = newClient();
    const view = (hash: string) => (
      <QueryClientProvider client={client}>
        <CommitDetailView repoPath={REPO} hash={hash} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(A));
    await screen.findByRole("button", { name: "src/b.ts:1" });
    // B's details and comments paint over A's file list.
    rerender(view(B));
    await screen.findByRole("heading", { name: "subject bbcd" });
    const both = await screen.findByRole("button", { name: "src/b.ts:1" });
    const alone = screen.getByRole("button", { name: "src/c.ts:1" });
    for (const link of [both, alone]) {
      expect(link).toHaveAttribute("aria-disabled", "true");
      expect(link).toHaveAccessibleDescription(HELD);
    }
    reveals.length = 0;
    seen.surfaceProps.length = 0;
    act(() => alone.click());
    act(() => both.focus());
    act(() => both.click());
    expect(both).toHaveFocus();
    await act(async () => answerB());
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
    expect(openedPaths()).toEqual(new Set(["src/a.ts"]));
    expect(reveals).toEqual([]);
    expect(info).not.toHaveBeenCalled();
    // The same button, focus kept, once B's list is its own.
    expect(both).toHaveFocus();
    expect(both).not.toHaveAttribute("aria-disabled");
    expect(both).not.toHaveAccessibleDescription(HELD);
    act(() => both.click());
    await waitFor(() => expect(openedPaths()).toContain("src/b.ts"));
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

// No real layout hides the focused subject at a commit switch (the subject is
// the scroller its reset zeroes), so a scroller stubbed between it and the
// column stands in for one, to show the reset's keep-in-view step runs.
describe("a focused subject across a commit switch", () => {
  // Control: drop the commit reset's keep-in-view step; red: the header's 0.
  it("keeps focus on the subject and reveals it through the scrollers inside the column", async () => {
    const client = newClient();
    const view = (h: string) => (
      <QueryClientProvider client={client}>
        <CommitDetailView repoPath={REPO} hash={h} />
      </QueryClientProvider>
    );
    const { rerender } = render(view(A));
    const subject = await screen.findByRole("heading", {
      name: "subject abcd",
    });
    const column = columnOf(subject);
    const header = subject.parentElement as HTMLElement;
    expect(header).not.toBe(column);
    header.style.overflowY = "auto";
    for (const [el, height] of [
      [column, 300],
      [header, 100],
    ] as const)
      Object.defineProperties(el, {
        clientHeight: { value: height, configurable: true },
        scrollHeight: { value: 1000, configurable: true },
        clientTop: { value: 0, configurable: true },
        scrollTop: { value: 0, writable: true, configurable: true },
      });
    // The subject sits 200 px down the header's content, below its fold.
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this === column) return DOMRect.fromRect({ y: 0, height: 300 });
        if (this === header)
          return DOMRect.fromRect({ y: -column.scrollTop, height: 100 });
        if (this === subject)
          return DOMRect.fromRect({
            y: 200 - column.scrollTop - header.scrollTop,
            height: 20,
          });
        return DOMRect.fromRect();
      });
    onTestFinished(() => rect.mockRestore());
    act(() => subject.focus());
    rerender(view(B));
    await screen.findByRole("heading", { name: "subject bbcd" });
    expect(subject).toHaveFocus();
    expect(column.scrollTop).toBe(0);
    expect(header.scrollTop).toBe(200 + 20 + 2 - 100);
    client.clear();
  });
});
