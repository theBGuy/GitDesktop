// Create PR from a session's header, and the dialog that names its branch first, over the real
// store and the api that answers when told. What opens next is read from the ui store.
import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ConfirmDialogHost } from "@/components/confirm-dialog-host";
import type { SessionSummary } from "@/features/agent/contract";
import { Header } from "@/features/agent/conversation/Header";
import { AgentDialogsHost } from "@/features/agent/dialogs/AgentDialogsHost";
import { AgentSidebar } from "@/features/agent/list/AgentSidebar";
import { useAgentStore } from "@/features/agent/store";
import { createPull } from "@/features/agent/store/branch-press";
import { useAgentDialogs } from "@/features/agent/store/dialogs";
import { useGoneFolders } from "@/features/agent/store/folders";
import { createAiClient } from "@/lib/ai/client";
import { EMPTY_BRANCH_RULES } from "@/lib/branch-rules/types";
import {
  forgeStatus,
  gitBranchAhead,
  gitBranchDiff,
  gitBranches,
  gitRecentCommits,
  gitRemoteBranches,
  gitRemotes,
  readRepoInstructions,
} from "@/lib/git/api";
import { branchesOptions, remoteBranchesOptions } from "@/lib/git/queries";
import type { ForgeStatus } from "@/lib/git/types";
import { hasEligibleHandler } from "@/lib/hotkeys/handler-registry";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import type { ActionId } from "@/lib/hotkeys/registry";
import type { PrAudit } from "@/lib/pulls/audit";
import { queryClient } from "@/lib/query-client";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useConfirm } from "@/lib/stores/confirm";
import { useUiStore } from "@/lib/stores/ui";
import { type Feed, feedingClient } from "./ai-feed-client";
import {
  callsOf,
  fake,
  freshFake,
  commitsAre as harnessCommitsAre,
  holdFade,
  OF,
  saidIn,
  settle,
  settledAs,
} from "./fixtures/agent/store-harness";
import {
  OTHER_REPO,
  REPO,
  summary,
  worktree,
} from "./fixtures/agent/summaries";

const { settings, audits, asked } = vi.hoisted(() => ({
  settings: { provider: undefined as string | undefined },
  audits: new Map<string, unknown>(),
  asked: [] as unknown[][],
}));
vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
vi.mock("@/features/terminal/session-shells", () => ({
  endSessionShell: async () => undefined,
  releaseFolder: async () => ({
    forget: async () => undefined,
    done: () => undefined,
  }),
}));
vi.mock("@/lib/stores/worktree-removal", () => ({
  certainRemoveRefusal: async () => null,
}));
vi.mock("@/lib/pulls/audit", async (original) => ({
  ...(await original<typeof import("@/lib/pulls/audit")>()),
  usePrAuditByBranch: (...args: unknown[]) => {
    asked.push(args);
    return audits;
  },
}));
vi.mock("@/lib/settings/api", async (original) => ({
  ...(await original<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(async () => ({
    ...structuredClone(DEFAULT_SETTINGS),
    ai: { ...DEFAULT_SETTINGS.ai, provider: "ollama" },
    recentRepos: settings.provider
      ? [{ path: "C:/repos/shop", provider: settings.provider }]
      : [],
  })),
}));
vi.mock("@/lib/settings/queries", async (original) => ({
  ...(await original<typeof import("@/lib/settings/queries")>()),
  useAiEnabled: () => true,
  useAiConfigured: () => true,
}));
vi.mock("@/lib/branch-rules/queries", async (original) => ({
  ...(await original<typeof import("@/lib/branch-rules/queries")>()),
  useEffectiveBranchRules: () => EMPTY_BRANCH_RULES,
}));
vi.mock("@/lib/ai/client", async (original) => ({
  ...(await original<typeof import("@/lib/ai/client")>()),
  createAiClient: vi.fn(),
}));
vi.mock("@/lib/ai/ignore", async (original) => ({
  ...(await original<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: vi.fn(async () => []),
  filterPathsByAiIgnore: vi.fn(async () => ({
    paths: [],
    excluded: 0,
    unreadable: 0,
  })),
}));
vi.mock("@/lib/git/repo-identity", async (original) => ({
  ...(await original<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: async (path: string) => path,
}));
vi.mock("@/lib/git/api", async (original) => ({
  ...(await original<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  gitBranches: vi.fn(),
  gitRemotes: vi.fn(),
  gitRemoteBranches: vi.fn(),
  gitBranchAhead: vi.fn(),
  gitBranchDiff: vi.fn(),
  gitRecentCommits: vi.fn(),
  readRepoInstructions: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: { info: vi.fn(), success: vi.fn(), error: vi.fn() },
}));

const WORDS = { title: "Retry uploads", description: "Three times." };
const TIP = "c".repeat(40);
const NAMED = "fix/upload";
/** Of the branch with a name of the user's, unless `change` says otherwise. */
const commitsAre = (change: Parameters<typeof harnessCommitsAre>[0]) =>
  harnessCommitsAre(change && { branch: NAMED, ...change });
const done = (branch: string, more: object = {}) => ({
  branch,
  head: TIP,
  joined: false,
  warning: null,
  ...more,
});

const status = (over: Partial<ForgeStatus>): ForgeStatus => ({
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "me/shop",
  host: "github.com",
  login: "me",
  capabilities: {} as ForgeStatus["capabilities"],
  implemented: { mrCreate: true } as ForgeStatus["implemented"],
  ...over,
});
const OUT = { authenticated: false, login: null };
/** What the backend answers when gh is missing or signed out, or for a host nobody knows. */
const NO_PROVIDER: Partial<ForgeStatus> = {
  provider: null,
  repo: null,
  host: null,
  implemented: { mrCreate: false } as ForgeStatus["implemented"],
};

/** Its work is in its commits. */
const CLEAN = { files: 0, additions: 0, deletions: 0 };
const session = (change: Partial<SessionSummary> = {}) =>
  summary("a", {
    title: "Retry failed uploads",
    changes: CLEAN,
    workspace: { ...worktree("a"), base: "a".repeat(40) },
    ...change,
  });
const named = (change: Partial<SessionSummary> = {}) =>
  session({ workspace: { ...worktree("a"), branch: NAMED }, ...change });
const upsert = (...sessions: SessionSummary[]) =>
  useAgentStore.setState(({ summaries }) => ({
    summaries: {
      ...summaries,
      ...Object.fromEntries(sessions.map((one) => [one.id, one])),
    },
  }));

const LOCALS = [
  { name: "main", upstream: "origin/main", upstreamGone: false },
  { name: "develop", upstream: null, upstreamGone: false },
  { name: "gd/session/a", upstream: null, upstreamGone: false },
];
const branchesAre = (...more: object[]) =>
  vi.mocked(gitBranches).mockResolvedValue([...LOCALS, ...more] as never);

// Its first load can take longer than a query waits.
beforeAll(() => import("@/features/agent/dialogs/AgentDialogs"));

let feeds: Feed[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  feeds = [];
  settings.provider = undefined;
  audits.clear();
  asked.length = 0;
  queryClient.clear();
  Object.assign(fake, freshFake());
  fake.answers = {};
  // What commits what is left over is a write like the others here.
  fake.settles = undefined;
  commitsAre({ words: WORDS, only: WORDS });
  useUiStore.setState({
    repoPath: REPO,
    repoName: "shop",
    repoTab: "agent",
    view: "repo",
    localPrCreate: null,
    forgePrCreate: null,
  });
  useAgentStore.setState({
    summaries: {},
    open: {},
    busy: {},
    activeId: "a",
    sideId: null,
  });
  useConfirm.setState((s) => ({
    request: null,
    closesCompleted: s.closesCompleted + 1,
  }));
  useAgentDialogs.setState((s) => ({
    dialog: null,
    isSubmitting: false,
    closes: s.closes + 1,
  }));
  useGoneFolders.setState({ paths: new Set() });
  branchesAre({ name: NAMED, upstream: null, upstreamGone: false });
  vi.mocked(forgeStatus).mockResolvedValue(status({}));
  vi.mocked(gitRemotes).mockResolvedValue(["origin", "team/fork"]);
  vi.mocked(gitRemoteBranches).mockResolvedValue([]);
  vi.mocked(gitBranchAhead).mockResolvedValue([
    { subject: "Retry uploads" },
  ] as never);
  vi.mocked(gitRecentCommits).mockResolvedValue([]);
  vi.mocked(readRepoInstructions).mockResolvedValue(null as never);
  vi.mocked(gitBranchDiff).mockResolvedValue({
    text: "diff --git a/a.ts b/a.ts\n+x\n",
    truncated: false,
    files: [{ path: "a.ts", additions: 1, deletions: 0 }],
    excludedFiles: 0,
    unreadableFiles: 0,
  } as never);
  vi.mocked(createAiClient).mockImplementation(async () =>
    feedingClient(
      () => undefined,
      (feed) => void feeds.push(feed),
    ),
  );
});
afterEach(() => {
  act(() => useAgentDialogs.setState({ dialog: null, isSubmitting: false }));
});

function Page({ narrow }: { narrow: boolean }) {
  const one = useAgentStore((s): SessionSummary | undefined => s.summaries.a);
  return (
    <>
      <div data-agent-screen="" tabIndex={-1}>
        {one && <Header repoPath={REPO} summary={one} narrow={narrow} />}
        <textarea
          data-agent-composer-input=""
          aria-label="Message"
          readOnly={one?.kept}
        />
      </div>
      <AgentDialogsHost />
      <ConfirmDialogHost />
    </>
  );
}

/** The session's header, once every read behind it has answered. */
async function draw(one: SessionSummary, { narrow = false } = {}) {
  upsert(one);
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={queryClient}>
      <Page narrow={narrow} />
    </QueryClientProvider>,
  );
  await act(async () => {
    await settle();
    await new Promise((resolve) => setTimeout(resolve));
  });
  return user;
}
type User = Awaited<ReturnType<typeof draw>>;

const trigger = () => screen.getByRole("button", { name: "Create PR" });
const noTrigger = () =>
  expect(screen.queryByRole("button", { name: "Create PR" })).toBeNull();
const items = async () =>
  (await screen.findAllByRole("menuitem")).map((one) => one.textContent);
const pick = async (user: User, name: string | RegExp) => {
  await user.click(trigger());
  await user.click(await screen.findByRole("menuitem", { name }));
};
const GITHUB = "GitHub pull request";
const LOCAL = "Local pull request";

const dialog = () =>
  screen.queryByRole("dialog", { name: "Name the branch first" });
const button = (name: string) => screen.getByRole("button", { name });
const nameField = () => screen.getByLabelText("Branch name");
const title = () => screen.findByLabelText("Commit title");
/** Opens the dialog by the forge's way, or the local one. */
async function openName(
  one = session(),
  way = GITHUB,
  options?: Parameters<typeof draw>[1],
) {
  const user = await draw(one, options);
  await pick(user, way);
  await waitFor(() => expect(dialog()).not.toBeNull());
  return user;
}
async function goOn(user: User, times = 1) {
  await waitFor(() =>
    expect(button("Continue")).not.toHaveAttribute("aria-disabled", "true"),
  );
  await user.click(button("Continue"));
  await waitFor(() => expect(namings()).toHaveLength(times));
}
const namings = () => callsOf("setSessionBranch").map(({ args }) => args);
const answer = (at: number, how: "resolve" | "reject", value: unknown) =>
  act(async () => {
    await callsOf("setSessionBranch")[at][how](value);
    await settle();
  });
const forgeSeed = () => useUiStore.getState().forgePrCreate;
const localSeed = () => useUiStore.getState().localPrCreate;
const opened = (seed: () => object | null) =>
  waitFor(() => expect(seed()).not.toBeNull());
/** Long enough for anything that still had a mind to open. */
const wait = () =>
  act(async () => {
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await settle();
  });

describe("the ways it offers", () => {
  it.each<[string, Partial<ForgeStatus>, string]>([
    ["GitHub", {}, "GitHub pull request"],
    ["GitLab", { provider: "gitlab" }, "GitLab merge request"],
    ["Bitbucket", { provider: "bitbucket" }, "Bitbucket pull request"],
    [
      "gh missing",
      { ...OUT, ...NO_PROVIDER, installed: false },
      "Remote pull request (not connected)",
    ],
    [
      "gh signed out",
      { ...OUT, ...NO_PROVIDER },
      "Remote pull request (not connected)",
    ],
    ["a host nobody knows", NO_PROVIDER, "Remote pull request (not connected)"],
    [
      "glab signed out",
      { ...OUT, provider: "gitlab" },
      "GitLab merge request (not signed in)",
    ],
    [
      "glab missing",
      { ...OUT, provider: "gitlab", installed: false },
      "GitLab merge request (CLI not installed)",
    ],
    [
      "Bitbucket not connected",
      { ...OUT, provider: "bitbucket" },
      "Bitbucket pull request (not connected)",
    ],
  ])("names the host's and the local one: %s", async (_, over, label) => {
    vi.mocked(forgeStatus).mockResolvedValue(status(over));
    const user = await draw(named());
    await user.click(trigger());
    expect(await items()).toEqual([label, LOCAL]);
    const [host, local] = screen.getAllByRole("menuitem");
    if (label.endsWith(")"))
      expect(host).toHaveAttribute("aria-disabled", "true");
    else expect(host).not.toHaveAttribute("aria-disabled", "true");
    await user.click(local);
    await waitFor(() => expect(namings()).toEqual([["a", {}]]));
    await answer(0, "resolve", done(NAMED));
    await opened(localSeed);
  });

  it.each<[string, string | undefined, string]>([
    ["nothing is known of it", undefined, "Remote pull request"],
    ["it was GitLab before", "gitlab", "GitLab merge request"],
  ])(
    "waits for the host, and the local one doesn't: %s",
    async (_, saved, label) => {
      settings.provider = saved;
      vi.mocked(forgeStatus).mockReturnValue(new Promise(() => undefined));
      const user = await draw(named());
      await user.click(trigger());
      expect(await items()).toEqual([`${label} (checking the host)`, LOCAL]);
    },
  );

  it("says that the host wasn't reached", async () => {
    vi.mocked(forgeStatus).mockRejectedValue(new Error("offline"));
    const user = await draw(named());
    await waitFor(
      async () => {
        await user.click(trigger());
        expect(await items()).toEqual([
          "Remote pull request (host not reached)",
          LOCAL,
        ]);
      },
      { timeout: 4000 },
    );
  });

  it.each<[string, () => void]>([
    [
      "the repository has no remote",
      () => vi.mocked(gitRemotes).mockResolvedValue([]),
    ],
    [
      "the app can't create one on its host",
      () =>
        vi.mocked(forgeStatus).mockResolvedValue(
          status({
            provider: "bitbucket",
            implemented: { mrCreate: false } as ForgeStatus["implemented"],
          }),
        ),
    ],
  ])("is the local one alone, without a menu, when %s", async (_, before) => {
    before();
    const user = await draw(named({ kept: true }));
    expect(trigger()).not.toHaveAttribute("aria-haspopup");
    await user.click(trigger());
    await opened(localSeed);
  });

  it("says what its items create in the narrow menu", async () => {
    const user = await draw(named(), { narrow: true });
    await user.click(button("More actions"));
    expect(await items()).toEqual([
      "Discard",
      "Keep",
      "Create GitHub pull request",
      "Create local pull request",
      "Rename branch",
    ]);
    await user.click(
      screen.getByRole("menuitem", { name: "Create local pull request" }),
    );
    await waitFor(() => expect(namings()).toEqual([["a", {}]]));
  });
});

describe("its menu when a hold comes while it is open", () => {
  it.each<[string, () => void, string]>([
    [
      "a press on the session runs",
      () => useAgentStore.setState({ busy: { a: "keep" } }),
      "keeping",
    ],
    [
      "another window has it",
      () => upsert(named({ heldElsewhere: true })),
      "open in another window",
    ],
  ])("creates nothing once %s", async (_, holds, why) => {
    const user = await draw(named());
    await user.click(trigger());
    expect(await items()).toEqual([GITHUB, LOCAL]);
    act(holds);
    expect(await items()).toEqual([`${GITHUB} (${why})`, `${LOCAL} (${why})`]);
    for (const item of screen.getAllByRole("menuitem")) {
      expect(item).toHaveAttribute("aria-disabled", "true");
      await user.click(item);
    }
    await wait();
    expect([namings(), localSeed(), forgeSeed()]).toEqual([[], null, null]);
  });
});

describe("its key", () => {
  const press = () => act(async () => void dispatchAction("agent-create-pr"));

  it.each([
    ["the host's", {}, false, GITHUB],
    ["the local one where that is held", OUT, false, LOCAL],
    ["the host's in the narrow menu", {}, true, "Create GitHub pull request"],
  ])("opens the menu on %s", async (_, over, narrow, name) => {
    vi.mocked(forgeStatus).mockResolvedValue(status(over));
    const user = await draw(named(), { narrow });
    await press();
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name })).toHaveFocus(),
    );
    expect(namings()).toEqual([]);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await press();
    await screen.findByRole("menu");
  });

  it("forgets what it asked for once the button has gone", async () => {
    await draw(named());
    await press();
    await screen.findByRole("menu");
    audits.set(NAMED, { state: "open", label: "#128" });
    act(() => upsert(named({ costUsd: 1 })));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    audits.clear();
    act(() => upsert(named({ costUsd: 2 })));
    trigger();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("is the local door where there is no menu", async () => {
    vi.mocked(gitRemotes).mockResolvedValue([]);
    await draw(named({ kept: true }));
    await press();
    await opened(localSeed);
  });

  it("says why it is held, once", async () => {
    await draw(named({ phase: "running", changes: { ...CLEAN, files: 1 } }));
    await press();
    expect(vi.mocked(toast.info).mock.calls).toEqual([
      ["The agent is still working."],
    ]);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("when it shows", () => {
  const remote = (
    state: PrAudit["state"],
    headSha: string | null = null,
  ): PrAudit => ({
    state,
    label: "#128",
    pull: { kind: "remote", number: 128, lens: "origin", headSha },
  });
  const local = (state: PrAudit["state"]): PrAudit => ({
    state,
    label: "local",
    pull: { kind: "local", id: "l", headSha: null },
  });

  it.each<[string, PrAudit, boolean]>([
    ["hides Create PR under an open pull request", remote("open"), false],
    ["hides it under a draft", remote("draft"), false],
    ["hides it under an open local one", local("open"), false],
    [
      "hides it once that was merged with the newest commit",
      remote("merged", TIP),
      false,
    ],
    [
      "hides it for a commit named by a short id",
      remote("merged", TIP.slice(0, 12)),
      false,
    ],
    [
      "offers it again for commits after the merge",
      remote("merged", "d".repeat(40)),
      true,
    ],
    [
      "offers it again after one was closed with an older commit",
      remote("closed", "d".repeat(40)),
      true,
    ],
    ["offers it again when nobody knows the commit", remote("merged"), true],
    [
      "offers Create PR again after a local pull request was merged",
      local("merged"),
      true,
    ],
    ["offers it again after a local one was closed", local("closed"), true],
  ])("%s", async (_, audit, shows) => {
    audits.set(NAMED, audit);
    await draw(named());
    if (shows) trigger();
    else noTrigger();
    act(() => upsert(named({ kept: true })));
    await wait();
    if (shows) trigger();
    else noTrigger();
  });

  it("waits for the newest commit before it comes back", async () => {
    fake.answers = {};
    audits.set(NAMED, remote("merged", "d".repeat(40)));
    await draw(named({ kept: true }));
    noTrigger();
    commitsAre({ tip: TIP });
    await act(() =>
      callsOf("sessionCommits")[0].resolve(fake.answers.sessionCommits),
    );
    await waitFor(trigger);
  });

  it.each<[string, SessionSummary, object | null]>([
    ["has no changes", session(), { all: 0, count: 0, only: null }],
    [
      "has no folder",
      session({ workspace: { ...worktree("a"), mode: "none" } }),
      null,
    ],
    [
      "is only partly there",
      session({ removingSince: 1, removingBy: "keep" }),
      {},
    ],
  ])("offers none for a session that %s", async (_, one, commits) => {
    commitsAre(commits);
    await draw(one);
    await wait();
    noTrigger();
  });

  it("looks for one of the branch, in the fork's parent too, once it has a name or is kept", async () => {
    await draw(session());
    expect(asked.at(-1)).toEqual([REPO, false, { parentOf: "gd/session/a" }]);
    act(() => upsert(named()));
    expect(asked.at(-1)).toEqual([REPO, true, { parentOf: NAMED }]);
    act(() => upsert(session({ kept: true })));
    expect(asked.at(-1)).toEqual([REPO, true, { parentOf: "gd/session/a" }]);
  });

  it("leads the buttons in Keep's place", async () => {
    branchesAre({
      name: NAMED,
      upstream: `origin/${NAMED}`,
      upstreamGone: false,
      upstreamRemote: "origin",
      upstreamAhead: 0,
    });
    await draw(named());
    expect(trigger()).toHaveClass("bg-primary");
    expect(button("Keep")).not.toHaveClass("bg-primary");
    act(() => audits.set(NAMED, remote("open")));
    act(() => upsert(named({ costUsd: 1 })));
    noTrigger();
    expect(button("Keep")).toHaveClass("bg-primary");
  });

  const RUNS = "Something the agent started is still running. Stop it first.";
  it.each<[string, object, string | null]>([
    [
      "holds Create PR while something still runs and nothing is committed",
      { all: 0, count: 0, only: null },
      RUNS,
    ],
    ["offers it beside that with a commit", {}, null],
  ])("%s", async (_, commits, why) => {
    commitsAre(commits);
    await draw(
      named({ background: true, changes: undefined, notCommitted: "no" }),
    );
    if (why === null)
      expect(trigger()).not.toHaveAttribute("aria-disabled", "true");
    else expect(trigger()).toHaveAccessibleDescription(why);
  });
});

describe("a branch that has its name", () => {
  it("is found and committed first, then opens the host's dialog with its one commit's words", async () => {
    const user = await draw(named());
    await pick(user, GITHUB);
    await waitFor(() => expect(namings()).toEqual([["a", {}]]));
    expect(useAgentStore.getState().busy).toEqual({ a: "name" });
    expect(trigger()).toHaveAccessibleDescription("Updating the branch…");
    expect(forgeSeed()).toBeNull();
    await answer(0, "resolve", done(NAMED));
    await opened(forgeSeed);
    expect(dialog()).toBeNull();
    expect(forgeSeed()).toStrictEqual({
      head: NAMED,
      base: undefined,
      parentBase: undefined,
      title: "Retry uploads",
      body: "Three times.",
      creates: true,
    });
    expect(useAgentStore.getState().busy).toEqual({});
    expect(useUiStore.getState().repoTab).toBe("agent");
  });

  it("has nothing to write once it is kept", async () => {
    const user = await draw(named({ kept: true }));
    await pick(user, LOCAL);
    await opened(localSeed);
    expect(namings()).toEqual([]);
  });

  const NOT_BACK =
    "This session's commits aren't back on its branch yet, so no pull request was started. Resume the session first.";
  it.each([GITHUB, LOCAL])(
    "opens nothing while its commits aren't back on it, and says why: %s",
    async (way) => {
      commitsAre({ setAside: true });
      const user = await draw(named({ kept: true }));
      await pick(user, way);
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      await wait();
      expect(vi.mocked(toast.error).mock.calls).toEqual([[NOT_BACK]]);
      expect([forgeSeed(), localSeed(), namings()]).toEqual([null, null, []]);
      commitsAre({ setAside: false });
      await pick(user, way);
      await opened(way === LOCAL ? localSeed : forgeSeed);
      expect(toast.error).toHaveBeenCalledOnce();
    },
  );

  it("opens nothing for those after it got its name either", async () => {
    const user = await openName(session({ kept: true }));
    await goOn(user);
    const branch = "retry-failed-uploads";
    branchesAre({ name: branch, upstream: null, upstreamGone: false });
    commitsAre({ branch, setAside: true });
    await answer(0, "resolve", done(branch));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    await wait();
    expect(vi.mocked(toast.error).mock.calls).toEqual([[NOT_BACK]]);
    expect([dialog(), forgeSeed()]).toEqual([null, null]);
  });

  it("says why it couldn't be prepared, and opens nothing", async () => {
    const user = await draw(named());
    await pick(user, GITHUB);
    await waitFor(() => expect(namings()).toHaveLength(1));
    const reads = callsOf("sessionCommits").length;
    fake.answers = {};
    void callsOf("setSessionBranch")[0].reject({
      kind: "command",
      message: "It is on another branch.",
    });
    // Read again after a failure too.
    await waitFor(() =>
      expect(callsOf("sessionCommits").length).toBeGreaterThan(reads),
    );
    await act(() => callsOf("sessionCommits").at(-1)?.reject());
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    await wait();
    expect(forgeSeed()).toBeNull();
    expect(useAgentStore.getState().busy).toEqual({});
  });

  it("goes by the name that the engine found", async () => {
    branchesAre({ name: "moved", upstream: null, upstreamGone: false });
    commitsAre({ branch: "moved" });
    const user = await draw(named());
    await pick(user, LOCAL);
    await waitFor(() => expect(namings()).toHaveLength(1));
    await answer(0, "resolve", done("moved", { warning: "A note." }));
    await opened(localSeed);
    expect(localSeed()?.defaultHead).toBe("moved");
    expect(toast.info).toHaveBeenCalledWith("A note.");
  });

  it.each<[string, object | null]>([
    ["the read of its commits finds", { branch: "moved" }],
    ["the branch list has its mark on", null],
    ["the list has its mark on, whatever the read says", {}],
  ])(
    "goes by the name that %s once it is kept, not by a new branch of the old one",
    async (_, commits) => {
      commitsAre(commits);
      const user = await draw(named({ kept: true }));
      branchesAre(
        { name: NAMED, upstream: `origin/${NAMED}`, upstreamGone: false },
        { name: "moved", upstream: null, upstreamGone: false, session: "a" },
      );
      await pick(user, GITHUB);
      await opened(forgeSeed);
      expect(forgeSeed()).toMatchObject({ head: "moved", creates: true });
    },
  );

  it.each<[string, object | null, string, boolean]>([
    ["the old one was set aside in its folder", {}, NAMED, false],
    ["the engine finds another name", { branch: "moved" }, "moved", true],
    ["the engine can't answer", null, NAMED, false],
  ])(
    "goes by the engine while the session is open, whatever has the mark: %s",
    async (_, commits, head, creates) => {
      const user = await draw(named());
      await pick(user, GITHUB);
      await waitFor(() => expect(namings()).toHaveLength(1));
      commitsAre(commits);
      branchesAre(
        { name: NAMED, upstream: `origin/${NAMED}`, upstreamGone: false },
        { name: "moved", upstream: null, upstreamGone: false, session: "a" },
      );
      await answer(0, "resolve", done(NAMED));
      await opened(forgeSeed);
      expect(forgeSeed()).toMatchObject({ head, creates });
    },
  );

  it("reads the branch list once the engine has answered", async () => {
    const user = await draw(named({ kept: true }));
    await wait();
    fake.answers = {};
    const asks = callsOf("sessionCommits").length;
    const reads = vi.mocked(gitBranches).mock.calls.length;
    await pick(user, GITHUB);
    await waitFor(() =>
      expect(callsOf("sessionCommits")).toHaveLength(asks + 1),
    );
    await wait();
    expect(gitBranches).toHaveBeenCalledTimes(reads);
    commitsAre({});
    await act(() =>
      callsOf("sessionCommits")[asks].resolve(fake.answers.sessionCommits),
    );
    await opened(forgeSeed);
    expect(gitBranches).toHaveBeenCalledTimes(reads + 1);
  });

  it("takes no branch list that was begun before the engine answered", async () => {
    const old = { name: NAMED, upstream: null, upstreamGone: false };
    branchesAre({ ...old, session: "a" });
    const user = await draw(named({ kept: true }));
    await wait();
    fake.answers = {};
    const asks = callsOf("sessionCommits").length;
    await pick(user, GITHUB);
    await waitFor(() =>
      expect(callsOf("sessionCommits")).toHaveLength(asks + 1),
    );
    let land = () => undefined as undefined;
    vi.mocked(gitBranches).mockReturnValueOnce(
      new Promise((resolve) => {
        land = () =>
          void resolve([{ ...old, session: "a" }] as never) as undefined;
      }),
    );
    void queryClient.invalidateQueries(branchesOptions(REPO));
    branchesAre({ ...old, name: "moved", session: "a" });
    commitsAre({ branch: "moved" });
    await act(() =>
      callsOf("sessionCommits")[asks].resolve(fake.answers.sessionCommits),
    );
    await act(async () => void land());
    await opened(forgeSeed);
    expect(forgeSeed()).toMatchObject({ head: "moved" });
  });

  const UNSURE =
    "GitDesktop couldn't tell which branch is this session's, so no pull request was started.";
  const bare = (name: string, mark: string | null = null) => ({
    name,
    upstream: null,
    upstreamGone: false,
    session: mark,
  });
  it.each<[string, boolean, object[]]>([
    ["another session's by now, kept", true, [bare(NAMED, "b")]],
    ["another session's by now, open", false, [bare(NAMED, "b")]],
    [
      "one of two, where nothing has its name",
      false,
      [bare("one", "a"), bare("two", "a")],
    ],
    [
      "one of several, none of them on record",
      true,
      [bare("one", "a"), bare("two", "a"), bare(NAMED)],
    ],
  ])(
    "opens nothing and says so on a branch that is %s",
    async (_, kept, rows) => {
      const user = await draw(named({ kept }));
      branchesAre(...rows);
      await pick(user, GITHUB);
      if (!kept) {
        await waitFor(() => expect(namings()).toHaveLength(1));
        await answer(0, "resolve", done(NAMED));
      }
      await waitFor(() =>
        expect(vi.mocked(toast.error).mock.calls).toEqual([[UNSURE]]),
      );
      expect([forgeSeed(), localSeed()]).toEqual([null, null]);
    },
  );

  const UNKNOWN = { tip: "", all: 0, count: 0, words: null, only: null };
  const NO_ROWS = new Error("no list");
  it.each<[string, object | null, object[] | Error]>([
    ["the engine can't call its own, without a list", UNKNOWN, NO_ROWS],
    ["the engine can't call its own, and that isn't listed", UNKNOWN, []],
    ["neither the engine nor a list tells of", null, NO_ROWS],
    ["isn't listed, while the engine doesn't answer", null, []],
  ])(
    "opens nothing for a kept session on a branch that %s",
    async (_, commits, rows) => {
      const user = await draw(named({ kept: true }));
      commitsAre(commits);
      if (rows instanceof Error) vi.mocked(gitBranches).mockRejectedValue(rows);
      else branchesAre(...rows);
      await pick(user, GITHUB);
      await waitFor(() =>
        expect(vi.mocked(toast.error).mock.calls).toEqual([[UNSURE]]),
      );
      await wait();
      expect([forgeSeed(), localSeed()]).toEqual([null, null]);
    },
  );

  it.each<[string, object | null]>([
    ["finds nothing more", UNKNOWN],
    ["doesn't answer again", null],
  ])(
    "opens on the name the engine gave in the same press, when it %s",
    async (_, commits) => {
      const user = await draw(named());
      await pick(user, GITHUB);
      await waitFor(() => expect(namings()).toHaveLength(1));
      commitsAre(commits);
      vi.mocked(gitBranches).mockRejectedValue(NO_ROWS);
      await answer(0, "resolve", done(NAMED));
      await opened(forgeSeed);
      expect(forgeSeed()).toMatchObject({ head: NAMED, creates: true });
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["wide", false, GITHUB],
    ["narrow", true, "Create GitHub pull request"],
  ])(
    "does nothing once the repository changed before its menu had closed: %s",
    async (_, narrow, name) => {
      await draw(named({ kept: true }), { narrow });
      await act(async () => void dispatchAction("agent-create-pr"));
      const item = await screen.findByRole("menuitem", { name });
      await act(async () => {
        item.click();
        useUiStore.setState({ repoPath: OTHER_REPO });
        await settle();
      });
      await wait();
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      await wait();
      expect([forgeSeed(), localSeed()]).toEqual([null, null]);
    },
  );

  it("doesn't act on the list from before when another press stops its read", async () => {
    branchesAre({ name: NAMED, session: "a", upstream: null });
    const user = await draw(named({ kept: true }));
    await wait();
    commitsAre(UNKNOWN);
    const reads: ((rows: unknown) => void)[] = [];
    vi.mocked(gitBranches).mockImplementation(
      () => new Promise((resolve) => reads.push(resolve as never)),
    );
    await pick(user, GITHUB);
    await waitFor(() => expect(reads).toHaveLength(1));
    await act(async () => void dispatchAction("agent-rename-branch"));
    await waitFor(() => expect(reads).toHaveLength(2));
    await wait();
    expect([forgeSeed(), localSeed()]).toEqual([null, null]);
    expect(vi.mocked(toast.error).mock.calls).toEqual([[UNSURE]]);
    // The second press still gets its answer, and so does everybody else who reads the list.
    const rows = [...LOCALS, { name: "x", session: "a", upstream: null }];
    await act(async () => {
      reads[1](rows);
      await settle();
    });
    await waitFor(() =>
      expect(useAgentDialogs.getState().dialog).toMatchObject({
        kind: "rename",
        branch: "x",
      }),
    );
    expect(queryClient.getQueryData(branchesOptions(REPO).queryKey)).toEqual(
      rows,
    );
  });

  it("opens one dialog for two presses", async () => {
    const reads: ((rows: unknown) => void)[] = [];
    const user = await draw(named({ kept: true }));
    vi.mocked(gitBranches).mockImplementation(
      () => new Promise((resolve) => reads.push(resolve as never)),
    );
    await pick(user, GITHUB);
    await pick(user, LOCAL);
    await wait();
    await act(async () => {
      for (const read of reads) read(LOCALS);
      await settle();
    });
    await opened(forgeSeed);
    await wait();
    expect(localSeed()).toBeNull();
  });

  it("opens one in another repository while the first one's still reads", async () => {
    const user = await draw(named({ kept: true }));
    let read = () => undefined as undefined;
    const there = { name: "fix/there", session: "b", upstream: null };
    vi.mocked(gitBranches).mockImplementation((path) =>
      path === REPO
        ? new Promise((resolve) => {
            read = () =>
              void resolve([...LOCALS, { name: NAMED }] as never) as undefined;
          })
        : Promise.resolve([...LOCALS, there] as never),
    );
    await pick(user, GITHUB);
    await wait();
    expect(forgeSeed()).toBeNull();
    commitsAre({ branch: there.name });
    act(() => {
      upsert(
        summary("b", {
          kept: true,
          repoPath: OTHER_REPO,
          workspace: { ...worktree("b"), branch: there.name },
        }),
      );
      useUiStore.setState({ repoPath: OTHER_REPO });
    });
    await act(() => createPull("b", "forge"));
    const shown = forgeSeed();
    expect(shown?.head).toBe(there.name);
    await act(async () => void read());
    await wait();
    expect([forgeSeed(), localSeed()]).toEqual([shown, null]);
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("what the create dialog starts with", () => {
  const row = (upstream: string | null, upstreamGone = false) => ({
    name: NAMED,
    upstream,
    upstreamGone,
  });
  const seeds = async () => {
    const user = await draw(named({ kept: true }));
    await pick(user, GITHUB);
    await opened(forgeSeed);
    return forgeSeed();
  };

  it.each<[string, object[], boolean]>([
    [
      "tells the forge dialog that the push creates the branch",
      [row(null)],
      true,
    ],
    [
      "does so for one that went from the remote",
      [row("origin/x", true)],
      true,
    ],
    ["doesn't for one that is there", [row(`origin/${NAMED}`)], false],
  ])("%s", async (_, rows, creates) => {
    branchesAre(...rows);
    expect(await seeds()).toMatchObject({ head: NAMED, creates });
  });

  it("guards the first push of a branch that isn't listed", async () => {
    branchesAre();
    const user = await draw(named());
    await pick(user, GITHUB);
    await waitFor(() => expect(namings()).toHaveLength(1));
    await answer(0, "resolve", done(NAMED));
    await opened(forgeSeed);
    expect(forgeSeed()).toMatchObject({ head: NAMED, creates: true });
  });

  it("guards the first push when the branch list couldn't be read", async () => {
    branchesAre(row(`origin/${NAMED}`));
    const user = await draw(
      named({
        kept: true,
        workspace: {
          ...worktree("a"),
          branch: NAMED,
          startedFrom: "develop",
        },
      }),
    );
    vi.mocked(gitBranches).mockRejectedValue(new Error("no list"));
    vi.mocked(gitRemoteBranches).mockResolvedValue([
      { remote: "origin", name: "develop" },
    ] as never);
    await pick(user, GITHUB);
    await opened(forgeSeed);
    // The base comes from the list that was read before.
    expect(forgeSeed()).toMatchObject({ creates: true, base: "develop" });
  });

  const NO_LIST = new Error("no list");
  const onRemote = (remote: string) => [
    { remote: "origin", name: "main" },
    { remote, name: "develop" },
  ];
  it.each<[string, object[] | Error, string, string | undefined]>([
    [
      "leaves out a base that origin doesn't have",
      onRemote("fork"),
      GITHUB,
      undefined,
    ],
    ["proposes one that origin has", onRemote("origin"), GITHUB, "develop"],
    ["proposes it while nobody knows", NO_LIST, GITHUB, "develop"],
    ["proposes it for a local one", onRemote("fork"), LOCAL, "develop"],
  ])("%s", async (_, list, way, base) => {
    if (list instanceof Error)
      vi.mocked(gitRemoteBranches).mockRejectedValue(list);
    else vi.mocked(gitRemoteBranches).mockResolvedValue(list as never);
    const workspace = { ...named().workspace, startedFrom: "develop" };
    const user = await draw(named({ kept: true, workspace }));
    await pick(user, way);
    await opened(way === LOCAL ? localSeed : forgeSeed);
    expect(way === LOCAL ? localSeed()?.defaultBase : forgeSeed()?.base).toBe(
      base,
    );
  });

  it.each<[string, string | undefined, string?, string?]>([
    ["a branch that origin doesn't have", "develop", undefined, "develop"],
    ["one that origin has", "main", "main", "main"],
    ["one of the parent, not here", "upstream/release", undefined, "release"],
    ["one of a remote with a slash", "team/fork/a/b", undefined, "a/b"],
    ["one here with a slash", "upstream/own", undefined, "upstream/own"],
    ["one that isn't here any more", "old", undefined, "old"],
    ["one that only origin has", "next", "next", "next"],
    ["the same by its remote's name", "origin/next", "next", "next"],
    ["the session's own name on origin", `origin/${NAMED}`, undefined, NAMED],
    ["another session's own branch", "gd/session/b"],
    ["a commit", undefined],
  ])(
    "hands the bare name for the parent of a fork beside origin's base: %s",
    async (_, startedFrom, base, parentBase) => {
      vi.mocked(gitRemotes).mockResolvedValue([
        "origin",
        "team",
        "team/fork",
        "upstream",
      ]);
      vi.mocked(gitRemoteBranches).mockResolvedValue([
        { remote: "origin", name: "main" },
        { remote: "origin", name: "next" },
        { remote: "origin", name: NAMED },
        { remote: "upstream", name: "release" },
      ] as never);
      branchesAre(row(null), { ...row(null), name: "upstream/own" });
      const workspace = { ...named().workspace, startedFrom };
      const user = await draw(named({ kept: true, workspace }));
      await pick(user, GITHUB);
      await opened(forgeSeed);
      expect([forgeSeed()?.base, forgeSeed()?.parentBase]).toEqual([
        base,
        parentBase,
      ]);
    },
  );

  it("proposes no branch of origin's alone for a local one", async () => {
    vi.mocked(gitRemoteBranches).mockResolvedValue([
      { remote: "origin", name: "next" },
    ] as never);
    await queryClient.prefetchQuery(remoteBranchesOptions(REPO));
    const workspace = { ...named().workspace, startedFrom: "next" };
    const user = await draw(named({ kept: true, workspace }));
    await pick(user, LOCAL);
    await opened(localSeed);
    expect(localSeed()).toMatchObject({
      defaultHead: NAMED,
      defaultBase: undefined,
    });
  });

  it("has no words where several commits are sent", async () => {
    commitsAre({ all: 2, count: 2, words: null, only: null });
    const seed = await seeds();
    expect(seed).toMatchObject({ head: NAMED });
    expect([seed?.title, seed?.body]).toEqual([undefined, undefined]);
  });

  it.each([GITHUB, LOCAL])(
    "has no words where nobody wrote any for its one commit: %s",
    async (way) => {
      commitsAre({ words: null, only: null });
      const user = await draw(named({ kept: true }));
      await pick(user, way);
      await opened(way === LOCAL ? localSeed : forgeSeed);
      const seed = way === LOCAL ? localSeed() : forgeSeed();
      expect([seed?.title, seed?.body]).toEqual([undefined, undefined]);
    },
  );

  it("stays on the session after a local pull request", async () => {
    const user = await draw(named({ kept: true }));
    await pick(user, LOCAL);
    await opened(localSeed);
    expect(localSeed()).toStrictEqual({
      defaultHead: NAMED,
      defaultBase: undefined,
      title: "Retry uploads",
      body: "Three times.",
      stays: true,
    });
  });
});

describe("the dialog that names the branch", () => {
  const STAYS = "The session stays open, so you can go on working in it.";
  const MERGE = "GitLab merge request";
  it.each<[string, Partial<ForgeStatus>, boolean, string, string?]>([
    [
      "an open session",
      {},
      false,
      `The pull request is made from this branch. ${STAYS}`,
    ],
    ["a kept one", {}, true, "The pull request is made from this branch."],
    [
      "an open one on GitLab",
      { provider: "gitlab" },
      false,
      `The merge request is made from this branch. ${STAYS}`,
      MERGE,
    ],
    [
      "a kept one on GitLab",
      { provider: "gitlab" },
      true,
      "The merge request is made from this branch.",
      MERGE,
    ],
    [
      "an open one on GitLab, for a local one",
      { provider: "gitlab" },
      false,
      `The pull request is made from this branch. ${STAYS}`,
    ],
    [
      "a kept one on GitLab, for a local one",
      { provider: "gitlab" },
      true,
      "The pull request is made from this branch.",
    ],
  ])("says what it is for: %s", async (_, over, kept, text, way = LOCAL) => {
    vi.mocked(forgeStatus).mockResolvedValue(status(over));
    await openName(session({ kept }), way);
    expect(dialog()).toHaveAccessibleDescription(text);
    await waitFor(() => expect(nameField()).toHaveFocus());
    expect(nameField()).toHaveValue("retry-failed-uploads");
    await wait();
    if (kept) expect(screen.queryByLabelText("Commit title")).toBeNull();
    else expect(await title()).toHaveValue("Retry uploads");
  });

  it("says that staged files go into the one commit", async () => {
    commitsAre({ count: 3, all: 3, words: null, staged: "s1" });
    const user = await openName(session());
    const staged =
      "Files that are staged in this session's folder go into this commit too.";
    expect(await title()).toHaveAccessibleDescription(staged);
    await user.click(screen.getByRole("radio", { name: "All 3 commits" }));
    expect(dialog()).not.toHaveTextContent(staged);
  });

  it("names it, closes, and only then opens the host's dialog, on the same page", async () => {
    const user = await draw(session());
    const opener = trigger();
    await pick(user, GITHUB);
    await waitFor(() => expect(dialog()).not.toBeNull());
    await user.clear(nameField());
    await user.type(nameField(), "fix/my upload");
    await goOn(user);
    expect(namings()).toEqual([["a", { branch: "fix/my-upload" }]]);
    expect(useAgentStore.getState().busy).toEqual({ a: "name" });
    act(() => useUiStore.setState({ forgePrCreate: null }));
    let wasOpenAt: boolean | undefined;
    const stop = useUiStore.subscribe((s) => {
      if (s.forgePrCreate) wasOpenAt ??= dialog() !== null;
    });
    // The list hears of it first, and the commits are counted anew under that name.
    branchesAre({ name: "fix/my-upload", upstream: null, upstreamGone: false });
    commitsAre({ branch: "fix/my-upload", words: WORDS, only: WORDS });
    act(() =>
      upsert(
        session({ workspace: { ...worktree("a"), branch: "fix/my-upload" } }),
      ),
    );
    await answer(0, "resolve", done("fix/my-upload"));
    await opened(forgeSeed);
    stop();
    expect(wasOpenAt).toBe(false);
    expect(trigger()).toBe(opener);
    expect(opener).toHaveFocus();
    expect(forgeSeed()).toStrictEqual({
      head: "fix/my-upload",
      base: undefined,
      parentBase: undefined,
      title: "Retry uploads",
      body: "Three times.",
      creates: true,
    });
    expect(useUiStore.getState().repoTab).toBe("agent");
    expect(useConfirm.getState().request).toBeNull();
  });

  it.each<[string, Partial<SessionSummary>, object, object, string?]>([
    ["one commit as it is", {}, {}, {}],
    [
      "one beside uncommitted work, joined",
      { notCommitted: "It can't commit." },
      {},
      { join: { ...WORDS, of: OF } },
    ],
    [
      "several as one",
      {},
      { count: 3, all: 3, words: null },
      { join: { title: "Retry", description: "", of: OF } },
      "Retry",
    ],
    [
      "one that nobody gave words, with its new ones",
      {},
      { words: null, only: null },
      { join: { title: "Retry", description: "", of: OF } },
      "Retry",
    ],
    ["nothing of them for a kept one", { kept: true }, { count: 3 }, {}],
  ])("sends %s", async (_, change, commits, join, typed) => {
    commitsAre({ words: WORDS, only: WORDS, ...commits });
    const user = await openName(session(change));
    if (typed) await user.type(await title(), typed);
    await goOn(user);
    expect(namings()).toEqual([
      ["a", { branch: "retry-failed-uploads", ...join }],
    ]);
  });

  it("sends all of several as they are, without a title", async () => {
    commitsAre({ count: 3, all: 3, words: null, only: null });
    const user = await openName();
    await user.click(
      await screen.findByRole("radio", { name: "All 3 commits" }),
    );
    await goOn(user);
    expect(namings()).toEqual([["a", { branch: "retry-failed-uploads" }]]);
  });

  it.each([1, 3])(
    "asks for a title that nobody wrote, once it is pressed: %s",
    async (count) => {
      commitsAre({ count, all: count, words: null, only: null });
      const user = await openName();
      expect(await title()).toHaveValue("");
      await waitFor(() => expect(nameField()).toHaveFocus());
      await waitFor(() =>
        expect(button("Continue")).toHaveAccessibleDescription("Required"),
      );
      expect(await title()).toBeValid();
      expect(await title()).not.toHaveAccessibleDescription();
      await user.type(nameField(), "{Enter}");
      await waitFor(async () => expect(await title()).toHaveFocus());
      expect(await title()).toHaveAccessibleDescription("Required");
      expect(namings()).toEqual([]);
    },
  );

  it("moves what the app keeps for the branch, only for another name", async () => {
    const moves = vi.fn();
    const { migrateCommitDraft } = useUiStore.getState();
    useUiStore.setState({ migrateCommitDraft: moves });
    const user = await openName();
    await goOn(user);
    await answer(0, "resolve", done("retry-failed-uploads"));
    await opened(forgeSeed);
    expect(moves.mock.calls).toEqual([
      [REPO, "gd/session/a", "retry-failed-uploads"],
    ]);
    act(() => useUiStore.setState({ forgePrCreate: null }));
    moves.mockClear();
    act(() => upsert(named()));
    await pick(user, GITHUB);
    await waitFor(() => expect(namings()).toHaveLength(2));
    await answer(1, "resolve", done(NAMED));
    await opened(forgeSeed);
    expect(moves).not.toHaveBeenCalled();
    useUiStore.setState({ migrateCommitDraft });
  });

  it("opens the pull request dialog without words when the commits can't be read", async () => {
    const user = await openName();
    await goOn(user);
    commitsAre(null);
    await answer(0, "resolve", done("retry-failed-uploads"));
    await opened(forgeSeed);
    expect(forgeSeed()).toMatchObject({
      head: "retry-failed-uploads",
      creates: true,
    });
    expect(forgeSeed()?.title).toBeUndefined();
  });

  it("closes nothing, keeps the fields and is busy once while it runs", async () => {
    const user = await openName();
    await title();
    await goOn(user);
    const running = screen.getByRole("button", { name: /Continue$/ });
    for (const one of [running, button("Cancel")])
      expect(one).toHaveAccessibleDescription("Updating the branch…");
    expect(running).toHaveFocus();
    expect(nameField()).toHaveAttribute("readonly");
    await user.keyboard("{Escape}");
    await user.click(button("Close"));
    await user.click(button("Cancel"));
    await user.keyboard("{Control>}g{/Control}");
    expect(useAgentDialogs.getState().dialog).not.toBeNull();
    expect(useConfirm.getState().request).toBeNull();
    expect(createAiClient).not.toHaveBeenCalled();
    for (const one of screen.getAllByRole("button", { name: /^Generate from/ }))
      expect(one).toHaveAccessibleDescription("The branch is being named.");
  });

  it.each([true, false])(
    "shows what it showed at the press until it is over: it worked %s",
    async (works) => {
      commitsAre({ words: null, only: null });
      const user = await openName();
      await user.type(await title(), "Retry");
      for (const name of ["Continue", "Generate from changes"])
        await waitFor(() =>
          expect(button(name)).not.toHaveAttribute("aria-disabled", "true"),
        );
      const before = saidIn(dialog());
      await goOn(user);
      const running = saidIn(dialog());
      commitsAre(null);
      branchesAre({ name: "retry-failed-uploads", upstream: null });
      vi.mocked(gitBranchAhead).mockResolvedValue([]);
      await act(async () => {
        await queryClient.invalidateQueries();
        // A query tells the page in a task of its own.
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(saidIn(dialog())).toEqual(running);
      if (works) {
        const endFade = holdFade();
        await answer(0, "resolve", done("retry-failed-uploads"));
        expect(useAgentDialogs.getState().dialog).toBeNull();
        expect(saidIn(dialog())).toEqual(before);
        endFade();
        await opened(forgeSeed);
        return;
      }
      await answer(0, "reject", {
        kind: "command",
        message: "It is on another branch.",
      });
      await waitFor(() =>
        expect(dialog()).toHaveTextContent(
          "GitDesktop couldn't read this session's commits, so they stay as they are.",
        ),
      );
      expect(screen.queryByLabelText("Commit title")).toBeNull();
      expect(button("Continue")).toHaveAccessibleDescription(
        "A branch named retry-failed-uploads already exists.",
      );
    },
  );

  it("keeps the Name dialog through its own rename", async () => {
    const user = await openName();
    await goOn(user);
    act(() => upsert(named()));
    expect(useAgentDialogs.getState().dialog).not.toBeNull();
    expect(nameField()).toHaveValue("retry-failed-uploads");
    expect(nameField()).not.toHaveAccessibleDescription();
    await answer(0, "resolve", done(NAMED));
    await opened(forgeSeed);
  });

  it("puts the engine's name refusal under the field, with everything typed still there", async () => {
    const user = await openName();
    await user.type(await title(), " again");
    await goOn(user);
    await answer(0, "reject", {
      kind: "agentSession",
      code: "branchName",
      message: "A branch named retry-failed-uploads already exists.",
    });
    await waitFor(() => expect(nameField()).toHaveFocus());
    expect(nameField()).toHaveAccessibleDescription(
      "A branch named retry-failed-uploads already exists.",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(await title()).toHaveValue("Retry uploads again");
    await wait();
    expect(forgeSeed()).toBeNull();
    await user.type(nameField(), "-2");
    await goOn(user, 2);
    expect(namings()[1][1]).toMatchObject({
      branch: "retry-failed-uploads-2",
      join: {
        title: "Retry uploads again",
        description: "Three times.",
        of: OF,
      },
    });
  });

  const HOOK = {
    kind: "git",
    code: 1,
    message: "hook: refused",
    stderr: "hook: refused",
  };
  const NOT_NAMED = "The branch wasn't named: Git refused the commit.";
  it.each<[string, string, object, string]>([
    [
      "when Git refuses the one commit",
      " again",
      HOOK,
      `${NOT_NAMED} hook: refused`,
    ],
    ["not when nothing was joined", "", HOOK, "hook: refused"],
    [
      "not of another failure",
      " again",
      { ...HOOK, code: 128 },
      "hook: refused",
    ],
  ])("says that the branch wasn't named, %s", async (_, typed, error, text) => {
    const user = await openName();
    if (typed) await user.type(await title(), typed);
    await title();
    await goOn(user);
    await answer(0, "reject", error);
    expect((await screen.findByRole("alert")).textContent).toBe(text);
    expect(nameField()).toHaveValue("retry-failed-uploads");
  });

  it("leaves a commit that nobody gave words as it is once Git refused the new title", async () => {
    commitsAre({ words: null, only: null });
    const user = await openName();
    expect(await title()).toHaveValue("");
    expect(
      screen.getByRole("radio", { name: "With a new title" }),
    ).toBeChecked();
    await user.type(await title(), "Retry");
    await goOn(user);
    await answer(0, "reject", HOOK);
    await screen.findByRole("alert");
    await user.click(screen.getByRole("radio", { name: "As it is" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByLabelText("Commit title")).toBeNull();
    await goOn(user, 2);
    const branch = "retry-failed-uploads";
    expect(namings()[1]).toEqual(["a", { branch }]);
    branchesAre({ name: branch, upstream: null, upstreamGone: false });
    commitsAre({ branch, words: null, only: null });
    await answer(1, "resolve", done(branch));
    await opened(forgeSeed);
  });

  it("offers no such choice for a commit with words", async () => {
    await openName();
    await title();
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("names nothing where its work isn't what it showed, until it shows that", async () => {
    commitsAre({ count: 2, all: 2, words: null });
    const user = await openName();
    await user.type(nameField(), "-2");
    await user.type(await title(), "Retry uploads");
    await goOn(user);
    const branch = "retry-failed-uploads-2";
    const join = { title: "Retry uploads", description: "" };
    expect(namings()).toEqual([["a", { branch, join: { ...join, of: OF } }]]);
    const now = { tip: "d".repeat(40), staged: "s1" };
    commitsAre({ count: 3, all: 3, words: null, ...now });
    const message =
      "This session's work changed since you opened this. Look at it, then try again.";
    await answer(0, "reject", {
      kind: "agentSession",
      code: "changedSince",
      message,
    });
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    expect(forgeSeed()).toBeNull();
    await screen.findByRole("radio", { name: "All 3 commits" });
    expect(nameField()).toHaveValue(branch);
    expect(await title()).toHaveValue("Retry uploads");
    await goOn(user, 2);
    expect(namings()[1]).toEqual([
      "a",
      { branch, join: { ...join, of: { ...OF, ...now } } },
    ]);
    await answer(1, "resolve", done(branch));
    await opened(forgeSeed);
  });

  it("can't be pressed on the old commits while the session still shows as busy", async () => {
    const user = await openName();
    await user.type(await title(), " again");
    fake.showPhase = (phase) => upsert(session({ phase }));
    await goOn(user);
    fake.answers = {};
    const before = callsOf("sessionCommits").length;
    await answer(0, "reject", {
      kind: "agentSession",
      code: "changedSince",
      message: "It changed.",
    });
    await wait();
    const isHeld = () =>
      screen
        .getByRole("button", { name: /Continue$/ })
        .getAttribute("aria-disabled") === "true";
    expect(isHeld()).toBe(true);
    const tip = "d".repeat(40);
    commitsAre({ count: 2, all: 2, words: null, tip });
    const two = fake.answers.sessionCommits;
    fake.answers = {};
    await act(async () => {
      for (const one of callsOf("sessionCommits").slice(before))
        await one.resolve(two);
      await settle();
    });
    await screen.findByRole("alert");
    expect(isHeld()).toBe(true);
    act(() => fake.showPhase?.("idle"));
    await goOn(user, 2);
    expect(namings()[1]).toMatchObject(["a", { join: { of: { ...OF, tip } } }]);
  });

  it("says so without the dialog, too", async () => {
    const user = await openName();
    await user.type(await title(), " again");
    await goOn(user);
    act(() => useUiStore.setState({ repoPath: OTHER_REPO }));
    await answer(0, "reject", HOOK);
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(NOT_NAMED);
  });

  it("says another failure above the buttons, once the commits are counted again", async () => {
    const user = await openName();
    await title();
    await goOn(user);
    fake.answers = {};
    const before = callsOf("sessionCommits").length;
    await act(async () => {
      void callsOf("setSessionBranch")[0].reject({
        kind: "command",
        message: "It is on another branch.",
      });
      await settle();
    });
    expect(useAgentDialogs.getState().isSubmitting).toBe(true);
    await act(() => callsOf("sessionCommits")[before].reject());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "It is on another branch.",
    );
    expect(button("Continue")).toHaveFocus();
    expect(toast.error).not.toHaveBeenCalled();
  });

  const TAKEN_NAME = {
    kind: "command",
    message: "This session's branch already has a name, fix/upload.",
  };
  const IN_THE_WAY = {
    kind: "agentSession",
    code: "branchName",
    message: "A branch named retry-failed-uploads already exists.",
  };
  it.each<[string, boolean, object, string]>([
    ["before the answer", true, TAKEN_NAME, TAKEN_NAME.message],
    ["after the answer", false, TAKEN_NAME, TAKEN_NAME.message],
    ["before the answer, a refused name", true, IN_THE_WAY, IN_THE_WAY.message],
    ["after the answer, a refused name", false, IN_THE_WAY, IN_THE_WAY.message],
    ["before the answer, a hook's", true, HOOK, "hook: refused"],
  ])(
    "says why a press failed once it closes by itself: named %s",
    async (_, isFirst, error, text) => {
      const user = await openName();
      await title();
      await goOn(user);
      if (isFirst) act(() => upsert(named()));
      await answer(0, "reject", error);
      if (!isFirst) {
        await waitFor(() => expect(dialog()).toHaveTextContent(text));
        expect(toast.error).not.toHaveBeenCalled();
        act(() => upsert(named()));
      }
      await waitFor(() => expect(dialog()).toBeNull());
      expect(toast.error).toHaveBeenCalledOnce();
      expect(JSON.stringify(vi.mocked(toast.error).mock.calls[0])).toContain(
        text,
      );
      expect(forgeSeed()).toBeNull();
    },
  );

  it.each<[string, () => HTMLElement]>([
    ["name", nameField],
    ["title", () => screen.getByLabelText("Commit title")],
    ["description", () => screen.getByLabelText("Description (optional)")],
  ])(
    "takes back what it said of a failed press once the user changes the %s",
    async (_, field) => {
      const user = await openName();
      await title();
      await goOn(user);
      await answer(0, "reject", TAKEN_NAME);
      await screen.findByRole("alert");
      await user.type(field(), "x");
      expect(screen.queryByRole("alert")).toBeNull();
      // Nothing is left to say of it either.
      act(() => upsert(named()));
      await waitFor(() => expect(dialog()).toBeNull());
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it.each<[string, Partial<SessionSummary>, string]>([
    ["works", { phase: "running" }, "The agent is still working."],
    [
      "is in another window",
      { heldElsewhere: true },
      "This session is open in another window.",
    ],
  ])(
    "waits while the session %s, and not for what runs behind it",
    async (_, change, why) => {
      const user = await openName();
      await user.type(await title(), " again");
      act(() => upsert(session(change)));
      expect(button("Continue")).toHaveAccessibleDescription(why);
      act(() => upsert(session({ background: true })));
      await waitFor(() =>
        expect(button("Continue")).not.toHaveAttribute("aria-disabled", "true"),
      );
      expect(await title()).toHaveValue("Retry uploads again");
    },
  );

  it("Enter doesn't submit under a running generation", async () => {
    const user = await openName();
    await user.click(await title());
    await user.keyboard("{Control>}g{/Control}");
    await waitFor(() => expect(feeds).toHaveLength(1));
    expect(button("Continue")).toHaveAccessibleDescription(
      "Wait for the suggestion, or cancel it.",
    );
    await user.keyboard("{Enter}");
    await settle();
    expect(namings()).toEqual([]);
    await act(async () => {
      feeds[0].push("feat: retry\n\nWhy.");
      feeds[0].end();
    });
    await waitFor(async () => expect(await title()).toHaveValue("feat: retry"));
  });

  it("asks before a typed name is dropped, and not for the one it gave", async () => {
    const user = await openName();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(useConfirm.getState().request).toBeNull();
    await pick(user, GITHUB);
    await waitFor(() => expect(dialog()).not.toBeNull());
    await user.type(nameField(), "-x");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    expect(useAgentDialogs.getState().dialog).not.toBeNull();
    expect(namings()).toEqual([]);
  });

  it("shows itself as the kept one's when another window keeps the session", async () => {
    const user = await openName();
    await title();
    await user.type(nameField(), "-x");
    act(() => upsert(session({ kept: true })));
    expect(dialog()).toHaveAccessibleDescription(
      "The pull request is made from this branch.",
    );
    expect(screen.queryByLabelText("Commit title")).toBeNull();
    expect(nameField()).toHaveValue("retry-failed-uploads-x");
  });

  it("closes without a write when the branch gets its name elsewhere", async () => {
    await openName();
    act(() => upsert(named()));
    await waitFor(() => expect(dialog()).toBeNull());
    await wait();
    expect([namings(), forgeSeed(), localSeed()]).toEqual([[], null, null]);
  });

  it("says that the branch wasn't named when the repository changes", async () => {
    await openName();
    await act(async () => {
      useUiStore.setState({ repoPath: OTHER_REPO });
      await settle();
    });
    await waitFor(() => expect(dialog()).toBeNull());
    expect(vi.mocked(toast.info).mock.calls[0][0]).toMatch(
      /^Didn't name the branch in shop/,
    );
  });

  it.each<[string, () => void]>([
    [
      "the repository changed",
      () => useUiStore.setState({ repoPath: OTHER_REPO }),
    ],
    ["the session is gone", () => useAgentStore.setState({ summaries: {} })],
  ])("keeps the name and opens nothing once %s", async (_, moves) => {
    const user = await openName();
    await goOn(user);
    const names: { value: string; resolve: () => void }[] = [];
    vi.mocked(gitBranches).mockImplementation(
      () =>
        new Promise((resolve) =>
          names.push({ value: "", resolve: () => resolve([] as never) }),
        ),
    );
    await answer(0, "resolve", done("retry-failed-uploads"));
    await waitFor(() => expect(dialog()).toBeNull());
    await wait();
    await act(async () => {
      moves();
      for (const one of names) one.resolve();
      await settle();
    });
    await wait();
    expect([forgeSeed(), localSeed()]).toEqual([null, null]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("opens nothing over a question that came first", async () => {
    const user = await openName();
    await goOn(user);
    void act(() => {
      void useConfirm.getState().ask({ title: "Sure?", body: "b" } as never);
    });
    await answer(0, "resolve", done("retry-failed-uploads"));
    await wait();
    await screen.findByRole("dialog", { name: "Sure?" });
    expect([forgeSeed(), localSeed()]).toEqual([null, null]);
  });

  it("is opened by a narrow menu too, and gives the focus back to it", async () => {
    const user = await draw(session(), { narrow: true });
    await user.click(button("More actions"));
    await user.click(
      await screen.findByRole("menuitem", {
        name: "Create GitHub pull request",
      }),
    );
    await waitFor(() => expect(dialog()).not.toBeNull());
    await user.click(within(dialog() as HTMLElement).getByText("Cancel"));
    await waitFor(() => expect(button("More actions")).toHaveFocus());
  });
});

describe("its menu, opened by the key", () => {
  const press = () => act(async () => void dispatchAction("agent-create-pr"));
  const isShut = () =>
    waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

  it.each([
    ["wide", false],
    ["narrow", true],
  ])("stays shut once the session has worked: %s", async (_, narrow) => {
    await draw(named(), { narrow });
    await press();
    await screen.findByRole("menu");
    act(() => upsert(named({ phase: "running" })));
    await isShut();
    act(() => upsert(named()));
    await wait();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it.each([
    ["wide", false, LOCAL, GITHUB],
    ["narrow", true, "Create local pull request", "Create GitHub pull request"],
  ])(
    "leaves the focus where it put it when the host answers: %s",
    async (_, narrow, local, github) => {
      let connect: (answer: ForgeStatus) => void = () => undefined;
      vi.mocked(forgeStatus).mockReturnValue(
        new Promise((resolve) => {
          connect = resolve;
        }),
      );
      settings.provider = "github";
      await draw(named(), { narrow });
      await press();
      await waitFor(() =>
        expect(screen.getByRole("menuitem", { name: local })).toHaveFocus(),
      );
      await act(async () => {
        connect(status({}));
        await settle();
      });
      await wait();
      expect(
        screen.getByRole("menuitem", { name: github }),
      ).not.toHaveAttribute("aria-disabled", "true");
      expect(screen.getByRole("menuitem", { name: local })).toHaveFocus();
    },
  );
});

describe("a branch renamed here alone", () => {
  const OLD = "fix/old";
  const tracks = (over: object = {}) => ({
    name: NAMED,
    upstream: `origin/${OLD}`,
    upstreamGone: false,
    upstreamRemote: "origin",
    upstreamRemoteRef: `refs/heads/${OLD}`,
    upstreamAhead: 0,
    upstreamBehind: 0,
    renamedFromUpstream: true,
    ...over,
  });
  const pull = (number: number, state: PrAudit["state"] = "open"): PrAudit => ({
    state,
    label: `#${number}`,
    pull: { kind: "remote", number, lens: "origin", headSha: TIP },
  });

  it.each<[string, Partial<SessionSummary>]>([
    ["while it is open", {}],
    // Without a base nothing else of it reads the branch list.
    [
      "once it is kept",
      { kept: true, workspace: { ...worktree("a"), branch: NAMED, base: "" } },
    ],
  ])("keeps the pull request that has its old name %s", async (_, change) => {
    branchesAre(tracks());
    audits.set(OLD, pull(128));
    const user = await draw(named(change), { narrow: true });
    await wait();
    expect(screen.getByText("#128 open")).toBeVisible();
    await user.click(button("More actions"));
    const all = await items();
    expect(all).toContain("Open pull request #128");
    expect(all.join()).not.toContain("Create");
    const was = useUiStore.getState().openPr;
    const openPr = vi.fn();
    act(() => useUiStore.setState({ openPr }));
    await act(async () => void dispatchAction("agent-open-pr"));
    act(() => useUiStore.setState({ openPr: was }));
    expect(openPr).toHaveBeenCalledWith(
      expect.objectContaining({ ref: "128" }),
    );
  });

  it("keeps it while its session still has the old name on record", async () => {
    branchesAre({ ...tracks(), session: "a" });
    audits.set(OLD, pull(128));
    await draw(named({ workspace: { ...worktree("a"), branch: OLD } }));
    await wait();
    expect(screen.getByText("#128 open")).toBeVisible();
    noTrigger();
  });

  it("looks for that one in the fork's parent too, and only then", async () => {
    branchesAre(tracks());
    await draw(named());
    await wait();
    expect(asked).toContainEqual([REPO, true, { parentOf: OLD }]);
    asked.length = 0;
    branchesAre(
      tracks({
        upstreamRemoteRef: `refs/heads/${NAMED}`,
        renamedFromUpstream: false,
      }),
    );
    await act(() => queryClient.invalidateQueries());
    await wait();
    expect(asked.slice(-2)).toEqual([
      [REPO, false, { parentOf: null }],
      [REPO, true, { parentOf: NAMED }],
    ]);
  });

  it.each<[PrAudit["state"], PrAudit["state"], string]>([
    ["merged", "open", "#128 open"],
    ["closed", "merged", "#128 merged"],
    ["open", "draft", "#200 open"],
    ["merged", "closed", "#200 merged"],
  ])(
    "goes by the better one: its own %s, the old name's %s",
    async (mine, old, text) => {
      branchesAre(tracks());
      audits.set(OLD, pull(128, old));
      audits.set(NAMED, pull(200, mine));
      await draw(named());
      await wait();
      expect(screen.getByText(text)).toBeVisible();
    },
  );

  it("goes by its own name's where both have one", async () => {
    branchesAre(tracks());
    audits.set(OLD, pull(128, "merged"));
    audits.set(NAMED, pull(200, "merged"));
    await draw(named());
    await wait();
    expect(screen.getByText("#200 merged")).toBeVisible();
  });

  it.each<[string, object]>([
    ["gone from origin", { upstreamGone: true }],
    ["another remote's", { upstreamRemote: "fork" }],
  ])("takes none from a name that is %s", async (_, over) => {
    branchesAre(tracks(over));
    audits.set(OLD, pull(128));
    await draw(named());
    await wait();
    expect(screen.queryByText("#128 open")).toBeNull();
    trigger();
  });

  it("doesn't count a local one of that name", async () => {
    branchesAre(tracks());
    audits.set(OLD, {
      state: "open",
      label: "local",
      pull: { kind: "local", id: "l", headSha: null },
    });
    await draw(named());
    await wait();
    expect(screen.queryByText("Local PR open")).toBeNull();
    trigger();
  });

  it.each([false, undefined])(
    "takes none from a branch that it only tracks: %s",
    async (renamedFromUpstream) => {
      branchesAre(
        tracks({
          upstream: "origin/main",
          upstreamRemoteRef: "refs/heads/main",
          renamedFromUpstream,
        }),
      );
      audits.set("main", pull(99));
      const user = await draw(named({ kept: true }));
      await wait();
      expect(screen.queryByText("#99 open")).toBeNull();
      await pick(user, GITHUB);
      await opened(forgeSeed);
      // Its own name can be on origin already, where a plain push overwrites nothing either.
      expect(forgeSeed()).toMatchObject({ head: NAMED, creates: false });
    },
  );

  it("guards the first push of its new name", async () => {
    branchesAre(tracks());
    const user = await draw(named({ kept: true }));
    await pick(user, GITHUB);
    await opened(forgeSeed);
    expect(forgeSeed()).toMatchObject({ head: NAMED, creates: true });
  });
});

describe("the header while the session is being kept", () => {
  const shownButtons = () =>
    screen
      .getAllByRole("button")
      .map((one) => one.textContent)
      .filter(Boolean);

  it("keeps its buttons until that is over", async () => {
    await draw(named());
    await wait();
    const before = shownButtons();
    expect(before).toEqual(expect.arrayContaining(["Keep", "Create PR"]));
    act(() => useAgentStore.setState({ busy: { a: "keep" } }));
    expect(shownButtons()).toEqual(before);
    act(() =>
      upsert(
        named({ phase: "committing", removingSince: 1, removingBy: "keep" }),
      ),
    );
    expect(shownButtons()).toEqual(before);
    act(() => upsert(named({ kept: true })));
    expect(shownButtons()).toEqual(before.filter((label) => label !== "Open"));
    act(() => useAgentStore.setState({ busy: {} }));
    expect(shownButtons()).toEqual(["Delete", "Create PR"]);
  });

  it("shows what a stopped one needs once nothing runs", async () => {
    await draw(named());
    act(() => useAgentStore.setState({ busy: { a: "discard" } }));
    act(() => upsert(named({ removingSince: 1, removingBy: "discard" })));
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    act(() => useAgentStore.setState({ busy: {} }));
    button("Resume");
  });

  it("leaves no focus on the button that goes with it", async () => {
    const user = await draw(session());
    await user.click(button("Keep"));
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
    const press = within(screen.getByRole("dialog")).getByRole("button", {
      name: "Keep",
    });
    await waitFor(() =>
      expect(press).not.toHaveAttribute("aria-disabled", "true"),
    );
    fake.settles = async () => settledAs("gd/session/a");
    await user.click(press);
    await waitFor(() => expect(callsOf("keepSessionAs")).toHaveLength(1));
    await act(async () => {
      upsert(named({ kept: true }));
      await callsOf("keepSessionAs")[0].resolve(done(NAMED));
      await settle();
    });
    await waitFor(() =>
      expect(document.querySelector("[data-agent-screen]")).toHaveFocus(),
    );
  });
});

describe("a kept session whose branch is gone", () => {
  const OFFERED = ["Create PR", "Rename branch", "#128 open"];
  const offers = () =>
    OFFERED.filter((name) => screen.queryByRole("button", { name }));
  const list = async (rows: object[] | Error) => {
    if (rows instanceof Error) vi.mocked(gitBranches).mockRejectedValue(rows);
    else branchesAre(...rows);
    await act(() => queryClient.invalidateQueries());
    await wait();
  };
  const mine = { name: NAMED, upstream: null, upstreamGone: false };

  it("offers nothing for the branch until it is back", async () => {
    branchesAre();
    await draw(named({ kept: true }));
    await wait();
    expect(offers()).toEqual([]);
    button("Delete");
    await act(async () => {
      for (const id of [
        "agent-create-pr",
        "agent-rename-branch",
        "agent-open-pr",
      ] as const)
        dispatchAction(id);
    });
    expect([forgeSeed(), useAgentDialogs.getState().dialog]).toEqual([
      null,
      null,
    ]);
    await list([mine]);
    expect(offers()).toEqual(["Create PR", "Rename branch"]);
  });

  it("shows its pull request without a way to it", async () => {
    audits.set(NAMED, {
      state: "open",
      label: "#128",
      pull: { kind: "remote", number: 128, lens: "origin", headSha: TIP },
    });
    await draw(named({ kept: true }));
    expect(offers()).toEqual(["Rename branch", "#128 open"]);
    await list([]);
    expect(offers()).toEqual([]);
    screen.getByText("#128 open");
  });

  it("counts one whose name another session has by now", async () => {
    branchesAre({ ...mine, session: "b" });
    await draw(named({ kept: true }));
    await wait();
    expect(offers()).toEqual([]);
  });

  it("counts one with the app's own name too", async () => {
    vi.mocked(gitBranches).mockResolvedValue(LOCALS.slice(0, 2) as never);
    await draw(session({ kept: true }));
    await wait();
    expect(offers()).toEqual([]);
  });

  it.each<[string, () => void]>([
    [
      "isn't read",
      () =>
        vi.mocked(gitBranches).mockReturnValue(new Promise(() => undefined)),
    ],
    [
      "can't be read",
      () => vi.mocked(gitBranches).mockRejectedValue(new Error("no list")),
    ],
    ["has its mark", () => branchesAre({ ...mine, name: "x", session: "a" })],
  ])("offers all of it while the list %s", async (_, set) => {
    set();
    await draw(named({ kept: true }));
    await wait();
    expect(offers()).toEqual(["Create PR", "Rename branch"]);
  });
});

describe("a session whose name another session has by now", () => {
  const theirs = { upstream: null, upstreamGone: false, session: "b" };
  const PULL = {
    state: "open",
    label: "#128",
    pull: { kind: "remote", number: 128, lens: "origin", headSha: TIP },
  };
  const isLive = (id: ActionId) =>
    hasEligibleHandler(id, ({ enabled }) => enabled);

  it.each([false, true])(
    "shows nothing of that one's pull request, kept: %s",
    async (kept) => {
      audits.set(NAMED, PULL);
      branchesAre({ ...theirs, name: NAMED });
      await draw(named({ kept }));
      await wait();
      expect(screen.queryByText("#128 open")).toBeNull();
      expect(isLive("agent-open-pr")).toBe(false);
      // A kept one has no branch left to create one for.
      if (kept) noTrigger();
      else trigger();
      branchesAre({ ...theirs, name: NAMED, session: "a" });
      await act(() => queryClient.invalidateQueries());
      await wait();
      screen.getByText("#128 open");
      expect(isLive("agent-open-pr")).toBe(true);
      noTrigger();
    },
  );

  const renamed = () => {
    audits.set(NAMED, PULL);
    branchesAre(
      { ...theirs, name: NAMED },
      { ...theirs, name: "moved", session: "a" },
    );
  };

  it.each([false, true])(
    "shows its own branch's, by the name that has now, kept: %s",
    async (kept) => {
      renamed();
      audits.set("moved", { ...PULL, label: "#200" });
      await draw(named({ kept }));
      await wait();
      screen.getByText("#200 open");
      expect(isLive("agent-open-pr")).toBe(true);
      expect(asked).toContainEqual([REPO, true, { parentOf: "moved" }]);
      noTrigger();
    },
  );

  it.each([false, true])(
    "offers to create one where only the other session's branch has one, kept: %s",
    async (kept) => {
      renamed();
      await draw(named({ kept }));
      await wait();
      expect(screen.queryByText("#128 open")).toBeNull();
      expect(isLive("agent-open-pr")).toBe(false);
      trigger();
    },
  );

  it.each<[string, string[]]>([
    ["its own branch's", ["#200"]],
    ["none where that has none", []],
  ])("shows %s in the list of sessions", async (_, labels) => {
    renamed();
    for (const label of labels) audits.set("moved", { ...PULL, label });
    useAgentStore.setState({ listState: "ready" });
    upsert(named({ kept: true }));
    render(
      <QueryClientProvider client={queryClient}>
        <AgentSidebar repoPath={REPO} />
      </QueryClientProvider>,
    );
    await wait();
    screen.getByText("Retry failed uploads");
    const shown = ["#128", "#200"].filter((label) =>
      screen.queryByText(new RegExp(label)),
    );
    expect(shown).toEqual(labels);
  });

  it("still shows the one of a name that is nobody else's", async () => {
    audits.set(NAMED, PULL);
    // Two copies have its mark, so none of them is known to be its branch.
    branchesAre(
      { ...theirs, name: NAMED, session: null },
      { ...theirs, name: "x", session: "a" },
      { ...theirs, name: "y", session: "a" },
    );
    await draw(named({ kept: true }));
    await wait();
    screen.getByText("#128 open");
    expect(isLive("agent-open-pr")).toBe(false);
  });

  it("says nothing of it in the list of sessions either", async () => {
    audits.set(NAMED, PULL);
    branchesAre({ ...theirs, name: NAMED });
    useAgentStore.setState({ listState: "ready" });
    upsert(named({ kept: true }));
    render(
      <QueryClientProvider client={queryClient}>
        <AgentSidebar repoPath={REPO} />
      </QueryClientProvider>,
    );
    await wait();
    screen.getByText("Retry failed uploads");
    expect(screen.queryByText(/#128/)).toBeNull();
    branchesAre({ ...theirs, name: NAMED, session: "a" });
    await act(() => queryClient.invalidateQueries());
    await wait();
    screen.getByText(/#128/);
  });
});

describe("the create dialog's last checks", () => {
  it.each(["settings", "help"] as const)(
    "opens nothing behind another view: %s",
    async (view) => {
      const user = await draw(named());
      await pick(user, GITHUB);
      await waitFor(() => expect(namings()).toHaveLength(1));
      useUiStore.setState({ view });
      await answer(0, "resolve", done(NAMED));
      await wait();
      act(() => useUiStore.setState({ view: "repo" }));
      expect(forgeSeed()).toBeNull();
    },
  );

  it("never proposes the session's own branch as the base", async () => {
    vi.mocked(gitRemotes).mockResolvedValue(["origin", "fork"]);
    const user = await draw(
      named({
        kept: true,
        workspace: {
          ...worktree("a"),
          branch: NAMED,
          startedFrom: `fork/${NAMED}`,
        },
      }),
    );
    await pick(user, GITHUB);
    await opened(forgeSeed);
    expect(forgeSeed()).toMatchObject({ head: NAMED, base: undefined });
  });
});
