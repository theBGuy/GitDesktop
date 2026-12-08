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
import { RenameBranchDialog } from "@/features/repository/RenameBranchDialog";
import { useGenerateBranchName } from "@/features/repository/useGenerateBranchName";
import { createAiClient } from "@/lib/ai/client";
import {
  gitBranchAhead,
  gitBranches,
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
    expect(onName).toHaveBeenCalledWith("feat/new-thing");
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
