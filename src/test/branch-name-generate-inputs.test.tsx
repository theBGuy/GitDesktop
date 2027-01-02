import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
import { useAiStream } from "@/features/conversations/useAiStream";
import { CreateBranchDialog } from "@/features/repository/CreateBranchDialog";
import {
  type CommittedNameBase,
  useCommittedNameSource,
} from "@/features/repository/committed-name-source";
import {
  GenerateBranchNameButton,
  useBranchNameGenerateAction,
} from "@/features/repository/GenerateBranchNameButton";
import { RenameBranchDialog } from "@/features/repository/RenameBranchDialog";
import { useGenerateBranchName } from "@/features/repository/useGenerateBranchName";
import { createAiClient } from "@/lib/ai/client";
import { EMPTY_BRANCH_RULES } from "@/lib/branch-rules/types";
import {
  gitBranchAhead,
  gitBranches,
  gitCreateBranch,
  gitDefaultBranch,
  gitRemoteBranches,
  gitStagedDiff,
} from "@/lib/git/api";
import type { Branch, RemoteBranch } from "@/lib/git/types";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/ai/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/client")>()),
  createAiClient: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitBranches: vi.fn(),
  gitCreateBranch: vi.fn(),
  gitStagedDiff: vi.fn(),
  gitBranchDiff: vi.fn(),
  gitBranchAhead: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitRemoteBranches: vi.fn(),
  readRepoInstructions: vi.fn(async () => null),
}));
vi.mock("@/lib/ai/ignore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/ignore")>()),
  aiExcludePatterns: vi.fn(async () => []),
  filterPathsByAiIgnore: vi.fn(async () => ({
    paths: [],
    excluded: 0,
    unreadable: 0,
  })),
}));
// The create dialog's reads include the worktree list.
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(async () => []),
}));
// The rename dialog's pending-push holds key on the repo identity.
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (p: string) => p,
  repoIdentityStrict: async (p: string) => p,
}));
vi.mock("sonner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("sonner")>()),
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  }),
}));

const REPO = "C:/repo";
const DIFF = {
  text: "diff --git a/src/a.ts b/src/a.ts\n+x\n",
  truncated: false,
  files: [{ path: "src/a.ts", additions: 1, deletions: 0 }],
  excludedFiles: 0,
  unreadableFiles: 0,
};
const EMPTY_DIFF = { ...DIFF, text: "", files: [] };
const BRANCHES = ["feat/a", "feat/b", "fix/c", "gd/session/x"].map(
  (name) => ({ name }) as Branch,
);

function deferred<T>() {
  let resolve: (v: T) => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Reads a case leaves unanswered, each settled by afterEach so none outlives
// its test.
const held = new Set<(e: Error) => void>();
function heldRead<T>(): Promise<T> {
  return new Promise<T>((_, reject) => {
    const settle = (e: Error) => {
      held.delete(settle);
      reject(e);
    };
    held.add(settle);
  });
}

let prompts: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  prompts = [];
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(gitStagedDiff).mockResolvedValue(DIFF as never);
  vi.mocked(createAiClient).mockResolvedValue({
    stream: (req: { system?: string; prompt: string }) => {
      prompts.push(`${req.system ?? ""}\n${req.prompt}`);
      return (async function* () {
        yield "feat/new-thing";
      })();
    },
    testConnection: async () => ({ ok: true }),
  } as never);
});

afterEach(async () => {
  await act(async () => {
    for (const settle of [...held]) settle(new Error("test ended"));
  });
  expect(held.size).toBe(0);
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useGenerateBranchName(REPO), { wrapper });
}

const macrotask = () => act(() => new Promise((r) => setTimeout(r, 0)));

function opts(onName = vi.fn()) {
  return {
    entries: [],
    useWorkingTree: true,
    committedRev: null,
    subjectsDescribeTree: false,
    onName,
  };
}

describe("branch name: the branch list is read inside the run", () => {
  // Controls: read `queryClient.getQueryData` without awaiting, first failure
  // A1; drop the `isSessionBranchName` filter, first failure A3.
  it("waits for a pending branch list and drops session branches (a)", async () => {
    const list = deferred<Branch[]>();
    vi.mocked(gitBranches).mockReturnValue(list.promise);
    const onName = vi.fn();
    const { result } = mount();
    let run: Promise<void> = Promise.resolve();
    act(() => {
      run = result.current.generate(opts(onName));
    });
    await waitFor(() => expect(gitStagedDiff).toHaveBeenCalled());
    await macrotask();
    // A1
    expect(createAiClient).not.toHaveBeenCalled();
    await act(async () => list.resolve(BRANCHES));
    await act(() => run);
    expect(prompts).toHaveLength(1);
    // A2
    expect(prompts[0]).toContain("## Branch name prefixes in this repository");
    expect(prompts[0]).toMatch(/^feat\/ 2$/m);
    expect(prompts[0]).toMatch(/^fix\/ 1$/m);
    // A3
    expect(prompts[0]).not.toMatch(/^gd\/ \d+$/m);
    expect(onName).toHaveBeenCalledWith("feat/new-thing", "working-tree");
  });

  // Control: skip the branch-list read; first failure the list-requested
  // assertion.
  it("streams without a prefix section when the list read fails (b)", async () => {
    vi.mocked(gitBranches).mockRejectedValue(new Error("git failed"));
    const { result } = mount();
    await act(() => result.current.generate(opts()));
    expect(gitBranches).toHaveBeenCalledWith(REPO);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("## Branch name prefixes");
  });

  it("settles on Cancel during the wait with no stream (c)", async () => {
    vi.mocked(gitBranches).mockImplementation(() => heldRead());
    const onName = vi.fn();
    const { result } = mount();
    let run: Promise<void> = Promise.resolve();
    act(() => {
      run = result.current.generate(opts(onName));
    });
    await waitFor(() => expect(gitStagedDiff).toHaveBeenCalled());
    await macrotask();
    act(() => result.current.cancel());
    await act(() => run);
    expect(createAiClient).not.toHaveBeenCalled();
    expect(onName).not.toHaveBeenCalled();
    expect(result.current.generating).toBe(false);
  });

  it("toasts the nothing-to-name bail while the list is pending (d)", async () => {
    vi.mocked(gitBranches).mockImplementation(() => heldRead());
    vi.mocked(gitStagedDiff).mockResolvedValue(EMPTY_DIFF as never);
    const { result } = mount();
    await act(() => result.current.generate(opts()));
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(createAiClient).not.toHaveBeenCalled();
  });
});

describe("branch name: the committed-work lookup is read inside the run (f)", () => {
  beforeEach(() => {
    vi.mocked(gitBranches).mockResolvedValue([{ name: "main" } as Branch]);
    vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  });

  // Control: skip the committed-work lookup; first failure the
  // lookup-requested assertion.
  it("streams with no subjects when the lookup fails", async () => {
    vi.mocked(gitRemoteBranches).mockRejectedValue(new Error("offline"));
    const { result } = mount();
    await act(() =>
      result.current.generate({
        ...opts(),
        committedRev: "refs/heads/feat",
        subjectsDescribeTree: true,
      }),
    );
    expect(gitRemoteBranches).toHaveBeenCalledWith(REPO);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toContain("## Commits on this branch");
    expect(gitBranchAhead).not.toHaveBeenCalled();
  });

  it("starts no lookup read for a null compare", async () => {
    const { result } = mount();
    await act(() => result.current.generate(opts()));
    expect(prompts).toHaveLength(1);
    expect(gitDefaultBranch).not.toHaveBeenCalled();
    expect(gitRemoteBranches).not.toHaveBeenCalled();
    expect(gitBranchAhead).not.toHaveBeenCalled();
  });

  it("names a clean tree from the committed fallback once the lookup answers", async () => {
    vi.mocked(gitStagedDiff).mockResolvedValue(EMPTY_DIFF as never);
    vi.mocked(gitRemoteBranches).mockResolvedValue([
      { name: "main", remote: "origin" } as RemoteBranch,
    ]);
    vi.mocked(gitBranchAhead).mockResolvedValue([
      { subject: "Add parser" },
      { subject: "Fix crash" },
    ] as never);
    const { gitBranchDiff } = await import("@/lib/git/api");
    vi.mocked(gitBranchDiff).mockResolvedValue(DIFF as never);
    const { result } = mount();
    await act(() =>
      result.current.generate({
        ...opts(),
        committedRev: "refs/heads/feat",
      }),
    );
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("## Commits on this branch (newest first)");
    expect(prompts[0]).toContain("Add parser");
    expect(gitBranchDiff).toHaveBeenCalledWith(
      REPO,
      "refs/remotes/origin/main",
      "refs/heads/feat",
      expect.any(Number),
      [],
    );
  });
});

describe("branch name: a base of the caller's in place of the default branch", () => {
  const FEAT = "refs/heads/feat";
  const START = "c3".repeat(20);
  const BASE: CommittedNameBase = {
    rev: START,
    label: "the commit this session started from",
  };
  const NO_COMMITS =
    "This session has no commits yet to name the branch after.";

  beforeEach(() => {
    vi.mocked(gitStagedDiff).mockResolvedValue(EMPTY_DIFF as never);
    vi.mocked(gitBranches).mockResolvedValue([{ name: "main" } as Branch]);
    vi.mocked(gitDefaultBranch).mockResolvedValue("main");
    vi.mocked(gitRemoteBranches).mockResolvedValue([
      { name: "main", remote: "origin" } as RemoteBranch,
    ]);
    vi.mocked(gitBranchAhead).mockResolvedValue([
      { subject: "Add parser" },
    ] as never);
  });

  const committedDiff = async (diff: unknown) => {
    const { gitBranchDiff } = await import("@/lib/git/api");
    vi.mocked(gitBranchDiff).mockResolvedValue(diff as never);
    return gitBranchDiff;
  };

  function noDefaultReads() {
    expect(gitDefaultBranch).not.toHaveBeenCalled();
    expect(gitRemoteBranches).not.toHaveBeenCalled();
  }

  it("diffs against that commit and never reads the default branch", async () => {
    const gitBranchDiff = await committedDiff(DIFF);
    const { result } = mount();
    await act(() =>
      result.current.generate({
        ...opts(),
        useWorkingTree: false,
        committedRev: FEAT,
        base: BASE,
      }),
    );
    expect(gitBranchDiff).toHaveBeenCalledWith(
      REPO,
      `${START}^{commit}`,
      FEAT,
      expect.any(Number),
      [],
    );
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Add parser");
    noDefaultReads();
  });

  it("calls the base by its label when nothing is left to name from", async () => {
    await committedDiff(EMPTY_DIFF);
    const { result } = mount();
    await act(() =>
      result.current.generate({
        ...opts(),
        useWorkingTree: false,
        committedRev: FEAT,
        base: BASE,
      }),
    );
    expect(vi.mocked(toast.error).mock.calls).toEqual([
      [
        "No net changes vs the commit this session started from to name this branch after.",
      ],
    ]);
  });

  function lookup(namedRev: string | null, base?: CommittedNameBase) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return renderHook(() => useCommittedNameSource(REPO, namedRev, base), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    }).result;
  }

  // Control: let the hook ignore `base`; first failure A1.
  it("the button's source is compared with the given base", async () => {
    const result = lookup(FEAT, BASE);
    expect(result.current).toEqual({ source: null, status: "pending" });
    await waitFor(() => expect(result.current.status).toBe("ready"));
    // A1
    expect(result.current.source).toEqual({
      base: BASE.label,
      baseRev: `${START}^{commit}`,
      compare: FEAT,
      subjects: ["Add parser"],
    });
    noDefaultReads();
  });

  it("a base that is no full id gives no source and starts no read", async () => {
    const result = lookup(FEAT, { ...BASE, rev: START.slice(0, 7) });
    await macrotask();
    expect(result.current).toEqual({ source: null, status: "ready" });
    expect(gitBranchAhead).not.toHaveBeenCalled();
    noDefaultReads();
  });

  it("says a comparison with the given base failed", async () => {
    vi.mocked(gitBranchAhead).mockRejectedValue(new Error("git failed"));
    const result = lookup(FEAT, BASE);
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.source).toBeNull();
  });

  it("without a base it compares with the default branch once the remote list answers", async () => {
    const remotes = deferred<RemoteBranch[]>();
    vi.mocked(gitRemoteBranches).mockReturnValue(remotes.promise);
    const result = lookup(FEAT);
    await waitFor(() => expect(gitRemoteBranches).toHaveBeenCalled());
    await macrotask();
    expect(result.current).toEqual({ source: null, status: "pending" });
    expect(gitBranchAhead).not.toHaveBeenCalled();
    await act(async () =>
      remotes.resolve([{ name: "main", remote: "origin" } as RemoteBranch]),
    );
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.source).toEqual({
      base: "origin/main",
      baseRev: "refs/remotes/origin/main",
      compare: FEAT,
      subjects: ["Add parser"],
    });
  });

  it("without a base it never settles on the local default over a failed remote list", async () => {
    vi.mocked(gitRemoteBranches).mockRejectedValue(new Error("offline"));
    const result = lookup(FEAT);
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.source).toBeNull();
    expect(gitBranchAhead).not.toHaveBeenCalled();
  });

  it("without a base it reads as ready when the named branch is the local default", async () => {
    vi.mocked(gitRemoteBranches).mockResolvedValue([]);
    const result = lookup("refs/heads/main");
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.source).toBeNull();
    expect(gitBranchAhead).not.toHaveBeenCalled();
  });

  it("a null named rev is ready, with no remote listing and no log walk", async () => {
    const result = lookup(null);
    await macrotask();
    expect(result.current).toEqual({ source: null, status: "ready" });
    expect(gitRemoteBranches).not.toHaveBeenCalled();
    expect(gitBranchAhead).not.toHaveBeenCalled();
  });

  /** A host that names `feat` from its commits, as a dialog composes them. */
  function Host(props: { base?: CommittedNameBase; noSourceReason?: string }) {
    const gen = useGenerateBranchName(REPO);
    const { source, status } = useCommittedNameSource(REPO, FEAT, props.base);
    const shared = {
      gen,
      aiEnabled: true,
      aiConfigured: true,
      hasChanges: false,
      headExists: true,
      nameTarget: "other-branch" as const,
      committedFallback: source,
    };
    const action = useBranchNameGenerateAction({
      ...shared,
      entries: [],
      committedRev: FEAT,
      base: props.base,
      onName: () => undefined,
    });
    return (
      <GenerateBranchNameButton
        {...shared}
        action={action}
        hint=""
        committedStatus={status}
        basedElsewhere={null}
        noSourceReason={props.noSourceReason}
        onSetupAi={() => undefined}
      />
    );
  }

  function renderHost(props: Parameters<typeof Host>[0]) {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <Host {...props} />
      </QueryClientProvider>,
    );
    return screen.getByRole("button", { name: /Generate from changes/ });
  }

  it("the button's press compares with the same base", async () => {
    const gitBranchDiff = await committedDiff(DIFF);
    const user = userEvent.setup();
    const button = renderHost({ base: BASE });
    await waitFor(() =>
      expect(button).not.toHaveAttribute("aria-disabled", "true"),
    );
    await user.click(button);
    await waitFor(() => expect(prompts).toHaveLength(1));
    expect(vi.mocked(gitBranchDiff).mock.calls.map((c) => c[1])).toEqual([
      `${START}^{commit}`,
    ]);
    noDefaultReads();
  });

  it.each([
    [NO_COMMITS, NO_COMMITS],
    [
      undefined,
      "This branch has no commits the default branch doesn't — nothing to name it after",
    ],
  ])(
    "with nothing to name from and noSourceReason %j the button says %j",
    async (noSourceReason, shown) => {
      vi.mocked(gitBranchAhead).mockResolvedValue([]);
      const button = renderHost({ base: BASE, noSourceReason });
      await waitFor(() => expect(button).toHaveAccessibleDescription(shown));
      expect(button).toHaveAttribute("aria-disabled", "true");
    },
  );

  it("a failed lookup outranks the caller's no-source sentence", async () => {
    vi.mocked(gitBranchAhead).mockRejectedValue(new Error("git failed"));
    const button = renderHost({ base: BASE, noSourceReason: NO_COMMITS });
    await waitFor(() =>
      expect(button).toHaveAccessibleDescription(
        "Couldn't check this branch's committed work",
      ),
    );
  });
});

describe("rename dialog: a dirty-tree rename waits for the committed lookup (e)", () => {
  beforeEach(() => {
    useUiStore.setState({ repoPath: REPO });
    vi.mocked(gitBranches).mockResolvedValue(
      ["main", "feat"].map((name) => ({ name }) as Branch),
    );
    vi.mocked(gitDefaultBranch).mockResolvedValue("main");
    vi.mocked(gitBranchAhead).mockResolvedValue([
      { subject: "Add parser" },
      { subject: "Fix crash" },
    ] as never);
  });

  /** The props BranchSwitcher gives a rename of the checked-out branch over a
   *  dirty tree while its committed lookup is pending. */
  function renderRename() {
    const user = userEvent.setup();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <RenameBranchDialog
          repoPath={REPO}
          target="feat"
          targetUpstream={null}
          remoteRename={null}
          currentName="feat"
          onClose={() => undefined}
          aiEnabled
          aiConfigured
          hasChanges
          headExists
          entries={[]}
          committedFallback={null}
          committedStatus="pending"
          committedRev="refs/heads/feat"
          onOpenSettings={() => undefined}
        />
      </QueryClientProvider>,
    );
    return user;
  }

  async function namesFromCommits(how: "button" | "chord") {
    const remotes = deferred<RemoteBranch[]>();
    vi.mocked(gitRemoteBranches).mockReturnValue(remotes.promise);
    const user = renderRename();
    const generate = await screen.findByRole("button", {
      name: /Generate from changes/,
    });
    if (how === "button") {
      await user.click(generate);
    } else {
      act(() => screen.getByLabelText("New name").focus());
      await user.keyboard("{Control>}g{/Control}");
    }
    await waitFor(() => expect(gitStagedDiff).toHaveBeenCalled());
    await macrotask();
    // A1
    expect(createAiClient).not.toHaveBeenCalled();
    await act(async () =>
      remotes.resolve([{ name: "main", remote: "origin" } as RemoteBranch]),
    );
    await waitFor(() => expect(prompts).toHaveLength(1));
    // A2
    expect(prompts[0]).toContain("## Commits on this branch (newest first)");
    expect(prompts[0]).toContain("Add parser");
    expect(prompts[0]).toContain("Fix crash");
  }

  // Control: pass `[]` as the working-tree subjects without awaiting the
  // lookup; first failure A1.
  it.each<"button" | "chord">(["button", "chord"])(
    "names the branch from its commits once the lookup answers (%s)",
    namesFromCommits,
  );
});

describe("create dialog: a name never lands after the host closes it or the repo moves", () => {
  beforeEach(() => {
    useUiStore.setState({ repoPath: REPO });
    vi.mocked(gitBranches).mockResolvedValue(BRANCHES);
    vi.mocked(gitRemoteBranches).mockResolvedValue([]);
    vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  });

  /** A stream that answers only when released, recording its abort signal. */
  function heldStream() {
    const release = deferred<void>();
    const signals: AbortSignal[] = [];
    vi.mocked(createAiClient).mockResolvedValue({
      stream: (req: { abortSignal: AbortSignal }) => {
        signals.push(req.abortSignal);
        return (async function* () {
          await release.promise;
          yield "feat/stale-name";
        })();
      },
      testConnection: async () => ({ ok: true }),
    } as never);
    return { release, signals };
  }

  function renderCreate() {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const ui = (open: boolean, repoPath: string) => (
      <QueryClientProvider client={client}>
        <CreateBranchDialog
          repoPath={repoPath}
          open={open}
          onOpenChange={() => undefined}
          rulesConfig={EMPTY_BRANCH_RULES}
          aiEnabled
          aiConfigured
          hasChanges
          headExists
          entries={[]}
          allBranchNames={["main"]}
          committedFallback={null}
          committedStatus="ready"
          committedRev={null}
          currentName="main"
          defaultName="main"
          onOpenSettings={() => undefined}
        />
      </QueryClientProvider>
    );
    const view = render(ui(true, REPO));
    return {
      rerender: (open: boolean, repoPath = REPO) =>
        view.rerender(ui(open, repoPath)),
    };
  }

  // Control: drop the cancel effect and the repo identity-cancel; first
  // failure A1. An aborted stream never calls `onName`, so dropping the
  // session check there alone stays green here.
  it.each<"reopen" | "repo">(["reopen", "repo"])(
    "drops a name that arrives after a host-side %s",
    async (move) => {
      const { release, signals } = heldStream();
      const user = userEvent.setup();
      const view = renderCreate();
      await user.click(
        await screen.findByRole("button", { name: /Generate from changes/ }),
      );
      await waitFor(() => expect(signals).toHaveLength(1));
      if (move === "reopen") {
        view.rerender(false);
        view.rerender(true);
      } else {
        view.rerender(true, "C:/other");
      }
      await act(async () => release.resolve());
      await macrotask();
      // A1
      expect(signals[0]?.aborted).toBe(true);
      // A2
      expect(screen.getByRole("textbox", { name: "Branch name" })).toHaveValue(
        "",
      );
    },
  );
});

// Control: report through toastError; red: the away row.
it.each([
  ["home", undefined],
  ["away", "In repo"],
])("a create that fails with the user %s notes %s", async (where, note) => {
  useUiStore.setState({ repoPath: REPO });
  vi.mocked(gitBranches).mockResolvedValue(BRANCHES);
  vi.mocked(gitRemoteBranches).mockResolvedValue([]);
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(toast.error).mockClear();
  const held = deferred<void>();
  vi.mocked(gitCreateBranch).mockReturnValueOnce(held.promise);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <CreateBranchDialog
        repoPath={REPO}
        open
        onOpenChange={() => undefined}
        rulesConfig={EMPTY_BRANCH_RULES}
        aiEnabled={false}
        aiConfigured={false}
        hasChanges={false}
        headExists
        entries={[]}
        allBranchNames={["main"]}
        committedFallback={null}
        committedStatus="ready"
        committedRev={null}
        currentName="main"
        defaultName="main"
        onOpenSettings={() => undefined}
      />
    </QueryClientProvider>,
  );
  const user = userEvent.setup();
  await user.type(
    await screen.findByRole("textbox", { name: "Branch name" }),
    "topic",
  );
  await user.click(screen.getByRole("button", { name: "Create branch" }));
  await waitFor(() => expect(gitCreateBranch).toHaveBeenCalled());
  if (where === "away")
    act(() => useUiStore.setState({ repoPath: "C:/other" }));
  await act(async () => held.reject({ kind: "git", message: "boom" }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
  expect(vi.mocked(toast.error).mock.calls[0][1]?.description).toBe(note);
});

describe("create dialog: a committed-work name lands only while the base is HEAD", () => {
  const COMMITTED = {
    base: "main",
    baseRev: "refs/remotes/origin/main",
    compare: "refs/heads/main",
    subjects: ["Add parser"],
  };

  beforeEach(async () => {
    useUiStore.setState({ repoPath: REPO });
    vi.mocked(gitBranches).mockResolvedValue(BRANCHES);
    vi.mocked(gitRemoteBranches).mockResolvedValue([
      { name: "main", remote: "origin" } as RemoteBranch,
    ]);
    vi.mocked(gitDefaultBranch).mockResolvedValue("main");
    vi.mocked(gitBranchAhead).mockResolvedValue([
      { subject: "Add parser" },
    ] as never);
    const { gitBranchDiff } = await import("@/lib/git/api");
    vi.mocked(gitBranchDiff).mockResolvedValue(DIFF as never);
  });

  /** A stream that names the branch only once released. */
  function heldName() {
    const release = deferred<void>();
    vi.mocked(createAiClient).mockResolvedValue({
      stream: (req: { system?: string; prompt: string }) => {
        prompts.push(`${req.system ?? ""}\n${req.prompt}`);
        return (async function* () {
          await release.promise;
          yield "feat/held-name";
        })();
      },
      testConnection: async () => ({ ok: true }),
    } as never);
    return release;
  }

  /** The dialog over HEAD `main`: a clean tree names from committed work, a
   *  dirty one from the working tree. */
  function renderOver(tree: "clean" | "dirty") {
    if (tree === "clean")
      vi.mocked(gitStagedDiff).mockResolvedValue(EMPTY_DIFF as never);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <CreateBranchDialog
          repoPath={REPO}
          open
          onOpenChange={() => undefined}
          rulesConfig={EMPTY_BRANCH_RULES}
          aiEnabled
          aiConfigured
          hasChanges={tree === "dirty"}
          headExists
          entries={[]}
          allBranchNames={["main"]}
          committedFallback={tree === "clean" ? COMMITTED : null}
          committedStatus="ready"
          committedRev={tree === "clean" ? "refs/heads/main" : null}
          currentName="main"
          defaultName="main"
          onOpenSettings={() => undefined}
        />
      </QueryClientProvider>,
    );
  }

  async function nameAcrossBase(tree: "clean" | "dirty", move: boolean) {
    const release = heldName();
    const user = userEvent.setup();
    renderOver(tree);
    await user.click(
      await screen.findByRole("button", { name: /Generate from changes/ }),
    );
    await waitFor(() => expect(prompts).toHaveLength(1));
    if (move) {
      await user.click(screen.getByRole("combobox", { name: "Base it on" }));
      await user.click(
        await screen.findByRole("option", { name: /^origin\/main/ }),
      );
    }
    await act(async () => release.resolve());
    await macrotask();
    return screen.getByRole("textbox", { name: "Branch name" });
  }

  it("lands a committed-work name while the base stays HEAD", async () => {
    expect(await nameAcrossBase("clean", false)).toHaveValue("feat/held-name");
  });

  // Control: drop the committed-source check in `onName`; first failure A1.
  it("drops a committed-work name once the base moves off HEAD", async () => {
    // A1
    expect(await nameAcrossBase("clean", true)).toHaveValue("");
  });

  // The dialog's own rule: uncommitted changes come along whatever the base.
  // Control: apply the committed check to every source; first failure A1.
  it("lands a working-tree name after the base moves", async () => {
    // A1
    expect(await nameAcrossBase("dirty", true)).toHaveValue("feat/held-name");
  });
});

describe("useAiStream: nothing reaches the caller after an abort", () => {
  // Control: drop the abort break in the stream loop; first failure A1.
  it("never hands a chunk yielded after the abort to onChunk", async () => {
    const gate = deferred<void>();
    vi.mocked(createAiClient).mockResolvedValue({
      stream: () =>
        (async function* () {
          yield "first";
          await gate.promise;
          yield " second";
        })(),
      testConnection: async () => ({ ok: true }),
    } as never);
    const onChunk = vi.fn();
    const { result } = renderHook(() => useAiStream(REPO));
    let run: Promise<string | null> = Promise.resolve(null);
    act(() => {
      run = result.current.run(async () => ({ system: "", prompt: "p" }), {
        onChunk,
      });
    });
    await waitFor(() => expect(onChunk).toHaveBeenCalledWith("first"));
    act(() => result.current.cancel());
    let final: string | null = "unset";
    await act(async () => {
      gate.resolve();
      final = await run;
    });
    // A1
    expect(onChunk).toHaveBeenCalledTimes(1);
    // A2
    expect(final).toBeNull();
  });
});
