import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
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
import { BranchSwitcher } from "@/features/repository/BranchSwitcher";
import {
  openPrsOn,
  originBranchOf,
} from "@/features/repository/branch-open-prs";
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
  gitRemoteSetUrl,
  gitRemotes,
  gitStashCount,
  gitStatus,
  readRepoBranchRules,
} from "@/lib/git/api";
import { upstreamBranchName } from "@/lib/git/push-tracking";
import { repoKeys, usePrsForBranch, useSetRemoteUrl } from "@/lib/git/queries";
import type {
  Branch,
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
  gitRemoteSetUrl: vi.fn(),
  gitRemoteBranches: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitStashCount: vi.fn(),
  gitOpState: vi.fn(async () => ({
    merging: false,
    rebasing: false,
    cherryPicking: false,
    reverting: false,
    editPaused: false,
    rebaseStop: null,
  })),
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
    crossRepository: false,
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
  pushRemote: name && "origin",
  pushBranch: name,
  ...over,
});
/** A bare push with no single destination. */
const NO_PUSH = { pushRemote: null, pushBranch: null };

/** What the app's status reads for an unpublished branch, and alike for one
 *  whose `branch.<n>.remote` is a bare URL (a checked-out fork request). */
const UNTRACKED: Partial<BranchHead> = {
  upstream: null,
  upstreamRemote: null,
  upstreamBranch: null,
  ...NO_PUSH,
};

const route = (namedPushRemote: string, namedPushBranch: string) => ({
  namedPushRemote,
  namedPushBranch,
  namedPushRefused: false,
});
const REFUSED = {
  namedPushRemote: null,
  namedPushBranch: null,
  namedPushRefused: true,
};
const UNREAD = {
  namedPushRemote: null,
  namedPushBranch: null,
  namedPushRefused: false,
};

/** The branch list's row tracking what `on` tracks, routed as the backend routes
 *  it with no push remote configured. */
function rowOf(on: BranchHead, over: Partial<Branch> = {}): Branch {
  const name = on.name ?? "";
  const live = on.upstreamGone ? null : on.upstreamRemote;
  return {
    name,
    isCurrent: true,
    upstream: on.upstream,
    lastCommitDate: "2026-11-01T10:00:00Z",
    archived: false,
    upstreamAhead: 0,
    upstreamBehind: 0,
    upstreamGone: on.upstreamGone,
    upstreamRemote: on.upstreamRemote,
    upstreamRemoteRef: on.upstreamBranch && `refs/heads/${on.upstreamBranch}`,
    keepLocal: false,
    upstreamIsRemoteDefault: live === "origin" && on.upstreamBranch === "main",
    ...(live === null
      ? route("origin", name)
      : route(live, on.upstreamBranch ?? name)),
    ...over,
  };
}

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
/** The branch list's answer; null = one row tracking what `head` tracks. */
let listed: Branch[] | null;
let status: ForgeStatus;
const initialUi = useUiStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
  head = headOn("feat");
  listed = null;
  status = forge();
  automations.data = EMPTY_AUTOMATIONS_V2;
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(gitStatus).mockImplementation(async () => ({
    branch: head,
    entries: [],
  }));
  vi.mocked(gitBranches).mockImplementation(
    async () => listed ?? (head.name === null ? [] : [rowOf(head)]),
  );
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

function renderSwitcher(extra: ReactNode = null) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <BranchSwitcher repoPath={REPO} />
      {extra}
    </QueryClientProvider>,
  );
  return queryClient;
}

const FORGE_KEY = ["repo", REPO, "forge-status"] as const;
const HOSTED = "github/example.test/o/r";
/** The header's own lookup, which names the hosted repository last. */
const prsKey = (branch: string, hosted = HOSTED) =>
  ["repo", REPO, "prs", "origin", branch, hosted] as const;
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

/** Every read the closed switcher makes has answered. */
const allRead = (client: QueryClient) =>
  waitFor(() => {
    expect(client.getQueryState(FORGE_KEY)?.status).toBe("success");
    expect(client.getQueryState(repoKeys.branches(REPO))?.status).toBe(
      "success",
    );
    expect(client.isFetching()).toBe(0);
  });
const checkOut = (client: QueryClient, next: BranchHead) => {
  head = next;
  return act(async () => {
    await client.refetchQueries({ queryKey: repoKeys.status(REPO) });
    await client.refetchQueries({ queryKey: repoKeys.branches(REPO) });
  });
};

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
    const open = (await shownLine()).querySelector("svg");
    expect(open).not.toBeNull();
    const openShape = open?.innerHTML;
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
    const draft = line()?.querySelector("svg");
    expect(draft).toBeInstanceOf(SVGElement);
    expect(draft?.innerHTML).not.toBe(openShape);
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
      pr(12, { isDraft: true, baseRefName: "release" }),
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

describe("switching branch", () => {
  it("drops the number in the commit that shows the new name, before its lookup is asked for", async () => {
    let atAsk: { name: unknown; line: Element | null } | undefined;
    vi.mocked(forgePrsForBranch).mockImplementation((_repo, branch) => {
      if (branch === "feat") return Promise.resolve([pr(847)]);
      atAsk = {
        name: document.querySelector<HTMLElement>("[data-text]")?.dataset.text,
        line: line(),
      };
      return new Promise(() => undefined);
    });
    const client = renderSwitcher();
    await shownLine();
    await checkOut(client, headOn("other"));
    await waitFor(() => expect(atAsk).toBeDefined());
    expect(atAsk).toEqual({ name: "other", line: null });
    expect(forgePrsForBranch).toHaveBeenLastCalledWith(REPO, "other", "origin");
    await expectPlain(/^other$/);
  });

  it("drops it with no lookup at all while the list lacks an unpublished branch", async () => {
    vi.mocked(forgePrsForBranch).mockResolvedValue([pr(847)]);
    listed = [rowOf(head)];
    const client = renderSwitcher();
    await shownLine();
    await checkOut(client, headOn("other", UNTRACKED));
    await expectPlain(/^other$/);
    expect(forgePrsForBranch).toHaveBeenCalledExactlyOnceWith(
      REPO,
      "feat",
      "origin",
    );
  });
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

// Class pins only: jsdom has no layout, so the heights themselves are checked in
// the running app.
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
  vi.mocked(forgePrsForBranch).mockResolvedValue([
    pr(5, { crossRepository: true }),
    pr(847),
    pr(12, { baseRefName: "release" }),
  ]);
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

it("the palette action opens the request shown now, not the first one it saw", async () => {
  const openPr = vi.fn();
  useUiStore.setState({ openPr });
  vi.mocked(forgePrsForBranch).mockImplementation(async (_repo, branch) => [
    branch === "feat" ? pr(847) : pr(12, { headRefName: "other" }),
  ]);
  const client = renderSwitcher();
  await shownLine();
  act(() => {
    expect(dispatchAction(ACTION)).toBe(true);
  });
  await checkOut(client, headOn("other"));
  await waitFor(() => expect(drawn(line() as HTMLElement)).toBe("#12"));
  act(() => {
    expect(dispatchAction(ACTION)).toBe(true);
  });
  expect(openPr.mock.calls.map(([target]) => target.ref)).toEqual([
    "847",
    "12",
  ]);
});

interface Row {
  on: BranchHead;
  /** The list's row; null = not listed, absent = `rowOf(on)`. */
  row?: Branch | null;
  /** The branch looked up on origin; null = no lookup at all. */
  asked: string | null;
  /** origin's open requests; a lookup answers those with the asked head. */
  open: PrInfo[];
  /** The lookup answers all of `open`, whatever was asked. */
  unfiltered?: true;
}

describe("whose request it is", () => {
  const fork = pr(5, { crossRepository: true });
  const own = pr(847);
  const onFeature = pr(847, { headRefName: "feature" });
  const onFix = pr(847, { headRefName: "fix" });
  const onMain = pr(3, { headRefName: "main", baseRefName: "release" });
  const onDevelop = pr(9, { headRefName: "develop" });

  const unpublished = headOn("feat", UNTRACKED);
  const renamed = headOn("fix", {
    upstream: "origin/feat",
    upstreamBranch: "feat",
    pushNameMismatch: true,
    upstreamIsRemoteDefault: false,
    ...NO_PUSH,
  });
  const fromMain = headOn("feat", {
    upstream: "origin/main",
    upstreamBranch: "main",
    pushNameMismatch: true,
    upstreamIsRemoteDefault: true,
    ...NO_PUSH,
  });
  const toFork = { pushRemote: "myfork", pushBranch: "feat" };
  // The status reads no remote for a local upstream; the list's row says `.`.
  const onLocal = headOn("feat", {
    ...UNTRACKED,
    upstream: "base",
  });
  const localRow = (over: Partial<Branch>) =>
    rowOf(onLocal, {
      upstreamRemote: ".",
      upstreamRemoteRef: "refs/heads/base",
      ...over,
    });
  const notABranch = headOn("feat", {
    upstream: "origin/pr/5",
    upstreamBranch: null,
    ...NO_PUSH,
  });
  const renamedOffUpstream = headOn("fix", {
    upstream: "upstream/old",
    upstreamRemote: "upstream",
    upstreamBranch: "old",
    ...NO_PUSH,
  });
  const goneOther = headOn("fix", {
    upstream: "origin/feat",
    upstreamBranch: "feat",
    upstreamGone: true,
    pushBranch: "feat",
  });
  const pushesToMain = headOn("feat", {
    upstream: "origin/main",
    upstreamBranch: "main",
    pushBranch: "main",
  });

  const shown: [string, Row][] = [
    ["published same name", { on: headOn("feat"), asked: "feat", open: [own] }],
    [
      "published same name, then kept local",
      {
        on: headOn("feat"),
        row: rowOf(headOn("feat"), { keepLocal: true }),
        asked: "feat",
        open: [own],
      },
    ],
    [
      "published same name beside a fork's same-named request",
      { on: headOn("feat"), asked: "feat", open: [fork, own] },
    ],
    [
      "unpublished, routed to origin",
      { on: unpublished, asked: "feat", open: [own] },
    ],
    [
      "beside a merged and a closed request the open list still holds",
      {
        on: headOn("feat"),
        asked: "feat",
        open: [pr(840, { state: "MERGED" }), own, pr(12, { state: "CLOSED" })],
      },
    ],
    [
      "unpublished, routed to origin beside a fork's closed request",
      {
        on: unpublished,
        asked: "feat",
        open: [pr(5, { crossRepository: true, state: "CLOSED" }), own],
      },
    ],
    [
      "gone upstream, routed to origin",
      {
        on: headOn("feat", { upstreamGone: true }),
        asked: "feat",
        open: [own],
      },
    ],
    [
      "gone upstream of another name: the publish route, not the bare push",
      {
        on: goneOther,
        asked: "fix",
        open: [onFix, pr(12)],
      },
    ],
    [
      "a renamed copy tracking its old name",
      {
        on: renamed,
        row: rowOf(renamed, { renamedFromUpstream: true }),
        asked: "feat",
        open: [own, pr(12, { headRefName: "fix" })],
      },
    ],
    [
      "a renamed copy tracking its old name, no refusal reported",
      {
        on: {
          ...renamed,
          pushNameMismatch: false,
          upstreamIsRemoteDefault: null,
        },
        row: rowOf(renamed, { renamedFromUpstream: true }),
        asked: "fix",
        open: [pr(12), onFix],
      },
    ],
    [
      "a renamed copy tracking its old name, kept local",
      {
        on: renamed,
        row: rowOf(renamed, { renamedFromUpstream: true, keepLocal: true }),
        asked: "fix",
        open: [pr(12), onFix],
      },
    ],
    [
      "started from origin's main while the lagging row still says renamed from it",
      {
        on: fromMain,
        row: rowOf(fromMain, {
          renamedFromUpstream: true,
          upstreamIsRemoteDefault: false,
        }),
        asked: "feat",
        open: [onMain, own],
      },
    ],
    [
      "a renamed copy tracking its old name on another remote, routed to origin",
      {
        on: renamedOffUpstream,
        row: rowOf(renamedOffUpstream, {
          renamedFromUpstream: true,
          ...route("origin", "fix"),
        }),
        asked: "fix",
        open: [onFix, pr(12, { headRefName: "old" })],
      },
    ],
    [
      "a differently named upstream the bare push updates",
      {
        on: headOn("review", {
          upstream: "origin/feature",
          upstreamBranch: "feature",
          pushBranch: "feature",
        }),
        asked: "feature",
        open: [onFeature, pr(12, { headRefName: "review" })],
      },
    ],
    [
      "local upstream, pushed to origin, beside a fork's same-named request",
      {
        on: headOn("feat", {
          ...UNTRACKED,
          upstream: "base",
          pushRemote: "origin",
          pushBranch: "feat",
        }),
        row: localRow(route("origin", "feat")),
        asked: "feat",
        open: [fork, own],
      },
    ],
    [
      "local upstream, no destination, a refused route",
      { on: onLocal, row: localRow(REFUSED), asked: "feat", open: [own] },
    ],
    [
      "local upstream, no destination, routed to origin",
      {
        on: onLocal,
        row: localRow(route("origin", "feat")),
        asked: "feat",
        open: [own],
      },
    ],
    [
      "started from origin's main, no destination",
      { on: fromMain, asked: "feat", open: [onMain, own] },
    ],
    [
      "tracks upstream's main, pushes to origin",
      {
        on: headOn("feat", {
          upstream: "upstream/main",
          upstreamRemote: "upstream",
          upstreamBranch: "main",
        }),
        row: rowOf(
          headOn("feat", {
            upstream: "upstream/main",
            upstreamRemote: "upstream",
            upstreamBranch: "main",
          }),
          route("origin", "feat"),
        ),
        asked: "feat",
        open: [onMain, own],
      },
    ],
    [
      "same-name upstream, a bare push that pushes nothing",
      { on: headOn("feat", NO_PUSH), asked: "feat", open: [own] },
    ],
    [
      "kept local, its bare push updates origin's main",
      {
        on: pushesToMain,
        row: rowOf(pushesToMain, { keepLocal: true }),
        asked: "feat",
        open: [onMain, own],
      },
    ],
  ];

  const sessionBranch = headOn("gd/session/x", {
    upstream: "origin/main",
    upstreamBranch: "main",
    pushBranch: "main",
  });
  const toSession = headOn("feat", {
    upstream: "origin/gd/session/x",
    upstreamBranch: "gd/session/x",
    pushBranch: "gd/session/x",
  });
  const offBranch = headOn("feat", {
    upstream: "myfork/pr/5",
    upstreamRemote: "myfork",
    upstreamBranch: null,
    ...NO_PUSH,
  });
  const none: [string, Row][] = [
    [
      "only requests that already read merged or closed",
      {
        on: headOn("feat"),
        asked: "feat",
        open: [pr(847, { state: "MERGED" }), pr(12, { state: "CLOSED" })],
      },
    ],
    [
      "an agent session's branch whose bare push updates origin's main",
      {
        on: sessionBranch,
        row: rowOf(sessionBranch, REFUSED),
        asked: null,
        open: [onMain],
      },
    ],
    [
      "a branch whose bare push updates an agent session's branch",
      {
        on: toSession,
        row: rowOf(toSession, REFUSED),
        asked: null,
        open: [own, pr(12, { headRefName: "gd/session/x" })],
      },
    ],
    [
      "its bare push updates origin's main, not in the list",
      { on: pushesToMain, row: null, asked: null, open: [onMain, own] },
    ],
    [
      "gone upstream of another name, not in the list",
      { on: goneOther, row: null, asked: null, open: [onFix, pr(12)] },
    ],
    [
      "gone upstream of another name, unread routing",
      {
        on: goneOther,
        row: rowOf(goneOther, UNREAD),
        asked: null,
        open: [onFix, pr(12)],
      },
    ],
    [
      "gone upstream of another name, the lagging row still reads it as live",
      {
        on: goneOther,
        row: rowOf({ ...goneOther, upstreamGone: false }),
        asked: null,
        open: [onFix, pr(12)],
      },
    ],
    [
      "gone upstream, routed to origin beside a fork's same-named request",
      {
        on: headOn("feat", { upstreamGone: true }),
        asked: "feat",
        open: [fork, own],
      },
    ],
    [
      "an upstream on another remote that isn't a branch, routed to origin",
      {
        on: offBranch,
        row: rowOf(offBranch, {
          upstreamRemoteRef: "refs/pull/5/head",
          ...route("origin", "feat"),
        }),
        asked: null,
        open: [own],
      },
    ],
    [
      "tracked with no destination while the lagging row tracks origin's develop",
      {
        on: fromMain,
        row: rowOf(
          headOn("feat", {
            upstream: "origin/develop",
            upstreamBranch: "develop",
          }),
        ),
        asked: null,
        open: [own, onMain, onDevelop],
      },
    ],
    [
      "tracks origin's same name, pushes to another remote",
      {
        on: headOn("feat", toFork),
        row: rowOf(headOn("feat"), route("myfork", "feat")),
        asked: null,
        open: [own],
      },
    ],
    [
      "tracks origin's main, pushes to another remote",
      {
        on: {
          ...fromMain,
          pushNameMismatch: false,
          upstreamIsRemoteDefault: null,
          ...toFork,
        },
        row: rowOf(fromMain, route("myfork", "feat")),
        asked: null,
        open: [own, onMain],
      },
    ],
    [
      "a renamed copy the bare push creates under its new name",
      {
        on: {
          ...renamed,
          pushNameMismatch: false,
          upstreamIsRemoteDefault: null,
          pushRemote: "origin",
          pushBranch: "fix",
        },
        row: rowOf(renamed, { renamedFromUpstream: true }),
        asked: "fix",
        open: [own],
      },
    ],
    [
      "unpublished, a refused route",
      {
        on: unpublished,
        row: rowOf(unpublished, REFUSED),
        asked: null,
        open: [own],
      },
    ],
    [
      "unpublished, routed to origin beside a fork's same-named request",
      { on: unpublished, asked: "feat", open: [fork, own] },
    ],
    [
      "unpublished, routed to another remote",
      {
        on: unpublished,
        row: rowOf(unpublished, route("myfork", "feat")),
        asked: null,
        open: [own],
      },
    ],
    [
      "tracks another remote with no destination",
      {
        on: headOn("feat", {
          upstream: "alice/feat",
          upstreamRemote: "alice",
          ...NO_PUSH,
        }),
        asked: null,
        open: [own],
      },
    ],
    [
      "unpublished, unread routing",
      {
        on: unpublished,
        row: rowOf(unpublished, UNREAD),
        asked: null,
        open: [own],
      },
    ],
    [
      "tracked with no destination, unread routing",
      { on: fromMain, row: rowOf(fromMain, UNREAD), asked: null, open: [own] },
    ],
    [
      "unpublished, not in the list",
      { on: unpublished, row: null, asked: null, open: [own] },
    ],
    [
      "tracked with no destination, not in the list",
      { on: fromMain, row: null, asked: null, open: [own] },
    ],
    [
      "local upstream, a refused route, beside a fork's same-named request",
      {
        on: onLocal,
        row: localRow(REFUSED),
        asked: "feat",
        open: [fork, own],
      },
    ],
    [
      "local upstream, routed to another remote",
      {
        on: onLocal,
        row: localRow(route("myfork", "feat")),
        asked: null,
        open: [own],
      },
    ],
    [
      "local upstream, unread routing",
      { on: onLocal, row: localRow(UNREAD), asked: null, open: [own] },
    ],
    [
      "an upstream that isn't a branch, beside an own request",
      {
        on: notABranch,
        row: rowOf(notABranch, { upstreamRemoteRef: "refs/pull/5/head" }),
        asked: null,
        open: [own],
      },
    ],
    [
      "a request the lookup returned under another head name",
      {
        on: headOn("feat"),
        asked: "feat",
        open: [onFix],
        unfiltered: true,
      },
    ],
    [
      "untracked while the lagging row still tracks origin's develop",
      {
        on: unpublished,
        row: rowOf(
          headOn("feat", {
            upstream: "origin/develop",
            upstreamBranch: "develop",
          }),
        ),
        asked: null,
        open: [own, onDevelop],
      },
    ],
    [
      "tracks origin's develop while the lagging row still says renamed from feat",
      {
        on: {
          ...renamed,
          upstream: "origin/develop",
          upstreamBranch: "develop",
        },
        row: rowOf(renamed, { renamedFromUpstream: true }),
        asked: null,
        open: [own, onDevelop, pr(12, { headRefName: "fix" })],
      },
    ],
  ];

  const rowFor = ({ on, row }: Row) =>
    row === undefined ? rowOf(on) : (row ?? undefined);
  /** The backend's order: the asked name's requests, then those of the origin
   *  branch a copy was renamed from. */
  function answer(row: Row, branch: string) {
    if (row.unfiltered) return row.open;
    const inList = rowFor(row);
    const old =
      inList?.renamedFromUpstream &&
      inList.upstreamRemote === "origin" &&
      branch === inList.name
        ? row.on.upstreamBranch
        : null;
    return [branch, old].flatMap((name) =>
      row.open.filter((p) => p.headRefName === name),
    );
  }
  function stage(row: Row) {
    head = row.on;
    const inList = rowFor(row);
    listed = inList ? [inList] : [];
    vi.mocked(forgePrsForBranch).mockImplementation(async (_repo, branch) =>
      answer(row, branch),
    );
  }
  const lookups = (asked: string | null) =>
    asked === null ? [] : [[REPO, asked, "origin"]];

  it.each(shown)("shows the number: %s", async (_, row) => {
    stage(row);
    const client = renderSwitcher();
    await allRead(client);
    expect(vi.mocked(forgePrsForBranch).mock.calls).toEqual(lookups(row.asked));
    expect(drawn(await shownLine())).toBe("#847");
  });

  it.each(none)("shows nothing: %s", async (_, row) => {
    stage(row);
    const client = renderSwitcher();
    await allRead(client);
    expect(vi.mocked(forgePrsForBranch).mock.calls).toEqual(lookups(row.asked));
    await expectPlain(new RegExp(`^${row.on.name}$`));
  });

  it.each([...shown, ...none])("resolves %s", (_, row) => {
    const branch = originBranchOf(row.on, rowFor(row));
    expect(branch).toBe(row.asked);
    if (branch === null) return;
    const wanted = shown.some(([, r]) => r === row) ? [847] : [];
    expect(
      openPrsOn(answer(row, branch), branch, row.on).map((p) => p.number),
    ).toEqual(wanted);
  });
});

it("over every combination, the branch looked up is exactly the one the push facts name on origin", () => {
  type To = { remote: string; branch: string };
  type Tracking = Pick<
    Branch,
    "upstream" | "upstreamRemote" | "upstreamRemoteRef" | "upstreamGone"
  >;
  const REMOTES = ["origin", "myfork"];
  const NAMES = ["feat", "other"];
  const DESTS: To[] = REMOTES.flatMap((remote) =>
    NAMES.map((branch) => ({ remote, branch })),
  );
  const tracks = (
    remote: string,
    upstream: string,
    ref: string,
    gone: boolean,
  ): Tracking => ({
    upstream,
    upstreamRemote: remote,
    upstreamRemoteRef: ref,
    upstreamGone: gone,
  });
  const TRACKINGS: Tracking[] = [
    {
      upstream: null,
      upstreamRemote: null,
      upstreamRemoteRef: null,
      upstreamGone: false,
    },
    ...[false, true].flatMap((gone) => [
      ...DESTS.map((d) =>
        tracks(
          d.remote,
          `${d.remote}/${d.branch}`,
          `refs/heads/${d.branch}`,
          gone,
        ),
      ),
      tracks(".", "base", "refs/heads/base", gone),
      ...REMOTES.map((r) => tracks(r, `${r}/pr/5`, "refs/pull/5/head", gone)),
    ]),
  ];
  /** Live, on a named remote and under another name: the only upstream a row says
   *  renamed for, or git refuses a bare push over. */
  const otherNamed = (t: Tracking) => {
    const up = upstreamBranchName(t.upstreamRemoteRef);
    return (
      !t.upstreamGone &&
      t.upstreamRemote !== "." &&
      up !== null &&
      up !== "feat"
    );
  };
  const LAGGING = tracks("origin", "origin/third", "refs/heads/third", false);
  /** What the backend can send beside `t`: a named push follows a live upstream
   *  on its own remote, and goes to the branch's own name anywhere else. */
  type Route = { to: To | null; fields: Partial<Branch> };
  const routesFor = (t: Tracking): Route[] => [
    ...REMOTES.map((remote) => {
      const followed =
        !t.upstreamGone && t.upstreamRemote === remote
          ? upstreamBranchName(t.upstreamRemoteRef)
          : null;
      const to = { remote, branch: followed ?? "feat" };
      return { to, fields: route(to.remote, to.branch) };
    }),
    { to: null, fields: REFUSED },
    { to: null, fields: UNREAD },
  ];
  const rows = [
    ...NAMES.flatMap((headRefName, i) => [
      pr(10 * i + 1, { headRefName }),
      pr(10 * i + 2, { headRefName, crossRepository: true }),
    ]),
    pr(30, { headRefName: "third" }),
  ];

  /** What one combination was built from; the row's route, and whether it says
   *  renamed, are null and false where the row is missing or lags. The mark holds
   *  on a lagging row too, and is null with no row to carry it. */
  interface Facts {
    tracking: Tracking;
    destination: To | null;
    refusal: Refusal;
    route: Route | null;
    renamed: boolean;
    keepLocal: boolean | null;
  }
  /** Where the app would send the branch, "feat". Publish and a bare push with no
   *  destination go by the row's route, so no route is no answer. */
  function target(f: Facts): To | null {
    const named = f.route?.to ?? null;
    const ownName = (remote: string) => ({ remote, branch: "feat" });
    // No live upstream: Publish, wherever a bare push would go.
    if (f.tracking.upstream === null || f.tracking.upstreamGone) return named;
    // Another name waits until a row says whether the branch is kept local. A
    // kept-local branch is never pushed, so only its own name says anything.
    if (f.destination) {
      if (f.destination.branch === "feat") return f.destination;
      if (f.keepLocal === null) return null;
      return f.keepLocal ? ownName(f.destination.remote) : f.destination;
    }
    // The route refuses a local upstream as such, not for where a push would go.
    if (f.tracking.upstreamRemote === "." && f.route?.fields === REFUSED)
      return ownName("origin");
    // Commits taken from something that isn't a branch belong to no name.
    if (f.tracking.upstreamRemoteRef === "refs/pull/5/head") return null;
    const oldNameOffered =
      f.renamed &&
      !f.keepLocal &&
      f.refusal.pushNameMismatch &&
      f.refusal.upstreamIsRemoteDefault !== true;
    return named && !oldNameOffered ? ownName(named.remote) : named;
  }

  /** Whether a fork's request on a name casts doubt on the own one there: it does
   *  for a branch with no live upstream, a detached head included, and for a local
   *  upstream with no destination. */
  const doubted = (f: Facts | null) =>
    f === null ||
    f.tracking.upstream === null ||
    f.tracking.upstreamGone ||
    (f.tracking.upstreamRemote === "." && f.destination === null);

  let combinations = 0;
  const wrong: unknown[] = [];
  /** `facts` null = a detached head, which has no branch to push. */
  const check = (
    on: BranchHead,
    row: Branch | undefined,
    facts: Facts | null,
  ) => {
    combinations++;
    const got = originBranchOf(on, row);
    const to = facts && target(facts);
    const expected = to?.remote === "origin" ? to.branch : null;
    if (got !== expected) wrong.push({ got, expected, on, row });
    // Every name has a fork's request beside its own.
    NAMES.forEach((branch, i) => {
      const drew = openPrsOn(rows, branch, on).map((p) => p.number);
      const own = doubted(facts) ? [] : [10 * i + 1];
      if (drew.join() !== own.join()) wrong.push({ drew, own, branch, on });
    });
  };

  const overRows = (
    on: BranchHead,
    listings: Tracking[],
    of: Pick<Facts, "tracking" | "destination" | "refusal"> | null,
  ) => {
    const noRow = { route: null, renamed: false, keepLocal: null };
    check(on, undefined, of && { ...of, ...noRow });
    // The mark matters only where a push would land on another name: a bare
    // destination there, or an old name git refuses the bare push over.
    const marks =
      of &&
      (of.refusal.pushNameMismatch ||
        (of.destination && of.destination.branch !== "feat"))
        ? [false, true]
        : [false];
    for (const listedAs of listings)
      for (const listedRoute of routesFor(listedAs))
        for (const renamedFromUpstream of otherNamed(listedAs)
          ? [false, true]
          : [false])
          for (const keepLocal of marks) {
            const matching = listedAs === of?.tracking;
            check(
              on,
              rowOf(headOn("feat"), {
                ...listedAs,
                ...listedRoute.fields,
                renamedFromUpstream,
                keepLocal,
              }),
              of && {
                ...of,
                route: matching ? listedRoute : null,
                renamed: matching && renamedFromUpstream,
                keepLocal,
              },
            );
          }
  };
  type Refusal = Pick<
    BranchHead,
    "pushNameMismatch" | "upstreamIsRemoteDefault"
  >;
  const ACCEPTED: Refusal = {
    pushNameMismatch: false,
    upstreamIsRemoteDefault: null,
  };
  const REFUSALS: Refusal[] = [null, false, true].map((isDefault) => ({
    pushNameMismatch: true,
    upstreamIsRemoteDefault: isDefault,
  }));
  // The status reads no destination for an untracked branch.
  for (const tracking of TRACKINGS)
    for (const destination of tracking.upstream === null
      ? [null]
      : [null, ...DESTS])
      for (const refusal of destination === null && otherNamed(tracking)
        ? [ACCEPTED, ...REFUSALS]
        : [ACCEPTED]) {
        const local = tracking.upstreamRemote === ".";
        const on = headOn("feat", {
          upstream: tracking.upstream,
          upstreamGone: tracking.upstreamGone,
          upstreamRemote: local ? null : tracking.upstreamRemote,
          upstreamBranch: local
            ? null
            : upstreamBranchName(tracking.upstreamRemoteRef),
          pushRemote: destination?.remote ?? null,
          pushBranch: destination?.branch ?? null,
          ...refusal,
        });
        overRows(on, [tracking, LAGGING], { tracking, destination, refusal });
      }
  overRows(headOn(null), TRACKINGS, null);
  expect(wrong).toEqual([]);
  // A row has 4 routes, twice over where it can say renamed: 8 for the lagging row
  // and the 2 other-named trackings, 4 for the 13 others, and all twice over (kept
  // local or not) beside the 2 destinations under another name and the 3 refusals.
  // With the no-row case: untracked 13, each other-named tracking 3 x 17 + 5 x 33,
  // each of the other 12 3 x 13 + 2 x 25, a detached head 1 + 2 x 8 + 13 x 4.
  expect(combinations).toBe(13 + 2 * 216 + 12 * 89 + 69);
});

it("a branch pushed to its own name doesn't wait for the branch list", async () => {
  vi.mocked(gitBranches).mockReturnValue(new Promise(() => undefined));
  vi.mocked(forgePrsForBranch).mockResolvedValue([pr(847)]);
  const client = renderSwitcher();
  expect(drawn(await shownLine())).toBe("#847");
  expect(client.getQueryData(repoKeys.branches(REPO))).toBeUndefined();
});

it("an origin change drops the old origin's number at once, and a failed read brings none back", async () => {
  let fail: (e: unknown) => void = () => undefined;
  vi.mocked(gitRemoteSetUrl).mockResolvedValue(undefined as never);
  vi.mocked(forgePrsForBranch)
    .mockResolvedValueOnce([pr(847)])
    .mockReturnValue(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
  let setUrl: ReturnType<typeof useSetRemoteUrl> | undefined;
  function Writer() {
    setUrl = useSetRemoteUrl(REPO);
    return null;
  }
  const client = renderSwitcher(<Writer />);
  await shownLine();
  await act(() => setUrl?.mutateAsync({ name: "origin", url: "u" }));
  // Only the drop can clear it: the replacement read stays pending until `fail`.
  await waitFor(() => expect(line()).toBeNull());
  await waitFor(() => expect(forgePrsForBranch).toHaveBeenCalledTimes(2));
  await act(async () => fail({ kind: "gh", message: "down" }));
  await settledRead(client, prsKey("feat"), "error");
  await expectPlain();
});

describe("origin changed outside the app", () => {
  const MOVED = prsKey("feat", "github/example.test/o/moved");
  /** The status names another repository on its next read. */
  async function moved(client: QueryClient) {
    status = forge({ repo: "o/moved" });
    await act(() => client.refetchQueries({ queryKey: FORGE_KEY }));
  }

  // Control: drop the hosted repository at the header's lookup; first failure:
  // #847 still shows.
  it("drops the old repository's number when the new one's lookup fails", async () => {
    vi.mocked(forgePrsForBranch).mockResolvedValue([pr(847)]);
    const client = renderSwitcher();
    await shownLine();
    vi.mocked(forgePrsForBranch).mockRejectedValue({
      kind: "gh",
      message: "down",
    });
    await moved(client);
    await waitFor(() => expect(line()).toBeNull());
    await settledRead(client, MOVED, "error");
    await expectPlain();
  });

  it("shows the new repository's number", async () => {
    vi.mocked(forgePrsForBranch).mockResolvedValue([pr(847)]);
    const client = renderSwitcher();
    await shownLine();
    vi.mocked(forgePrsForBranch).mockResolvedValue([pr(12)]);
    await moved(client);
    await waitFor(() => expect(drawn(line() as HTMLElement)).toBe("#12"));
  });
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
  const mount = (extra: ReactNode = null) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <Watched />
        {extra}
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
  /** The forge moves on and the next poll sees it; null rows leave the lookup's
   *  answers to the test. */
  async function nextPoll(
    client: QueryClient,
    rows: PrInfo[] | null,
    poll: PrPollInfo[],
  ) {
    if (rows) vi.mocked(forgePrsForBranch).mockResolvedValue(rows);
    vi.mocked(forgePrPoll).mockResolvedValue(poll);
    await act(() => client.refetchQueries({ queryKey: POLL_KEY }));
    // react-query notifies on a timer, so the poll's effect runs after the read.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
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

  it.each<[string, Partial<PrPollInfo>]>([
    ["checks", { checksState: "SUCCESS" }],
    ["the comment count", { commentCount: 3 }],
  ])(
    "re-reads nothing on the priming poll, or when only %s moved",
    async (_, moved) => {
      const client = await primed([pr(847)], [polled(847)]);
      await shownLine();
      expect(forgePrsForBranch).toHaveBeenCalledTimes(1);
      await nextPoll(client, [pr(847)], [polled(847, moved)]);
      expect(client.getQueryState(prsKey("feat"))?.isInvalidated).toBe(false);
      expect(forgePrsForBranch).toHaveBeenCalledTimes(1);
    },
  );

  /** Another by-branch lookup in the same repository, kept observed. */
  function Lookup({ branch }: { branch: string }) {
    usePrsForBranch(REPO, branch, true, "origin", HOSTED);
    return null;
  }
  const asks = (branch: string) =>
    vi.mocked(forgePrsForBranch).mock.calls.filter(([, b]) => b === branch)
      .length;
  /** `feat`'s lookup and `other`'s, both answered from `rows` and observed. */
  async function primedBoth(
    rows: Record<string, PrInfo[]>,
    poll: PrPollInfo[],
  ) {
    vi.mocked(forgePrsForBranch).mockImplementation(
      async (_repo, branch) => rows[branch] ?? [],
    );
    vi.mocked(forgePrPoll).mockResolvedValue(poll);
    const client = mount(<Lookup branch="other" />);
    for (const key of [prsKey("feat"), prsKey("other"), POLL_KEY])
      await settledRead(client, key);
    expect([asks("feat"), asks("other")]).toEqual([1, 1]);
    return client;
  }

  it("re-reads only the lookup of the branch whose request changed", async () => {
    const other = { headRefName: "other" };
    const client = await primedBoth({ feat: [pr(847)] }, [
      polled(847),
      polled(12, other),
    ]);
    await nextPoll(client, null, [
      polled(847),
      polled(12, { ...other, state: "MERGED" }),
    ]);
    expect([asks("feat"), asks("other")]).toEqual([1, 2]);
  });

  it("re-reads every lookup when the changed request's head has no name", async () => {
    const client = await primedBoth({ feat: [pr(847)] }, [
      polled(12, { headRefName: "" }),
    ]);
    await nextPoll(client, null, [
      polled(12, { headRefName: "", state: "MERGED" }),
    ]);
    expect([asks("feat"), asks("other")]).toEqual([2, 2]);
  });

  it("re-reads the old name's lookup when a request's head was renamed on the forge", async () => {
    const client = await primed([pr(847)], [polled(847)]);
    await shownLine();
    await nextPoll(client, [], [polled(847, { headRefName: "moved" })]);
    expect(asks("feat")).toBe(2);
    await waitFor(() => expect(line()).toBeNull());
  });

  // Control: drop the old name from the poll's re-read; first failure: the old
  // name is asked once.
  it("a rename seen while the old name's first lookup is pending never lands its older answer", async () => {
    const answers: ((rows: PrInfo[]) => void)[] = [];
    vi.mocked(forgePrsForBranch).mockImplementation(
      () => new Promise((resolve) => answers.push(resolve)),
    );
    vi.mocked(forgePrPoll).mockResolvedValue([polled(847)]);
    const client = mount();
    await waitFor(() => expect(asks("feat")).toBe(1));
    await settledRead(client, POLL_KEY);
    await nextPoll(client, null, [polled(847, { headRefName: "moved" })]);
    expect(asks("feat")).toBe(2);
    await act(async () => answers[0]([pr(847)]));
    await expectPlain();
    await act(async () => answers[1]([]));
    await settledRead(client, prsKey("feat"));
    await expectPlain();
  });

  it("re-reads a lookup under another name that holds the changed request", async () => {
    const old = { headRefName: "old" };
    const client = await primedBoth({ feat: [pr(847)], other: [pr(12, old)] }, [
      polled(847),
      polled(12, old),
    ]);
    await nextPoll(client, null, [
      polled(847),
      polled(12, { ...old, title: "Renamed" }),
    ]);
    expect([asks("feat"), asks("other")]).toEqual([1, 2]);
  });

  it("a merge seen while the first lookup is pending never lands its older answer, for a caller awaiting it too", async () => {
    const answers: ((rows: PrInfo[]) => void)[] = [];
    vi.mocked(forgePrsForBranch).mockImplementation(
      () => new Promise((resolve) => answers.push(resolve)),
    );
    vi.mocked(forgePrPoll).mockResolvedValue([polled(847)]);
    let lookup: ReturnType<typeof usePrsForBranch> | undefined;
    // Create PR's read: its key names no hosted repository, so the header's
    // lookup is a second one.
    function Caller() {
      lookup = usePrsForBranch(REPO, "feat", true, "origin");
      return null;
    }
    const client = mount(<Caller />);
    await waitFor(() => expect(forgePrsForBranch).toHaveBeenCalledTimes(2));
    await settledRead(client, POLL_KEY);
    const awaited = lookup?.refetch({ cancelRefetch: false });
    expect(forgePrsForBranch).toHaveBeenCalledTimes(2);
    await nextPoll(client, null, [polled(847, { state: "MERGED" })]);
    // The older answers first, then the replacements', each on its own turn: a
    // caller let go early reads no rows at all.
    await act(async () => {
      for (const answer of answers.slice(0, 2)) answer([pr(847)]);
    });
    await expectPlain();
    await act(async () => {
      for (const answer of answers.slice(2)) answer([]);
    });
    expect((await awaited)?.data).toEqual([]);
    expect(client.getQueryData(prsKey("feat"))).toEqual([]);
    expect(forgePrsForBranch).toHaveBeenCalledTimes(4);
    await expectPlain();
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
