import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { ComparePanel } from "@/features/compare/ComparePanel";
import { CommitContextMenuItems } from "@/features/history/CommitContextMenu";
import { CommitDetailView } from "@/features/history/CommitDetailView";
import { HistoryPanel } from "@/features/history/HistoryPanel";
import { TabPanel } from "@/features/repository/TabPanel";
import { openWebLink, useViewOnHost } from "@/features/repository/view-on-host";
import {
  commitOnRemote,
  commitRemotes,
  forgeCommitComments,
  forgeCommitDiff,
  forgeStatus,
  forgeWebLink,
  forgeWebRemotes,
  ghCommitAuthorAvatars,
  gitBranches,
  gitCommitDetails,
  gitCommitFiles,
  gitCompareBranches,
  gitLog,
  gitStatus,
} from "@/lib/git/api";
import {
  commitRemotesOptions,
  forgeStatusOptions,
  repoStatusOptions,
} from "@/lib/git/queries";
import type { Branch, CommitSummary, ForgeStatus } from "@/lib/git/types";
import { dispatchAction, useAvailableActions } from "@/lib/hotkeys/hotkeys";
import { openExternalUrl } from "@/lib/open-external-url";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/open-external-url", () => ({
  openExternalUrl: vi.fn(async () => true),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/repo-lens/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/store")>()),
  loadRepoLens: vi.fn(async () => "origin"),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  commitOnRemote: vi.fn(),
  commitRemotes: vi.fn(),
  forgeCommitComments: vi.fn(),
  forgeCommitDiff: vi.fn(),
  forgePrsForBranch: vi.fn(async () => []),
  forgeStatus: vi.fn(),
  forgeWebLink: vi.fn(),
  forgeWebRemotes: vi.fn(),
  ghCommitAuthorAvatars: vi.fn(),
  gitBranchDivergence: vi.fn(() => new Promise(() => undefined)),
  gitBranches: vi.fn(),
  gitCommitDetails: vi.fn(),
  gitCommitFiles: vi.fn(),
  gitCompareBranches: vi.fn(),
  gitDefaultBranch: vi.fn(async () => "main"),
  gitFindCommitsByPrefix: vi.fn(async () => []),
  gitLog: vi.fn(),
  gitOpState: vi.fn(async () => ({
    merging: false,
    rebasing: false,
    cherryPicking: false,
    reverting: false,
    editPaused: false,
    rebaseStop: null,
  })),
  gitRemoteBranches: vi.fn(async () => []),
  gitRemotes: vi.fn(async () => ["origin"]),
  gitStatus: vi.fn(),
  gitUnpushedCount: vi.fn(async () => ({
    count: 0,
    basis: "upstream",
    defaultBranch: null,
    headOid: null,
  })),
  gitUnpushedMessages: vi.fn(async () => []),
  readRepoBranchRules: vi.fn(async () => null),
}));
vi.mock("@/features/diff/DiffSurfaceLazy", () => ({
  DiffSurface: () => null,
  DiffContent: () => null,
}));

const REPO = "/repo";
/** Non-zero hex, so the oid-width guard never reads a zero run. */
const FIRST = "abcdef0123".repeat(4);
const SECOND = `b${FIRST.slice(1)}`;
const PAGE = "https://github.com/octo/repo/commit/x";

const ALL_ON = new Proxy({}, { get: () => true });
const GITHUB = {
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "octo/repo",
  host: "github.com",
  login: "octo",
  capabilities: ALL_ON,
  implemented: ALL_ON,
} as unknown as ForgeStatus;

const ORIGIN = { name: "origin", provider: "github", lookup: false } as const;
const MIRROR = { name: "mirror", provider: "gitlab", lookup: false } as const;
const BACKUP = { name: "backup", provider: null, lookup: false } as const;

const summary = (hash: string, subject: string): CommitSummary => ({
  hash,
  subject,
  author: "Ada",
  authorEmail: "",
  date: "2026-11-01T10:00:00Z",
  committerDate: "2026-11-01T10:00:00Z",
  tags: [],
  isMerge: false,
});

const statusOn = (upstreamRemote: string | null) => ({
  branch: {
    name: "main",
    detached: false,
    oid: FIRST,
    upstream: upstreamRemote && `${upstreamRemote}/main`,
    ahead: 0,
    behind: 0,
    upstreamGone: false,
    upstreamRemote,
    upstreamBranch: "main",
    pushNameMismatch: false,
    upstreamIsRemoteDefault: true,
    pushRemote: null,
    pushBranch: null,
  },
  entries: [],
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let client: QueryClient;
const wrap = (children: ReactNode) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

// jsdom lays nothing out, so the virtualized commit list would paint no rows.
const CLIENT_SIZE = { clientWidth: 800, clientHeight: 600 } as const;
beforeAll(() => {
  for (const [k, v] of Object.entries(CLIENT_SIZE))
    Object.defineProperty(HTMLElement.prototype, k, {
      configurable: true,
      get: () => v,
    });
});
afterAll(() => {
  for (const k of Object.keys(CLIENT_SIZE))
    Reflect.deleteProperty(HTMLElement.prototype, k);
});

beforeEach(() => {
  unmockedCommands.length = 0;
  vi.clearAllMocks();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.spyOn(toast, "info").mockReturnValue("");
  vi.mocked(loadSettings).mockResolvedValue(structuredClone(DEFAULT_SETTINGS));
  vi.mocked(forgeStatus).mockResolvedValue(GITHUB);
  vi.mocked(commitOnRemote).mockResolvedValue(true);
  vi.mocked(forgeCommitDiff).mockResolvedValue("");
  vi.mocked(forgeCommitComments).mockResolvedValue([]);
  vi.mocked(ghCommitAuthorAvatars).mockResolvedValue([]);
  vi.mocked(gitStatus).mockResolvedValue(statusOn("origin"));
  vi.mocked(gitCommitFiles).mockResolvedValue([]);
  vi.mocked(gitBranches).mockResolvedValue([]);
  vi.mocked(gitCommitDetails).mockImplementation(async (_repo, hash) => ({
    hash,
    subject: `subject ${hash.slice(0, 7)}`,
    body: "",
    author: "Ada",
    authorEmail: "",
    date: "2026-11-01T10:00:00Z",
    committerDate: "2026-11-01T10:00:00Z",
  }));
  vi.mocked(gitLog).mockResolvedValue([
    summary(FIRST, "Add the parser"),
    summary(SECOND, "Start the project"),
  ]);
  vi.mocked(commitRemotes).mockResolvedValue(["origin"]);
  vi.mocked(forgeWebRemotes).mockResolvedValue([ORIGIN, MIRROR, BACKUP]);
  vi.mocked(forgeWebLink).mockResolvedValue(PAGE);
  useUiStore.setState({
    repoPath: REPO,
    repoTab: "history",
    selectedCommitHash: null,
    compareBranch: null,
    listFilters: useUiStore.getInitialState().listFilters,
  });
});

afterEach(() => {
  cleanup();
  expect(unmockedCommands).toEqual([]);
});

const viewItem = () => screen.findByRole("menuitem", { name: /^View on / });
const labelled = (text: string) =>
  waitFor(async () => expect(await viewItem()).toHaveTextContent(text));

describe("the shared commit menu", () => {
  const actions = {
    checkout: vi.fn(),
    cherryPick: vi.fn(),
    createBranch: vi.fn(),
    createTag: vi.fn(),
  };
  function Host({ hash }: { hash: string }) {
    const viewOnHost = useViewOnHost(REPO);
    return (
      <ContextMenu>
        <ContextMenuTrigger>row</ContextMenuTrigger>
        <ContextMenuContent>
          <CommitContextMenuItems
            repoPath={REPO}
            viewOnHost={viewOnHost}
            hash={hash}
            actions={actions}
          />
        </ContextMenuContent>
      </ContextMenu>
    );
  }
  function mount(forge: ForgeStatus | null = GITHUB, upstream = "origin") {
    if (forge) client.setQueryData(forgeStatusOptions(REPO).queryKey, forge);
    client.setQueryData(repoStatusOptions(REPO).queryKey, statusOn(upstream));
    return render(wrap(<Host hash={FIRST} />));
  }
  const open = () => fireEvent.contextMenu(screen.getByText("row"));

  it("follows Copy SHA and opens the commit on the remote that has it", async () => {
    mount();
    open();
    await labelled("View on GitHub");
    const items = screen.getAllByRole("menuitem").map((i) => i.textContent);
    expect(items.slice(-2)).toEqual(["Copy SHA", "View on GitHub"]);
    fireEvent.click(await viewItem());
    await waitFor(() => expect(openExternalUrl).toHaveBeenCalledWith(PAGE));
    expect(vi.mocked(forgeWebLink).mock.calls).toEqual([
      [REPO, "origin", { kind: "commit", sha: FIRST }],
    ]);
  });

  it("reads nothing until it opens, and then nothing past the two local reads", async () => {
    mount();
    await settle();
    expect(commitRemotes).not.toHaveBeenCalled();
    expect(forgeWebRemotes).not.toHaveBeenCalled();
    open();
    await labelled("View on GitHub");
    await settle();
    expect(vi.mocked(commitRemotes).mock.calls).toEqual([[REPO, FIRST]]);
    expect(forgeWebRemotes).toHaveBeenCalledTimes(1);
    expect(forgeStatus).not.toHaveBeenCalled();
    expect(forgeWebLink).not.toHaveBeenCalled();
  });

  it("asks again on every open, so a push from a terminal shows at once", async () => {
    const { queryKey } = commitRemotesOptions(REPO, FIRST);
    client.setQueryData(queryKey, []);
    const pushed = deferred<string[]>();
    vi.mocked(commitRemotes).mockReturnValueOnce(pushed.promise);
    const { unmount } = mount();
    open();
    await labelled("View on GitHub (checking…)");
    await act(async () => pushed.resolve(["origin"]));
    await waitFor(async () =>
      expect((await viewItem()).textContent).toBe("View on GitHub"),
    );
    unmount();

    // An answer that made the item live keeps it live while it is re-read.
    vi.mocked(commitRemotes).mockReturnValue(new Promise(() => undefined));
    mount();
    open();
    await waitFor(() => expect(commitRemotes).toHaveBeenCalledTimes(2));
    await settle();
    const item = await viewItem();
    expect(item.textContent).toBe("View on GitHub");
    expect(item).not.toHaveAttribute("aria-disabled", "true");
  });

  it("names the host of the current branch's own remote", async () => {
    vi.mocked(commitRemotes).mockResolvedValue(["mirror", "origin"]);
    mount(GITHUB, "mirror");
    open();
    await labelled("View on GitLab");
    fireEvent.click(await viewItem());
    await waitFor(() =>
      expect(forgeWebLink).toHaveBeenCalledWith(REPO, "mirror", {
        kind: "commit",
        sha: FIRST,
      }),
    );
  });

  it.each([
    [
      "no remote holds the commit",
      () => vi.mocked(commitRemotes).mockResolvedValue([]),
      "View on GitHub (not on your remotes)",
    ],
    [
      "the commit's read is pending",
      () =>
        vi.mocked(commitRemotes).mockReturnValue(new Promise(() => undefined)),
      "View on GitHub (checking…)",
    ],
    [
      "the commit's read failed",
      () => vi.mocked(commitRemotes).mockRejectedValue(new Error("broken ref")),
      "View on GitHub (couldn't check the remotes)",
    ],
    [
      "the remotes read failed",
      () => vi.mocked(forgeWebRemotes).mockRejectedValue(new Error("no git")),
      "View on GitHub (couldn't check the remotes)",
    ],
    [
      "its remote has no page",
      () => vi.mocked(commitRemotes).mockResolvedValue(["backup"]),
      "View on GitHub (no web page for backup)",
    ],
  ])("is held while %s", async (_name, arrange, label) => {
    arrange();
    mount();
    open();
    await waitFor(async () =>
      expect((await viewItem()).textContent).toBe(label),
    );
    const item = await viewItem();
    expect(item).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(item);
    await settle();
    expect(forgeWebLink).not.toHaveBeenCalled();
  });

  it("is absent, and reads nothing, without a hosted remote", async () => {
    mount({ ...GITHUB, provider: null } as ForgeStatus);
    open();
    await screen.findByRole("menuitem", { name: "Copy SHA" });
    await settle();
    expect(screen.queryByRole("menuitem", { name: /^View on/ })).toBeNull();
    expect(commitRemotes).not.toHaveBeenCalled();
    expect(forgeWebRemotes).not.toHaveBeenCalled();
  });

  it("takes the saved provider while the forge status is unread", async () => {
    vi.mocked(loadSettings).mockResolvedValue({
      ...structuredClone(DEFAULT_SETTINGS),
      recentRepos: [
        { path: REPO, name: "repo", lastOpenedAt: "", provider: "bitbucket" },
      ],
    } as AppSettings);
    vi.mocked(commitRemotes).mockResolvedValue([]);
    mount(null);
    await settle();
    open();
    await labelled("View on Bitbucket (not on your remotes)");
    expect(forgeStatus).not.toHaveBeenCalled();
  });
});

describe("openWebLink", () => {
  const target = { kind: "commit", sha: FIRST } as const;

  it("drops a repeat while the lookup runs, and only then", async () => {
    const lookup = deferred<string>();
    vi.mocked(forgeWebLink).mockReturnValueOnce(lookup.promise);
    const first = openWebLink(REPO, "origin", target);
    await openWebLink(REPO, "origin", target);
    void openWebLink(REPO, "mirror", target);
    expect(forgeWebLink).toHaveBeenCalledTimes(2);
    lookup.resolve(PAGE);
    await first;
    await openWebLink(REPO, "origin", target);
    expect(forgeWebLink).toHaveBeenCalledTimes(3);
  });

  it("toasts a failed lookup, opens nothing and can be pressed again", async () => {
    const failure = { kind: "gh", message: "no such repository" };
    vi.mocked(forgeWebLink).mockRejectedValueOnce(failure);
    await openWebLink(REPO, "origin", target);
    expect(toastError).toHaveBeenCalledWith(failure);
    expect(openExternalUrl).not.toHaveBeenCalled();
    await openWebLink(REPO, "origin", target);
    expect(openExternalUrl).toHaveBeenCalledWith(PAGE);
  });
});

describe("the commit view", () => {
  function Palette() {
    const live = useAvailableActions().has("view-commit-on-forge");
    return <output data-testid="palette">{String(live)}</output>;
  }
  const view = (hash: string) =>
    wrap(
      <>
        <CommitDetailView repoPath={REPO} hash={hash} />
        <Palette />
      </>,
    );
  const openActions = async () =>
    userEvent.click(
      await screen.findByRole("button", { name: "Commit actions" }),
    );
  const listed = () =>
    waitFor(() =>
      expect(screen.getByTestId("palette")).toHaveTextContent("true"),
    );

  it("costs no read by showing commits, and one per opened menu", async () => {
    const { rerender } = render(view(FIRST));
    await listed();
    rerender(view(SECOND));
    await screen.findByText(`subject ${SECOND.slice(0, 7)}`);
    await settle();
    expect(commitRemotes).not.toHaveBeenCalled();
    expect(forgeWebRemotes).not.toHaveBeenCalled();
    const probes = vi.mocked(forgeStatus).mock.calls.length;
    await openActions();
    await labelled("View on GitHub");
    await settle();
    expect(vi.mocked(commitRemotes).mock.calls).toEqual([[REPO, SECOND]]);
    expect(forgeStatus).toHaveBeenCalledTimes(probes);
    expect(forgeWebLink).not.toHaveBeenCalled();
  });

  // Controls: keying the read on the painted commit, or keeping the previous
  // answer as placeholder data, leaves the item live.
  it("waits for the commit it names while the header still shows the last one", async () => {
    const second = deferred<string[]>();
    vi.mocked(commitRemotes).mockImplementation(async (_repo, sha) =>
      sha === FIRST ? ["origin"] : second.promise,
    );
    const { rerender } = render(view(FIRST));
    await openActions();
    await waitFor(async () =>
      expect((await viewItem()).textContent).toBe("View on GitHub"),
    );
    const details = deferred<never>();
    vi.mocked(gitCommitDetails).mockReturnValue(details.promise);
    rerender(view(SECOND));
    await labelled("View on GitHub (checking…)");
    expect(
      screen.getByText(`subject ${FIRST.slice(0, 7)}`),
    ).toBeInTheDocument();
    fireEvent.click(await viewItem());
    expect(forgeWebLink).not.toHaveBeenCalled();
    await act(async () => second.resolve([]));
    await labelled("View on GitHub (not on your remotes)");
  });

  it("the palette entry opens the shown commit's page once per press", async () => {
    const holders = deferred<string[]>();
    vi.mocked(commitRemotes).mockReturnValue(holders.promise);
    render(view(FIRST));
    await listed();
    act(() => {
      dispatchAction("view-commit-on-forge");
      dispatchAction("view-commit-on-forge");
    });
    await act(async () => holders.resolve(["origin"]));
    await waitFor(() => expect(openExternalUrl).toHaveBeenCalledTimes(1));
    expect(vi.mocked(forgeWebLink).mock.calls).toEqual([
      [REPO, "origin", { kind: "commit", sha: FIRST }],
    ]);
    expect(commitRemotes).toHaveBeenCalledTimes(1);
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("the palette entry stays on the pressed commit through a switch", async () => {
    const holders = deferred<string[]>();
    vi.mocked(commitRemotes).mockReturnValueOnce(holders.promise);
    const { rerender } = render(view(FIRST));
    await listed();
    act(() => void dispatchAction("view-commit-on-forge"));
    rerender(view(SECOND));
    await act(async () => holders.resolve(["origin"]));
    await waitFor(() => expect(forgeWebLink).toHaveBeenCalledTimes(1));
    expect(forgeWebLink).toHaveBeenCalledWith(REPO, "origin", {
      kind: "commit",
      sha: FIRST,
    });
  });

  it.each([
    [
      "on none of the remotes",
      () => vi.mocked(commitRemotes).mockResolvedValue([]),
      `Commit ${FIRST.slice(0, 7)} isn't on your remotes.`,
    ],
    [
      "unread",
      () => vi.mocked(commitRemotes).mockRejectedValue(new Error("broken ref")),
      "Couldn't check the remotes.",
    ],
    [
      "on a remote with no page",
      () => vi.mocked(commitRemotes).mockResolvedValue(["backup"]),
      "backup has no web page GitDesktop can open.",
    ],
  ])(
    "the palette entry says why for a commit %s",
    async (_name, arrange, line) => {
      arrange();
      render(view(FIRST));
      await listed();
      act(() => void dispatchAction("view-commit-on-forge"));
      await waitFor(() => expect(toast.info).toHaveBeenCalledWith(line));
      expect(toast.info).toHaveBeenCalledTimes(1);
      expect(forgeWebLink).not.toHaveBeenCalled();
    },
  );

  it("the palette entry opens the commit of the tab on screen", async () => {
    const tabs = (tab: "history" | "compare") =>
      wrap(
        <>
          <TabPanel active={tab === "history"}>
            <CommitDetailView repoPath={REPO} hash={FIRST} />
          </TabPanel>
          <TabPanel active={tab === "compare"}>
            <CommitDetailView repoPath={REPO} hash={SECOND} />
          </TabPanel>
          <Palette />
        </>,
      );
    const { rerender } = render(tabs("compare"));
    await listed();
    rerender(tabs("history"));
    await listed();
    act(() => void dispatchAction("view-commit-on-forge"));
    await waitFor(() => expect(forgeWebLink).toHaveBeenCalledTimes(1));
    expect(forgeWebLink).toHaveBeenCalledWith(REPO, "origin", {
      kind: "commit",
      sha: FIRST,
    });
  });
});

describe("the lists", () => {
  const historyRow = (container: HTMLElement, hash: string) =>
    waitFor(() => {
      const row = container.querySelector<HTMLElement>(`[data-hash="${hash}"]`);
      if (!row) throw new Error("no row");
      return row;
    });

  it("History's row menu has it after Copy SHA, for the row's own commit", async () => {
    vi.mocked(commitRemotes).mockImplementation(async (_repo, sha) =>
      sha === SECOND ? ["origin"] : [],
    );
    const { container } = render(wrap(<HistoryPanel repoPath={REPO} />));
    const first = await historyRow(container, FIRST);
    await settle();
    expect(commitRemotes).not.toHaveBeenCalled();
    fireEvent.contextMenu(await historyRow(container, SECOND));
    await waitFor(async () =>
      expect((await viewItem()).textContent).toBe("View on GitHub"),
    );
    expect(
      screen
        .getAllByRole("menuitem")
        .slice(-2)
        .map((i) => i.textContent),
    ).toEqual(["Copy SHA", "View on GitHub"]);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.contextMenu(first);
    await labelled("View on GitHub (not on your remotes)");
  });

  it("a multi-selection has none", async () => {
    const { container } = render(wrap(<HistoryPanel repoPath={REPO} />));
    fireEvent.click(await historyRow(container, FIRST));
    fireEvent.click(await historyRow(container, SECOND), { shiftKey: true });
    fireEvent.contextMenu(await historyRow(container, SECOND));
    await screen.findByRole("menuitem", { name: "Copy 2 SHAs" });
    expect(screen.queryByRole("menuitem", { name: /^View on/ })).toBeNull();
    expect(commitRemotes).not.toHaveBeenCalled();
  });

  it("Compare's commit menu has it", async () => {
    vi.mocked(gitBranches).mockResolvedValue([
      { name: "main", isCurrent: true, archived: false, lastCommitDate: "" },
      { name: "dev", isCurrent: false, archived: false, lastCommitDate: "" },
    ] as Branch[]);
    vi.mocked(gitCompareBranches).mockResolvedValue({
      ahead: [summary(SECOND, "ahead work")],
      behind: [],
    });
    useUiStore.setState({ repoTab: "compare", compareBranch: "dev" });
    render(wrap(<ComparePanel repoPath={REPO} />));
    fireEvent.contextMenu(await screen.findByText("ahead work"));
    await waitFor(async () =>
      expect((await viewItem()).textContent).toBe("View on GitHub"),
    );
    expect(vi.mocked(commitRemotes).mock.calls).toEqual([[REPO, SECOND]]);
  });
});
