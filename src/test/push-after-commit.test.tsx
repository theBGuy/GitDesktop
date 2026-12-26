import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
  useQuery,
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
  onTestFinished,
  vi,
} from "vitest";
import { CommitDialog } from "@/features/commit/CommitDialog";
import { useCommitSubmit } from "@/features/commit/useCommitSubmit";
import { TabPanel } from "@/features/repository/TabPanel";
import { useSaveCommitOption } from "@/lib/commit-options/queries";
import {
  type CommitOptionName,
  type CommitOptions,
  loadCommitOptions,
  saveCommitOption,
} from "@/lib/commit-options/store";
import {
  gitBranches,
  gitFetch,
  gitRemotes,
  gitStatus,
  gitUndoCommit,
} from "@/lib/git/api";
import { publishRepoKey, repoKeys, useUndoCommit } from "@/lib/git/queries";
import { BRANCH_PUSH_KEY, branchPushKey } from "@/lib/git/queries/push-writes";
import { repoIdentityQueryOptions } from "@/lib/git/repo-identity-query";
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
const LATEST = "3".repeat(40);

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
  gitUndoCommit: vi.fn(),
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
  let reject: (error: unknown) => void = () => undefined;
  h.commit.mockReturnValueOnce(
    new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    }),
  );
  let done: Promise<void> = Promise.resolve();
  await act(async () => {
    done = result.current.doCommit();
  });
  expect(h.commit).toHaveBeenCalledTimes(1);
  return {
    /** HEAD as the commit left it, unless the case moves it elsewhere. */
    land: (
      over: Partial<BranchHead> = {},
      hash = LANDED,
      unconfirmed = false,
    ) =>
      act(async () => {
        head = headOn({ ...head, oid: hash, ahead: 1, ...over });
        resolve({ hash, unconfirmed, raced: null });
        await done;
        // The continuation is unawaited by design; give it its reads.
        for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
      }),
    fail: () =>
      settling(() => reject({ kind: "git", message: "no", stderr: "no" })),
  };
}

const COMMITTED = ["closed", "success: Committed abc1234"];
const COMMITTED_AWAY = ["closed", "success: Committed abc1234 in demo"];
const skipped = (clause: string, away = "") =>
  `Committed abc1234${away}, but its push was skipped: ${clause}`;
/** What the push mutation was given, the client-only fields included. */
const pushVars = () =>
  client
    .getMutationCache()
    .findAll({ mutationKey: BRANCH_PUSH_KEY })
    .map((m) => m.state.variables);

/** Lets every continuation and read that follows `fn` run. */
const settling = (fn: () => void) =>
  act(async () => {
    fn();
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r));
  });

/** Holds every status read made once the next commit is reported, since the commit's
 *  own end waits for one; the returned answer lets them go, with HEAD as it is then. */
function holdStatus() {
  const status = vi.mocked(gitStatus).getMockImplementation();
  const held: (() => void)[] = [];
  vi.mocked(gitStatus).mockImplementation((repo) =>
    events.at(-1)?.startsWith("success: Committed")
      ? new Promise((resolve) => {
          held.push(() => resolve(status?.(repo) as never));
        })
      : (status?.(repo) as never),
  );
  return () =>
    settling(() => {
      if (status) vi.mocked(gitStatus).mockImplementation(status);
      for (const go of held) go();
    });
}

/** Holds the next read of the saved options, which answers with what is saved then. */
function holdOptions() {
  let answer: () => void = () => undefined;
  vi.mocked(loadCommitOptions).mockReturnValueOnce(
    new Promise((resolve) => {
      answer = () => resolve({ ...disk });
    }),
  );
  return () => settling(() => answer());
}

/** Leaves a write filed under `key` running until the returned finish is called.
 *  What it calls is no matter: the holds read its key and variables. */
function runElsewhere(key: readonly unknown[], vars: object) {
  let finish: () => void = () => undefined;
  vi.mocked(gitFetch).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve as () => void;
    }),
  );
  const { result } = renderHook(
    () =>
      useMutation({
        mutationKey: key,
        mutationFn: (_vars: object) => gitFetch(REPO),
      }),
    { wrapper },
  );
  act(() => void result.current.mutateAsync(vars));
  return () => settling(finish);
}

/** Leaves the next push running until it is settled. */
function holdPush() {
  let resolve: (value: unknown) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  h.push.mockImplementationOnce(() => {
    events.push("push");
    return new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
  });
  return {
    ok: () => settling(() => resolve("leaseAndIncludes")),
    fail: (error: unknown) => settling(() => reject(error)),
  };
}

/** Presses Commit once more, with the box as an earlier commit left it. */
async function pressAgain(view: View) {
  h.commit.mockClear();
  act(() => ui().setCommitTitle("Again"));
  return press(view);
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
      resolve({ hash: LANDED, unconfirmed: false, raced: null });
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
      await act(async () =>
        resolve({ hash: LANDED, unconfirmed: false, raced: null }),
      );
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

describe("the option turned off while the push's reads run", () => {
  const PUSHED = "success: Pushed main to origin/main";

  it("and saved while git's status is read: no push, no word", async () => {
    const run = await press(await mount());
    const answer = holdStatus();
    await run.land();
    disk.pushAfterCommit = false;
    await answer();
    expect(events).toEqual(COMMITTED);
    expect(h.push).not.toHaveBeenCalled();
  });

  /** A commit whose push waits for its read of the saved options, and a toggle in
   *  `repo` whose saves settle at `finish`. `early` is asked for while the commit
   *  still runs, so ahead of that read. */
  async function readingWithToggle(repo: string, early?: boolean) {
    const finishes: (() => void)[] = [];
    vi.mocked(saveCommitOption).mockImplementation(
      (_repo, name, value) =>
        new Promise((resolve) => {
          finishes.push(() => {
            disk = { ...disk, [name]: value };
            resolve();
          });
        }),
    );
    const save = renderHook(() => useSaveCommitOption(repo), { wrapper });
    const toggle = (
      value: boolean,
      name: CommitOptionName = "pushAfterCommit",
    ) =>
      settling(() => {
        void save.result.current.mutateAsync({ repo, name, value });
      });
    const view = await mount();
    const run = await press(view);
    if (early !== undefined) await toggle(early);
    const answer = holdOptions();
    await run.land();
    expect(events).toEqual(COMMITTED);
    const finish = () =>
      settling(() => {
        for (const go of finishes.splice(0)) go();
      });
    // The ledger of unsettled saves is module-level, so a failed case leaves none.
    onTestFinished(finish);
    return { view, answer, toggle, finish };
  }

  it.each([
    ["here", REPO],
    ["in a linked worktree", SIBLING],
  ])("and still being saved, %s: no push, no word", async (_name, repo) => {
    const { answer, toggle, finish } = await readingWithToggle(repo);
    await toggle(false);
    await answer();
    await finish();
    expect(events).toEqual(COMMITTED);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("and still being saved in a linked worktree, its own identity gone from the cache: no push, no word", async () => {
    const { view, answer, toggle } = await readingWithToggle(SIBLING);
    const { queryKey } = repoIdentityQueryOptions(REPO);
    view.unmount();
    client.removeQueries({ queryKey });
    await toggle(false);
    expect(client.getQueryData(queryKey)).toBeUndefined();
    await answer();
    expect(events).toEqual(COMMITTED);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("and on again: the push goes out", async () => {
    const { answer, toggle, finish } = await readingWithToggle(REPO);
    await toggle(false);
    await toggle(true);
    await answer();
    expect(events).toEqual([...COMMITTED, "push", PUSHED]);
    await finish();
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("before the option is read, and on again since: the push goes out", async () => {
    const { answer, toggle, finish } = await readingWithToggle(REPO, false);
    await finish();
    expect(disk.pushAfterCommit).toBe(false);
    await toggle(true);
    await answer();
    expect(events).toEqual([...COMMITTED, "push", PUSHED]);
    await finish();
  });

  it("while a sign-off is being saved, which says nothing of it: no push", async () => {
    const { answer, toggle } = await readingWithToggle(REPO);
    await toggle(true, "signoff");
    disk.pushAfterCommit = false;
    await answer();
    expect(events).toEqual(COMMITTED);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("and on again by another window, which this one hasn't read: the push goes out", async () => {
    const run = await press(await mount());
    const answer = holdOptions();
    await run.land();
    act(() => {
      client.setQueryData(["commit-options", `${REPO}/.git`], {
        ...disk,
        pushAfterCommit: false,
      });
    });
    await answer();
    expect(events).toEqual([...COMMITTED, "push", PUSHED]);
  });
});

describe("a commit that can't be proven the one made here", () => {
  const WARNING = `warning: ${skipped("couldn't confirm it's the commit you made")}`;

  it("isn't pushed, and says so", async () => {
    const run = await press(await mount());
    await run.land({}, LANDED, true);
    expect(events).toEqual([...COMMITTED, WARNING]);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("says nothing once the option is off", async () => {
    const run = await press(await mount());
    disk.pushAfterCommit = false;
    await run.land({}, LANDED, true);
    expect(events).toEqual(COMMITTED);
  });

  it("doesn't keep the next commit from being pushed", async () => {
    const view = await mount();
    await (await press(view)).land({}, LANDED, true);
    await (await pressAgain(view)).land({}, LATER);
    expect(events).toEqual([
      ...COMMITTED,
      WARNING,
      "closed",
      "success: Committed 2222222",
      "push",
      "success: Pushed main to origin/main",
    ]);
    expect(pushVars()).toMatchObject([{ expectedHead: LATER }]);
  });

  describe("whose next commit moved the branch and hasn't returned", () => {
    async function nextUnderWay() {
      const view = await mount();
      const run = await press(view);
      const answer = holdStatus();
      await run.land({}, LANDED, true);
      const next = await pressAgain(view);
      head = headOn({ oid: LATER, ahead: 2 });
      await answer();
      expect(events).toEqual(COMMITTED);
      return next;
    }

    it("leaves the word to that one once it lands", async () => {
      const next = await nextUnderWay();
      await next.land({}, LATER);
      expect(events).toEqual([
        ...COMMITTED,
        "closed",
        "success: Committed 2222222",
        "push",
        "success: Pushed main to origin/main",
      ]);
    });

    it.each([
      ["still moved", LATER],
      ["taken back", LANDED],
    ])(
      "says so once when that one fails, the branch %s",
      async (_name, oid) => {
        const next = await nextUnderWay();
        head = headOn({ oid, ahead: 1 });
        await next.fail();
        expect(events).toEqual([...COMMITTED, "error: no", WARNING]);
        expect(h.push).not.toHaveBeenCalled();
      },
    );
  });

  it("leaves the word to a commit that lands during its reads", async () => {
    const view = await mount();
    const run = await press(view);
    const answer = holdOptions();
    await run.land({}, LANDED, true);
    await (await pressAgain(view)).land({}, LATER);
    await answer();
    expect(events).toEqual([
      ...COMMITTED,
      "closed",
      "success: Committed 2222222",
      "push",
      "success: Pushed main to origin/main",
    ]);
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
      "main is no longer at that commit",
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
    expect(events).toEqual([...COMMITTED, `warning: ${skipped(clause)}`]);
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
        `warning: ${skipped(clause, " in demo")}`,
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
        `info: ${skipped("you're offline", " in demo")}`,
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
      `info: ${skipped("you're offline")}`,
    ]);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("the repository is being published", async () => {
    const clause = "a publish is running";
    const view = await mount();
    runElsewhere(publishRepoKey(REPO, `${REPO}/.git`), {
      provider: "github",
      name: "demo",
      branch: "main",
    });
    await waitFor(() =>
      expect(view.result.current.options.pushPlan).toMatchObject({
        kind: "skip",
        target: "origin/main",
      }),
    );
    const run = await press(view);
    await run.land();
    expect(events).toEqual([...COMMITTED, `info: ${skipped(clause)}`]);
    // The same holds, met after the user left.
    events = [];
    h.commit.mockClear();
    act(() => ui().setCommitTitle("Again"));
    const away = await press(view);
    act(() => useUiStore.setState({ repoPath: OTHER }));
    await away.land();
    expect(events).toEqual([
      ...COMMITTED_AWAY,
      `info: ${skipped(clause, " in demo")}`,
    ]);
    expect(h.push).not.toHaveBeenCalled();
  });

  it.each([
    ["here", REPO, "other"],
    ["in another worktree, of the branch", SIBLING, "main"],
  ])(
    "a push parked %s while this one's reads ran",
    async (_name, repo, branch) => {
      const run = await press(await mount());
      const answer = holdOptions();
      await run.land();
      expect(events).toEqual(COMMITTED);
      runElsewhere(branchPushKey(repo, `${REPO}/.git`), {
        setUpstream: false,
        branch,
      });
      await settling(() => undefined);
      // Parked: it sends nothing before the connection is back, however long that is.
      const [parked] = client
        .getMutationCache()
        .findAll({ mutationKey: BRANCH_PUSH_KEY, status: "pending" });
      parked.state = { ...parked.state, isPaused: true };
      await answer();
      expect(events).toEqual([
        ...COMMITTED,
        `info: ${skipped("another push is running")}`,
      ]);
      expect(h.push).not.toHaveBeenCalled();
    },
  );

  const TOPIC = {
    upstream: "origin/topic",
    upstreamBranch: "topic",
    pushBranch: "topic",
  };

  it("the branch tracks another one than the line named", async () => {
    const view = await mount();
    await waitFor(() =>
      expect(view.result.current.options.pushPlan).toMatchObject({
        target: "origin/main",
      }),
    );
    const run = await press(view);
    await run.land(TOPIC);
    expect(events).toEqual([
      ...COMMITTED,
      `warning: ${skipped("main tracks origin/topic now")}`,
    ]);
    expect(h.push).not.toHaveBeenCalled();
  });

  it("but one whose line named no destination goes where the branch tracks", async () => {
    let answer: () => void = () => undefined;
    vi.mocked(gitRemotes).mockReturnValue(
      new Promise((resolve) => {
        answer = () => resolve(["origin"]);
      }),
    );
    const view = await mount();
    expect(view.result.current.options.pushPlan).toMatchObject({
      why: "reading",
      target: null,
    });
    const run = await press(view);
    await settling(answer);
    await run.land(TOPIC);
    expect(events.at(-1)).toBe("success: Pushed main to origin/topic");
  });
});

describe("a commit that lands while a push runs", () => {
  const PUSHED = "success: Pushed main to origin/main";
  const AGAIN = ["closed", "success: Committed 2222222"];
  const heads = () =>
    pushVars().map((v) => (v as { expectedHead: string }).expectedHead);

  it.each<[string, unknown]>([
    ["succeeds", null],
    ["fails", { kind: "git", message: "hook said no", stderr: "hook said no" }],
    ["is refused", { kind: "pushTipMoved", message: "", branch: "main" }],
    ["finds HEAD moved", { kind: "pushHeadMoved", message: "", expected: "" }],
  ])(
    "waits for it, then is pushed with one result: the first %s",
    async (_name, error) => {
      const view = await mount();
      const first = holdPush();
      await (await press(view)).land();
      await (await pressAgain(view)).land({}, LATER);
      expect(events).toEqual([...COMMITTED, "push", ...AGAIN]);
      await (error === null ? first.ok() : first.fail(error));
      expect(events).toEqual([...COMMITTED, "push", ...AGAIN, "push", PUSHED]);
      expect(heads()).toEqual([LANDED, LATER]);
    },
  );

  it.each([0, 1, 2, 3])(
    "says it once, whichever of the two is done last (%i)",
    async (slow) => {
      const view = await mount();
      const first = holdPush();
      await (await press(view)).land();
      await (await pressAgain(view)).land({}, LATER);
      // One of the reads after the settle, the first push's own among them, answers
      // after everything else is over.
      let calls = 0;
      const answer = vi.mocked(gitStatus).getMockImplementation();
      vi.mocked(gitStatus).mockImplementation(async (repo) => {
        if (calls++ === slow) await new Promise((r) => setTimeout(r, 60));
        return answer?.(repo) as never;
      });
      await first.fail({ kind: "pushHeadMoved", message: "", expected: "" });
      await waitFor(() => expect(events.at(-1)).toBe(PUSHED));
      await act(() => new Promise((r) => setTimeout(r, 100)));
      expect(events).toEqual([...COMMITTED, "push", ...AGAIN, "push", PUSHED]);
    },
  );

  describe("whose call hasn't returned when the first finds the branch moved", () => {
    const MOVED = `warning: ${skipped("main is no longer at that commit")}`;
    /** The first push refused, or its own read stopping it, once git has the second
     *  commit and before that one's call returns. */
    const finds: [string, () => Promise<{ second: Run; sent: string[] }>][] = [
      ["pushTipMoved", () => refused("pushTipMoved")],
      ["pushHeadMoved", () => refused("pushHeadMoved")],
      ["its own read", stoppedByRead],
    ];
    type Run = Awaited<ReturnType<typeof press>>;

    async function refused(kind: string) {
      const view = await mount();
      const first = holdPush();
      await (await press(view)).land();
      const second = await pressAgain(view);
      head = headOn({ oid: LATER, ahead: 2 });
      await first.fail({ kind, message: "", branch: "main", expected: "" });
      return { second, sent: ["push"] };
    }

    async function stoppedByRead() {
      const view = await mount();
      const run = await press(view);
      const answer = holdStatus();
      await run.land();
      const second = await pressAgain(view);
      head = headOn({ oid: LATER, ahead: 2 });
      await answer();
      return { second, sent: [] };
    }

    it.each(finds)(
      "says one result once it lands (%s)",
      async (_name, find) => {
        const { second, sent } = await find();
        expect(events).toEqual([...COMMITTED, ...sent]);
        await second.land({}, LATER);
        expect(events).toEqual([
          ...COMMITTED,
          ...sent,
          ...AGAIN,
          "push",
          PUSHED,
        ]);
      },
    );

    it.each(finds)(
      "is pushed after all when a hook took the second back (%s)",
      async (_name, find) => {
        const { second, sent } = await find();
        head = headOn({ oid: LANDED, ahead: 1 });
        await second.fail();
        expect(events).toEqual([
          ...COMMITTED,
          ...sent,
          "error: no",
          "push",
          PUSHED,
        ]);
        expect(heads().at(-1)).toBe(LANDED);
      },
    );

    it.each(finds)("says so once when it fails (%s)", async (_name, find) => {
      const { second, sent } = await find();
      expect(events).toEqual([...COMMITTED, ...sent]);
      await second.fail();
      expect(events).toEqual([...COMMITTED, ...sent, "error: no", MOVED]);
      expect(ui().commitTitle).toBe("Again");
    });

    it("says so at once when no push will follow the second", async () => {
      const view = await mount();
      const first = holdPush();
      await (await press(view)).land();
      disk.pushAfterCommit = false;
      await act(async () => {
        await view.result.current.options.setPushAfterCommit(false);
      });
      await waitFor(() =>
        expect(view.result.current.options.pushPlan).toBeNull(),
      );
      await pressAgain(view);
      await first.fail({ kind: "pushTipMoved", message: "", branch: "main" });
      expect(events).toEqual([...COMMITTED, "push", MOVED]);
    });

    it.each<[string, unknown, string]>([
      ["success", null, PUSHED],
      [
        "failure",
        { kind: "git", message: "no", stderr: "no" },
        "error: Committed abc1234, but it wasn't pushed",
      ],
    ])("holds back no other result: a %s", async (_name, error, report) => {
      const view = await mount();
      const first = holdPush();
      await (await press(view)).land();
      const second = await pressAgain(view);
      await (error === null ? first.ok() : first.fail(error));
      expect(events).toEqual([...COMMITTED, "push", report]);
      await second.land({}, LATER);
      expect(events).toEqual([
        ...COMMITTED,
        "push",
        report,
        ...AGAIN,
        "push",
        PUSHED,
      ]);
    });
  });

  it("speaks for the newest commit alone when its own push fails", async () => {
    const view = await mount();
    const first = holdPush();
    await (await press(view)).land();
    await (await pressAgain(view)).land({}, LATER);
    h.push.mockRejectedValueOnce({ kind: "git", message: "no", stderr: "no" });
    await first.fail({ kind: "git", message: "no", stderr: "no" });
    expect(events).toEqual([
      ...COMMITTED,
      "push",
      ...AGAIN,
      "error: Committed 2222222, but it wasn't pushed",
    ]);
  });

  it("sends only the first and the newest of three", async () => {
    const view = await mount();
    const first = holdPush();
    await (await press(view)).land();
    await (await pressAgain(view)).land({}, LATER);
    await (await pressAgain(view)).land({}, LATEST);
    await first.ok();
    expect(heads()).toEqual([LANDED, LATEST]);
    expect(events).toEqual([
      ...COMMITTED,
      "push",
      ...AGAIN,
      "closed",
      "success: Committed 3333333",
      "push",
      PUSHED,
    ]);
  });

  it("leaves the first its own result when the second is on another branch", async () => {
    const view = await mount();
    const first = holdPush();
    await (await press(view)).land();
    head = headOn({
      name: "feat",
      upstream: "origin/feat",
      upstreamBranch: "feat",
      pushBranch: "feat",
    });
    await act(() =>
      client.invalidateQueries({ queryKey: repoKeys.status(REPO) }),
    );
    await waitFor(() => expect(view.result.current.branchName).toBe("feat"));
    await (await pressAgain(view)).land({}, LATER);
    await first.ok();
    expect(events).toEqual([
      ...COMMITTED,
      "push",
      ...AGAIN,
      PUSHED,
      "push",
      "success: Pushed feat to origin/feat",
    ]);
  });

  it("leaves the first its own result when the second fails", async () => {
    const view = await mount();
    const first = holdPush();
    await (await press(view)).land();
    h.commit.mockClear();
    h.commit.mockRejectedValueOnce({
      kind: "git",
      message: "no",
      stderr: "no",
    });
    act(() => ui().setCommitTitle("Again"));
    await act(() => view.result.current.doCommit());
    await first.ok();
    expect(events.at(-1)).toBe(PUSHED);
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["one pressed by hand here", REPO, "other"],
    ["another worktree's of the branch", SIBLING, "main"],
  ])("waits for %s", async (_name, repo, branch) => {
    const view = await mount();
    const finish = runElsewhere(branchPushKey(repo, `${REPO}/.git`), {
      setUpstream: false,
      branch,
    });
    expect(view.result.current.options.pushPlan).toMatchObject({
      kind: "push",
      target: "origin/main",
    });
    await (await press(view)).land();
    expect(events).toEqual(COMMITTED);
    await finish();
    expect(events).toEqual([...COMMITTED, "push", PUSHED]);
  });

  describe("whose own reads another push started under", () => {
    const startPush = (repo: string, branch: string) =>
      runElsewhere(branchPushKey(repo, `${REPO}/.git`), {
        setUpstream: false,
        branch,
      });

    it.each([
      ["one of another branch here", REPO, "other"],
      ["another worktree's of the branch", SIBLING, "main"],
    ])("waits for it, then goes out: %s", async (_name, repo, branch) => {
      const run = await press(await mount());
      const read = holdOptions();
      await run.land();
      const finish = startPush(repo, branch);
      await read();
      expect(events).toEqual(COMMITTED);
      await finish();
      expect(events).toEqual([...COMMITTED, "push", PUSHED]);
    });

    it("waits as often as one starts, reading again each time", async () => {
      const run = await press(await mount());
      const read = holdOptions();
      await run.land();
      const finish = startPush(REPO, "other");
      await read();
      const readAgain = holdOptions();
      await finish();
      const finishNext = startPush(REPO, "third");
      await readAgain();
      expect(events).toEqual(COMMITTED);
      head = headOn({ oid: LANDED, ahead: 1, behind: 1 });
      await finishNext();
      expect(events).toEqual([
        ...COMMITTED,
        `warning: ${skipped("pull first")}`,
      ]);
      expect(h.push).not.toHaveBeenCalled();
    });

    it("says at once that the app went offline too", async () => {
      const run = await press(await mount());
      const read = holdOptions();
      await run.land();
      startPush(REPO, "other");
      act(() => onlineManager.setOnline(false));
      await read();
      expect(events).toEqual([
        ...COMMITTED,
        `info: ${skipped("you're offline")}`,
      ]);
    });
  });

  it("isn't sent while an undo runs", async () => {
    vi.mocked(gitUndoCommit).mockReturnValue(new Promise(() => undefined));
    const undo = renderHook(() => useUndoCommit(REPO), { wrapper });
    const view = await mount();
    const first = holdPush();
    await (await press(view)).land();
    await (await pressAgain(view)).land({}, LATER);
    act(() => {
      void undo.result.current.mutateAsync({
        expectedHead: LATER,
        expectedBranch: "main",
      });
    });
    await first.ok();
    expect(events).toEqual([
      ...COMMITTED,
      "push",
      ...AGAIN,
      "warning: Committed 2222222, but its push was skipped: an undo is running",
    ]);
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it("doesn't wait for another worktree's push of another branch", async () => {
    const view = await mount();
    runElsewhere(branchPushKey(SIBLING, `${REPO}/.git`), {
      setUpstream: false,
      branch: "other",
    });
    await (await press(view)).land();
    expect(events).toEqual([...COMMITTED, "push", PUSHED]);
  });

  it("says at once that the app is offline, with no wait", async () => {
    const view = await mount();
    holdPush();
    await (await press(view)).land();
    act(() => onlineManager.setOnline(false));
    await (await pressAgain(view)).land({}, LATER);
    expect(events.at(-1)).toBe(
      "info: Committed 2222222, but its push was skipped: you're offline",
    );
  });

  it("doesn't wait for a push parked offline, and says the app is offline", async () => {
    const view = await mount();
    const first = holdPush();
    await (await press(view)).land();
    await (await pressAgain(view)).land({}, LATER);
    act(() => onlineManager.setOnline(false));
    runElsewhere(branchPushKey(REPO, `${REPO}/.git`), {
      setUpstream: false,
      branch: "main",
    });
    expect(
      client
        .getMutationCache()
        .findAll({ mutationKey: BRANCH_PUSH_KEY, status: "pending" })
        .map((m) => m.state.isPaused),
    ).toEqual([false, true]);
    await first.ok();
    expect(events).toEqual([
      ...COMMITTED,
      "push",
      ...AGAIN,
      "info: Committed 2222222, but its push was skipped: you're offline",
    ]);
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["switched repositories", OTHER],
    ["went back to the repository list", null],
  ])("goes out after the user %s during the wait", async (_name, repoPath) => {
    const view = await mount();
    const first = holdPush();
    await (await press(view)).land();
    await (await pressAgain(view)).land({}, LATER);
    act(() => useUiStore.setState({ repoPath }));
    await first.ok();
    expect(h.push.mock.calls.map(([repo]) => repo)).toEqual([REPO, REPO]);
    expect(heads()).toEqual([LANDED, LATER]);
    expect(events).toEqual([
      ...COMMITTED,
      "push",
      ...AGAIN,
      "push",
      `${PUSHED} in demo`,
    ]);
  });

  it("ends without a word when the option was turned off during the wait", async () => {
    const view = await mount();
    const first = holdPush();
    await (await press(view)).land();
    await (await pressAgain(view)).land({}, LATER);
    disk.pushAfterCommit = false;
    await first.ok();
    expect(events).toEqual([...COMMITTED, "push", ...AGAIN]);
    expect(h.push).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an amend runs", true],
    ["an ordinary commit runs", false],
  ])("when %s as the wait ends", async (_name, amend) => {
    const view = await mount();
    const first = holdPush();
    await (await press(view)).land();
    await (await pressAgain(view)).land({}, LATER);
    runElsewhere(["commit", REPO], { title: "Next", amend });
    await first.ok();
    expect(events).toEqual([
      ...COMMITTED,
      "push",
      ...AGAIN,
      ...(amend
        ? [
            "warning: Committed 2222222, but its push was skipped: an amend is running",
          ]
        : ["push", PUSHED]),
    ]);
    expect(h.push).toHaveBeenCalledTimes(amend ? 1 : 2);
  });

  it("leaves nothing listening once it went, its surface gone too", async () => {
    const view = await mount();
    const first = holdPush();
    await (await press(view)).land();
    await (await pressAgain(view)).land({}, LATER);
    view.unmount();
    expect(client.getMutationCache().hasListeners()).toBe(true);
    await first.ok();
    expect(client.getMutationCache().hasListeners()).toBe(false);
    expect(heads()).toEqual([LANDED, LATER]);
    expect(events.at(-1)).toBe(PUSHED);
  });
});

describe("a commit that fails", () => {
  it("puts its message back and sends no push when a hook took it back", async () => {
    const why =
      "The commit didn't stay on main: a hook or another Git command moved or undid it. Look for it in the reflog if you need it.";
    h.commit.mockRejectedValueOnce({ kind: "git", message: why, stderr: why });
    const view = await mount();
    await act(() => view.result.current.doCommit());
    await settling(() => undefined);
    expect(events).toEqual([`error: ${why}`]);
    expect(ui().commitTitle).toBe("Fix");
    expect(h.push).not.toHaveBeenCalled();
  });

  /** The keys a commit's end had re-read, each with the title in the box by then. */
  async function refreshed(run: (view: View) => Promise<unknown>) {
    const view = await mount();
    const seen: { key: string; title: string }[] = [];
    const real = client.invalidateQueries.bind(client);
    const spy = vi
      .spyOn(client, "invalidateQueries")
      .mockImplementation((filters, opts) => {
        const key = JSON.stringify(filters?.queryKey);
        seen.push({ key, title: ui().commitTitle });
        return real(filters, opts);
      });
    await run(view);
    spy.mockRestore();
    view.unmount();
    return seen;
  }

  it.each<[string, () => void]>([
    ["a commit", () => undefined],
    [
      "an amend",
      () =>
        useUiStore.setState({ amendingHash: head.oid, amendingBranch: "main" }),
    ],
  ])(
    "re-reads all that a landed one does, its message back first: %s",
    async (_name, arrange) => {
      disk.pushAfterCommit = false;
      const landed = await refreshed(async (view) =>
        (await press(view)).land(),
      );
      h.commit.mockClear();
      const failed = await refreshed(async (view) => {
        act(arrange);
        await (await press(view)).fail();
      });
      const keys = new Set(failed.map((f) => f.key));
      expect(keys).toEqual(new Set(landed.map((f) => f.key)));
      for (const read of ["log", "branches", "unpushed-count", "status"])
        expect(keys).toContain(JSON.stringify(["repo", REPO, read]));
      expect(new Set(failed.map((f) => f.title))).toEqual(new Set(["Fix"]));
    },
  );

  it("doesn't wait for those reads", async () => {
    let reads = 0;
    renderHook(
      () =>
        useQuery({
          queryKey: repoKeys.log(REPO),
          queryFn: () =>
            reads++ === 0 ? "rows" : new Promise(() => undefined),
        }),
      { wrapper },
    );
    const view = await mount();
    h.commit.mockRejectedValueOnce({
      kind: "git",
      message: "no",
      stderr: "no",
    });
    await act(() => view.result.current.doCommit());
    expect(reads).toBe(2);
    expect(ui().commitTitle).toBe("Fix");
  });
});

it("commits a message typed before the repository's branch was read", async () => {
  let answer: () => void = () => undefined;
  const status = vi.mocked(gitStatus).getMockImplementation();
  vi.mocked(gitStatus).mockReturnValueOnce(
    new Promise((resolve) => {
      answer = () => resolve(status?.(REPO) as never);
    }),
  );
  const view = renderHook(() => useCommitSubmit(REPO), { wrapper });
  act(() => {
    ui().setCommitTitle("Early");
    ui().setCommitSkipHooks(true);
  });
  expect(ui().activeDraftKey).toBeNull();
  await settling(answer);
  await waitFor(() => expect(view.result.current.canCommit).toBe(true));
  expect(view.result.current.branchName).toBe("main");
  h.commit.mockResolvedValueOnce({
    hash: LANDED,
    unconfirmed: false,
    raced: null,
  });
  await act(() => view.result.current.doCommit());
  expect(h.commit.mock.calls[0]?.[1]).toBe("Early");
  expect(h.commit.mock.calls[0]?.[6]).toMatchObject({ noVerify: true });
});

describe("a flag set on a HEAD the repository was opened detached on", () => {
  const surface = () => renderHook(() => useCommitSubmit(REPO), { wrapper });
  const switchToMain = async () => {
    head = headOn();
    await act(() =>
      client.invalidateQueries({ queryKey: repoKeys.status(REPO) }),
    );
    await waitFor(() => expect(ui().activeDraftKey).not.toBeNull());
  };

  beforeEach(() => {
    head = headOn({ name: null, detached: true });
  });

  it.each([
    ["one surface", 1],
    ["both surfaces", 2],
  ])(
    "stays off the branch switched to, its text kept: %s",
    async (_n, count) => {
      const views = Array.from({ length: count }, surface);
      await waitFor(() => expect(views[0].result.current.stagedCount).toBe(1));
      act(() => {
        ui().setCommitTitle("Written there");
        ui().setCommitSkipHooks(true);
      });
      await switchToMain();
      expect(ui().commitTitle).toBe("Written there");
      expect(ui().commitSkipHooks).toBe(false);
    },
  );

  it("stays off it when another surface shows the branch", async () => {
    const box = surface();
    await waitFor(() => expect(box.result.current.stagedCount).toBe(1));
    act(() => ui().setCommitSkipHooks(true));
    box.unmount();
    client.clear();
    head = headOn();
    surface();
    await waitFor(() => expect(ui().activeDraftKey).not.toBeNull());
    expect(ui().commitSkipHooks).toBe(false);
    expect(ui().commitDrafts).toEqual({});
  });
});

describe("a push that fails", () => {
  const cases: [string, object, string, string | undefined][] = [
    [
      "a refusal of the backend's",
      {
        kind: "git",
        message: "main changed or was deleted on origin, so it wasn't updated.",
        stderr: "main changed or was deleted on origin, so it wasn't updated.",
      },
      "error: Committed abc1234, but it wasn't pushed",
      "main changed or was deleted on origin, so it wasn't updated.",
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
      "one of two push addresses refused it",
      {
        kind: "git",
        message: "git failed",
        stderr:
          "To a.git\n   5eb5336..82dfeff  main -> main\nTo b.git\n ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to 'b.git'\n",
      },
      "error: Committed abc1234. The push may not have gone through",
      "Not every push address took it.",
    ],
    [
      "both push addresses refused it",
      {
        kind: "git",
        message: "git failed",
        stderr:
          "To a.git\n ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to 'a.git'\nTo b.git\n ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to 'b.git'\n",
      },
      "error: Committed abc1234, but it wasn't pushed",
      "No push address took it.",
    ],
    [
      "HEAD was away when it started, and is back",
      { kind: "pushHeadMoved", message: "Review it", expected: "main" },
      `warning: ${skipped("main wasn't checked out at that moment")}`,
      undefined,
    ],
    [
      "a commit made before it started",
      { kind: "pushTipMoved", message: "Review it", branch: "main" },
      `warning: ${skipped("main is no longer at that commit")}`,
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
      `warning: ${skipped("other is checked out now")}`,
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
      "warning: Committed abc1234 in demo, but its push was skipped: main is no longer at that commit",
    ]);
  });
});
