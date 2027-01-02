// A file row's dialog outlives the list it was opened from: a narrow row and the
// rail's own button take that list away. Where focus goes then, too. jsdom lays
// nothing out, so the row's width is the measuring hook's answer.
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FILE_FILTER_SURFACES,
  useFileFilterStore,
  useFileListFilter,
} from "@/components/use-file-list-filter";
import { useFoldHidden } from "@/components/use-file-list-tree";
import { BranchDiffView } from "@/features/compare/BranchDiffView";
import type { ViewedFile, ViewTarget } from "@/features/files/viewed-file";
import { CommitDetailView } from "@/features/history/CommitDetailView";
import { CommitRangeView } from "@/features/history/CommitRangeView";
import type { RangeDiff } from "@/features/history/commit-range-revs";
import { PrCommitDetail } from "@/features/pulls/PrCommitDetail";
import { PrFilesPane, prFilesEntity } from "@/features/pulls/RemotePrViewParts";
import { TabPanel } from "@/features/repository/TabPanel";
import { gitBlame, gitCommitFiles } from "@/lib/git/api";
import type {
  CommitSummary,
  DiffStatEntry,
  RangeFile,
  RepoStatus,
} from "@/lib/git/types";
import {
  type AppSettings,
  loadSettings,
  saveSettingsPatch,
} from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { settingsKeys } from "@/lib/settings/queries";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

/** The width every measured row reports. */
const pane = vi.hoisted(() => ({
  width: 900,
  listeners: new Set<() => void>(),
}));
vi.mock("@/lib/use-container-width", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (cb: () => void) => {
    pane.listeners.add(cb);
    return () => pane.listeners.delete(cb);
  };
  return {
    useContainerWidth: () => [
      () => undefined,
      useSyncExternalStore(subscribe, () => pane.width),
    ],
  };
});
vi.mock("@/features/files/use-viewed-file", () => {
  const file = (target: ViewTarget): ViewedFile => ({
    kind: "text",
    text: {
      text: "one\ntwo\n",
      lines: ["one", "two"],
      lossy: false,
      encoding: "utf-8",
      bom: false,
    },
    size: 8,
    shown: { rev: target.rev, older: false },
  });
  return {
    useViewedFile: (target: ViewTarget, enabled: boolean) =>
      useQuery({
        queryKey: ["viewed", target],
        queryFn: () => file(target),
        enabled,
      }),
  };
});
vi.mock("@/features/files/use-file-colors", () => ({
  useFileColors: ({ file }: { file: { lines: readonly string[] } }) => ({
    runsFor: (index: number) => [{ text: file.lines[index] }],
  }),
}));
vi.mock("@/features/diff/DiffSurfaceLazy", () => {
  const Pane = () => null;
  return { DiffSurface: Pane, DiffContent: Pane };
});
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsPatch: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => {
  const never = () => new Promise(() => undefined);
  const details = (_r: string, hash: string) =>
    Promise.resolve({
      hash,
      subject: `subject ${hash.slice(0, 4)}`,
      body: "",
      author: "Ada",
      authorEmail: "ada@example.com",
      date: "2026-11-01T10:00:00Z",
      committerDate: "2026-11-01T10:00:00Z",
    });
  const diff = async (path: string) => ({
    filePath: path,
    isBinary: false,
    isTruncated: false,
    text: "",
  });
  return {
    ...(await importOriginal<typeof import("@/lib/git/api")>()),
    commitOnRemote: vi.fn(async () => false),
    committedPathKind: vi.fn(async () => "file"),
    forgeCommitComments: vi.fn(async () => []),
    forgeCommitFirstParent: vi.fn(async () => null),
    forgePrCommitDiff: vi.fn(
      async () =>
        "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-o\n+n\n",
    ),
    forgeStatus: vi.fn(never),
    ghCommitAuthorAvatars: vi.fn(async () => []),
    gitBlame: vi.fn(),
    gitBranchDiffFiles: vi.fn(async () => [ROW]),
    gitBranchFileDiff: vi.fn((_r: string, _b: string, _c: string, p: string) =>
      diff(p),
    ),
    gitBranches: vi.fn(never),
    gitCommitDetails: vi.fn(details),
    gitCommitFileDiff: vi.fn((_r: string, _h: string, p: string) => diff(p)),
    gitCommitFiles: vi.fn(),
    gitFileLog: vi.fn(async () => []),
    gitLog: vi.fn(async () => []),
    gitMergeBase: vi.fn(async () => ({ mergeBase: B, compareRev: A })),
    gitObjectsPresent: vi.fn(async () => true),
    gitCommitParents: vi.fn(async () => [{ hash: B, subject: "parent" }]),
    gitRangeFileDiff: vi.fn((_r: string, _f: string, _t: string, p: string) =>
      diff(p),
    ),
    gitRangeFiles: vi.fn(async () => [{ ...ROW, kind: "modified" }]),
    readRepoBranchRules: vi.fn(async () => null),
    gitStatus: vi.fn(
      async () =>
        ({
          branch: { name: "main", detached: false, oid: A },
          entries: [],
        }) as unknown as RepoStatus,
    ),
  };
});

vi.setConfig({ testTimeout: 20_000 });
Element.prototype.scrollIntoView = vi.fn();

const REPO = "/repo";
const A = "abcdef0123".repeat(4);
const B = `b${A.slice(1)}`;
const ROW: DiffStatEntry & Pick<RangeFile, "kind"> = {
  path: "a.ts",
  added: 1,
  deleted: 1,
  isBinary: false,
  binaryKind: null,
  kind: "modified",
};
const COMMIT: CommitSummary = {
  hash: A,
  subject: "newest",
  author: "Ada",
  authorEmail: "ada@example.com",
  date: "2026-11-01T10:00:00Z",
  committerDate: "2026-11-01T10:00:00Z",
  tags: [],
  isMerge: false,
};
const NONE = { total: 0, commits: [] };
const RANGE: RangeDiff = {
  kind: "range",
  from: B,
  to: A,
  newest: COMMIT,
  oldest: COMMIT,
  selected: { total: 1, commits: [COMMIT] },
  notSelected: NONE,
  leftOut: NONE,
  authors: [],
  authorTotal: 0,
};

function Files() {
  const [picked, setPicked] = useState<string | null>(null);
  const filter = useFileListFilter({
    ...FILE_FILTER_SURFACES["pr-files"],
    files: [{ path: "a.ts", additions: 1, deletions: 1 }],
    settled: true,
    picked,
    onPick: setPicked,
    defaultHidden: useFoldHidden(
      "pr-files",
      FILE_FILTER_SURFACES["pr-files"].scope,
      prFilesEntity("origin", 7),
    ),
  });
  return (
    <PrFilesPane
      filter={filter}
      onSelectPath={() => undefined}
      fileDiff={undefined}
      isPending={false}
      isError={false}
      isFetching={false}
      repoPath={REPO}
      lens="origin"
      number={7}
      blameRev={A}
      contentRevs={{ oldSha: B, newSha: A }}
    />
  );
}

const commitView = (hash = A) => (
  <CommitDetailView repoPath={REPO} hash={hash} />
);
const VIEWS: [string, ReactNode][] = [
  ["a commit", commitView()],
  [
    "several commits",
    <CommitRangeView
      key="range"
      repoPath={REPO}
      range={RANGE}
      filterSurface="history"
      interactive
    />,
  ],
  [
    "a comparison",
    <BranchDiffView
      key="compare"
      repoPath={REPO}
      base="main"
      compare="feature"
      filterSurface="compare"
    />,
  ],
  [
    "a pull request's commit",
    <PrCommitDetail
      key="pr-commit"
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
    />,
  ],
  ["a pull request's Files", <Files key="pr-files" />],
];

let stored: AppSettings;
beforeEach(() => {
  vi.clearAllMocks();
  unmockedCommands.length = 0;
  pane.width = 900;
  stored = DEFAULT_SETTINGS;
  useFileFilterStore.setState({ texts: {} });
  vi.mocked(loadSettings).mockImplementation(async () => stored);
  vi.mocked(saveSettingsPatch).mockImplementation(async (patch) => {
    stored = { ...stored, ...patch };
    return stored;
  });
  vi.mocked(gitBlame).mockResolvedValue([]);
  vi.mocked(gitCommitFiles).mockResolvedValue([ROW]);
  useUiStore.setState({ repoPath: REPO });
});
afterEach(() => expect(unmockedCommands).toEqual([]));

const setWidth = (width: number) =>
  act(() => {
    pane.width = width;
    for (const cb of pane.listeners) cb();
  });
const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

function mount(view: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(settingsKeys.settings, stored);
  const ui = (node: ReactNode) => (
    <QueryClientProvider client={client}>
      <button type="button">elsewhere</button>
      <section data-testid="view">{node}</section>
    </QueryClientProvider>
  );
  const { rerender } = render(ui(view));
  return { show: (node: ReactNode) => rerender(ui(node)) };
}

const row = () =>
  waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-path="a.ts"]');
    if (!el) throw new Error("no row a.ts");
    return el;
  });
/** Opens the menu on the focused row, as a user does, and picks `name`. The
 *  button outside the view had focus first: an older opener to fall back on. */
async function openDialog(name: string) {
  const user = userEvent.setup();
  const target = await row();
  await settle();
  act(() => screen.getByRole("button", { name: "elsewhere" }).focus());
  act(() => target.focus());
  await user.pointer({ keys: "[MouseRight]", target });
  await user.click(await screen.findByRole("menuitem", { name }));
  const dialog = await screen.findByRole("dialog");
  await waitFor(() =>
    expect(dialog.contains(document.activeElement)).toBe(true),
  );
  return user;
}
const dialogTitle = () =>
  screen.getByRole("dialog").querySelector("h2")?.textContent;
const closed = async () => {
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await settle();
};
const view = () => screen.getByTestId("view");
const expandButton = () =>
  screen.getByRole("button", { name: "Expand file list" });

describe.each(VIEWS)("in %s", (_name, node) => {
  it("View file stays open in a narrow row, and closing it lands on the button that brings the list back", async () => {
    mount(node);
    const user = await openDialog("View file");
    const before = dialogTitle();
    expect(before).toMatch(/^a\.ts @ /);
    setWidth(300);
    expect(document.querySelector("[data-path]")).toBeNull();
    await settle();
    expect(dialogTitle()).toBe(before);
    await user.keyboard("{Escape}");
    await closed();
    expect(view()).toContainElement(document.activeElement as HTMLElement);
    expect(document.activeElement).toBe(expandButton());
  });

  it("the open menu closes when another repository is visited", async () => {
    mount(node);
    const target = await row();
    await settle();
    fireEvent.contextMenu(target);
    await screen.findByRole("menuitem", { name: "View file" });
    act(() => useUiStore.setState((s) => ({ repoVisit: s.repoVisit + 2 })));
    expect(screen.queryByRole("menu")).toBeNull();
    await settle();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("focus goes back to the row while that is there", async () => {
    mount(node);
    const user = await openDialog("View file");
    await user.keyboard("{Escape}");
    await closed();
    expect(document.activeElement).toBe(await row());
  });
});

describe("in a commit", () => {
  it.each([
    ["Blame…", "Blame: a.ts @ abcdef0"],
    ["View file history…", "a.ts"],
  ])("%s stays open in a narrow row", async (name, words) => {
    mount(commitView());
    const user = await openDialog(name);
    expect(dialogTitle()).toContain(words);
    setWidth(300);
    await settle();
    expect(dialogTitle()).toContain(words);
    await user.keyboard("{Escape}");
    await closed();
    expect(document.activeElement).toBe(expandButton());
  });

  it("stays open when the list is collapsed by its button", async () => {
    mount(commitView());
    const user = await openDialog("View file");
    fireEvent.click(
      screen.getByRole("button", { name: "Collapse file list", hidden: true }),
    );
    await waitFor(() =>
      expect(document.querySelector("[data-path]")).toBeNull(),
    );
    expect(dialogTitle()).toBe("a.ts @ abcdef0");
    await user.keyboard("{Escape}");
    await closed();
    expect(document.activeElement).toBe(expandButton());
  });

  it("goes back to the file's new row once the window is wide again", async () => {
    mount(commitView());
    const user = await openDialog("View file");
    setWidth(300);
    setWidth(900);
    await user.keyboard("{Escape}");
    await closed();
    expect(document.activeElement).toBe(await row());
  });

  it("lands on the view when neither the row nor the button is there", async () => {
    const { show } = mount(commitView());
    const user = await openDialog("View file");
    vi.mocked(gitCommitFiles).mockRejectedValue(new Error("gone"));
    show(commitView(B));
    await waitFor(() => expect(document.querySelector("aside")).toBeNull());
    expect(dialogTitle()).toBe("a.ts @ abcdef0");
    await user.keyboard("{Escape}");
    await closed();
    expect(document.activeElement).toHaveAttribute(
      "data-commit-detail-focus-host",
    );
  });

  it("keeps the version it was opened at while the list moves to another commit", async () => {
    const { show } = mount(commitView());
    await openDialog("View file");
    show(commitView(B));
    await settle();
    await settle();
    expect(dialogTitle()).toBe("a.ts @ abcdef0");
  });

  it("closes for good when another repository is visited", async () => {
    mount(commitView());
    await openDialog("View file");
    act(() => useUiStore.setState((s) => ({ repoVisit: s.repoVisit + 2 })));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("is each view's own, and hidden with its tab", async () => {
    const tabs = (first: boolean) => (
      <>
        <TabPanel active={first}>{commitView()}</TabPanel>
        <TabPanel active={!first}>{commitView(B)}</TabPanel>
      </>
    );
    const { show } = mount(tabs(true));
    await openDialog("View file");
    expect(dialogTitle()).toBe("a.ts @ abcdef0");
    show(tabs(false));
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    show(tabs(true));
    await settle();
    expect(dialogTitle()).toBe("a.ts @ abcdef0");
  });
});
