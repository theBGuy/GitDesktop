import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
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
import { BranchSwitcher } from "@/features/repository/BranchSwitcher";
import { openPrsOfHead } from "@/features/repository/branch-open-prs";
import { usePrNotifications } from "@/features/repository/usePrNotifications";
import {
  type AutomationsConfigV2,
  EMPTY_AUTOMATIONS_V2,
} from "@/lib/automations/types";
import {
  forgePrList,
  forgePrPoll,
  forgePrsForBranch,
  forgeStatus,
  getSecret,
  gitBranchDivergence,
  gitBranches,
  gitBranchRewriteStatus,
  gitDefaultBranch,
  gitRemoteBranches,
  gitRemotes,
  gitStashCount,
  gitStatus,
  readRepoBranchRules,
} from "@/lib/git/api";
import { repoKeys } from "@/lib/git/queries";
import type {
  BranchHead,
  ForgeStatus,
  PrInfo,
  PrPollInfo,
} from "@/lib/git/types";
import { listUserWorktrees, type UserWorktree } from "@/lib/git/worktree";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { emitNotification } from "@/lib/notifications/emit";
import { listLocalPrs } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

const setLens = vi.hoisted(() => vi.fn());
const automations = vi.hoisted(() => ({
  data: undefined as AutomationsConfigV2 | undefined,
}));
vi.mock("@/lib/automations/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automations/queries")>()),
  useAutomations: () => automations,
}));
vi.mock("@/lib/automations/sync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/automations/sync")>()),
  maybeFireSync: vi.fn(),
  maybeCatchUpMissedOpen: vi.fn(),
}));
vi.mock("@/lib/notifications/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/notifications/queries")>()),
  useRepoNotificationOverride: () => undefined,
}));
vi.mock("@/lib/notifications/emit", () => ({ emitNotification: vi.fn() }));
vi.mock("@/lib/repo-lens/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/queries")>()),
  useSetRepoLens: () => setLens,
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStatus: vi.fn(),
  gitBranches: vi.fn(),
  gitBranchDivergence: vi.fn(),
  gitBranchRewriteStatus: vi.fn(),
  gitRemotes: vi.fn(),
  gitRemoteBranches: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitStashCount: vi.fn(),
  readRepoBranchRules: vi.fn(),
  forgeStatus: vi.fn(),
  forgePrList: vi.fn(),
  forgePrPoll: vi.fn(),
  forgePrsForBranch: vi.fn(),
  getSecret: vi.fn(),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listLocalPrs: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  peekRepoIdentity: (path: string) => `${path}/.git`,
  repoIdentityStrict: (path: string) => Promise.resolve(`${path}/.git`),
}));

const REPO = "C:/repos/number";
const ACTION = "open-current-branch-pr";

// An accessible name puts a space between boxes that aren't inline, and jsdom
// has none of the app's CSS to say which are.
const DISPLAYS = document.createElement("style");
DISPLAYS.textContent =
  ".flex{display:flex}.inline-flex{display:inline-flex}.grid{display:grid}";
beforeAll(() => {
  document.head.append(DISPLAYS);
});
afterAll(() => {
  DISPLAYS.remove();
  expect(unmockedCommands).toEqual([]);
});

function pr(number: number, over: Partial<PrInfo> = {}): PrInfo {
  return {
    number,
    url: `https://example.test/pr/${number}`,
    title: `Title ${number}`,
    baseRefName: "main",
    headRefName: "feat",
    isDraft: false,
    state: "OPEN",
    author: { login: "me" },
    labels: [],
    createdAt: "2026-11-01T10:00:00Z",
    headSha: "",
    ...over,
  };
}

const headOn = (
  name: string | null,
  over: Partial<BranchHead> = {},
): BranchHead => ({
  name,
  detached: name === null,
  oid: "abcdef0123456789abcdef0123456789abcdef01",
  upstream: name && `origin/${name}`,
  ahead: 0,
  behind: 0,
  upstreamGone: false,
  upstreamRemote: name && "origin",
  upstreamBranch: name,
  pushNameMismatch: false,
  upstreamIsRemoteDefault: null,
  pushRemote: "origin",
  pushBranch: name,
  ...over,
});

/** What the app's status reads for an unpublished branch, and alike for one
 *  whose `branch.<n>.remote` is a bare URL (a checked-out fork request). */
const UNTRACKED: Partial<BranchHead> = {
  upstream: null,
  upstreamRemote: null,
  upstreamBranch: null,
  pushRemote: null,
  pushBranch: null,
};

const forge = (over: Partial<ForgeStatus> = {}) =>
  ({
    provider: "github",
    installed: true,
    authenticated: true,
    repo: "o/r",
    host: "example.test",
    login: "me",
    capabilities: {},
    implemented: { pullRequests: true },
    ...over,
  }) as unknown as ForgeStatus;

const worktree = (path: string, isMain: boolean): UserWorktree => ({
  path,
  branch: isMain ? "main" : "feat",
  head: "abcdef0123456789abcdef0123456789abcdef01",
  isMain,
  isDetached: false,
  isLocked: false,
  lockReason: "",
  lastActivityMs: null,
});

let head: BranchHead;
let status: ForgeStatus;
const initialUi = useUiStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
  head = headOn("feat");
  status = forge();
  automations.data = EMPTY_AUTOMATIONS_V2;
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(gitStatus).mockImplementation(async () => ({
    branch: head,
    entries: [],
  }));
  vi.mocked(gitBranches).mockResolvedValue([]);
  vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
  vi.mocked(gitRemoteBranches).mockResolvedValue([]);
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitBranchDivergence).mockResolvedValue([]);
  vi.mocked(gitBranchRewriteStatus).mockImplementation(
    () => new Promise(() => undefined),
  );
  vi.mocked(gitStashCount).mockResolvedValue(0);
  vi.mocked(readRepoBranchRules).mockResolvedValue(null);
  vi.mocked(getSecret).mockResolvedValue(null);
  vi.mocked(forgeStatus).mockImplementation(async () => status);
  vi.mocked(forgePrList).mockResolvedValue([]);
  vi.mocked(forgePrsForBranch).mockResolvedValue([]);
  vi.mocked(listUserWorktrees).mockResolvedValue([worktree(REPO, true)]);
  vi.mocked(listLocalPrs).mockResolvedValue([]);
  useUiStore.setState({ repoPath: REPO, repoName: "number" });
});
afterEach(() => {
  useUiStore.setState(initialUi, true);
});

function renderSwitcher() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <BranchSwitcher repoPath={REPO} />
    </QueryClientProvider>,
  );
  return queryClient;
}

const FORGE_KEY = ["repo", REPO, "forge-status"] as const;
const prsKey = (branch: string) =>
  ["repo", REPO, "prs", "origin", branch] as const;
const trigger = (name: string | RegExp = /^feat/) =>
  screen.findByRole("button", { name });
const line = () => document.querySelector<HTMLElement>("[data-branch-pr]");
const shownLine = () =>
  waitFor(() => {
    const el = line();
    if (!el) throw new Error("no pull request line");
    return el;
  });
/** The line's drawn text: the words kept for assistive tech are out of flow, so
 *  the space after them opens the line and collapses. */
function drawn(el: HTMLElement) {
  const copy = el.cloneNode(true) as HTMLElement;
  for (const hidden of copy.querySelectorAll(".sr-only")) hidden.remove();
  return copy.textContent?.trim();
}
const settledRead = (
  client: QueryClient,
  key: readonly unknown[],
  state: "success" | "error" = "success",
) =>
  waitFor(() => expect(client.getQueryState(key)?.status).toBe(state), {
    timeout: 5000,
  });

/** The plain label: the floored name straight in the button, and no action. */
async function expectPlain(name: string | RegExp = /^feat$/) {
  const button = await trigger(name);
  expect(line()).toBeNull();
  const label = button.querySelector("[data-text]")?.parentElement;
  expect(label?.className).toBe("flex flex-col");
  expect(label?.parentElement).toBe(button);
  expect(dispatchAction(ACTION)).toBe(false);
}

describe("the branch button's pull request number", () => {
  it("draws an open request's number under the name, its title on hover only", async () => {
    vi.mocked(forgePrsForBranch).mockResolvedValue([pr(847)]);
    renderSwitcher();
    const el = await shownLine();
    expect(drawn(el)).toBe("#847");
    expect(el).toHaveAttribute("title", "Open pull request #847: Title 847");
    expect(await trigger()).toHaveAccessibleName("feat Open pull request #847");
    expect(el.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(forgePrsForBranch).toHaveBeenCalledExactlyOnceWith(
      REPO,
      "feat",
      "origin",
    );
  });

  it("tells a draft by its words and its own glyph", async () => {
    vi.mocked(forgePrsForBranch).mockResolvedValue([pr(847)]);
    const client = renderSwitcher();
    const open = (await shownLine()).querySelector("svg")?.innerHTML;
    act(() => {
      client.setQueryData(prsKey("feat"), [pr(847, { isDraft: true })]);
    });
    await waitFor(() =>
      expect(line()).toHaveAttribute(
        "title",
        "Draft pull request #847: Title 847",
      ),
    );
    expect(await trigger()).toHaveAccessibleName(
      "feat Draft pull request #847",
    );
    expect(line()?.querySelector("svg")?.innerHTML).not.toBe(open);
  });

  it("reads as a merge request on GitLab", async () => {
    status = forge({ provider: "gitlab" });
    vi.mocked(forgePrsForBranch).mockResolvedValue([pr(12)]);
    renderSwitcher();
    const el = await shownLine();
    expect(drawn(el)).toBe("!12");
    expect(el).toHaveAttribute("title", "Open merge request !12: Title 12");
    expect(await trigger()).toHaveAccessibleName("feat Open merge request !12");
  });

  it("draws the first of two and counts the rest, listing both on hover", async () => {
    vi.mocked(forgePrsForBranch).mockResolvedValue([
      pr(847),
      pr(12, { isDraft: true }),
    ]);
    renderSwitcher();
    const el = await shownLine();
    expect(drawn(el)).toBe("#847 +1");
    expect(el.title.split("\n")).toEqual([
      "Open pull request #847: Title 847",
      "Draft pull request #12: Title 12",
    ]);
  });

  it("skips a fork's same-named request beside the branch's own", async () => {
    vi.mocked(forgePrsForBranch).mockResolvedValue([
      pr(5, { crossRepository: true }),
      pr(847),
    ]);
    renderSwitcher();
    const el = await shownLine();
    expect(drawn(el)).toBe("#847");
    expect(el.title).not.toContain("#5");
  });

  it("names a long branch whole beside its number", async () => {
    const long = `feature/${"narrow-".repeat(12)}window`;
    head = headOn(long);
    vi.mocked(forgePrsForBranch).mockResolvedValue([
      pr(847, { headRefName: long }),
    ]);
    renderSwitcher();
    await shownLine();
    expect(await trigger(/^feature/)).toHaveAccessibleName(
      `${long} Open pull request #847`,
    );
  });
});

describe("the plain label", () => {
  it("stays with no open request, and reads no worktrees for one", async () => {
    const client = renderSwitcher();
    await settledRead(client, prsKey("feat"));
    await expectPlain();
    expect(listUserWorktrees).not.toHaveBeenCalled();
  });

  it("stays when only a fork's same-named request is open", async () => {
    vi.mocked(forgePrsForBranch).mockResolvedValue([
      pr(5, { crossRepository: true }),
    ]);
    const client = renderSwitcher();
    await settledRead(client, prsKey("feat"));
    await expectPlain();
  });

  it("stays while the read is pending", async () => {
    vi.mocked(forgePrsForBranch).mockReturnValue(new Promise(() => undefined));
    renderSwitcher();
    await waitFor(() => expect(forgePrsForBranch).toHaveBeenCalled());
    await expectPlain();
  });

  it("stays after a failed read, which says nothing", async () => {
    const toastError = vi.spyOn(toast, "error");
    vi.mocked(forgePrsForBranch).mockRejectedValue({
      kind: "gh",
      message: "HTTP 401: Bad credentials",
    });
    const client = renderSwitcher();
    await settledRead(client, prsKey("feat"), "error");
    await expectPlain();
    expect(toastError).not.toHaveBeenCalled();
    toastError.mockRestore();
    expect(await trigger()).not.toHaveAttribute("title");
  });

  it("returns when the forge gate closes over cached rows", async () => {
    vi.mocked(forgePrsForBranch).mockResolvedValue([pr(847)]);
    const client = renderSwitcher();
    await shownLine();
    status = forge({ authenticated: false });
    await act(() => client.refetchQueries({ queryKey: FORGE_KEY }));
    expect(client.getQueryData(prsKey("feat"))).toHaveLength(1);
    await expectPlain();
  });

  it("makes no request while the forge gate is closed", async () => {
    status = forge({ authenticated: false });
    const client = renderSwitcher();
    await settledRead(client, FORGE_KEY);
    await expectPlain();
    expect(forgePrsForBranch).not.toHaveBeenCalled();
  });

  it("makes no request on a detached HEAD", async () => {
    head = headOn(null);
    const client = renderSwitcher();
    await settledRead(client, FORGE_KEY);
    await expectPlain(/^detached @ abcdef0/);
    expect(forgePrsForBranch).not.toHaveBeenCalled();
  });
});

it("drops the number at once when the branch switches", async () => {
  vi.mocked(forgePrsForBranch).mockImplementation((_repo, branch) =>
    branch === "feat"
      ? Promise.resolve([pr(847)])
      : new Promise(() => undefined),
  );
  const client = renderSwitcher();
  await shownLine();
  head = headOn("other");
  await act(() => client.refetchQueries({ queryKey: repoKeys.status(REPO) }));
  await waitFor(() =>
    expect(forgePrsForBranch).toHaveBeenCalledWith(REPO, "other", "origin"),
  );
  await expectPlain(/^other$/);
});

it("keeps the focused button when the number arrives", async () => {
  let land: (rows: PrInfo[]) => void = () => undefined;
  vi.mocked(forgePrsForBranch).mockReturnValue(
    new Promise((resolve) => {
      land = resolve;
    }),
  );
  renderSwitcher();
  await waitFor(() => expect(forgePrsForBranch).toHaveBeenCalled());
  const button = await trigger();
  act(() => button.focus());
  await act(async () => land([pr(847)]));
  expect(button).toContainElement(await shownLine());
  expect(button).toHaveFocus();
});

describe("the two lines' metrics", () => {
  const parts = async () => {
    const el = await shownLine();
    const column = el.parentElement as HTMLElement;
    return { el, column, name: column.firstElementChild as HTMLElement };
  };

  it("fit the button's own height in a plain checkout", async () => {
    vi.mocked(forgePrsForBranch).mockResolvedValue([pr(847)]);
    const client = renderSwitcher();
    await shownLine();
    // Settled, so a late worktree answer can't be what keeps the classes.
    await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    const { el, column, name } = await parts();
    expect(column.className).toBe("flex flex-col");
    expect(name).toHaveClass("leading-[14px]");
    expect(el).toHaveClass("text-[10px]", "leading-[12px]", "font-medium");
    const button = await trigger();
    expect(button).toHaveClass("h-auto", "min-h-7");
    expect(button).not.toHaveClass("h-7");
  });

  it("match the repository button's beside a worktree line", async () => {
    vi.mocked(listUserWorktrees).mockResolvedValue([
      worktree("C:/repos/main-folder", true),
      worktree(REPO, false),
    ]);
    vi.mocked(forgePrsForBranch).mockResolvedValue([pr(847)]);
    renderSwitcher();
    await waitFor(async () =>
      expect((await parts()).column).toHaveClass("py-1"),
    );
    const { el, column, name } = await parts();
    expect(name).toHaveClass("leading-[17.5px]");
    expect(el).toHaveClass("text-[10px]", "leading-tight", "font-medium");
    // Either one would drop the name's floor.
    expect(column).not.toHaveClass("min-w-0");
    expect(column).not.toHaveClass("overflow-hidden");
  });
});

it("the palette action opens the first request in the origin lens", async () => {
  const openPr = vi.fn();
  useUiStore.setState({ openPr });
  vi.mocked(forgePrsForBranch).mockResolvedValue([pr(847), pr(12)]);
  renderSwitcher();
  await shownLine();
  act(() => {
    expect(dispatchAction(ACTION)).toBe(true);
  });
  expect(openPr).toHaveBeenCalledOnce();
  const target = openPr.mock.calls[0][0];
  expect(target).toMatchObject({ kind: "remote", repoPath: REPO, ref: "847" });
  target.beforeSelect();
  expect(setLens).toHaveBeenCalledExactlyOnceWith("origin");
});

/** `fix`, renamed from `feat` and still tracking origin/feat, whose request is
 *  its own; the one on `fix` is a teammate's. */
const RENAMED = headOn("fix", {
  upstream: "origin/feat",
  upstreamBranch: "feat",
  pushBranch: null,
});
const RENAMED_ROWS = [pr(12, { headRefName: "fix" }), pr(847)];

describe("whose branch it is", () => {
  const fork = pr(5, { crossRepository: true });
  const own = pr(847);
  const shown: [string, BranchHead, PrInfo[]][] = [
    ["unpublished, only its own request", headOn("feat", UNTRACKED), [own]],
    ["tracks origin, a fork's request too", headOn("feat"), [fork, own]],
    [
      "a renamed copy tracking origin's old name",
      headOn("feat", { upstream: "origin/old", upstreamBranch: "old" }),
      [fork, pr(847, { headRefName: "old" })],
    ],
    [
      "a renamed copy, a teammate's request on its new name",
      RENAMED,
      RENAMED_ROWS,
    ],
    [
      "tracks origin's same name, pushes to a fork",
      headOn("feat", { pushRemote: "myfork" }),
      [own],
    ],
    [
      "tracks upstream's main, pushes to origin",
      headOn("feat", {
        upstream: "upstream/main",
        upstreamRemote: "upstream",
        upstreamBranch: "main",
      }),
      [fork, own],
    ],
    [
      "tracks upstream's same name, pushes to origin",
      headOn("feat", { upstream: "upstream/feat", upstreamRemote: "upstream" }),
      [own],
    ],
  ];
  const startedFromMain = headOn("feat", {
    upstream: "origin/main",
    upstreamBranch: "main",
    pushRemote: "myfork",
  });
  const hidden: [string, BranchHead, PrInfo[]][] = [
    ["started from origin's main, pushes to a fork", startedFromMain, [own]],
    [
      "started from origin's main, pushes to a fork with its own request",
      startedFromMain,
      [fork, own],
    ],
    [
      "tracks something on origin that isn't a branch, beside a fork's request",
      headOn("feat", { upstreamBranch: null }),
      [fork, own],
    ],
    [
      "a fork's checkout tracking a URL",
      headOn("feat", UNTRACKED),
      [fork, own],
    ],
    [
      "another remote's same-named copy",
      headOn("feat", {
        upstream: "alice/feat",
        upstreamRemote: "alice",
        pushRemote: "alice",
      }),
      [own],
    ],
    [
      "another remote's copy with no push destination",
      headOn("feat", {
        upstream: "alice/feat",
        upstreamRemote: "alice",
        pushRemote: null,
        pushBranch: null,
      }),
      [own],
    ],
  ];

  it.each(shown)("shows the number: %s", async (_, on, rows) => {
    head = on;
    vi.mocked(forgePrsForBranch).mockResolvedValue(rows);
    renderSwitcher();
    expect(drawn(await shownLine())).toBe("#847");
    expect(openPrsOfHead(rows, on)).toEqual(
      rows.filter((row) => row.number === 847),
    );
  });

  it.each(hidden)("shows nothing: %s", async (_, on, rows) => {
    head = on;
    vi.mocked(forgePrsForBranch).mockResolvedValue(rows);
    const client = renderSwitcher();
    await settledRead(client, prsKey("feat"));
    await expectPlain();
    expect(openPrsOfHead(rows, on)).toEqual([]);
  });
});

it("the palette action opens a renamed copy's own request", async () => {
  const openPr = vi.fn();
  useUiStore.setState({ openPr });
  head = RENAMED;
  vi.mocked(forgePrsForBranch).mockResolvedValue(RENAMED_ROWS);
  renderSwitcher();
  await shownLine();
  act(() => {
    expect(dispatchAction(ACTION)).toBe(true);
  });
  expect(openPr.mock.calls[0][0]).toMatchObject({ kind: "remote", ref: "847" });
});

it("another repository's same-named branch never shows the first one's number", async () => {
  const OTHER = "C:/repos/elsewhere";
  vi.mocked(forgePrsForBranch).mockImplementation((repo) =>
    repo === REPO ? Promise.resolve([pr(847)]) : new Promise(() => undefined),
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = (repoPath: string) => (
    <QueryClientProvider client={queryClient}>
      <BranchSwitcher repoPath={repoPath} />
    </QueryClientProvider>
  );
  const view = render(ui(REPO));
  await shownLine();
  act(() => useUiStore.setState({ repoPath: OTHER, repoName: "elsewhere" }));
  view.rerender(ui(OTHER));
  expect(line()).toBeNull();
  await waitFor(() =>
    expect(forgePrsForBranch).toHaveBeenCalledWith(OTHER, "feat", "origin"),
  );
  await expectPlain();
});

describe("the background pull request poll", () => {
  const POLL_KEY = ["repo", REPO, "pr-poll"] as const;
  const polled = (
    number: number,
    over: Partial<PrPollInfo> = {},
  ): PrPollInfo => ({
    number,
    title: `Title ${number}`,
    url: "",
    state: "OPEN",
    isDraft: false,
    author: "me",
    reviewDecision: "",
    checksState: "",
    checksUnconfirmed: false,
    headSha: "",
    commentCount: 0,
    lastCommentAuthor: "",
    reviewCount: 0,
    lastReviewAuthor: "",
    lastReviewId: "",
    reviewRequests: [],
    headRefName: "feat",
    baseRefName: "main",
    createdAt: "",
    ...over,
  });

  function Watched() {
    usePrNotifications(REPO);
    return <BranchSwitcher repoPath={REPO} />;
  }
  const mount = () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <Watched />
      </QueryClientProvider>,
    );
    return client;
  };
  /** Mounts on the forge's first answers and waits for the poll to prime. */
  async function primed(rows: PrInfo[], poll: PrPollInfo[]) {
    vi.mocked(forgePrsForBranch).mockResolvedValue(rows);
    vi.mocked(forgePrPoll).mockResolvedValue(poll);
    const client = mount();
    await settledRead(client, prsKey("feat"));
    await settledRead(client, POLL_KEY);
    return client;
  }
  /** The forge moves on and the next poll sees it. */
  async function nextPoll(
    client: QueryClient,
    rows: PrInfo[],
    poll: PrPollInfo[],
  ) {
    vi.mocked(forgePrsForBranch).mockResolvedValue(rows);
    vi.mocked(forgePrPoll).mockResolvedValue(poll);
    await act(() => client.refetchQueries({ queryKey: POLL_KEY }));
  }

  it("takes the number away once it sees the merge", async () => {
    const client = await primed([pr(847)], [polled(847)]);
    await shownLine();
    // An unconfirmed check rollup holds back the checks alone, never the state.
    await nextPoll(
      client,
      [],
      [polled(847, { state: "MERGED", checksUnconfirmed: true })],
    );
    await waitFor(() => expect(line()).toBeNull());
    await expectPlain();
  });

  it("takes the number away on a merge of a request the last poll didn't hold", async () => {
    const client = await primed([pr(847)], [polled(12)]);
    await shownLine();
    await nextPoll(client, [], [polled(847, { state: "MERGED" }), polled(12)]);
    await waitFor(() => expect(line()).toBeNull());
  });

  it("brings in a request opened elsewhere", async () => {
    const client = await primed([], []);
    await expectPlain();
    await nextPoll(client, [pr(847)], [polled(847)]);
    expect(drawn(await shownLine())).toBe("#847");
  });

  it("changes the words when a request turns draft", async () => {
    const client = await primed([pr(847)], [polled(847)]);
    await shownLine();
    await nextPoll(
      client,
      [pr(847, { isDraft: true })],
      [polled(847, { isDraft: true })],
    );
    await waitFor(() =>
      expect(line()?.title).toBe("Draft pull request #847: Title 847"),
    );
  });

  it("changes the hover text when a request is retitled", async () => {
    const client = await primed([pr(847)], [polled(847)]);
    await shownLine();
    await nextPoll(
      client,
      [pr(847, { title: "Renamed" })],
      [polled(847, { title: "Renamed" })],
    );
    await waitFor(() =>
      expect(line()?.title).toBe("Open pull request #847: Renamed"),
    );
  });

  it("re-reads nothing on the priming poll, or when only checks moved", async () => {
    const client = await primed([pr(847)], [polled(847)]);
    await shownLine();
    expect(forgePrsForBranch).toHaveBeenCalledTimes(1);
    await nextPoll(
      client,
      [pr(847)],
      [polled(847, { checksState: "SUCCESS", commentCount: 3 })],
    );
    expect(client.getQueryState(prsKey("feat"))?.isInvalidated).toBe(false);
    expect(forgePrsForBranch).toHaveBeenCalledTimes(1);
  });

  const silent = async () => {
    const settings = structuredClone(DEFAULT_SETTINGS);
    for (const source of ["prChecks", "prActivity", "prReviews"] as const)
      settings.notifications.sources[source] = { inApp: false, os: false };
    return settings;
  };

  it("works with every pull request notification off while an automation keeps it polling", async () => {
    vi.mocked(loadSettings).mockImplementation(silent);
    automations.data = {
      ...EMPTY_AUTOMATIONS_V2,
      lifecycles: { "pr-sync": { actions: { general: { enabled: true } } } },
    };
    const client = await primed([pr(847)], [polled(847)]);
    await shownLine();
    await nextPoll(client, [], [polled(847, { state: "MERGED" })]);
    await waitFor(() => expect(line()).toBeNull());
  });

  it("does not run with those notifications off and no automation", async () => {
    vi.mocked(loadSettings).mockImplementation(silent);
    vi.mocked(forgePrsForBranch).mockResolvedValue([pr(847)]);
    const client = mount();
    await shownLine();
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(forgePrPoll).not.toHaveBeenCalled();
    expect(emitNotification).not.toHaveBeenCalled();
  });
});
