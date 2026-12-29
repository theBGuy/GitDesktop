import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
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
import {
  openCommitPage,
  openWebLink,
  useViewOnHost,
} from "@/features/repository/view-on-host";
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
  webRemotesOptions,
} from "@/lib/git/queries";
import type { Branch, CommitSummary, ForgeStatus } from "@/lib/git/types";
import { dispatchAction, useAvailableActions } from "@/lib/hotkeys/hotkeys";
import { type AppSettings, loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { toastError } from "@/lib/toast";
import { unmockedCommands } from "./setup";

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => undefined),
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
  gitMergeBase: vi.fn(async () => ({ mergeBase: "", compareRev: "" })),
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
/** GitHub Enterprise or an SSH alias: only `gh` can name the address. */
const ORIGIN_GH = { name: "origin", provider: null, lookup: true } as const;
const UPSTREAM_GH = { name: "upstream", provider: null, lookup: true } as const;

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
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(PAGE));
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

  const saveProvider = (provider: string) =>
    vi.mocked(loadSettings).mockResolvedValue({
      ...structuredClone(DEFAULT_SETTINGS),
      recentRepos: [{ path: REPO, name: "repo", lastOpenedAt: "", provider }],
    } as AppSettings);
  const failForge = () =>
    client
      .fetchQuery({
        queryKey: forgeStatusOptions(REPO).queryKey,
        queryFn: () => Promise.reject(new Error("no probe")),
      })
      .catch(() => undefined);
  const NO_GATE = { ...GITHUB, authenticated: false } as ForgeStatus;

  // The saved provider makes the item present before the forge answers.
  it.each([
    ["is pending", ORIGIN_GH, null, "View on GitHub (checking…)"],
    [
      "failed",
      ORIGIN_GH,
      "failed",
      "View on GitHub (couldn't check the remotes)",
    ],
    ["answered GitHub", ORIGIN_GH, GITHUB, "View on GitHub"],
    ["answered GitHub", UPSTREAM_GH, GITHUB, "View on GitHub"],
    [
      "leaves the lens gate off",
      UPSTREAM_GH,
      NO_GATE,
      "View on GitHub (no web page for upstream)",
    ],
  ] as const)(
    "a remote only gh can address, while the forge status %s: %o",
    async (_name, holder, forge, label) => {
      saveProvider("github");
      vi.mocked(commitRemotes).mockResolvedValue([holder.name]);
      vi.mocked(forgeWebRemotes).mockResolvedValue([ORIGIN_GH, UPSTREAM_GH]);
      if (forge === "failed") await failForge();
      mount(typeof forge === "string" ? null : forge);
      await settle();
      open();
      await waitFor(async () =>
        expect((await viewItem()).textContent).toBe(label),
      );
      await settle();
      const item = await viewItem();
      expect(item.textContent).toBe(label);
      expect(item.getAttribute("aria-disabled") === "true").toBe(
        label !== "View on GitHub",
      );
      expect(forgeStatus).not.toHaveBeenCalled();
    },
  );

  it("claims no page for a remote gh was asked about only from a settled forge status", async () => {
    vi.mocked(commitRemotes).mockResolvedValue(["upstream"]);
    vi.mocked(forgeWebRemotes).mockResolvedValue([ORIGIN_GH, UPSTREAM_GH]);
    mount(NO_GATE);
    open();
    await labelled("View on GitHub (no web page for upstream)");
    const again = deferred<ForgeStatus>();
    const run = client
      .fetchQuery({
        queryKey: forgeStatusOptions(REPO).queryKey,
        queryFn: () => again.promise,
      })
      .catch(() => undefined);
    await labelled("View on GitHub (checking…)");
    await act(async () => {
      again.reject(new Error("no probe"));
      await run;
    });
    await labelled("View on GitHub (couldn't check the remotes)");
    expect(forgeStatus).not.toHaveBeenCalled();
  });

  it("an item absent as the menu opens waits for the next opening", async () => {
    mount(null);
    open();
    await screen.findByRole("menuitem", { name: "Copy SHA" });
    act(() => {
      client.setQueryData(forgeStatusOptions(REPO).queryKey, GITHUB);
    });
    await settle();
    expect(screen.queryByRole("menuitem", { name: /^View on/ })).toBeNull();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    open();
    await labelled("View on GitHub");
  });

  it("carries the class that lets a long remote name break", async () => {
    vi.mocked(commitRemotes).mockResolvedValue(["backup"]);
    mount();
    open();
    await labelled("no web page for backup");
    expect(await viewItem()).toHaveClass("wrap-anywhere");
  });

  it("a row clicked while the menu is open decides afresh whether the item shows", async () => {
    function Rows() {
      const viewOnHost = useViewOnHost(REPO);
      const [hash, setHash] = useState(FIRST);
      return (
        <ContextMenu>
          <ContextMenuTrigger>
            {[FIRST, SECOND].map((h) => (
              <span key={h} onContextMenu={() => setHash(h)}>
                {h}
              </span>
            ))}
          </ContextMenuTrigger>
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
    render(wrap(<Rows />));
    fireEvent.contextMenu(screen.getByText(FIRST));
    const menu = await screen.findByRole("menu");
    act(() => {
      client.setQueryData(forgeStatusOptions(REPO).queryKey, GITHUB);
    });
    await settle();
    expect(screen.queryByRole("menuitem", { name: /^View on/ })).toBeNull();
    fireEvent.contextMenu(screen.getByText(SECOND));
    await labelled("View on GitHub");
    // The same popup throughout, so nothing but the item's key made it decide.
    expect(menu).toBeInTheDocument();
  });

  it("with two holders, waits for the status that ranks them", async () => {
    vi.mocked(commitRemotes).mockResolvedValue(["mirror", "origin"]);
    client.setQueryData(forgeStatusOptions(REPO).queryKey, GITHUB);
    render(wrap(<Host hash={FIRST} />));
    open();
    await settle();
    expect((await viewItem()).textContent).toBe("View on GitHub (checking…)");
    act(() => {
      client.setQueryData(repoStatusOptions(REPO).queryKey, statusOn("mirror"));
    });
    await labelled("View on GitLab");
  });

  it("re-reads a cached remotes list as it opens, live meanwhile", async () => {
    client.setQueryData(webRemotesOptions(REPO).queryKey, [ORIGIN]);
    vi.mocked(forgeWebRemotes).mockReturnValue(new Promise(() => undefined));
    mount();
    open();
    await waitFor(() => expect(forgeWebRemotes).toHaveBeenCalledTimes(1));
    await settle();
    expect((await viewItem()).textContent).toBe("View on GitHub");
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
    expect(openUrl).not.toHaveBeenCalled();
    await openWebLink(REPO, "origin", target);
    expect(openUrl).toHaveBeenCalledWith(PAGE);
  });
});

describe("the commit view", () => {
  function Palette() {
    const live = useAvailableActions().has("view-commit-on-forge");
    return <output data-testid="palette">{String(live)}</output>;
  }
  const view = (hash: string, interactive?: boolean) =>
    wrap(
      <>
        <CommitDetailView
          repoPath={REPO}
          hash={hash}
          interactive={interactive}
        />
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

  it("asks no remote about the commits it shows, and once per opened menu", async () => {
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

  // Control: keying the read on the painted commit leaves the item live.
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
    // Another commit closes the menu, so it is opened again on this one.
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await openActions();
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
    await waitFor(() => expect(openUrl).toHaveBeenCalledTimes(1));
    expect(vi.mocked(forgeWebLink).mock.calls).toEqual([
      [REPO, "origin", { kind: "commit", sha: FIRST }],
    ]);
    expect(commitRemotes).toHaveBeenCalledTimes(1);
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("a view its host holds withdraws the palette entry until it is shown again", async () => {
    const { rerender } = render(view(FIRST));
    await listed();
    rerender(view(FIRST, false));
    await waitFor(() =>
      expect(screen.getByTestId("palette")).toHaveTextContent("false"),
    );
    rerender(view(FIRST));
    await listed();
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

  it("the palette entry prefers the remote the current branch tracks", async () => {
    vi.mocked(gitStatus).mockResolvedValue(statusOn("mirror"));
    vi.mocked(commitRemotes).mockResolvedValue(["mirror", "origin"]);
    render(view(FIRST));
    await listed();
    act(() => void dispatchAction("view-commit-on-forge"));
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(PAGE));
    expect(vi.mocked(forgeWebLink).mock.calls).toEqual([
      [REPO, "mirror", { kind: "commit", sha: FIRST }],
    ]);
  });

  it("the palette entry reads the remotes list again though one is cached", async () => {
    client.setQueryData(webRemotesOptions(REPO).queryKey, [BACKUP]);
    render(view(FIRST));
    await listed();
    expect(forgeWebRemotes).not.toHaveBeenCalled();
    act(() => void dispatchAction("view-commit-on-forge"));
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(PAGE));
    expect(forgeWebRemotes).toHaveBeenCalledTimes(1);
  });

  it.each([
    [FIRST, "history", "compare"],
    [SECOND, "compare", "history"],
  ] as const)(
    "the palette entry opens %s of the %s tab once on screen",
    async (sha, shown, before) => {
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
      const { rerender } = render(tabs(before));
      await listed();
      rerender(tabs(shown));
      await listed();
      act(() => void dispatchAction("view-commit-on-forge"));
      await waitFor(() => expect(forgeWebLink).toHaveBeenCalledTimes(1));
      expect(forgeWebLink).toHaveBeenCalledWith(REPO, "origin", {
        kind: "commit",
        sha,
      });
    },
  );
});

describe("openCommitPage", () => {
  const PRESSED = {
    present: true,
    provider: "github",
    label: "GitHub",
    forge: "pending",
  } as const;
  const press = () => openCommitPage(client, REPO, FIRST, PRESSED);
  const forgeKey = forgeStatusOptions(REPO).queryKey;
  const STILL_CHECKING = "Still checking the remotes. Try again in a moment.";

  it("uses a forge status that lands while its reads run", async () => {
    vi.mocked(forgeWebRemotes).mockResolvedValue([ORIGIN_GH]);
    const holders = deferred<string[]>();
    vi.mocked(commitRemotes).mockReturnValueOnce(holders.promise);
    const pressed = press();
    client.setQueryData(forgeKey, GITHUB);
    holders.resolve(["origin"]);
    await pressed;
    expect(openUrl).toHaveBeenCalledWith(PAGE);
    expect(toast.info).not.toHaveBeenCalled();
    expect(forgeStatus).not.toHaveBeenCalled();
  });

  it("starts no probe for a status still on its way, and says it is still checking", async () => {
    vi.mocked(forgeWebRemotes).mockResolvedValue([ORIGIN_GH]);
    await press();
    void client.fetchQuery({
      queryKey: forgeKey,
      queryFn: () => new Promise<ForgeStatus>(() => undefined),
    });
    await press();
    expect(vi.mocked(toast.info).mock.calls).toEqual([
      [STILL_CHECKING],
      [STILL_CHECKING],
    ]);
    expect(forgeStatus).not.toHaveBeenCalled();
  });

  it("says it couldn't check once the status read failed", async () => {
    vi.mocked(forgeWebRemotes).mockResolvedValue([ORIGIN_GH]);
    await client
      .fetchQuery({
        queryKey: forgeKey,
        queryFn: () => Promise.reject(new Error("no gh")),
        retry: false,
      })
      .catch(() => undefined);
    await press();
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(
      "Couldn't check the remotes.",
    );
  });

  it("claims no page for a remote gh was asked about only from a settled status", async () => {
    vi.mocked(commitRemotes).mockResolvedValue(["upstream"]);
    vi.mocked(forgeWebRemotes).mockResolvedValue([ORIGIN_GH, UPSTREAM_GH]);
    client.setQueryData(forgeKey, {
      ...GITHUB,
      authenticated: false,
    } as ForgeStatus);
    await press();
    expect(toast.info).toHaveBeenLastCalledWith(
      "upstream has no web page GitDesktop can open.",
    );
    void client.fetchQuery({
      queryKey: forgeKey,
      queryFn: () => new Promise<ForgeStatus>(() => undefined),
    });
    await press();
    expect(toast.info).toHaveBeenLastCalledWith(STILL_CHECKING);
    expect(forgeStatus).not.toHaveBeenCalled();
  });

  it("takes the status of the press, and reads one only when none is cached", async () => {
    vi.mocked(commitRemotes).mockResolvedValue(["mirror", "origin"]);
    vi.mocked(gitStatus).mockResolvedValue(statusOn("mirror"));
    await press();
    expect(gitStatus).toHaveBeenCalledTimes(1);
    expect(forgeWebLink).toHaveBeenLastCalledWith(
      REPO,
      "mirror",
      expect.anything(),
    );

    const holders = deferred<string[]>();
    vi.mocked(commitRemotes).mockReturnValueOnce(holders.promise);
    const second = press();
    client.setQueryData(repoStatusOptions(REPO).queryKey, statusOn("origin"));
    holders.resolve(["mirror", "origin"]);
    await second;
    expect(gitStatus).toHaveBeenCalledTimes(1);
    expect(forgeWebLink).toHaveBeenLastCalledWith(
      REPO,
      "mirror",
      expect.anything(),
    );
  });

  it("one holder never waits for the status", async () => {
    vi.mocked(gitStatus).mockReturnValue(new Promise(() => undefined));
    await press();
    expect(openUrl).toHaveBeenCalledWith(PAGE);
  });

  it("a failed status leaves the choice to origin", async () => {
    vi.mocked(commitRemotes).mockResolvedValue(["mirror", "origin"]);
    vi.mocked(gitStatus).mockRejectedValue(new Error("no git"));
    await press();
    expect(forgeWebLink).toHaveBeenCalledExactlyOnceWith(
      REPO,
      "origin",
      expect.anything(),
    );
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

  it("History's row menu decides afresh for a row clicked while it is open, capped to the window", async () => {
    const forge = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(forge.promise);
    const { container } = render(wrap(<HistoryPanel repoPath={REPO} />));
    fireEvent.contextMenu(await historyRow(container, FIRST));
    const menu = await screen.findByRole("menu");
    // A held item's long remote name can't push the menu past the window.
    expect(menu).toHaveClass("max-w-(--available-width)");
    await act(async () => forge.resolve(GITHUB));
    await settle();
    expect(screen.queryByRole("menuitem", { name: /^View on/ })).toBeNull();
    fireEvent.contextMenu(await historyRow(container, SECOND));
    await labelled("View on GitHub");
    expect(menu).toBeInTheDocument();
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
