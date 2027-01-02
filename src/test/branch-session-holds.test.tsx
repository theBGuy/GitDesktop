import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
import type { SessionSummary } from "@/features/agent/contract";
import { useAgentStore } from "@/features/agent/store";
import { BranchSwitcher } from "@/features/repository/BranchSwitcher";
import { branchSessionNow } from "@/features/repository/session-branch";
import {
  forgeStatus,
  getSecret,
  gitBranchDivergence,
  gitBranches,
  gitBranchRewriteStatus,
  gitCheckoutBranch,
  gitDefaultBranch,
  gitKeepLocalHookStatus,
  gitRemoteBranches,
  gitRemotes,
  gitStashCount,
  gitStatus,
  gitUpdateBranchFrom,
  readRepoBranchRules,
} from "@/lib/git/api";
import type { Branch, BranchHead } from "@/lib/git/types";
import { listUserWorktrees } from "@/lib/git/worktree";
import { listLocalPrs } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { listSessions, openSentence } from "./branch-sessions";
import { summary } from "./fixtures/agent/summaries";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStatus: vi.fn(),
  gitBranches: vi.fn(),
  gitBranchDivergence: vi.fn(),
  gitRemotes: vi.fn(),
  gitRemoteBranches: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitStashCount: vi.fn(),
  readRepoBranchRules: vi.fn(),
  forgeStatus: vi.fn(),
  getSecret: vi.fn(),
  gitKeepLocalHookStatus: vi.fn(),
  gitOpState: vi.fn(() => new Promise(() => undefined)),
  gitCheckoutBranch: vi.fn(),
  gitUpdateBranchFrom: vi.fn(),
  gitBranchRewriteStatus: vi.fn(),
  gitBranchTips: vi.fn(async () => ({})),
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

const REPO = "C:/repos/sessions";

Element.prototype.scrollIntoView ??= () => undefined;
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
  expect(unmockedCommands).toEqual([]);
});

const branchRow = (name: string, over: Partial<Branch> = {}): Branch => ({
  name,
  isCurrent: false,
  upstream: null,
  lastCommitDate: "2026-11-01T10:00:00Z",
  archived: false,
  upstreamAhead: 0,
  upstreamBehind: 0,
  upstreamGone: false,
  upstreamRemote: null,
  upstreamRemoteRef: null,
  keepLocal: false,
  upstreamIsRemoteDefault: false,
  ...over,
});
const HEAD = {
  name: "main",
  detached: false,
  oid: "abcdef0123456789abcdef0123456789abcdef01",
  upstream: null,
  ahead: 0,
  behind: 0,
} as unknown as BranchHead;

let info: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadSettings).mockResolvedValue(structuredClone(DEFAULT_SETTINGS));
  vi.mocked(gitStatus).mockResolvedValue({ branch: HEAD, entries: [] });
  vi.mocked(gitBranches).mockResolvedValue([
    branchRow("main", { isCurrent: true }),
    branchRow("feat", { session: "s1" }),
    branchRow("plain"),
  ]);
  vi.mocked(gitRemotes).mockResolvedValue([]);
  vi.mocked(gitRemoteBranches).mockResolvedValue([]);
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitBranchDivergence).mockResolvedValue([]);
  vi.mocked(gitStashCount).mockResolvedValue(0);
  vi.mocked(readRepoBranchRules).mockResolvedValue(null);
  vi.mocked(getSecret).mockResolvedValue(null);
  vi.mocked(forgeStatus).mockImplementation(() => new Promise(() => undefined));
  vi.mocked(gitKeepLocalHookStatus).mockImplementation(
    () => new Promise(() => undefined),
  );
  vi.mocked(listLocalPrs).mockResolvedValue([]);
  vi.mocked(listUserWorktrees).mockResolvedValue([]);
  vi.mocked(gitCheckoutBranch).mockResolvedValue(undefined);
  info = vi.spyOn(toast, "info");
  useUiStore.setState({ repoPath: REPO });
});
afterEach(() => info.mockRestore());

const rowOf = (name: string) =>
  waitFor(() => {
    const row = document.querySelector<HTMLElement>(`[data-row="${name}"]`);
    if (!row) throw new Error(`no row ${name}`);
    return row;
  });

async function openMenu() {
  const user = userEvent.setup();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <BranchSwitcher repoPath={REPO} />
    </QueryClientProvider>,
  );
  const reopen = async () => {
    await user.click(await screen.findByRole("button", { name: /^main/ }));
    await screen.findByPlaceholderText("Filter branches");
  };
  await reopen();
  return { user, reopen };
}

const session = (over: Partial<SessionSummary> = {}) =>
  summary("s1", { title: "Fix the login", ...over });
const KEPT = session({ kept: true });
const CHIP = "agent session";

describe("switching to a session's branch", () => {
  it("an open session's row checks nothing out", async () => {
    listSessions([session()]);
    const { user } = await openMenu();
    await user.click(await rowOf("feat"));
    expect(info.mock.calls).toEqual([[openSentence("feat", "Fix the login")]]);
    await act(() => new Promise<void>((r) => setTimeout(r, 30)));
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
  });

  it("the refusal leaves a switch that still waits alone", async () => {
    listSessions([session()]);
    let answer = () => undefined as void;
    vi.mocked(listUserWorktrees).mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () => resolve([]);
        }),
    );
    const { user, reopen } = await openMenu();
    await user.click(await rowOf("plain"));
    await reopen();
    await user.click(await rowOf("feat"));
    expect(info).toHaveBeenCalledTimes(1);
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
    vi.mocked(listUserWorktrees).mockResolvedValue([]);
    await act(async () => answer());
    await waitFor(() =>
      expect(vi.mocked(gitCheckoutBranch).mock.calls).toEqual([
        [REPO, "plain"],
      ]),
    );
  });

  it("a kept session's row switches", async () => {
    listSessions([KEPT]);
    const { user } = await openMenu();
    await user.click(await rowOf("feat"));
    await waitFor(() =>
      expect(gitCheckoutBranch).toHaveBeenCalledWith(REPO, "feat"),
    );
    expect(info).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ["a mark the list doesn't hold", () => listSessions([summary("other")])],
    ["a list still read", () => listSessions([session()], "loading")],
    ["a list that couldn't be read", () => listSessions([session()], "failed")],
  ])("%s switches as today, and shows no chip", async (_name, arrange) => {
    arrange();
    const { user } = await openMenu();
    expect(await rowOf("feat")).not.toHaveTextContent(CHIP);
    await user.click(await rowOf("feat"));
    await waitFor(() =>
      expect(gitCheckoutBranch).toHaveBeenCalledWith(REPO, "feat"),
    );
    expect(info).not.toHaveBeenCalled();
  });
});

describe("the menu of a session's branch", () => {
  const FROM_MAIN = "Update from main";
  const FROM_ITS_OWN = "Update from origin/feat";
  const DELETE = "Delete branch…";
  const REASON = " (open in an agent session)";
  const HELD = [FROM_MAIN, FROM_ITS_OWN, DELETE];

  async function rowMenu(over: Partial<Branch> = {}) {
    vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
    vi.mocked(gitBranches).mockResolvedValue([
      branchRow("main", { isCurrent: true }),
      branchRow("feat", {
        session: "s1",
        upstream: "origin/feat",
        upstreamRemote: "origin",
        upstreamRemoteRef: "refs/heads/feat",
        upstreamBehind: 1,
        ...over,
      }),
    ]);
    const { user } = await openMenu();
    fireEvent.contextMenu(await rowOf("feat"));
    await screen.findByRole("menuitem", { name: /^Delete branch…/ });
    const item = (name: string) => screen.getByRole("menuitem", { name });
    return { user, item };
  }

  it("holds what Git refuses while the session is open, and leaves the rest", async () => {
    listSessions([session()]);
    const { item } = await rowMenu();
    for (const name of HELD)
      expect(item(name + REASON)).toHaveAttribute("aria-disabled", "true");
    for (const name of ["Archive", "Rename branch…"])
      expect(item(name)).not.toHaveAttribute("aria-disabled");
  });

  it("holds the reset of a branch whose upstream was rewritten", async () => {
    vi.mocked(gitBranchRewriteStatus).mockResolvedValue({
      patchEqual: 2,
      localOnly: 0,
      remoteOnly: 0,
      upstream: "origin/feat",
      remoteRewritten: true,
      upstreamTip: "b".repeat(40),
      localTip: "a".repeat(40),
    });
    listSessions([session()]);
    await rowMenu({ upstreamAhead: 1 });
    expect(
      await screen.findByRole("menuitem", {
        name: `Reset to origin/feat…${REASON}`,
      }),
    ).toHaveAttribute("aria-disabled", "true");
  });

  it("holds nothing of a kept session's", async () => {
    listSessions([KEPT]);
    const { item } = await rowMenu();
    for (const name of HELD)
      expect(item(name)).not.toHaveAttribute("aria-disabled");
  });

  it.each(HELD)("%s looks again at the press", async (name) => {
    listSessions([session()], "loading");
    const { item } = await rowMenu();
    const press = item(name);
    // Past the render: the item the user presses was painted before the list came.
    const unseen = vi.spyOn(useAgentStore, "getState").mockReturnValue({
      ...useAgentStore.getState(),
      listState: "ready",
    });
    act(() => press.click());
    unseen.mockRestore();
    expect(info.mock.calls).toEqual([[openSentence("feat", "Fix the login")]]);
    await act(() => new Promise<void>((r) => setTimeout(r, 30)));
    expect(screen.queryByRole("dialog", { name: "Delete branch?" })).toBeNull();
    expect(gitUpdateBranchFrom).not.toHaveBeenCalled();
  });
});

describe("the row's chip", () => {
  it("names the session, follows it, and joins the row's name", async () => {
    listSessions([session()]);
    await openMenu();
    const row = await rowOf("feat");
    expect(row).toHaveAccessibleName(/^feat.*agent session/);
    expect(row).not.toHaveAccessibleName(/Fix the login/);
    const chip = () => screen.getByText(CHIP);
    expect(row).toContainElement(chip());
    expect(chip()).toHaveAttribute(
      "title",
      openSentence("feat", "Fix the login"),
    );
    act(() => useAgentStore.setState({ summaries: { s1: KEPT } }));
    expect(chip()).toHaveAttribute(
      "title",
      "The kept agent session “Fix the login” works on this branch.",
    );
    expect(row).toHaveAccessibleName(/agent session ?“Fix the login”/);
    act(() => useAgentStore.setState({ summaries: {} }));
    expect(screen.queryByText(CHIP)).toBeNull();
    expect(await rowOf("plain")).not.toHaveTextContent(CHIP);
  });
});

describe("a mark and the list", () => {
  it.each<[string, string]>([
    ["x".repeat(200), `“${"x".repeat(59)}…”`],
    ['Say "hello"', '“Say "hello"”'],
    ["  ", "“Untitled session”"],
  ])("quotes the title %j as the page does", (title, quoted) => {
    listSessions([session({ title })]);
    expect(branchSessionNow({ session: "s1" })?.title).toBe(quoted);
  });

  it.each([undefined, null, "", "constructor", "s2"])(
    "%j is no session",
    (mark) => {
      listSessions([session()]);
      expect(branchSessionNow({ session: mark })).toBeNull();
    },
  );
});
