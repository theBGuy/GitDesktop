import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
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
  onTestFinished,
  vi,
} from "vitest";
import { BranchSwitcher } from "@/features/repository/BranchSwitcher";
import { PROMOTION_BLOCKS_CHECKOUT } from "@/features/repository/checkout-copy";
import { branchRulesOptions } from "@/lib/branch-rules/queries";
import {
  type BranchRulesConfig,
  EMPTY_BRANCH_RULES,
} from "@/lib/branch-rules/types";
import {
  type DeletedBranchEntry,
  forgetDeletedBranch,
  recordDeletedBranches,
} from "@/lib/deleted-branches/store";
import {
  forgeStatus,
  getSecret,
  gitBranchDivergence,
  gitBranches,
  gitBranchTips,
  gitCheckoutBranch,
  gitCreateBranch,
  gitDefaultBranch,
  gitDeleteBranch,
  gitFetch,
  gitKeepLocalHookStatus,
  gitObjectsPresent,
  gitRemoteBranches,
  gitRemotes,
  gitSetBranchKeepLocal,
  gitSetBranchSession,
  gitStashCount,
  gitStatus,
  gitUpdateBranchFrom,
  readRepoBranchRules,
  validateRepo,
} from "@/lib/git/api";
import { cleanedUserWorktreesOptions, publishRepoKey } from "@/lib/git/queries";
import { branchPushKey } from "@/lib/git/queries/push-writes";
import type { Branch, BranchHead, KeepLocalHookStatus } from "@/lib/git/types";
import {
  listUserWorktrees,
  lockWorktree,
  moveUserWorktree,
  removeWorktree,
  type UserWorktree,
} from "@/lib/git/worktree";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { listLocalPrs } from "@/lib/pulls/local";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useMutation } from "@/lib/started-mutation";
import { useUiStore } from "@/lib/stores/ui";
import { listSessions } from "./branch-sessions";
import { summary } from "./fixtures/agent/summaries";
import { unmockedCommands } from "./setup";

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  // Reads the mounted switcher makes.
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
  // Clean up branches' content check, which these cases never need answered.
  gitContentCheckBase: vi.fn(() => new Promise(() => undefined)),
  // The promote dialog's read, which its case never needs answered.
  gitOpState: vi.fn(() => new Promise(() => undefined)),
  // What a write started beside a delete calls; it never answers.
  gitFetch: vi.fn(),
  // The delete, and the reads and writes a Restore makes.
  gitCheckoutBranch: vi.fn(),
  gitDeleteBranch: vi.fn(),
  gitBranchTips: vi.fn(),
  gitObjectsPresent: vi.fn(),
  gitFindCommitsByPrefix: vi.fn(),
  gitSetBranchKeepLocal: vi.fn(),
  gitSetBranchSession: vi.fn(async () => undefined),
  gitCreateBranch: vi.fn(),
  // What a row's "Update from" sends.
  gitUpdateBranchFrom: vi.fn(),
  // A pick of a branch another folder holds opens that folder.
  validateRepo: vi.fn(),
}));
vi.mock(
  "@/features/repository/repo-shell-prefetch",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/features/repository/repo-shell-prefetch")
    >()),
    warmRepoShell: vi.fn(async () => undefined),
  }),
);
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(),
  lockWorktree: vi.fn(),
  moveUserWorktree: vi.fn(),
  removeWorktree: vi.fn(),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listLocalPrs: vi.fn(),
}));
// Whose an opened folder is: a worktree of REPO unless a test says otherwise.
const landed = vi.hoisted(() => vi.fn(async () => "C:/repos/keep/.git"));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  peekRepoIdentity: (path: string) => `${path}/.git`,
  repoIdentityStrict: (path: string) => Promise.resolve(`${path}/.git`),
  repoIdentityUnmemoized: landed,
}));
// The real promotion check unless a test flags a promote.
const promote = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/stores/worktree-removal", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/stores/worktree-removal")>();
  return {
    ...actual,
    promotionBlocksCheckout: (repoPath: string) =>
      promote.on || actual.promotionBlocksCheckout(repoPath),
  };
});
// The record's own suite covers its store; here only what reaches it matters.
vi.mock("@/lib/deleted-branches/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/deleted-branches/store")>()),
  recordDeletedBranches: vi.fn(),
  forgetDeletedBranch: vi.fn(),
}));

const REPO = "C:/repos/keep";
const OTHER_REPO = "C:/repos/other";
const TIP = "abcdef0123456789abcdef0123456789abcdef01";

Element.prototype.scrollIntoView ??= () => undefined;
const CLIENT_SIZE = { clientWidth: 800, clientHeight: 600 } as const;
beforeAll(() => {
  for (const [k, v] of Object.entries(CLIENT_SIZE)) {
    Object.defineProperty(HTMLElement.prototype, k, {
      configurable: true,
      get: () => v,
    });
  }
});
afterAll(() => {
  for (const k of Object.keys(CLIENT_SIZE)) {
    Reflect.deleteProperty(HTMLElement.prototype, k);
  }
  expect(unmockedCommands).toEqual([]);
});

function branchRow(overrides: Partial<Branch> & { name: string }): Branch {
  return {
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
    ...overrides,
  };
}

const trackedRow = (name: string, overrides: Partial<Branch> = {}) =>
  branchRow({
    name,
    upstream: `origin/${name}`,
    upstreamRemote: "origin",
    upstreamRemoteRef: `refs/heads/${name}`,
    ...overrides,
  });

function headOn(name: string): BranchHead {
  return {
    name,
    detached: false,
    oid: TIP,
    upstream: `origin/${name}`,
    ahead: 0,
    behind: 0,
    upstreamGone: false,
    upstreamRemote: "origin",
    upstreamBranch: name,
    pushNameMismatch: false,
    upstreamIsRemoteDefault: null,
    pushRemote: "origin",
    pushBranch: name,
  };
}

const HOOK: KeepLocalHookStatus = {
  state: "absent",
  blocked: null,
  manager: null,
  managedHookPresent: false,
  hooksDirRedirected: false,
  hooksPath: "C:/repos/keep/.git/hooks",
  snippet: "exit 1",
};

let reads: { head: BranchHead; branches: Branch[] };
let success: ReturnType<typeof vi.spyOn>;
let info: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  promote.on = false;
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  reads = {
    head: headOn("main"),
    branches: [trackedRow("main", { isCurrent: true })],
  };
  vi.mocked(gitStatus).mockImplementation(async () => ({
    branch: reads.head,
    entries: [],
  }));
  vi.mocked(gitBranches).mockImplementation(async () => reads.branches);
  vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
  vi.mocked(gitRemoteBranches).mockResolvedValue([]);
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitBranchDivergence).mockResolvedValue([]);
  vi.mocked(gitStashCount).mockResolvedValue(0);
  vi.mocked(readRepoBranchRules).mockResolvedValue(null);
  vi.mocked(getSecret).mockResolvedValue(null);
  vi.mocked(forgeStatus).mockImplementation(() => new Promise(() => undefined));
  vi.mocked(listLocalPrs).mockResolvedValue([]);
  vi.mocked(listUserWorktrees).mockResolvedValue([]);
  vi.mocked(gitKeepLocalHookStatus).mockResolvedValue(HOOK);
  vi.mocked(gitCheckoutBranch).mockResolvedValue(undefined);
  vi.mocked(gitDeleteBranch).mockResolvedValue({
    status: "deleted",
    tip: TIP,
    keptLocal: false,
    upstream: null,
    session: null,
  });
  // Every listed branch reads at TIP, the tip the delete answers with.
  vi.mocked(gitBranchTips).mockImplementation(async (_repo, names) =>
    Object.fromEntries(
      names
        .filter((n) => reads.branches.some((b) => b.name === n))
        .map((n) => [n, TIP]),
    ),
  );
  vi.mocked(gitObjectsPresent).mockResolvedValue(true);
  vi.mocked(gitSetBranchKeepLocal).mockResolvedValue(undefined);
  vi.mocked(gitCreateBranch).mockResolvedValue(undefined);
  vi.mocked(recordDeletedBranches).mockResolvedValue(true);
  vi.mocked(forgetDeletedBranch).mockResolvedValue(true);
  success = vi.spyOn(toast, "success");
  info = vi.spyOn(toast, "info");
  useUiStore.setState({ repoPath: REPO });
});
afterEach(() => {
  success.mockRestore();
  info.mockRestore();
});

function renderSwitcher() {
  const user = userEvent.setup();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = (repo: string) => (
    <QueryClientProvider client={queryClient}>
      <BranchSwitcher repoPath={repo} />
    </QueryClientProvider>
  );
  const { rerender, unmount } = render(view(REPO));
  const switchTo = (repo: string) =>
    act(() => {
      useUiStore.setState({ repoPath: repo });
      rerender(view(repo));
    });
  return { user, switchTo, unmount, queryClient };
}

type User = ReturnType<typeof userEvent.setup>;

const rowButton = (name: string) =>
  waitFor(() => {
    const row = document.querySelector<HTMLElement>(`[data-row="${name}"]`);
    if (!row) throw new Error(`no row ${name}`);
    return row;
  });

/** Opens the branch list, the row's menu and its delete confirm. */
async function openDeleteConfirm(user: User, name: string, head = "main") {
  await user.click(
    await screen.findByRole("button", { name: new RegExp(`^${head}`) }),
  );
  await screen.findByPlaceholderText("Filter branches");
  await user.pointer({ keys: "[MouseRight]", target: await rowButton(name) });
  await screen.findByRole("menu");
  await user.click(screen.getByRole("menuitem", { name: "Delete branch…" }));
  return screen.findByRole("dialog", { name: "Delete branch?" });
}

const confirmButton = (confirm: HTMLElement) =>
  within(confirm).getByRole("button", { name: "Delete" });

/** Waits until the confirm's tip read answered: a held button stays focusable,
 *  so it carries aria-disabled rather than disabled. */
async function pressable(confirm: HTMLElement) {
  await waitFor(() =>
    expect(confirmButton(confirm)).not.toHaveAttribute("aria-disabled", "true"),
  );
  return confirmButton(confirm);
}

async function pressDelete(user: User, confirm: HTMLElement) {
  await user.click(await pressable(confirm));
}

async function deleteBranch(user: User, name: string, head = "main") {
  const confirm = await openDeleteConfirm(user, name, head);
  await pressDelete(user, confirm);
  await waitFor(() => expect(success).toHaveBeenCalled());
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const BUSY = {
  kind: "busy",
  message: "A worktree removal is still running — try again when it finishes.",
  holder: "a worktree removal",
} as const;

type ToastOptions = {
  duration: number;
  description?: string;
  action?: {
    label: string;
    onClick: (e: {
      currentTarget: HTMLElement;
      preventDefault: () => void;
    }) => void;
  };
};
const deleteToast = () => {
  const [title, options] = success.mock.calls[0] as [string, ToastOptions];
  return { title, options };
};
const recorded = () =>
  vi.mocked(recordDeletedBranches).mock.calls[0] as [
    string,
    DeletedBranchEntry[],
  ];

const FEAT: UserWorktree = {
  path: "D:/wt/feat",
  branch: "feat",
  head: TIP,
  isMain: false,
  isDetached: false,
  isLocked: false,
  lockReason: "",
  lastActivityMs: null,
};

describe("a row's Open worktree", () => {
  it.each([
    ["opens the worktree", "C:/repos/keep/.git", true],
    ["leaves another repository there alone", "D:/wt/feat/.git", false],
  ])("%s", async (_name, identity, opens) => {
    const { openRepo } = useUiStore.getState();
    const error = vi.spyOn(toast, "error");
    onTestFinished(() => {
      useUiStore.setState({ openRepo });
      error.mockRestore();
    });
    const opened = vi.fn();
    useUiStore.setState({ openRepo: opened });
    reads.branches = [
      trackedRow("main", { isCurrent: true }),
      trackedRow("feat"),
    ];
    vi.mocked(listUserWorktrees).mockResolvedValue([
      { ...FEAT, path: REPO, branch: "main", isMain: true },
      FEAT,
    ]);
    const folder = { root: "D:\\wt\\feat", name: "feat" };
    vi.mocked(validateRepo).mockResolvedValue(folder);
    landed.mockResolvedValueOnce(identity);
    const { user } = renderSwitcher();
    await user.click(await screen.findByRole("button", { name: /^main/ }));
    await user.pointer({
      keys: "[MouseRight]",
      target: await rowButton("feat"),
    });
    await user.click(
      await screen.findByRole("menuitem", { name: "Open worktree" }),
    );
    if (opens) {
      await waitFor(() => expect(opened).toHaveBeenCalledWith(folder, {}));
      expect(error).not.toHaveBeenCalled();
      return;
    }
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith(
        "Another repository is at D:\\wt\\feat now",
        expect.anything(),
      ),
    );
    expect(opened).not.toHaveBeenCalled();
    expect(useUiStore.getState().repoPath).toBe(REPO);
  });
});

describe("a row's Update from, refused where its worktree is", () => {
  it.each([
    ["replaced", undefined],
    ["moved", "Open worktree"],
  ] as const)("%s: the button is %s", async (reason, button) => {
    const error = vi.spyOn(toast, "error");
    onTestFinished(() => error.mockRestore());
    reads.branches = [
      trackedRow("main", { isCurrent: true }),
      trackedRow("feat"),
    ];
    vi.mocked(listUserWorktrees).mockResolvedValue([
      { ...FEAT, path: REPO, branch: "main", isMain: true },
      FEAT,
    ]);
    const message = "Nothing was updated there. feat is unchanged.";
    vi.mocked(gitUpdateBranchFrom).mockRejectedValue({
      kind: "branchHeld",
      message,
      holder: FEAT.path,
      branch: "feat",
      reason,
    });
    const { user } = renderSwitcher();
    await user.click(await screen.findByRole("button", { name: /^main/ }));
    await user.pointer({
      keys: "[MouseRight]",
      target: await rowButton("feat"),
    });
    await user.click(
      await screen.findByRole("menuitem", { name: "Update from main" }),
    );
    await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(gitUpdateBranchFrom).toHaveBeenCalledWith(REPO, "feat", "main");
    const [said, options] = error.mock.calls[0] as [string, ToastOptions];
    expect(said).toBe(message);
    expect(options.action?.label).toBe(button);
  });
});

describe("a dialog that names a worktree, as another repository lands", () => {
  const writes = [removeWorktree, moveUserWorktree, lockWorktree, validateRepo];

  it.each<[string, RegExp, string]>([
    ["Delete", /^Delete worktree/, "Delete this worktree?"],
    ["Rename", /^Rename worktree/, "Rename worktree"],
    ["Lock", /^Lock/, "Lock worktree"],
    ["Promote", /^Promote/, "Promote to main workspace?"],
  ])("%s closes and sends nothing", async (_name, item, title) => {
    reads.branches = [
      trackedRow("main", { isCurrent: true }),
      trackedRow("feat"),
    ];
    vi.mocked(listUserWorktrees).mockImplementation(async (repo) => [
      { ...FEAT, path: repo, branch: "main", isMain: true },
      FEAT,
    ]);
    const { user, switchTo } = renderSwitcher();
    await user.click(await screen.findByRole("button", { name: /^main/ }));
    await screen.findByPlaceholderText("Filter branches");
    await waitFor(async () =>
      expect(await rowButton("feat")).toHaveTextContent(/worktree/i),
    );
    await user.pointer({
      keys: "[MouseRight]",
      target: await rowButton("feat"),
    });
    await user.click(await screen.findByRole("menuitem", { name: item }));
    await screen.findByRole("dialog", { name: title });
    switchTo(OTHER_REPO);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: title })).toBeNull(),
    );
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });
});

describe("the branch menu's cleanup of missing worktrees", () => {
  type Rows = Awaited<ReturnType<typeof listUserWorktrees>>;
  // `gone` is held by a worktree whose folder is away: a branch, never a row.
  const ROWS: Rows = [
    {
      path: REPO,
      branch: "main",
      head: TIP,
      isMain: true,
      isDetached: false,
      isLocked: false,
      lockReason: "",
      lastActivityMs: null,
    },
  ];
  /** The reads that clean up first, and those that only look. */
  const cleaning = () =>
    vi.mocked(listUserWorktrees).mock.calls.filter(([, o]) => o.prune);
  const looking = () =>
    vi.mocked(listUserWorktrees).mock.calls.filter(([, o]) => !o.prune);
  const tick = () => act(() => new Promise<void>((r) => setTimeout(r, 30)));

  beforeEach(() => {
    reads.branches = [
      trackedRow("main", { isCurrent: true }),
      branchRow({ name: "gone" }),
    ];
    vi.mocked(listUserWorktrees).mockResolvedValue(ROWS);
  });

  async function openMenu(user: User) {
    await user.click(await screen.findByRole("button", { name: /^main/ }));
    await screen.findByPlaceholderText("Filter branches");
  }

  it("runs once as the menu opens, and not on a reopen within 30 s", async () => {
    const { user } = renderSwitcher();
    await tick();
    expect(listUserWorktrees).not.toHaveBeenCalled();
    await openMenu(user);
    await waitFor(() => expect(cleaning()).toEqual([[REPO, { prune: true }]]));
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByPlaceholderText("Filter branches")).toBeNull(),
    );
    await openMenu(user);
    await tick();
    expect(cleaning()).toHaveLength(1);
  });

  it("runs once as Clean up branches opens", async () => {
    renderSwitcher();
    await tick();
    act(() => {
      dispatchAction("cleanup-branches");
    });
    await screen.findByRole("dialog");
    await waitFor(() => expect(cleaning()).toEqual([[REPO, { prune: true }]]));
  });

  type Settle = (held: ReturnType<typeof deferred<Rows>>) => void;
  it.each<[string, Settle, boolean]>([
    ["lands", (held) => held.resolve(ROWS), false],
    ["fails", (held) => held.reject(new Error("prune failed")), false],
    ["lands beside a failed list", (held) => held.resolve(ROWS), true],
  ])(
    "a branch picked while it runs is checked out once it %s",
    async (_name, settle, rowsFail) => {
      const held = deferred<Rows>();
      vi.mocked(listUserWorktrees).mockImplementation(async (_repo, opts) => {
        if (opts.prune) return held.promise;
        if (rowsFail) throw new Error("list failed");
        return ROWS;
      });
      const { user } = renderSwitcher();
      await openMenu(user);
      await waitFor(() => expect(looking()).toHaveLength(1));
      await tick();
      await user.click(await rowButton("gone"));
      await tick();
      expect(gitCheckoutBranch).not.toHaveBeenCalled();
      await act(async () => settle(held));
      await waitFor(() =>
        expect(gitCheckoutBranch).toHaveBeenCalledWith(REPO, "gone"),
      );
      await tick();
      expect(gitCheckoutBranch).toHaveBeenCalledTimes(1);
      // The click joined the menu's own read.
      expect(cleaning()).toHaveLength(1);
    },
  );

  it("checks nothing out for a pick that waited through a switch away and back", async () => {
    const held = holdCleaning(REPO);
    const { user, switchTo } = renderSwitcher();
    await openMenu(user);
    await waitFor(() => expect(looking()).toHaveLength(1));
    await tick();
    await user.click(await rowButton("gone"));
    for (const repo of [OTHER_REPO, REPO]) {
      await switchTo(repo);
      act(() => useUiStore.setState((s) => ({ repoVisit: s.repoVisit + 1 })));
    }
    await tick();
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
    await act(async () => held.resolve(ROWS));
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "You switched repositories before the switch started — no branch was checked out.",
      ),
    );
    await tick();
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
  });

  it("a branch picked while it runs opens the folder its answer names", async () => {
    const holder = { root: "C:/repos/keep-gone", name: "keep-gone" };
    const { openRepo } = useUiStore.getState();
    onTestFinished(() => useUiStore.setState({ openRepo }));
    const opened = vi.fn();
    useUiStore.setState({ openRepo: opened });
    vi.mocked(validateRepo).mockResolvedValue(holder);
    const held = deferred<Rows>();
    vi.mocked(listUserWorktrees).mockImplementation(async (_repo, opts) =>
      opts.prune ? held.promise : ROWS,
    );
    const { user } = renderSwitcher();
    await openMenu(user);
    await waitFor(() => expect(looking()).toHaveLength(1));
    await tick();
    await user.click(await rowButton("gone"));
    await tick();
    expect(opened).not.toHaveBeenCalled();
    await act(async () =>
      held.resolve([
        ...ROWS,
        { ...ROWS[0], path: holder.root, branch: "gone", isMain: false },
      ]),
    );
    await waitFor(() => expect(opened).toHaveBeenCalledTimes(1));
    expect(opened.mock.calls[0][0]).toBe(holder);
    expect(vi.mocked(validateRepo).mock.calls).toEqual([[holder.root]]);
    await tick();
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
  });

  /** Holds every cleaning read of `repo` until the test settles it. */
  function holdCleaning(repo: string) {
    const held = deferred<Rows>();
    vi.mocked(listUserWorktrees).mockImplementation(async (path, opts) =>
      opts.prune && path === repo ? held.promise : ROWS,
    );
    return held;
  }
  const cleaned = () => cleaning().map(([path]) => path);

  it("doesn't run for a repository that landed under the open menu, until it is opened there", async () => {
    const { user, switchTo } = renderSwitcher();
    await openMenu(user);
    await waitFor(() => expect(cleaned()).toEqual([REPO]));
    await switchTo(OTHER_REPO);
    await tick();
    expect(screen.getByPlaceholderText("Filter branches")).toBeVisible();
    expect(looking().map(([path]) => path)).toContain(OTHER_REPO);
    expect(cleaned()).toEqual([REPO]);
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByPlaceholderText("Filter branches")).toBeNull(),
    );
    await openMenu(user);
    await waitFor(() => expect(cleaned()).toEqual([REPO, OTHER_REPO]));
  });

  it("runs for Clean up branches opened from a menu carried over", async () => {
    const { user, switchTo } = renderSwitcher();
    await openMenu(user);
    await switchTo(OTHER_REPO);
    await tick();
    act(() => {
      dispatchAction("cleanup-branches");
    });
    await screen.findByRole("dialog");
    await waitFor(() => expect(cleaned()).toEqual([REPO, OTHER_REPO]));
  });

  it("runs before the checkout of a branch picked in a menu carried over", async () => {
    const held = holdCleaning(OTHER_REPO);
    const { user, switchTo } = renderSwitcher();
    await openMenu(user);
    await switchTo(OTHER_REPO);
    await tick();
    await user.click(await rowButton("gone"));
    await tick();
    expect(cleaned()).toEqual([REPO, OTHER_REPO]);
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
    await act(async () => held.resolve(ROWS));
    await waitFor(() =>
      expect(gitCheckoutBranch).toHaveBeenCalledWith(OTHER_REPO, "gone"),
    );
    expect(cleaned()).toEqual([REPO, OTHER_REPO]);
  });

  /** Opens `gone`'s delete confirm from the menu that is open. */
  async function confirmFromOpenMenu(user: User) {
    await user.pointer({
      keys: "[MouseRight]",
      target: await rowButton("gone"),
    });
    await user.click(
      await screen.findByRole("menuitem", { name: "Delete branch…" }),
    );
    return screen.findByRole("dialog", { name: "Delete branch?" });
  }

  it("runs before the delete of a branch picked in a menu carried over", async () => {
    const held = holdCleaning(OTHER_REPO);
    const { user, switchTo } = renderSwitcher();
    await openMenu(user);
    await switchTo(OTHER_REPO);
    await tick();
    await pressDelete(user, await confirmFromOpenMenu(user));
    await tick();
    expect(cleaned()).toEqual([REPO, OTHER_REPO]);
    expect(gitDeleteBranch).not.toHaveBeenCalled();
    await act(async () => held.resolve(ROWS));
    await waitFor(() =>
      expect(gitDeleteBranch).toHaveBeenCalledWith(OTHER_REPO, "gone", TIP),
    );
  });

  it("doesn't run for a repository that landed under Clean up branches, until its delete is confirmed", async () => {
    vi.mocked(gitBranchDivergence).mockResolvedValue([
      { name: "gone", ahead: 0, behind: 3 },
    ]);
    const held = holdCleaning(OTHER_REPO);
    const { user, switchTo } = renderSwitcher();
    await tick();
    act(() => {
      dispatchAction("cleanup-branches");
    });
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(cleaned()).toEqual([REPO]));
    await switchTo(OTHER_REPO);
    await tick();
    await user.click(within(dialog).getByRole("button", { name: /^delete$/i }));
    const primary = await within(dialog).findByRole("button", {
      name: "Delete 1 branch",
    });
    await waitFor(() =>
      expect(primary).not.toHaveAttribute("aria-disabled", "true"),
    );
    expect(cleaned()).toEqual([REPO]);
    await user.click(primary);
    const confirm = await screen.findByRole("dialog", {
      name: "Delete branch?",
    });
    expect(cleaned()).toEqual([REPO]);
    await user.click(
      within(confirm).getByRole("button", { name: /^Delete 1 branch/ }),
    );
    await tick();
    expect(cleaned()).toEqual([REPO, OTHER_REPO]);
    expect(gitDeleteBranch).not.toHaveBeenCalled();
    await act(async () => held.resolve(ROWS));
    await waitFor(() =>
      expect(gitDeleteBranch).toHaveBeenCalledWith(OTHER_REPO, "gone", TIP),
    );
  });

  it.each<[string, Settle]>([
    ["lands", (held) => held.resolve(ROWS)],
    ["fails", (held) => held.reject(new Error("prune failed"))],
  ])(
    "a delete pressed while it runs sends its own once it %s",
    async (_name, settle) => {
      const held = holdCleaning(REPO);
      const { user } = renderSwitcher();
      await openMenu(user);
      await pressDelete(user, await confirmFromOpenMenu(user));
      await tick();
      expect(gitDeleteBranch).not.toHaveBeenCalled();
      expect(cleaned()).toEqual([REPO]);
      await act(async () => settle(held));
      await waitFor(() => expect(gitDeleteBranch).toHaveBeenCalledTimes(1));
      expect(cleaned()).toEqual([REPO, REPO]);
    },
  );

  it("runs again ahead of a row click over an older one", async () => {
    const { user, queryClient } = renderSwitcher();
    await openMenu(user);
    await waitFor(() => expect(cleaned()).toEqual([REPO]));
    await tick();
    act(() => {
      queryClient.setQueryData(
        cleanedUserWorktreesOptions(REPO).queryKey,
        ROWS,
        { updatedAt: Date.now() - 31_000 },
      );
    });
    const held = holdCleaning(REPO);
    await user.click(await rowButton("gone"));
    await tick();
    expect(cleaned()).toEqual([REPO, REPO]);
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
    await act(async () => held.resolve(ROWS));
    await waitFor(() =>
      expect(gitCheckoutBranch).toHaveBeenCalledWith(REPO, "gone"),
    );
  });

  it("runs once for a batch of Clean up branches, over a fresh one", async () => {
    reads.branches.push(branchRow({ name: "gone-2" }));
    vi.mocked(gitBranchDivergence).mockResolvedValue([
      { name: "gone", ahead: 0, behind: 3 },
      { name: "gone-2", ahead: 0, behind: 3 },
    ]);
    const { user } = renderSwitcher();
    await tick();
    act(() => {
      dispatchAction("cleanup-branches");
    });
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: /^delete$/i }));
    const primary = await within(dialog).findByRole("button", {
      name: "Delete 2 branches",
    });
    await waitFor(() =>
      expect(primary).not.toHaveAttribute("aria-disabled", "true"),
    );
    const held = holdCleaning(REPO);
    await user.click(primary);
    const confirm = await screen.findByRole("dialog", {
      name: "Delete branches?",
    });
    expect(cleaned()).toEqual([REPO]);
    await user.click(
      within(confirm).getByRole("button", { name: /^Delete 2 branches/ }),
    );
    await tick();
    expect(gitDeleteBranch).not.toHaveBeenCalled();
    await act(async () => held.resolve(ROWS));
    await waitFor(() => expect(gitDeleteBranch).toHaveBeenCalledTimes(2));
    expect(cleaned()).toEqual([REPO, REPO]);
  });

  /** The two waits of a delete, and the pruning reads sent by then. */
  const WAITS = [
    ["the menu's cleanup", [REPO]],
    ["its own read", [REPO, REPO]],
  ] as const;
  type Wait = (typeof WAITS)[number][0];

  /** `name`'s delete, pressed and held in `wait`. */
  async function pressDuring(wait: Wait, name: "gone" | "main" = "gone") {
    let held = holdCleaning(REPO);
    const rendered = renderSwitcher();
    const { user } = rendered;
    const confirm = await openDeleteConfirm(user, name);
    if (wait === "its own read") {
      await act(async () => held.resolve(ROWS));
      await tick();
      held = holdCleaning(REPO);
    }
    await pressDelete(user, confirm);
    await tick();
    const land = () => act(async () => held.resolve(ROWS));
    return { ...rendered, confirm, held, land };
  }
  const CLOSED =
    "You closed the confirmation before the delete started — gone was kept.";
  const LEFT =
    "You switched repositories before the delete started — nothing was deleted in keep.";
  const SWITCHED =
    "You switched repositories before the delete started — nothing was deleted.";
  type Pressed = Awaited<ReturnType<typeof pressDuring>>;

  describe.each(WAITS)("a delete held in %s", (wait, sentByThen) => {
    /** Nothing was written, and the wait's end sent no further pruning read. */
    async function expectStopped() {
      await tick();
      expect(cleaned()).toEqual(sentByThen);
      expect(gitCheckoutBranch).not.toHaveBeenCalled();
      expect(gitDeleteBranch).not.toHaveBeenCalled();
    }

    it.each<[string, (p: Pressed) => Promise<unknown>, string]>([
      [
        "Cancel",
        ({ user, confirm }) =>
          user.click(within(confirm).getByRole("button", { name: "Cancel" })),
        CLOSED,
      ],
      ["Escape", ({ user }) => user.keyboard("{Escape}"), CLOSED],
      [
        "a repository switch",
        async ({ switchTo }) => switchTo(OTHER_REPO),
        LEFT,
      ],
      [
        "a repository switch not yet rendered",
        // The store moves first, so the confirm's session is still open.
        async () => act(() => useUiStore.setState({ repoPath: OTHER_REPO })),
        LEFT,
      ],
      [
        "a repository switch and back",
        async ({ switchTo }) => {
          await switchTo(OTHER_REPO);
          await switchTo(REPO);
        },
        SWITCHED,
      ],
    ])("is stopped by %s", async (_name, stop, words) => {
      const pressed = await pressDuring(wait);
      await stop(pressed);
      await pressed.land();
      await waitFor(() => expect(info).toHaveBeenCalledWith(words));
      await expectStopped();
    });

    it("is stopped by a promote", async () => {
      const { land } = await pressDuring(wait);
      promote.on = true;
      await land();
      await waitFor(() =>
        expect(info).toHaveBeenCalledWith(PROMOTION_BLOCKS_CHECKOUT),
      );
      await expectStopped();
    });

    it.each<[string, readonly unknown[], unknown, string]>([
      [
        "push of the branch",
        branchPushKey(REPO),
        { setUpstream: false, branch: "gone" },
        "A push is already running — wait for it to finish.",
      ],
      [
        "publish of the branch",
        publishRepoKey(REPO),
        { provider: "github", name: "keep", branch: "gone" },
        "A publish to GitHub is running — wait for it to finish.",
      ],
    ])("is stopped by a %s", async (_name, mutationKey, variables, words) => {
      const { land, queryClient } = await pressDuring(wait);
      vi.mocked(gitFetch).mockReturnValue(new Promise(() => undefined));
      const { result } = renderHook(
        () =>
          useMutation({
            mutationKey,
            mutationFn: (_: unknown) => gitFetch(REPO),
          }),
        {
          wrapper: ({ children }) => (
            <QueryClientProvider client={queryClient}>
              {children}
            </QueryClientProvider>
          ),
        },
      );
      act(() => void result.current.mutateAsync(variables));
      await land();
      await waitFor(() => expect(info).toHaveBeenCalledWith(words));
      await expectStopped();
    });

    it.each(["gone", "main"] as const)(
      "is stopped by a protection of %s",
      async (name) => {
        const error = vi.spyOn(toast, "error");
        onTestFinished(() => error.mockRestore());
        const { queryClient, held } = await pressDuring(wait, name);
        // One turn, so no render shows the rule before the wait ends.
        await act(async () => {
          queryClient.setQueryData<BranchRulesConfig>(
            branchRulesOptions(REPO).queryKey,
            {
              ...EMPTY_BRANCH_RULES,
              protections: [
                {
                  id: "p1",
                  pattern: name,
                  blockDeletion: true,
                  blockForcePush: false,
                  requirePr: false,
                  allowedMergeMethods: [],
                },
              ],
            },
          );
          held.resolve(ROWS);
        });
        await waitFor(() =>
          expect(error).toHaveBeenCalledWith(
            `${name} is protected from deletion by a branch rule`,
          ),
        );
        await expectStopped();
        expect(screen.queryByRole("dialog", { name: "Delete branch?" })).toBe(
          null,
        );
      },
    );
  });

  it.each([
    ["gone", []],
    ["main", [[REPO, "gone"]]],
  ] as const)(
    "a delete of %s is sent after its own read, over a fresh cleanup",
    async (name, switches) => {
      const { land } = await pressDuring("its own read", name);
      expect(cleaned()).toEqual([REPO, REPO]);
      expect(gitCheckoutBranch).not.toHaveBeenCalled();
      expect(gitDeleteBranch).not.toHaveBeenCalled();
      await land();
      await waitFor(() => expect(gitDeleteBranch).toHaveBeenCalledTimes(1));
      expect(vi.mocked(gitCheckoutBranch).mock.calls).toEqual(switches);
      expect(cleaned()).toEqual([REPO, REPO]);
    },
  );

  it.each(["open-main-workspace", "promote-worktree-to-main"] as const)(
    "%s only looks",
    async (action) => {
      renderSwitcher();
      await tick();
      act(() => {
        dispatchAction(action);
      });
      await waitFor(() => expect(info).toHaveBeenCalled());
      expect(looking()).toEqual([[REPO, { prune: false }]]);
      expect(listUserWorktrees).toHaveBeenCalledTimes(1);
    },
  );
});

describe("deleting a branch from the branch menu", () => {
  it("pins the delete to the tip its confirm read, records the tip and offers Restore for 15 s", async () => {
    reads.branches.push(branchRow({ name: "feat/a" }));
    const { user } = renderSwitcher();
    await deleteBranch(user, "feat/a");
    expect(vi.mocked(gitDeleteBranch).mock.calls).toEqual([
      [REPO, "feat/a", TIP],
    ]);
    const [repo, [entry]] = recorded();
    expect(repo).toBe(REPO);
    expect(entry).toMatchObject({
      name: "feat/a",
      tip: TIP,
      keptLocal: false,
      upstream: null,
    });
    const { title, options } = deleteToast();
    expect(title).toBe("Deleted feat/a (was abcdef0)");
    expect(options.duration).toBe(15_000);
    expect(options.description).toBeUndefined();
    expect(options.action?.label).toBe("Restore");
    // The confirm closed.
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Delete branch?" })).toBe(
        null,
      ),
    );
  });

  it("records Keep local and the upstream from the delete's outcome, over the listed row", async () => {
    reads.branches.push(branchRow({ name: "feat/b", keepLocal: false }));
    vi.mocked(gitDeleteBranch).mockResolvedValue({
      status: "deleted",
      tip: TIP,
      keptLocal: true,
      upstream: "origin/x",
      session: null,
    });
    const { user } = renderSwitcher();
    await deleteBranch(user, "feat/b");
    expect(recorded()[1][0]).toMatchObject({
      name: "feat/b",
      keptLocal: true,
      upstream: "origin/x",
    });
  });

  it("reads no branch list between the press and the delete", async () => {
    reads.branches.push(branchRow({ name: "feat/c" }));
    const { user } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat/c");
    const button = await pressable(confirm);
    const readsBefore = vi.mocked(gitBranches).mock.calls.length;
    await user.click(button);
    await waitFor(() => expect(success).toHaveBeenCalled());
    const deleted = vi.mocked(gitDeleteBranch).mock.invocationCallOrder[0];
    for (const order of vi
      .mocked(gitBranches)
      .mock.invocationCallOrder.slice(readsBefore))
      expect(order).toBeGreaterThan(deleted);
  });

  it("records an unmarked outcome unmarked, whatever the listed row says", async () => {
    reads.branches.push(trackedRow("feat/d", { keepLocal: true }));
    const { user } = renderSwitcher();
    await deleteBranch(user, "feat/d");
    expect(recorded()[1][0]).toMatchObject({
      name: "feat/d",
      keptLocal: false,
      upstream: null,
    });
  });

  it("switches off the current branch first, then deletes and records it", async () => {
    reads.head = headOn("feat");
    reads.branches = [
      trackedRow("feat", { isCurrent: true }),
      trackedRow("main"),
    ];
    const { user } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat", "feat");
    expect(confirm).toHaveTextContent(
      "Deletes feat locally, including commits that exist only on it. You'll be switched to another branch first. The branch can be restored from Recover lost work.",
    );
    await pressDelete(user, confirm);
    await waitFor(() => expect(success).toHaveBeenCalled());
    expect(gitCheckoutBranch).toHaveBeenCalledWith(REPO, "main");
    expect(vi.mocked(gitDeleteBranch).mock.calls).toEqual([
      [REPO, "feat", TIP],
    ]);
    expect(
      vi.mocked(gitCheckoutBranch).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(gitDeleteBranch).mock.invocationCallOrder[0]);
    expect(deleteToast().title).toBe("Deleted feat (was abcdef0)");
  });

  it("says the branch can be restored in the confirm", async () => {
    reads.branches.push(branchRow({ name: "feat/a" }));
    const { user } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat/a");
    expect(confirm).toHaveTextContent(
      "Deletes feat/a locally, including commits that exist only on it. The branch can be restored from Recover lost work.",
    );
  });

  it("keeps the toast until closed, with a note, when the record write fails", async () => {
    vi.mocked(recordDeletedBranches).mockResolvedValue(false);
    reads.branches.push(branchRow({ name: "feat/a" }));
    const { user } = renderSwitcher();
    await deleteBranch(user, "feat/a");
    const { options } = deleteToast();
    expect(options.duration).toBe(Number.POSITIVE_INFINITY);
    expect(options.description).toBe(
      "Couldn't add it to Recover lost work. Restore it from this notice, or re-create it from the commit above.",
    );
    expect(options.action?.label).toBe("Restore");
  });

  it("records nothing when the delete fails", async () => {
    vi.mocked(gitDeleteBranch).mockRejectedValue({
      kind: "git",
      message: "branch moved",
    });
    reads.branches.push(branchRow({ name: "feat/a" }));
    const { user } = renderSwitcher();
    const error = vi.spyOn(toast, "error");
    const confirm = await openDeleteConfirm(user, "feat/a");
    await pressDelete(user, confirm);
    // The failure's own toast ends the handler's path.
    await waitFor(() => expect(error).toHaveBeenCalled());
    error.mockRestore();
    expect(recordDeletedBranches).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });

  it("deletes once when a second press lands while the delete runs", async () => {
    reads.branches.push(branchRow({ name: "feat/a" }));
    const { user } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat/a");
    const held = deferred<void>();
    vi.mocked(gitDeleteBranch).mockImplementation(async () => {
      await held.promise;
      return {
        status: "deleted",
        tip: TIP,
        keptLocal: false,
        upstream: null,
        session: null,
      };
    });
    const error = vi.spyOn(toast, "error");
    const button = await pressable(confirm);
    // Both presses land before a re-render.
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    await waitFor(() => expect(gitDeleteBranch).toHaveBeenCalledTimes(1));
    await act(async () => held.resolve());
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Delete branch?" })).toBe(
        null,
      ),
    );
    expect(gitDeleteBranch).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it("says where HEAD went when a promote stops a current-branch delete after its switch", async () => {
    reads.head = headOn("feat");
    reads.branches = [
      trackedRow("feat", { isCurrent: true }),
      trackedRow("main"),
    ];
    const { user } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat", "feat");
    const held = deferred<void>();
    vi.mocked(gitCheckoutBranch).mockImplementation(() => held.promise);
    await pressDelete(user, confirm);
    await waitFor(() =>
      expect(gitCheckoutBranch).toHaveBeenCalledWith(REPO, "main"),
    );
    promote.on = true;
    await act(async () => held.resolve());
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "A worktree is being promoted to your main workspace. Try again once it finishes.",
        { description: "Switched to main; feat was kept." },
      ),
    );
    expect(gitDeleteBranch).not.toHaveBeenCalled();
  });

  it.each<[string, (queryClient: QueryClient) => void, string]>([
    [
      "a protection that lands",
      (queryClient) =>
        queryClient.setQueryData<BranchRulesConfig>(
          branchRulesOptions(REPO).queryKey,
          {
            ...EMPTY_BRANCH_RULES,
            protections: [
              {
                id: "p1",
                pattern: "feat",
                blockDeletion: true,
                blockForcePush: false,
                requirePr: false,
                allowedMergeMethods: [],
              },
            ],
          },
        ),
      "feat is protected from deletion by a branch rule",
    ],
    [
      "rules still on their first read",
      (queryClient) =>
        queryClient.removeQueries({
          queryKey: branchRulesOptions(REPO).queryKey,
        }),
      "Branch rules are still loading — try again in a moment",
    ],
  ])(
    "says where HEAD went when %s during its switch stops a current-branch delete",
    async (_name, change, words) => {
      reads.head = headOn("feat");
      reads.branches = [
        trackedRow("feat", { isCurrent: true }),
        trackedRow("main"),
      ];
      const error = vi.spyOn(toast, "error");
      onTestFinished(() => error.mockRestore());
      const { user, queryClient } = renderSwitcher();
      const confirm = await openDeleteConfirm(user, "feat", "feat");
      const held = deferred<void>();
      vi.mocked(gitCheckoutBranch).mockImplementation(() => held.promise);
      await pressDelete(user, confirm);
      await waitFor(() =>
        expect(gitCheckoutBranch).toHaveBeenCalledWith(REPO, "main"),
      );
      // One turn, so no render shows the change before the switch ends.
      await act(async () => {
        change(queryClient);
        held.resolve();
      });
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Delete branch?" })).toBe(
          null,
        ),
      );
      expect(gitDeleteBranch).not.toHaveBeenCalled();
      expect(recordDeletedBranches).not.toHaveBeenCalled();
      expect(error.mock.calls).toEqual([
        [words, { description: "Switched to main; feat was kept." }],
      ]);
    },
  );

  it("keeps a branch that moved since its confirm opened and records nothing", async () => {
    vi.mocked(gitDeleteBranch).mockResolvedValue({
      status: "tipMoved",
      expected: TIP,
      actual: "1".repeat(40),
    });
    reads.branches.push(branchRow({ name: "feat/a" }));
    const { user } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat/a");
    await pressDelete(user, confirm);
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "feat/a changed before it could be deleted, so it was kept.",
        undefined,
      ),
    );
    expect(recordDeletedBranches).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Delete branch?" })).toBe(
        null,
      ),
    );
  });

  it("says where HEAD went when the current branch moved before its delete", async () => {
    reads.head = headOn("feat");
    reads.branches = [
      trackedRow("feat", { isCurrent: true }),
      trackedRow("main"),
    ];
    vi.mocked(gitDeleteBranch).mockResolvedValue({
      status: "tipMoved",
      expected: TIP,
      actual: "1".repeat(40),
    });
    const { user } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat", "feat");
    await pressDelete(user, confirm);
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "feat changed before it could be deleted, so it was kept.",
        { description: "Switched to main; feat was kept." },
      ),
    );
    expect(vi.mocked(gitDeleteBranch).mock.calls).toEqual([
      [REPO, "feat", TIP],
    ]);
    expect(recordDeletedBranches).not.toHaveBeenCalled();
  });
});

describe("the branch of an agent session", () => {
  const PLAIN =
    "Deletes feat locally, including commits that exist only on it. The branch can be restored from Recover lost work.";
  const NOTE =
    "An agent session you kept works on this branch. Without it the session can't be resumed.";
  const bodyOf = (confirm: HTMLElement) =>
    confirm.querySelector('[data-slot="dialog-description"]')?.textContent;

  it.each<[string, string | null, boolean, string]>([
    ["a kept session's", "s1", true, `${PLAIN} ${NOTE}`],
    ["a mark the list doesn't hold", "s2", true, PLAIN],
    ["no mark", null, true, PLAIN],
  ])(
    "the confirm says what deleting it costs: %s",
    async (_name, mark, kept, body) => {
      listSessions([summary("s1", { kept })]);
      reads.branches.push(branchRow({ name: "feat", session: mark }));
      const { user } = renderSwitcher();
      expect(bodyOf(await openDeleteConfirm(user, "feat"))).toBe(body);
    },
  );

  it("is never what deleting the current branch switches to while a session has it open", async () => {
    vi.mocked(gitDefaultBranch).mockResolvedValue(null);
    listSessions([summary("s1")]);
    reads.head = headOn("feat");
    reads.branches = [
      trackedRow("feat", { isCurrent: true }),
      branchRow({ name: "named", session: "s1" }),
      branchRow({ name: "other" }),
    ];
    const { user } = renderSwitcher();
    await pressDelete(user, await openDeleteConfirm(user, "feat", "feat"));
    await waitFor(() => expect(gitCheckoutBranch).toHaveBeenCalled());
    expect(vi.mocked(gitCheckoutBranch).mock.calls).toEqual([[REPO, "other"]]);
  });
});

describe("the delete confirm's pin", () => {
  it.each([
    [
      "while the branch's commit is read",
      () => new Promise<Record<string, string>>(() => undefined),
      "Checking the branch's commit…",
    ],
    [
      "when that read failed",
      () => Promise.reject({ kind: "git", message: "not a git repository" }),
      "Couldn't read this branch's commit. Close this and open Delete again to retry.",
    ],
    [
      "when Git no longer lists the branch",
      () => Promise.resolve({}),
      "Git no longer lists this branch.",
    ],
    [
      "when the listed tip isn't a full commit id",
      () => Promise.resolve({ "feat/a": "abc" }),
      "Couldn't read this branch's commit. Close this and open Delete again to retry.",
    ],
  ])("holds Delete %s and never deletes", async (_label, answer, reason) => {
    reads.branches.push(branchRow({ name: "feat/a" }));
    vi.mocked(gitBranchTips).mockImplementation(answer);
    const { user } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat/a");
    const button = confirmButton(confirm);
    await waitFor(() => expect(button).toHaveAccessibleDescription(reason));
    expect(button).toHaveAttribute("aria-disabled", "true");
    act(() => fireEvent.click(button));
    // A press that got through reaches the IPC only after the mutation's own
    // awaits.
    await act(() => Promise.resolve());
    expect(gitDeleteBranch).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Delete branch?" })).toBe(
      confirm,
    );
  });

  it("reads the tip again when the confirm is reopened after a failed read", async () => {
    reads.branches.push(branchRow({ name: "feat/a" }));
    vi.mocked(gitBranchTips).mockRejectedValueOnce({
      kind: "git",
      message: "not a git repository",
    });
    const { user } = renderSwitcher();
    const first = await openDeleteConfirm(user, "feat/a");
    await waitFor(() =>
      expect(confirmButton(first)).toHaveAccessibleDescription(
        "Couldn't read this branch's commit. Close this and open Delete again to retry.",
      ),
    );
    await user.click(within(first).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Delete branch?" })).toBe(
        null,
      ),
    );
    const tipsBefore = vi.mocked(gitBranchTips).mock.calls.length;
    const again = await openDeleteConfirm(user, "feat/a");
    await pressDelete(user, again);
    await waitFor(() => expect(success).toHaveBeenCalled());
    expect(vi.mocked(gitBranchTips).mock.calls.length).toBeGreaterThan(
      tipsBefore,
    );
    expect(vi.mocked(gitDeleteBranch).mock.calls).toEqual([
      [REPO, "feat/a", TIP],
    ]);
  });

  it("closes a confirm left open across a switch, so a return never pins a fresh read", async () => {
    reads.branches.push(branchRow({ name: "feat/a" }));
    const { user, switchTo } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat/a");
    await pressable(confirm);
    await switchTo(OTHER_REPO);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Delete branch?" })).toBe(
        null,
      ),
    );
    // Back in the repo the confirm opened in, where the branch has moved since.
    const MOVED = "1".repeat(40);
    vi.mocked(gitBranchTips).mockResolvedValue({ "feat/a": MOVED });
    await switchTo(REPO);
    await act(() => Promise.resolve());
    expect(screen.queryByRole("dialog", { name: "Delete branch?" })).toBe(null);
    expect(gitDeleteBranch).not.toHaveBeenCalled();
    // Only a reopen reads and pins the tip again.
    const again = await openDeleteConfirm(user, "feat/a");
    await pressDelete(user, again);
    await waitFor(() =>
      expect(vi.mocked(gitDeleteBranch).mock.calls).toEqual([
        [REPO, "feat/a", MOVED],
      ]),
    );
  });
});

describe("dismissing a current-branch delete's confirm", () => {
  const onFeat = () => {
    reads.head = headOn("feat");
    reads.branches = [
      trackedRow("feat", { isCurrent: true }),
      trackedRow("main"),
    ];
  };

  it("starts nothing when dismissed during the worktree read", async () => {
    onFeat();
    const held = deferred<Awaited<ReturnType<typeof listUserWorktrees>>>();
    vi.mocked(listUserWorktrees).mockImplementation(() => held.promise);
    const { user } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat", "feat");
    await pressDelete(user, confirm);
    await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Delete branch?" })).toBe(
        null,
      ),
    );
    await act(async () => held.resolve([]));
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "You closed the confirmation before the delete started — feat was kept.",
      ),
    );
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
    expect(gitDeleteBranch).not.toHaveBeenCalled();
  });

  it("lands the switch but sends no delete when dismissed during the checkout", async () => {
    onFeat();
    const held = deferred<void>();
    vi.mocked(gitCheckoutBranch).mockImplementation(() => held.promise);
    const { user } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat", "feat");
    await pressDelete(user, confirm);
    await waitFor(() =>
      expect(gitCheckoutBranch).toHaveBeenCalledWith(REPO, "main"),
    );
    await user.keyboard("{Escape}");
    await act(async () => held.resolve());
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "You closed the confirmation before feat was deleted — main is checked out and feat was kept.",
      ),
    );
    expect(gitDeleteBranch).not.toHaveBeenCalled();
  });

  // Leaving the repository view (Help, Settings, My work) unmounts the switcher
  // without changing the open repository, so only the unmount ends the session.
  it("starts nothing when the switcher unmounts during the worktree read", async () => {
    onFeat();
    const held = deferred<Awaited<ReturnType<typeof listUserWorktrees>>>();
    vi.mocked(listUserWorktrees).mockImplementation(() => held.promise);
    const { user, unmount } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat", "feat");
    await pressDelete(user, confirm);
    await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
    unmount();
    await act(async () => held.resolve([]));
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "You closed the confirmation before the delete started — feat was kept.",
      ),
    );
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
    expect(gitDeleteBranch).not.toHaveBeenCalled();
  });

  it("lands the switch but sends no delete when the switcher unmounts during the checkout", async () => {
    onFeat();
    const held = deferred<void>();
    vi.mocked(gitCheckoutBranch).mockImplementation(() => held.promise);
    const { user, unmount } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat", "feat");
    await pressDelete(user, confirm);
    await waitFor(() =>
      expect(gitCheckoutBranch).toHaveBeenCalledWith(REPO, "main"),
    );
    unmount();
    await act(async () => held.resolve());
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "You closed the confirmation before feat was deleted — main is checked out and feat was kept.",
      ),
    );
    expect(gitCheckoutBranch).toHaveBeenCalledTimes(1);
    expect(gitDeleteBranch).not.toHaveBeenCalled();
  });

  /** Away to another repository and back, waiting for the confirm to close. */
  async function roundTrip(
    switchTo: ReturnType<typeof renderSwitcher>["switchTo"],
  ) {
    await switchTo(OTHER_REPO);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Delete branch?" })).toBe(
        null,
      ),
    );
    await switchTo(REPO);
  }

  it("starts nothing after a switch away and back during the worktree read", async () => {
    onFeat();
    const held = deferred<Awaited<ReturnType<typeof listUserWorktrees>>>();
    vi.mocked(listUserWorktrees).mockImplementation(() => held.promise);
    const { user, switchTo } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat", "feat");
    await pressDelete(user, confirm);
    await waitFor(() => expect(listUserWorktrees).toHaveBeenCalled());
    await roundTrip(switchTo);
    await act(async () => held.resolve([]));
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "You switched repositories before the delete started — nothing was deleted.",
      ),
    );
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
    expect(gitDeleteBranch).not.toHaveBeenCalled();
  });

  it("lands the switch but sends no delete after a switch away and back during the checkout", async () => {
    onFeat();
    const held = deferred<void>();
    vi.mocked(gitCheckoutBranch).mockImplementation(() => held.promise);
    const { user, switchTo } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat", "feat");
    await pressDelete(user, confirm);
    await waitFor(() =>
      expect(gitCheckoutBranch).toHaveBeenCalledWith(REPO, "main"),
    );
    await roundTrip(switchTo);
    await act(async () => held.resolve());
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith(
        "You switched repositories before feat was deleted — main is checked out and feat was kept.",
      ),
    );
    expect(gitCheckoutBranch).toHaveBeenCalledTimes(1);
    expect(gitDeleteBranch).not.toHaveBeenCalled();
  });

  it("lets a delete already sent finish and report", async () => {
    onFeat();
    const held = deferred<void>();
    vi.mocked(gitDeleteBranch).mockImplementation(async () => {
      await held.promise;
      return {
        status: "deleted",
        tip: TIP,
        keptLocal: false,
        upstream: null,
        session: null,
      };
    });
    const { user } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat", "feat");
    await pressDelete(user, confirm);
    await waitFor(() => expect(gitDeleteBranch).toHaveBeenCalledTimes(1));
    await user.keyboard("{Escape}");
    await act(async () => held.resolve());
    await waitFor(() => expect(success).toHaveBeenCalled());
    expect(deleteToast().title).toBe("Deleted feat (was abcdef0)");
    expect(recordDeletedBranches).toHaveBeenCalledTimes(1);
  });
});

describe("a delete that waited out a held repository", () => {
  it("shows the held operation's sentence and records nothing", async () => {
    vi.mocked(gitDeleteBranch).mockRejectedValue(BUSY);
    reads.branches.push(branchRow({ name: "feat/a" }));
    const error = vi.spyOn(toast, "error");
    const { user } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat/a");
    await pressDelete(user, confirm);
    await waitFor(() => expect(error).toHaveBeenCalled());
    const [title, options] = error.mock.calls[0] as [string, ToastOptions];
    expect(title).toBe(BUSY.message);
    expect(options.description).toBeUndefined();
    error.mockRestore();
    expect(recordDeletedBranches).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Delete branch?" })).toBe(
        null,
      ),
    );
  });

  it("says where HEAD went when it fails after the switch landed", async () => {
    reads.head = headOn("feat");
    reads.branches = [
      trackedRow("feat", { isCurrent: true }),
      trackedRow("main"),
    ];
    vi.mocked(gitDeleteBranch).mockRejectedValue(BUSY);
    const error = vi.spyOn(toast, "error");
    const { user } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat", "feat");
    await pressDelete(user, confirm);
    await waitFor(() => expect(error).toHaveBeenCalled());
    const [title, options] = error.mock.calls[0] as [string, ToastOptions];
    error.mockRestore();
    expect(title).toBe(BUSY.message);
    expect(options.description).toBe("Switched to main; feat was kept.");
  });

  it("claims no switch when the checkout itself failed", async () => {
    reads.head = headOn("feat");
    reads.branches = [
      trackedRow("feat", { isCurrent: true }),
      trackedRow("main"),
    ];
    vi.mocked(gitCheckoutBranch).mockRejectedValue(BUSY);
    const error = vi.spyOn(toast, "error");
    const { user } = renderSwitcher();
    const confirm = await openDeleteConfirm(user, "feat", "feat");
    await pressDelete(user, confirm);
    await waitFor(() => expect(error).toHaveBeenCalled());
    const [title, options] = error.mock.calls[0] as [string, ToastOptions];
    error.mockRestore();
    expect(title).toBe(BUSY.message);
    expect(options?.description).toBeUndefined();
    expect(gitDeleteBranch).not.toHaveBeenCalled();
  });
});

describe("the delete toast's Restore", () => {
  it("blurs its button first, then restores into the delete's repository after a switch", async () => {
    reads.branches.push(trackedRow("feat/b", { keepLocal: true }));
    vi.mocked(gitDeleteBranch).mockResolvedValue({
      status: "deleted",
      tip: TIP,
      keptLocal: true,
      upstream: "origin/feat/b",
      session: "s1",
    });
    const { user, switchTo } = renderSwitcher();
    await deleteBranch(user, "feat/b");
    reads.branches = reads.branches.filter((b) => b.name !== "feat/b");
    const { options } = deleteToast();
    await switchTo(OTHER_REPO);
    const blur = vi.fn();
    const tipsBefore = vi.mocked(gitBranchTips).mock.calls.length;
    act(() => {
      options.action?.onClick({
        currentTarget: { blur } as never,
        preventDefault: () => undefined,
      });
    });
    await waitFor(() =>
      expect(success).toHaveBeenCalledWith("Restored feat/b in keep", {
        description:
          "Keep local is on again. Its upstream link to origin/feat/b wasn't restored.",
      }),
    );
    expect(blur).toHaveBeenCalledTimes(1);
    // The press's own name check is the first tips read after it.
    expect(blur.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(gitBranchTips).mock.invocationCallOrder[tipsBefore],
    );
    expect(vi.mocked(gitBranchTips).mock.calls[tipsBefore]).toEqual([
      REPO,
      ["feat/b"],
    ]);
    expect(gitSetBranchKeepLocal).toHaveBeenCalledWith(REPO, "feat/b", true);
    expect(recorded()[1][0]).toMatchObject({ session: "s1" });
    expect(vi.mocked(gitSetBranchSession).mock.calls).toEqual([
      [REPO, "feat/b", "s1"],
    ]);
    expect(gitCreateBranch).toHaveBeenCalledWith(
      REPO,
      "feat/b",
      false,
      TIP,
      true,
    );
    expect(forgetDeletedBranch).toHaveBeenCalledWith(REPO, recorded()[1][0].id);
  });

  it("refuses a name that exists again and overwrites nothing", async () => {
    reads.branches.push(branchRow({ name: "feat/a" }));
    const { user } = renderSwitcher();
    await deleteBranch(user, "feat/a");
    vi.mocked(gitBranchTips).mockResolvedValue({ "feat/a": "1".repeat(40) });
    act(() => {
      deleteToast().options.action?.onClick({
        currentTarget: { blur: () => undefined } as never,
        preventDefault: () => undefined,
      });
    });
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith("Couldn't restore feat/a", {
        description:
          "A branch with that name exists again, and nothing was overwritten. Rename or delete it, then restore from Recover lost work.",
      }),
    );
    expect(gitCreateBranch).not.toHaveBeenCalled();
  });
});

// Controls: report each through the switcher's plain onError, or its note without the
// repository; red: that route's away row.
describe.each(["home", "away"])(
  "a checkout failure with the user %s",
  (where) => {
    const boom = { kind: "git", message: "boom" };
    it.each([
      ["a branch pick", undefined, "In keep"],
      ["Bring changes", undefined, "In keep"],
      ["a delete's switch", undefined, "In keep"],
      [
        "a delete after its switch",
        "Switched to main; feat was kept.",
        "In keep · Switched to main; feat was kept.",
      ],
    ])("%s", async (route, home, away) => {
      const error = vi.spyOn(toast, "error");
      onTestFinished(() => error.mockRestore());
      const held = deferred<never>();
      const command =
        route === "a delete after its switch"
          ? vi.mocked(gitDeleteBranch)
          : vi.mocked(gitCheckoutBranch);
      command.mockReturnValue(held.promise);
      reads.head = headOn("feat");
      reads.branches = [
        trackedRow("feat", { isCurrent: true }),
        trackedRow("main"),
      ];
      if (route === "Bring changes")
        vi.mocked(gitStatus).mockImplementation(async () => ({
          branch: reads.head,
          entries: [{ path: "a.ts", staged: null, unstaged: "modified" }],
        }));
      const { user, switchTo } = renderSwitcher();
      if (route.startsWith("a delete"))
        await pressDelete(user, await openDeleteConfirm(user, "feat", "feat"));
      else {
        await user.click(await screen.findByRole("button", { name: /^feat/ }));
        await screen.findByPlaceholderText("Filter branches");
        await user.click(await rowButton("main"));
        if (route === "Bring changes")
          await user.click(
            await screen.findByRole("button", { name: "Bring changes" }),
          );
      }
      await waitFor(() => expect(command).toHaveBeenCalled());
      if (where === "away") switchTo(OTHER_REPO);
      await act(async () => held.reject(boom));
      await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
      expect(error.mock.calls[0][1]?.description).toBe(
        where === "home" ? home : away,
      );
    });
  },
);
