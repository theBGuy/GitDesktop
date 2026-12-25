import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { CommitDialog } from "@/features/commit/CommitDialog";
import { useCommitSubmit } from "@/features/commit/useCommitSubmit";
import { TabPanel } from "@/features/repository/TabPanel";
import {
  type CommitOptions,
  loadCommitOptions,
  saveCommitOption,
} from "@/lib/commit-options/store";
import { gitBranches, gitFetch, gitRemotes, gitStatus } from "@/lib/git/api";
import { publishRepoKey } from "@/lib/git/queries";
import { BRANCH_PUSH_KEY, branchPushKey } from "@/lib/git/queries/push-writes";
import type { Branch, BranchHead } from "@/lib/git/types";
import { useMutation } from "@/lib/started-mutation";
import { useErrorDialog } from "@/lib/stores/error-dialog";
import { repoNameFromPath } from "@/lib/stores/notifications";
import { useRepoVisitKey } from "@/lib/stores/repo-visit";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

// The push that follows a commit, over the real queries, with the git calls
// stubbed under them. The push is reached only through its spy.
const REPO = "C:/repos/demo";
const OTHER = "C:/repos/other";
const SIBLING = "C:/repos/demo-wt";
const BEFORE = "1".repeat(40);
const LANDED = `abc1234${"0".repeat(33)}`;
const LATER = "2".repeat(40);

const h = vi.hoisted(() => ({
  commit: vi.fn(),
  push: vi.fn(),
  locked: false,
}));

vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitStatus: vi.fn(),
  gitRemotes: vi.fn(),
  gitBranches: vi.fn(),
  gitFetch: vi.fn(),
  gitCommit: h.commit,
  gitPush: h.push,
  // The dialog's own reads.
  gitWorkingLineStats: async () => ({ staged: [], unstaged: [] }),
  gitCommitAuthors: async () => [],
  gitUserIdentity: async () => ({ name: "Pat", email: "pat@example.com" }),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => {
  const identityOf = (repo: string) =>
    repo === SIBLING ? `${REPO}/.git` : `${repo}/.git`;
  return {
    ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
    peekRepoIdentity: identityOf,
    repoIdentityStrict: async (repo: string) => identityOf(repo),
  };
});
vi.mock("@/lib/commit-options/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/commit-options/store")>()),
  loadCommitOptions: vi.fn(),
  saveCommitOption: vi.fn(),
}));
vi.mock("@/lib/branch-rules/queries", () => ({
  useEffectiveBranchRules: () => ({}),
  useEffectiveBranchRulesSettling: () => false,
}));
vi.mock("@/lib/branch-rules/match", () => ({
  requiresPullRequest: () => h.locked,
}));
vi.mock("@/features/commit/useGenerateCommitMessage", () => ({
  useGenerateCommitMessage: () => ({
    generate: () => undefined,
    cancel: () => undefined,
    generating: false,
  }),
}));
vi.mock("@/lib/automations/runner", () => ({
  triggerAutomations: () => undefined,
}));
vi.mock("@/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/analytics")>()),
  track: () => undefined,
}));
vi.mock("@/lib/settings/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/queries")>()),
  useAiEnabled: () => false,
  useAiConfigured: () => false,
}));

const ui = () => useUiStore.getState();
let disk: CommitOptions;
let head: BranchHead;
let rows: Partial<Branch>[];
let client: QueryClient;
/** What the user saw and what was sent, in order. */
let events: string[];

const headOn = (over: Partial<BranchHead> = {}): BranchHead => ({
  name: "main",
  detached: false,
  oid: BEFORE,
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  upstreamGone: false,
  upstreamRemote: "origin",
  upstreamBranch: "main",
  pushNameMismatch: false,
  upstreamIsRemoteDefault: false,
  pushRemote: "origin",
  pushBranch: "main",
  ...over,
});

beforeEach(() => {
  events = [];
  disk = { signoff: false, pushAfterCommit: true };
  head = headOn();
  rows = [];
  h.locked = false;
  h.commit.mockReset();
  h.push.mockReset();
  h.push.mockImplementation(async () => {
    events.push("push");
    return "leaseAndIncludes";
  });
  vi.mocked(gitStatus).mockImplementation(async () => ({
    branch: { ...head },
    entries: [
      {
        path: "a.txt",
        origPath: null,
        staged: "modified",
        unstaged: null,
      } as never,
    ],
  }));
  vi.mocked(gitRemotes).mockImplementation(async () => ["origin"]);
  vi.mocked(gitBranches).mockImplementation(async () => rows as Branch[]);
  vi.mocked(gitFetch).mockReturnValue(new Promise(() => undefined));
  vi.mocked(loadCommitOptions).mockReset();
  vi.mocked(loadCommitOptions).mockImplementation(async () => ({ ...disk }));
  vi.mocked(saveCommitOption).mockReset();
  for (const level of ["success", "info", "warning", "error"] as const)
    vi.spyOn(toast, level).mockImplementation((message) => {
      events.push(`${level}: ${String(message)}`);
      return "";
    });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ repoPath: REPO, repoTab: "changes" });
});

afterEach(() => {
  act(() => onlineManager.setOnline(true));
  vi.restoreAllMocks();
  useErrorDialog.setState(useErrorDialog.getInitialState(), true);
  useUiStore.setState(useUiStore.getInitialState(), true);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);

/** The commit machinery with the option read and a title typed. */
async function mount() {
  const view = renderHook(
    () =>
      useCommitSubmit(REPO, { onCommitted: () => void events.push("closed") }),
    { wrapper },
  );
  await waitFor(() => {
    expect(view.result.current.options.read).toBe("ready");
    expect(view.result.current.branchName).not.toBeUndefined();
    expect(view.result.current.stagedCount).toBe(1);
  });
  act(() => {
    ui().setCommitTitle("Fix");
  });
  return view;
}

type View = Awaited<ReturnType<typeof mount>>;

/** Presses Commit and holds it until `land`, whose `then` runs as it lands. */
async function press({ result }: View) {
  let resolve: (value: unknown) => void = () => undefined;
  h.commit.mockReturnValueOnce(
    new Promise((res) => {
      resolve = res;
    }),
  );
  let done: Promise<void> = Promise.resolve();
  await act(async () => {
    done = result.current.doCommit();
  });
  expect(h.commit).toHaveBeenCalledTimes(1);
  return {
    /** HEAD as the commit left it, unless the case moves it elsewhere. */
    land: (over: Partial<BranchHead> = {}, hash = LANDED) =>
      act(async () => {
        head = headOn({ ...head, oid: hash, ahead: 1, ...over });
        resolve({ hash, raced: null });
        await done;
        // The continuation is unawaited by design; give it its reads.
        for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
      }),
  };
}

const COMMITTED = ["closed", "success: Committed abc1234"];
const COMMITTED_AWAY = ["closed", "success: Committed abc1234 in demo"];
const notPushed = (clause: string, away = "") =>
  `Committed abc1234${away}, but it wasn't pushed: ${clause}`;
/** What the push mutation was given, the client-only fields included. */
const pushVars = () =>
  client
    .getMutationCache()
    .findAll({ mutationKey: BRANCH_PUSH_KEY })
    .map((m) => m.state.variables);

/** Leaves a write filed under `key` running until the test ends. What it calls is
 *  no matter: the holds read its key and variables. */
function runElsewhere(key: readonly unknown[], vars: object) {
  const { result } = renderHook(
    () =>
      useMutation({
        mutationKey: key,
        mutationFn: (_vars: object) => gitFetch(REPO),
      }),
    { wrapper },
  );
  act(() => void result.current.mutateAsync(vars));
}

describe("a commit with the option on", () => {
  it("pushes the branch it landed on, once the commit is reported", async () => {
    const run = await press(await mount());
    expect(events).toEqual([]);
    await run.land();
    expect(events).toEqual([
      ...COMMITTED,
      "push",
      "success: Pushed main to origin/main",
    ]);
    expect(pushVars()).toStrictEqual([
      {
        setUpstream: false,
        branch: "main",
        remote: "origin",
        remoteBranch: "main",
        startedOn: "main",
        expectedBranch: "main",
        expectedHead: LANDED,
        updateOnly: true,
      },
    ]);
    expect(h.push).toHaveBeenCalledExactlyOnceWith(
      REPO,
      false,
      false,
      "main",
      "origin",
      "main",
      {
        expectedBranch: "main",
        expectedHead: LANDED,
        creates: undefined,
        updateOnly: true,
      },
    );
  });

  it("pushes what a post-commit hook left on the branch", async () => {
    const run = await press(await mount());
    await run.land({}, LATER);
    expect(pushVars()).toMatchObject([{ expectedHead: LATER }]);
    expect(events.at(-1)).toBe("success: Pushed main to origin/main");
  });

  it("names the upstream by its own remote and branch", async () => {
    head = headOn({
      upstream: "origin/topic",
      upstreamBranch: "topic",
      pushBranch: "topic",
    });
    const run = await press(await mount());
    await run.land();
    expect(pushVars()).toMatchObject([
      { branch: "main", remote: "origin", remoteBranch: "topic" },
    ]);
    expect(events.at(-1)).toBe("success: Pushed main to origin/topic");
  });

  it.each([
    ["switched repositories", OTHER],
    ["went back to the repository list", null],
  ])(
    "pushes the repository that committed after the user %s",
    async (_name, repoPath) => {
      const run = await press(await mount());
      vi.mocked(gitStatus).mockClear();
      vi.mocked(loadCommitOptions).mockClear();
      act(() => useUiStore.setState({ repoPath }));
      await run.land();
      expect(events).toEqual([
        ...COMMITTED_AWAY,
        "push",
        "success: Pushed main to origin/main in demo",
      ]);
      expect(h.push.mock.calls.map(([repo]) => repo)).toEqual([REPO]);
      expect(pushVars()).toMatchObject([
        { branch: "main", expectedBranch: "main", expectedHead: LANDED },
      ]);
      // What the push rests on was read again, and there too.
      for (const read of [gitStatus, loadCommitOptions]) {
        const repos = vi.mocked(read).mock.calls.map(([repo]) => repo);
        expect(new Set(repos)).toEqual(new Set([REPO]));
      }
    },
  );

  it("settles after the user left, and says where", async () => {
    let settle: () => void = () => undefined;
    h.push.mockReturnValueOnce(
      new Promise<void>((r) => {
        settle = r;
      }),
    );
    const run = await press(await mount());
    await run.land();
    expect(events).toEqual(COMMITTED);
    act(() => useUiStore.setState({ repoPath: "C:/repos/other" }));
    await act(async () => settle());
    await waitFor(() =>
      expect(events.at(-1)).toBe("success: Pushed main to origin/main in demo"),
    );
  });
});

describe("a commit that lands after a visit to another repository", () => {
  let surface: ReturnType<typeof useCommitSubmit> | null = null;
  function Surface({ repo }: { repo: string }) {
    surface = useCommitSubmit(repo);
    return null;
  }
  /** The commit box as RepositoryView holds it: under the Changes tab, keyed on
   *  the repository visit. */
  function Host({ shown }: { shown: boolean }) {
    const repo = useUiStore((s) => s.repoPath) ?? "";
    const key = useRepoVisitKey(repo);
    return (
      <TabPanel active={shown}>
        <Surface key={key} repo={repo} />
      </TabPanel>
    );
  }
  const settle = () =>
    act(async () => {
      for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r));
    });
  const visit = (repoPath: string) =>
    act(() =>
      useUiStore.setState((s) => ({ repoPath, repoVisit: s.repoVisit + 1 })),
    );

  it.each([
    ["on another tab", false],
    ["on Changes", true],
  ])("pushes its own repository, back there %s", async (_name, changes) => {
    const view = render(<Host shown />, { wrapper });
    await waitFor(() => {
      expect(surface?.options.read).toBe("ready");
      expect(surface?.stagedCount).toBe(1);
    });
    act(() => ui().setCommitTitle("Fix"));
    let resolve: (value: unknown) => void = () => undefined;
    h.commit.mockReturnValueOnce(
      new Promise((r) => {
        resolve = r;
      }),
    );
    let done: Promise<void> | undefined;
    await act(async () => {
      done = surface?.doCommit();
    });
    visit(OTHER);
    await settle();
    view.rerender(<Host shown={false} />);
    await settle();
    visit(REPO);
    await settle();
    if (changes) view.rerender(<Host shown />);
    await settle();
    head = headOn({ oid: LANDED, ahead: 1 });
    await act(async () => {
      resolve({ hash: LANDED, raced: null });
      await done;
    });
    await settle();
    expect(h.push.mock.calls.map(([repo]) => repo)).toEqual([REPO]);
    expect(events.at(-1)).toBe("success: Pushed main to origin/main");
  });

  /** The dialog as the app holds it: mounted with the repository view alone. */
  function DialogHost() {
    const shown = useUiStore((s) => s.view === "repo");
    const repo = useUiStore((s) => s.repoPath);
    const key = useRepoVisitKey(repo ?? "");
    return shown && repo !== null ? (
      <CommitDialog key={key} repoPath={repo} />
    ) : null;
  }
  const enter = (root: string) =>
    ui().openRepo({ root, name: repoNameFromPath(root) });
  const open = (root: string) => act(() => enter(root));

  /** Holds a commit pressed in the dialog of `REPO`, and lands it on demand. */
  async function pressInDialog() {
    open(REPO);
    render(<DialogHost />, { wrapper });
    await settle();
    act(() => {
      ui().openCommitDialog();
      ui().setCommitTitle("Fix");
    });
    let resolve: (value: unknown) => void = () => undefined;
    h.commit.mockReturnValueOnce(
      new Promise((r) => {
        resolve = r;
      }),
    );
    const commit = await screen.findByRole("button", {
      name: "Commit (1) to main",
    });
    await act(async () => commit.click());
    expect(h.commit).toHaveBeenCalledTimes(1);
    return async () => {
      head = headOn({ oid: LANDED, ahead: 1 });
      await act(async () => resolve({ hash: LANDED, raced: null }));
      await settle();
    };
  }

  it.each([
    ["the repository list", () => ui().closeRepo()],
    ["Settings", () => ui().openSettings()],
  ])("pushes from the dialog, back through %s", async (_name, leave) => {
    const land = await pressInDialog();
    open(OTHER);
    await settle();
    act(leave);
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    open(REPO);
    await settle();
    expect(ui()).toMatchObject({ view: "repo", repoPath: REPO });
    await land();
    expect(h.push.mock.calls.map(([repo]) => repo)).toEqual([REPO]);
    expect(events.at(-1)).toBe("success: Pushed main to origin/main");
  });

  it.each<[string, () => void, string]>([
    ["another repository", () => enter(OTHER), " in demo"],
    ["another worktree of it", () => enter(SIBLING), " in demo"],
    ["the repository list", () => ui().closeRepo(), " in demo"],
    [
      "the repository list, from another repository",
      () => {
        enter(OTHER);
        ui().closeRepo();
      },
      " in demo",
    ],
    ["Settings", () => ui().openSettings(), ""],
    [
      "Settings, from another repository",
      () => {
        enter(OTHER);
        ui().openSettings();
      },
      " in demo",
    ],
  ])(
    "pushes from the dialog while the user is on %s",
    async (_name, leave, away) => {
      const land = await pressInDialog();
      act(leave);
      await settle();
      await land();
      expect(h.push.mock.calls.map(([repo]) => repo)).toEqual([REPO]);
      expect(events.at(-1)).toBe(`success: Pushed main to origin/main${away}`);
    },
  );
});

describe("a commit that no push follows, silently", () => {
  it("with the option off", async () => {
    disk.pushAfterCommit = false;
    const run = await press(await mount());
    await run.land();
    expect(events).toEqual(COMMITTED);
    expect(vi.mocked(gitRemotes)).not.toHaveBeenCalled();
    expect(vi.mocked(gitBranches)).not.toHaveBeenCalled();
  });

  it("when it amends", async () => {
    const view = await mount();
    act(() =>
      useUiStore.setState({ amendingHash: BEFORE, amendingBranch: "main" }),
    );
    const run = await press(view);
    await run.land();
    expect(events).toEqual(["closed", "success: Amended abc1234"]);
    expect(h.push).not.toHaveBeenCalled();
  });

  it.each([
    ["switched repositories", OTHER],
    ["went back to the repository list", null],
  ])(
    "when it amends, naming the repository after the user %s",
    async (_name, repoPath) => {
      const view = await mount();
      act(() =>
        useUiStore.setState({ amendingHash: BEFORE, amendingBranch: "main" }),
      );
      const run = await press(view);
      act(() => useUiStore.setState({ repoPath }));
      await run.land();
      expect(events).toEqual(["closed", "success: Amended abc1234 in demo"]);
      expect(h.push).not.toHaveBeenCalled();
    },
  );

  it.each<[string, Partial<BranchHead>, Partial<Branch>[]]>([
    [
      "on an unpublished branch",
      {
        upstream: null,
        upstreamRemote: null,
        upstreamBranch: null,
        pushRemote: null,
        pushBranch: null,
      },
      [],
    ],
    ["on a kept-local branch", {}, [{ name: "main", keepLocal: true }]],
    [
      "on a branch that tracks a local one",
      {
        upstream: "base",
        upstreamRemote: null,
        upstreamBranch: null,
        pushRemote: null,
        pushBranch: null,
      },
      [{ name: "main", upstreamRemote: "." }],
    ],
    ["where Push goes somewhere else", { pushRemote: "fork" }, []],
    ["on a branch that is behind", { behind: 1 }, []],
  ])("%s", async (_name, over, listed) => {
    head = headOn(over);
    rows = listed;
    const view = await mount();
    await waitFor(() =>
      expect(view.result.current.options.pushPlan).toMatchObject({
        kind: "skip",
        target: null,
      }),
    );
    await waitFor(() =>
      expect(view.result.current.options.pushPlan).not.toMatchObject({
        why: "reading",
      }),
    );
    const run = await press(view);
    await run.land();
    expect(events).toEqual(COMMITTED);
    expect(h.push).not.toHaveBeenCalled();
  });

  it.each([
    ["", REPO, COMMITTED],
    [", from another repository", OTHER, COMMITTED_AWAY],
    [", from the repository list", null, COMMITTED_AWAY],
  ])(
    "when the option was turned off while the commit ran%s",
    async (_name, repoPath, reported) => {
      const run = await press(await mount());
      act(() => useUiStore.setState({ repoPath }));
      disk.pushAfterCommit = false;
      await run.land({ name: "other" });
      expect(events).toEqual(reported);
      expect(h.push).not.toHaveBeenCalled();
    },
  );

  it("on a branch locked against direct commits, which never commits", async () => {
    h.locked = true;
    const view = await mount();
    await act(() => view.result.current.doCommit());
    expect(h.commit).not.toHaveBeenCalled();
    expect(h.push).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });
});

describe("a push that was promised and didn't start", () => {
  const stopped: [string, () => void, Partial<BranchHead>, string][] = [
    [
      "the branch was switched or renamed",
      () => undefined,
      { name: "other" },
      "other is checked out now",
    ],
    [
      "HEAD was detached",
      () => undefined,
      { name: null, detached: true },
      "HEAD is detached now",
    ],
    [
      "the branch moved on",
      () => undefined,
      { oid: LATER },
      "main has moved on since",
    ],
    ["a fetch found it behind", () => undefined, { behind: 2 }, "pull first"],
    [
      "the status couldn't be read",
      () => vi.mocked(gitStatus).mockRejectedValue({ kind: "io", message: "" }),
      {},
      "couldn't read the branch",
    ],
    [
      "the options couldn't be read",
      () => vi.mocked(loadCommitOptions).mockRejectedValue(new Error("locked")),
      {},
      "couldn't read the commit options",
    ],
  ];
  it.each(stopped)("%s", async (_name, meanwhile, over, clause) => {
    const run = await press(await mount());
    act(() => meanwhile());
    await run.land(over);
    expect(events).toEqual([...COMMITTED, `warning: ${notPushed(clause)}`]);
    expect(h.push).not.toHaveBeenCalled();
  });

  describe.each([
    ["switched repositories", OTHER],
    ["went back to the repository list", null],
  ])("after the user %s, naming the one left", (_name, repoPath) => {
    it.each(stopped)("%s", async (_name, meanwhile, over, clause) => {
      const run = await press(await mount());
      act(() => {
        useUiStore.setState({ repoPath });
        meanwhile();
      });
      await run.land(over);
      expect(events).toEqual([
        ...COMMITTED_AWAY,
        `warning: ${notPushed(clause, " in demo")}`,
      ]);
      expect(h.push).not.toHaveBeenCalled();
    });

    it("the app is offline", async () => {
      const run = await press(await mount());
      act(() => {
        useUiStore.setState({ repoPath });
        onlineManager.setOnline(false);
      });
      await run.land();
      expect(events).toEqual([
        ...COMMITTED_AWAY,
        `info: ${notPushed("you're offline", " in demo")}`,
      ]);
      expect(h.push).not.toHaveBeenCalled();
    });
  });

  it("the app is offline", async () => {
    const view = await mount();
    act(() => onlineManager.setOnline(false));
    expect(view.result.current.options.pushPlan).toMatchObject({
      why: "offline",
    });
    const run = await press(view);
    await run.land();
    expect(events).toEqual([
      ...COMMITTED,
      `info: ${notPushed("you're offline")}`,
    ]);
    expect(h.push).not.toHaveBeenCalled();
  });

  it.each<[string, readonly unknown[], object, string]>([
    [
      "another push runs here",
      branchPushKey(REPO, `${REPO}/.git`),
      { setUpstream: false, branch: "other" },
      "another push is running",
    ],
    [
      "another worktree pushes the branch",
      branchPushKey(SIBLING, `${REPO}/.git`),
      { setUpstream: false, branch: "main" },
      "another push is running",
    ],
    [
      "the repository is being published",
      publishRepoKey(REPO, `${REPO}/.git`),
      { provider: "github", name: "demo", branch: "main" },
      "a publish is running",
    ],
  ])("%s", async (_name, key, vars, clause) => {
    const view = await mount();
    runElsewhere(key, vars);
    await waitFor(() =>
      expect(view.result.current.options.pushPlan).toMatchObject({
        kind: "skip",
        target: "origin/main",
      }),
    );
    const run = await press(view);
    await run.land();
    expect(events).toEqual([...COMMITTED, `info: ${notPushed(clause)}`]);
    // The same holds, met after the user left.
    events = [];
    h.commit.mockClear();
    act(() => ui().setCommitTitle("Again"));
    const away = await press(view);
    act(() => useUiStore.setState({ repoPath: OTHER }));
    await away.land();
    expect(events).toEqual([
      ...COMMITTED_AWAY,
      `info: ${notPushed(clause, " in demo")}`,
    ]);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("reports the second of two quick commits, whose push the first one's holds", async () => {
    h.push.mockReturnValue(new Promise(() => undefined));
    const view = await mount();
    const first = await press(view);
    await first.land();
    expect(h.push).toHaveBeenCalledTimes(1);
    h.commit.mockClear();
    act(() => ui().setCommitTitle("Again"));
    const second = await press(view);
    await second.land({}, LATER);
    expect(events).toEqual([
      ...COMMITTED,
      "closed",
      "success: Committed 2222222",
      "info: Committed 2222222, but it wasn't pushed: another push is running",
    ]);
    expect(h.push).toHaveBeenCalledTimes(1);
  });
});

describe("a push that fails", () => {
  const cases: [string, object, string, string | undefined][] = [
    [
      "a refusal of the backend's",
      {
        kind: "git",
        message:
          "main changed or was deleted on origin, so nothing was pushed.",
        stderr: "main changed or was deleted on origin, so nothing was pushed.",
      },
      "error: Committed abc1234, but it wasn't pushed",
      "main changed or was deleted on origin, so nothing was pushed.",
    ],
    [
      "a timeout",
      { kind: "timeout", message: "git operation timed out after 600s" },
      "error: Committed abc1234. The push may not have gone through",
      "Git operation timed out after 600s",
    ],
    [
      "a local read before the push that timed out",
      { kind: "timeout", message: "git operation timed out after 30s" },
      "error: Committed abc1234, but it wasn't pushed",
      "Git operation timed out after 30s",
    ],
    [
      "a connection lost after sending",
      {
        kind: "git",
        message: "git failed",
        stderr:
          "send-pack: unexpected disconnect while reading sideband packet\nfatal: the remote end hung up unexpectedly\n",
      },
      "error: Committed abc1234. The push may not have gone through",
      undefined,
    ],
    [
      "a commit made before it started",
      { kind: "pushTipMoved", message: "Review it", branch: "main" },
      `warning: ${notPushed("main has moved on since")}`,
      undefined,
    ],
  ];
  it.each(cases)(
    "says so beside the commit: %s",
    async (_name, error, report, description) => {
      h.push.mockRejectedValueOnce(error);
      const run = await press(await mount());
      act(() => ui().setCommitTitle("The next one"));
      await run.land();
      // A dialog that holds the next message stays open, so no "closed" here.
      expect(events).toEqual(["success: Committed abc1234", report]);
      if (description !== undefined)
        expect(toast.error).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ description }),
        );
      // The commit's draft is neither put back nor is a newer one cleared.
      expect(ui().commitTitle).toBe("The next one");
    },
  );

  it.each([
    ["switched repositories", OTHER],
    ["went back to the repository list", null],
  ])(
    "names the repository when it fails after the user %s",
    async (_name, repoPath) => {
      for (const [, error, report] of cases) {
        events = [];
        h.commit.mockClear();
        act(() => useUiStore.setState({ repoPath: REPO }));
        const view = await mount();
        h.push.mockRejectedValueOnce(error);
        const run = await press(view);
        act(() => useUiStore.setState({ repoPath }));
        await run.land();
        expect(events).toEqual([
          ...COMMITTED_AWAY,
          report.replace("Committed abc1234", "Committed abc1234 in demo"),
        ]);
        view.unmount();
      }
    },
  );

  it("names where HEAD went when the push's own check finds it moved", async () => {
    h.push.mockImplementationOnce(async () => {
      head = headOn({ name: "other", oid: LATER });
      throw { kind: "pushHeadMoved", message: "", expected: "main" };
    });
    const run = await press(await mount());
    await run.land();
    expect(events).toEqual([
      ...COMMITTED,
      `warning: ${notPushed("other is checked out now")}`,
    ]);
  });

  it("names the repository when the user left it before its push was refused", async () => {
    h.push.mockImplementationOnce(async () => {
      useUiStore.setState({ repoPath: OTHER });
      throw { kind: "pushTipMoved", message: "", branch: "main" };
    });
    const run = await press(await mount());
    await run.land();
    expect(events).toEqual([
      ...COMMITTED,
      "warning: Committed abc1234 in demo, but it wasn't pushed: main has moved on since",
    ]);
  });
});
