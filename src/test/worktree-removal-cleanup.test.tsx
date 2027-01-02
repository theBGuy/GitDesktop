import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FolderRelease } from "@/features/terminal/session-shells";
import { releaseFolder } from "@/features/terminal/session-shells";
import { presentError } from "@/lib/error-summary";
import {
  gitAbortLocalPrMerge,
  gitBranches,
  gitCheckoutBranch,
  gitDefaultBranch,
  gitFinishLocalPrMerge,
  gitMergeLocalPr,
  gitOpState,
  gitSetBranchArchived,
  gitUpdateBranchFrom,
  validateRepo,
} from "@/lib/git/api";
import { normPath } from "@/lib/git/path";
import {
  useAbortLocalPrMerge,
  useFinishLocalPrMerge,
  useMergeLocalPr,
  useUpdateBranchFrom,
} from "@/lib/git/queries";
import type { RepoOpState } from "@/lib/git/types";
import {
  beginPromoteWindow,
  isUncommittedRefusal,
  listUserWorktrees,
  listWorktrees,
  pruneWorktrees,
  removeWorktree,
  type UserWorktree,
  type WorktreeRemoveOutcome,
  type WorktreeRemoveRefusal,
  worktreeRemoveRefusalError,
} from "@/lib/git/worktree";
import {
  CLEANUP_TIP_MOVED_REASON,
  isBranchPromoting,
  isWorktreePromoting,
  plainRemovalPaths,
  registerRemovalListener,
  removeWorktreeForCleanup,
  useIsRemovingWorktree,
  useWorktreeRemovalStore,
  type WorktreeRemoval,
} from "@/lib/stores/worktree-removal";
import type { AppError } from "@/lib/tauri/invoke";
import { forgetSpy, releaseHandle } from "./folder-release-handle";
import { unmockedCommands } from "./setup";

const h = vi.hoisted(() => ({
  isWindows: true,
  isMac: false,
  // The removal's refusal read: nothing certain unless a case says so.
  refusal: vi.fn(
    async (
      _args?: Record<string, unknown>,
    ): Promise<WorktreeRemoveRefusal> => ({
      locked: false,
      lockReason: null,
      dirty: false,
      submodules: false,
    }),
  ),
  // The look for another worktree inside: none unless a case says so.
  nested: vi.fn(
    async (_args?: Record<string, unknown>): Promise<AppError | null> => null,
  ),
}));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return {
    ...actual,
    invoke: vi.fn((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "git_worktree_nested_refusal") return h.nested(args);
      if (cmd === "git_worktree_remove_refusal") return h.refusal(args);
      return actual.invoke(cmd, args);
    }),
  };
});
// `isWindows` is read once at import, and jsdom's empty platform reads as
// neither: these cases spell Windows folders with backslashes, unless one sets it.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return h.isWindows;
  },
  get isMac() {
    return h.isMac;
  },
}));
// The api modules are the seam; everything else in them stays real.
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitAbortLocalPrMerge: vi.fn(),
  gitBranches: vi.fn(),
  gitCheckoutBranch: vi.fn(),
  gitDefaultBranch: vi.fn(),
  gitFinishLocalPrMerge: vi.fn(),
  gitMergeLocalPr: vi.fn(),
  gitOpState: vi.fn(),
  gitSetBranchArchived: vi.fn(),
  gitUpdateBranchFrom: vi.fn(),
  validateRepo: vi.fn(),
}));
const HEAD_TIP = "e".repeat(40);
/** The branches of the last staged merge, which its record must name too. */
const staged = vi.hoisted(() => ({ base: "", head: "" }));
// The merge reads its record before the command, which never answers here.
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  readLocalPrFromDisk: async (_repo: string, id: string) => ({
    id,
    ...staged,
    status: "open",
    approved: true,
    approvedCommit: HEAD_TIP,
  }),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  beginPromoteWindow: vi.fn(),
  listUserWorktrees: vi.fn(),
  listWorktrees: vi.fn(),
  removeWorktree: vi.fn(),
  pruneWorktrees: vi.fn(),
}));
// The folder release/forget pair is its own seam (session-shells' tests cover
// what it stops); here only its order around the delete matters.
vi.mock("@/features/terminal/session-shells", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/terminal/session-shells")
  >()),
  releaseFolder: vi.fn(async (f: string) => releaseHandle(f)),
}));
// The cleanup path must stay silent, so every toast method is a spy.
vi.mock("sonner", () => ({
  toast: {
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    message: vi.fn(),
    dismiss: vi.fn(),
  },
}));

const REPO = "C:/repos/demo";
const BRANCH = "feat-a";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const outcome = (
  branchCleanup: WorktreeRemoveOutcome["branchCleanup"],
): WorktreeRemoveOutcome => ({
  branchCleanup,
  branchTip: null,
  branchKeptLocal: null,
  branchUpstream: null,
  branchSession: null,
  tipMoved: null,
});

type Branches = Awaited<ReturnType<typeof gitBranches>>;

let qc: QueryClient;

/** Starts a REAL local-PR write against `repo` that stays pending (its api
 *  call never settles), so its identity and variables are the production ones. */
function stageWrite<V>(
  useWrite: (repo: string) => { mutateAsync: (vars: V) => Promise<unknown> },
  repo: string,
  vars: V,
) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useWrite(repo), { wrapper });
  act(() => {
    void result.current.mutateAsync(vars);
  });
}

const stageUpdate = (repo: string, branch: string) =>
  stageWrite(useUpdateBranchFrom, repo, { branch, base: "main" });

const stageMerge = (repo: string, base: string, head: string) => {
  Object.assign(staged, { base, head });
  return stageWrite(useMergeLocalPr, repo, {
    id: "pr-1",
    base,
    head,
    message: "Merge",
    strategy: "merge",
    approvedCommit: HEAD_TIP,
    alreadyMergedOnly: false,
  });
};

const stageFinish = (repo: string, base: string) =>
  stageWrite(useFinishLocalPrMerge, repo, {
    base,
    strategy: "merge",
    message: "Merge",
    worktreePath: "C:/repos/wt/isolated-merge",
    worktreeId: "isolated-merge",
    opId: null,
    journalRepo: null,
  });

function expectSilent() {
  for (const fn of Object.values(toast)) expect(fn).not.toHaveBeenCalled();
}

const removals = () => useWorktreeRemovalStore.getState().byRepo;

const worktree = (path: string, branch: string): UserWorktree => ({
  path,
  branch,
  head: "0".repeat(64),
  isMain: false,
  isDetached: branch === "",
  isLocked: false,
  lockReason: "",
  lastActivityMs: null,
});

/** What a promote and Clean up send with an unforced try: the "last" one names no turn. Clean
 *  up knows the `head` of the row that it found. */
const sentTry = (
  path: string,
  branch: string | null,
  turn: "first" | "second" | "last" = "first",
  {
    repo = REPO,
    tip,
    head = worktree(path, "").head,
  }: { repo?: string; tip?: string; head?: string } = {},
) => {
  const sent = turn === "last" ? undefined : turn;
  return [repo, path, branch, false, tip, sent, { branch: BRANCH, head }];
};

/** The default worktree list: every worktree still marked for removal, holding
 *  the branch it was marked with, so each call's fire-time re-read finds its own
 *  row unchanged and the archive step (after the mark settles) finds it gone. */
async function listMarkedWorktrees(): Promise<UserWorktree[]> {
  return Object.values(removals()).flatMap((entries) =>
    Object.values(entries).map((r) => worktree(r.path, r.branch ?? "")),
  );
}

const QUIET_OP_STATE: RepoOpState = {
  merging: false,
  rebasing: false,
  cherryPicking: false,
  reverting: false,
  editPaused: false,
  rebaseStop: null,
};

/** A refusal read with nothing git's unforced remove refuses on. */
const NO_REFUSAL: WorktreeRemoveRefusal = {
  locked: false,
  lockReason: null,
  dirty: false,
  submodules: false,
};

beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  unmockedCommands.length = 0;
  h.isWindows = true;
  h.isMac = false;
  // A queued answer a failing case left unspent never reaches the next case.
  h.refusal.mockReset();
  h.refusal.mockResolvedValue(NO_REFUSAL);
  h.nested.mockReset();
  h.nested.mockResolvedValue(null);
  vi.mocked(removeWorktree).mockResolvedValue(outcome("deleted"));
  vi.mocked(pruneWorktrees).mockResolvedValue(undefined);
  vi.mocked(listUserWorktrees).mockImplementation(listMarkedWorktrees);
  // The archive step's unfiltered list: by then the removed worktree is gone.
  vi.mocked(listWorktrees).mockResolvedValue([]);
  vi.mocked(gitOpState).mockResolvedValue(QUIET_OP_STATE);
  vi.mocked(gitDefaultBranch).mockResolvedValue("main");
  vi.mocked(gitBranches).mockResolvedValue([]);
  vi.mocked(gitSetBranchArchived).mockResolvedValue(undefined);
  vi.mocked(gitUpdateBranchFrom).mockReturnValue(new Promise(() => undefined));
  vi.mocked(gitMergeLocalPr).mockReturnValue(new Promise(() => undefined));
  vi.mocked(gitFinishLocalPrMerge).mockReturnValue(
    new Promise(() => undefined),
  );
  vi.mocked(gitAbortLocalPrMerge).mockReturnValue(new Promise(() => undefined));
});

afterEach(() => {
  qc.clear();
  expect(removals()).toEqual({});
  expect(unmockedCommands).toEqual([]);
});

describe("removeWorktreeForCleanup refusals", () => {
  it("refuses a second same-path call in the same tick off the first's mark", async () => {
    const path = "C:/repos/wt/one-tick";
    const held = deferred<WorktreeRemoveOutcome>();
    vi.mocked(removeWorktree).mockReturnValueOnce(held.promise);
    const args = { repoPath: REPO, path, name: BRANCH, branch: BRANCH };
    const first = removeWorktreeForCleanup(qc, { ...args, then: "delete" });
    const second = removeWorktreeForCleanup(qc, { ...args, then: "delete" });
    expect(await second).toEqual({
      ok: false,
      reason: "the worktree is being removed",
    });
    // The first call reaches the removal only after its fire-time re-read.
    await waitFor(() => expect(removeWorktree).toHaveBeenCalledTimes(1));
    held.resolve(outcome("deleted"));
    expect(await first).toEqual({
      ok: true,
      branch: "deleted",
      deleted: null,
    });
  });

  it("refuses a path a promote has claimed, starting nothing", async () => {
    const path = "C:/repos/wt/promoting";
    const parked = deferred<never>();
    vi.mocked(validateRepo).mockReturnValueOnce(parked.promise);
    const refused = useWorktreeRemovalStore.getState().startPromote({
      mainPath: "C:/repos/main-promote",
      worktreePath: path,
      branch: BRANCH,
      willStash: false,
    });
    expect(refused).toBeNull();
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        then: "archive",
      }),
    ).toEqual({ ok: false, reason: "the worktree is being promoted" });
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(removals()).toEqual({});
    parked.reject(new Error("parked promote released"));
    await waitFor(() => expect(isWorktreePromoting(path)).toBe(false));
  });

  it("refuses while an update runs on the branch", async () => {
    stageUpdate(REPO, BRANCH);
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path: "C:/repos/wt/update-on-branch",
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({ ok: false, reason: "an update is running on this branch" });
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(removals()).toEqual({});
  });

  it("refuses an update on the branch keyed to a third worktree", async () => {
    stageUpdate("C:/repos/wt/third-viewer", BRANCH);
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path: "C:/repos/wt/holder-w3",
        name: BRANCH,
        branch: BRANCH,
        then: "archive",
      }),
    ).toEqual({ ok: false, reason: "an update is running on this branch" });
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it("refuses an update keyed to the worktree itself, in either spelling", async () => {
    stageUpdate("C:\\Repos\\WT\\holder-self", "other-branch");
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path: "C:/repos/wt/holder-self",
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({ ok: false, reason: "an update is running in this worktree" });
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it("names the branch when one update matches both arms", async () => {
    const path = "C:/repos/wt/both-arms";
    stageUpdate(path, BRANCH);
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({ ok: false, reason: "an update is running on this branch" });
  });

  it("proceeds past an update on a different branch", async () => {
    stageUpdate(REPO, "other-branch");
    const path = "C:/repos/wt/update-elsewhere";
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({ ok: true, branch: "deleted", deleted: null });
    expect(removeWorktree).toHaveBeenCalledWith(...sentTry(path, BRANCH));
  });

  it.each([
    ["a local-PR merge", () => stageMerge("C:/repos/wt/viewer", BRANCH, "pr")],
    ["a finished merge", () => stageFinish("C:/repos/wt/viewer", BRANCH)],
  ])("refuses while %s fast-forwards the branch", async (_write, stage) => {
    stage();
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path: "C:/repos/wt/merge-base-holder",
        name: BRANCH,
        branch: BRANCH,
        then: "archive",
      }),
    ).toEqual({ ok: false, reason: "a merge is running into this branch" });
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(removals()).toEqual({});
  });

  it("refuses a merge keyed to the worktree itself", async () => {
    const path = "C:/repos/wt/merge-self";
    stageMerge(path, "main", "pr");
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({
      ok: false,
      reason: "a merge started from this worktree is running",
    });
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it("names the branch over another write's holder match", async () => {
    const path = "C:/repos/wt/branch-over-holder";
    stageUpdate(path, "other-branch");
    stageMerge("C:/repos/wt/viewer", BRANCH, "pr");
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({ ok: false, reason: "a merge is running into this branch" });
  });

  it("proceeds past a merge of the branch and an abort in the worktree", async () => {
    const path = "C:/repos/wt/merge-head";
    stageMerge(REPO, "main", BRANCH);
    stageWrite(useAbortLocalPrMerge, path, {
      worktreePath: "C:/repos/wt/isolated-merge",
      opId: null,
      journalRepo: null,
    });
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({ ok: true, branch: "deleted", deleted: null });
  });
});

describe("removeWorktreeForCleanup git refusals", () => {
  it("reads a dirty worktree's refusal, with the path stripped first", async () => {
    for (const path of ["C:/repos/wt/dirty", "C:/repos/wt/locked-tools"]) {
      vi.mocked(removeWorktree).mockRejectedValueOnce(
        new Error(
          `fatal: '${path}' contains modified or untracked files, use --force to delete it`,
        ),
      );
      expect(
        await removeWorktreeForCleanup(qc, {
          repoPath: REPO,
          path,
          name: BRANCH,
          branch: BRANCH,
          then: "delete",
        }),
      ).toEqual({ ok: false, reason: "the worktree has uncommitted changes" });
      expect(removals()).toEqual({});
    }
    expectSilent();
  });

  it("reads a locked worktree's refusal", async () => {
    vi.mocked(removeWorktree).mockRejectedValueOnce(
      new Error(
        "fatal: cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first",
      ),
    );
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path: "C:/repos/wt/locked",
        name: BRANCH,
        branch: BRANCH,
        then: "archive",
      }),
    ).toEqual({ ok: false, reason: "the worktree is locked" });
    expect(removals()).toEqual({});
    expect(gitSetBranchArchived).not.toHaveBeenCalled();
    expectSilent();
  });

  it("reads a locked refusal whose lock reason says modified", async () => {
    vi.mocked(removeWorktree).mockRejectedValueOnce(
      new Error(
        "fatal: cannot remove a locked working tree, lock reason: modified by ci",
      ),
    );
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path: "C:/repos/wt/locked-reason",
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({ ok: false, reason: "the worktree is locked" });
  });

  it("passes any other failure through, case kept and one period dropped", async () => {
    vi.mocked(removeWorktree).mockRejectedValueOnce(
      new Error("Access denied: a file in it is locked by an antivirus scan."),
    );
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path: "C:/repos/wt/scan",
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({
      ok: false,
      reason: "Access denied: a file in it is locked by an antivirus scan",
    });
    expectSilent();
  });

  it("never lets a path that says untracked steer another failure", async () => {
    const path = "C:/repos/wt/fix-untracked-files";
    const denied = new Error(
      `error: failed to delete '${path}': Permission denied.`,
    );
    vi.mocked(removeWorktree).mockRejectedValueOnce(denied);
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({
      ok: false,
      reason: `failed to delete '${path}': Permission denied`,
    });
    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expectSilent();
  });

  // The backend gives up there before it looks at the folder's files.
  it.each([
    "Can't remove C:/repos/wt/unseen: GitDesktop couldn't look through C:/repos/wt/unseen/lib for links (The process cannot access the file because it is being used by another process. (os error 32)).",
    "Can't remove C:/repos/wt/unseen: GitDesktop couldn't look through C:/repos/wt/unseen/close any program using that folder for links (The requested resource is in use. (os error 170)).",
  ])("retries once, for the last time, after %s", async (message) => {
    const path = "C:/repos/wt/unseen";
    vi.mocked(removeWorktree)
      .mockRejectedValueOnce({ kind: "command", message })
      .mockResolvedValueOnce(outcome("deleted"));
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({ ok: true, branch: "deleted", deleted: null });
    expect(vi.mocked(removeWorktree).mock.calls).toEqual([
      sentTry(path, BRANCH),
      sentTry(path, BRANCH, "last"),
    ]);
  });

  it("retries a folder held for a beat, and reports a lasting hold as-is", async () => {
    // The words of `folder_not_removed` (git/worktree.rs).
    const words =
      "Couldn't remove the worktree at C:/repos/wt/busy: The process cannot access the file because it is being used by another process. (os error 32). Close any program using that folder (editor, terminal, file watcher) and try again";
    const busy = { kind: "command", message: `${words}.` };
    const path = "C:/repos/wt/busy";
    const args = { repoPath: REPO, path, name: BRANCH, branch: BRANCH };
    vi.mocked(removeWorktree)
      .mockRejectedValueOnce(busy)
      .mockResolvedValueOnce(outcome("deleted"));
    expect(
      await removeWorktreeForCleanup(qc, { ...args, then: "delete" }),
    ).toEqual({ ok: true, branch: "deleted", deleted: null });
    expect(removeWorktree).toHaveBeenCalledTimes(2);
    expect(removeWorktree).toHaveBeenLastCalledWith(
      ...sentTry(path, BRANCH, "second"),
    );

    vi.mocked(removeWorktree).mockReset();
    vi.mocked(removeWorktree).mockRejectedValue(busy);
    expect(
      await removeWorktreeForCleanup(qc, { ...args, then: "delete" }),
    ).toEqual({ ok: false, reason: words });
    expect(removeWorktree).toHaveBeenCalledTimes(2);
    expectSilent();
  });

  it.each([
    "invalid argument: expectedBranchTip must be a full commit id (40 or 64 hex characters)",
    "invalid argument: expectedBranchTip needs a branch",
  ])("never retries the app's own rejection of a pin: %s", async (message) => {
    const path = "C:/repos/wt/bad-pin";
    const rejection = { kind: "invalidArgument", message };
    vi.mocked(removeWorktree).mockRejectedValueOnce(rejection);
    const result = await removeWorktreeForCleanup(qc, {
      repoPath: REPO,
      path,
      name: BRANCH,
      branch: BRANCH,
      then: "delete",
      expectedTip: "1".repeat(40),
    });
    expect(result).toMatchObject({ ok: false });
    expect(result.ok ? "" : result.reason).toContain("expectedBranchTip");
    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expectSilent();
  });

  it.each([
    [
      "git's Invalid argument delete failure",
      "git",
      "error: failed to delete 'C:/repos/wt/held': Invalid argument",
    ],
    [
      "Windows error 32",
      "command",
      "Couldn't remove the worktree at C:/repos/wt/held: The process cannot access the file because it is being used by another process. (os error 32). Close any program using that folder (editor, terminal, file watcher) and try again.",
    ],
    [
      "Windows error 170",
      "command",
      "Couldn't remove the worktree at C:/repos/wt/held: The requested resource is in use. (os error 170). Close any program using that folder (editor, terminal, file watcher) and try again.",
    ],
  ])("still retries %s", async (_label, kind, message) => {
    const path = "C:/repos/wt/held";
    vi.mocked(removeWorktree)
      .mockRejectedValueOnce({ kind, message })
      .mockResolvedValueOnce(outcome("deleted"));
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({ ok: true, branch: "deleted", deleted: null });
    expect(removeWorktree).toHaveBeenCalledTimes(2);
    expectSilent();
  });
});

describe("removeWorktreeForCleanup outcomes", () => {
  it.each([
    ["deleted", "deleted"],
    ["notRequested", "deleted"],
    ["sparedMoved", "keptMoved"],
    ["sparedUnreadable", "keptUnreadable"],
  ] as const)("maps a delete's %s to %s", async (cleanup, branch) => {
    const path = `C:/repos/wt/delete-${cleanup}`;
    vi.mocked(removeWorktree).mockResolvedValueOnce(outcome(cleanup));
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({ ok: true, branch, deleted: null });
    expect(removeWorktree).toHaveBeenCalledWith(...sentTry(path, BRANCH));
    expect(pruneWorktrees).toHaveBeenCalledWith(REPO);
    expect(gitSetBranchArchived).not.toHaveBeenCalled();
    expectSilent();
  });

  it("archives after a removal that kept the branch", async () => {
    const path = "C:/repos/wt/archive";
    vi.mocked(removeWorktree).mockResolvedValueOnce(outcome("notRequested"));
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        then: "archive",
      }),
    ).toEqual({ ok: true, branch: "archived", deleted: null });
    expect(removeWorktree).toHaveBeenCalledWith(...sentTry(path, null));
    expect(gitSetBranchArchived).toHaveBeenCalledWith(REPO, BRANCH, true);
    expectSilent();
  });

  it("counts an already-archived branch as archived without re-setting it", async () => {
    vi.mocked(gitBranches).mockResolvedValueOnce([
      { name: BRANCH, archived: true },
    ] as Branches);
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path: "C:/repos/wt/already-archived",
        name: BRANCH,
        branch: BRANCH,
        then: "archive",
      }),
    ).toEqual({ ok: true, branch: "archived", deleted: null });
    expect(gitSetBranchArchived).not.toHaveBeenCalled();
    expectSilent();
  });

  it("leaves the default branch unarchived", async () => {
    vi.mocked(gitDefaultBranch).mockResolvedValueOnce(BRANCH);
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path: "C:/repos/wt/default",
        name: BRANCH,
        branch: BRANCH,
        then: "archive",
      }),
    ).toEqual({
      ok: false,
      reason: "the worktree was removed first (it is the default branch)",
    });
    expect(gitSetBranchArchived).not.toHaveBeenCalled();
    expectSilent();
  });

  it.each([
    ["Permission denied by GitHub.", "Permission denied by GitHub"],
    ["Archive store unreadable", "Archive store unreadable"],
  ])(
    "says the removal happened when the archive fails (%s)",
    async (message, summary) => {
      // The mark must already be gone when the archive step runs.
      vi.mocked(gitSetBranchArchived).mockImplementationOnce(async () => {
        expect(removals()).toEqual({});
        throw new Error(message);
      });
      expect(
        await removeWorktreeForCleanup(qc, {
          repoPath: REPO,
          path: "C:/repos/wt/archive-fails",
          name: BRANCH,
          branch: BRANCH,
          then: "archive",
        }),
      ).toEqual({
        ok: false,
        reason: `the worktree was removed first (${summary})`,
      });
      expect(gitSetBranchArchived).toHaveBeenCalledTimes(1);
      expectSilent();
    },
  );

  it("fails closed when the default branch can't be read", async () => {
    vi.mocked(gitDefaultBranch).mockRejectedValueOnce(
      new Error("No default branch."),
    );
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path: "C:/repos/wt/default-unreadable",
        name: BRANCH,
        branch: BRANCH,
        then: "archive",
      }),
    ).toEqual({
      ok: false,
      reason: "the worktree was removed first (No default branch)",
    });
    expect(gitSetBranchArchived).not.toHaveBeenCalled();
    expectSilent();
  });
});

type DialogArm = [
  name: string,
  arrange: () => void,
  toasts: [method: "success" | "info", text: string][],
];

const DIALOG_ARMS: DialogArm[] = [
  [
    "archived",
    () => undefined,
    [["success", `Worktree removed and ${BRANCH} archived`]],
  ],
  [
    "already archived",
    () => {
      vi.mocked(gitBranches).mockResolvedValueOnce([
        { name: BRANCH, archived: true },
      ] as Branches);
    },
    [
      ["success", "Worktree removed"],
      ["info", `${BRANCH} was already archived.`],
    ],
  ],
  [
    "the default branch",
    () => {
      vi.mocked(gitDefaultBranch).mockResolvedValueOnce(BRANCH);
    },
    [
      ["success", "Worktree removed"],
      ["info", `Left ${BRANCH} unarchived — it's the default branch.`],
    ],
  ],
];

describe("the delete dialog's archive toasts over the shared archive step", () => {
  it.each(DIALOG_ARMS)("toasts %s unchanged", async (_arm, arrange, toasts) => {
    arrange();
    const path = "C:/repos/wt/dialog-archive";
    expect(
      useWorktreeRemovalStore.getState().startRemoval({
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        head: HEAD_TIP,
        archiveWhenDone: true,
        force: false,
      }),
    ).toBeNull();
    const last = toasts[toasts.length - 1];
    await waitFor(() => expect(toast[last[0]]).toHaveBeenCalledWith(last[1]));
    for (const [method, text] of toasts)
      expect(toast[method]).toHaveBeenCalledWith(text);
    const shown = { branch: BRANCH, head: HEAD_TIP };
    expect(vi.mocked(removeWorktree).mock.calls).toEqual([
      [REPO, path, null, false, undefined, undefined, shown],
    ]);
  });

  it("toasts a refused archive with the branch-menu recovery", async () => {
    vi.mocked(gitSetBranchArchived).mockRejectedValueOnce(
      new Error("Archive store unreadable"),
    );
    useWorktreeRemovalStore.getState().startRemoval({
      repoPath: REPO,
      path: "C:/repos/wt/dialog-archive-fails",
      name: BRANCH,
      branch: BRANCH,
      head: HEAD_TIP,
      archiveWhenDone: true,
      force: false,
    });
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(
      `Removed the worktree, but couldn't archive ${BRANCH} — you can archive it from the branch menu.`,
    );
  });

  it("toasts an unreadable default branch with the branch-menu recovery", async () => {
    vi.mocked(gitDefaultBranch).mockRejectedValueOnce(
      new Error("No default branch."),
    );
    useWorktreeRemovalStore.getState().startRemoval({
      repoPath: REPO,
      path: "C:/repos/wt/dialog-default-unreadable",
      name: BRANCH,
      branch: BRANCH,
      head: HEAD_TIP,
      archiveWhenDone: true,
      force: false,
    });
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(
      `Removed the worktree, but couldn't archive ${BRANCH} — you can archive it from the branch menu.`,
    );
    expect(gitSetBranchArchived).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("a promote over the shared removal retry", () => {
  it("keeps the branch: it removes with no branch to delete", async () => {
    const mainPath = "C:/repos/main-for-promote";
    const path = "C:/repos/wt/promoted";
    vi.mocked(validateRepo).mockResolvedValueOnce({
      root: mainPath,
    } as Awaited<ReturnType<typeof validateRepo>>);
    vi.mocked(beginPromoteWindow).mockResolvedValueOnce(null);
    vi.mocked(gitCheckoutBranch).mockResolvedValueOnce(undefined);
    expect(
      useWorktreeRemovalStore.getState().startPromote({
        mainPath,
        worktreePath: path,
        branch: BRANCH,
        willStash: false,
      }),
    ).toBeNull();
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        `Promoted ${BRANCH} to your main workspace`,
      ),
    );
    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(removeWorktree).toHaveBeenCalledWith(
      ...sentTry(path, null, "first", { repo: mainPath, head: "" }),
    );
    expect(gitCheckoutBranch).toHaveBeenCalledWith(mainPath, BRANCH);
    await waitFor(() => expect(isWorktreePromoting(path)).toBe(false));
  });
});

describe("removeWorktreeForCleanup mark and reporting", () => {
  it("holds the mark for the whole removal and clears it on settle", async () => {
    const path = "C:/repos/wt/held";
    const held = deferred<WorktreeRemoveOutcome>();
    vi.mocked(removeWorktree).mockReturnValueOnce(held.promise);
    const { result } = renderHook(() => useIsRemovingWorktree(REPO, path));
    expect(result.current).toBe(false);
    let pending!: ReturnType<typeof removeWorktreeForCleanup>;
    act(() => {
      pending = removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        then: "archive",
      });
    });
    expect(result.current).toBe(true);
    expect(removals()[REPO][path]).toMatchObject({
      branch: BRANCH,
      archiveWhenDone: true,
    });
    await act(async () => {
      held.resolve(outcome("notRequested"));
      await pending;
    });
    expect(result.current).toBe(false);
  });

  it("reports to no listener and no toast, on success or failure", async () => {
    const path = "C:/repos/wt/listened";
    const listener = { onSuccess: vi.fn(), onError: vi.fn() };
    const dispose = registerRemovalListener(REPO, path, listener);
    const args = { repoPath: REPO, path, name: BRANCH, branch: BRANCH };
    expect(
      await removeWorktreeForCleanup(qc, { ...args, then: "archive" }),
    ).toEqual({ ok: true, branch: "archived", deleted: null });
    const refusal = new Error("fatal: cannot remove the main worktree");
    vi.mocked(removeWorktree).mockRejectedValueOnce(refusal);
    expect(
      await removeWorktreeForCleanup(qc, { ...args, then: "delete" }),
    ).toEqual({ ok: false, reason: presentError(refusal).summary });
    expect(listener.onSuccess).not.toHaveBeenCalled();
    expect(listener.onError).not.toHaveBeenCalled();
    expectSilent();
    dispose();
  });

  it("marks and settles two paths independently", async () => {
    const pathA = "C:/repos/wt/pair-a";
    const pathB = "C:/repos/wt/pair-b";
    const heldA = deferred<WorktreeRemoveOutcome>();
    const heldB = deferred<WorktreeRemoveOutcome>();
    vi.mocked(removeWorktree)
      .mockReturnValueOnce(heldA.promise)
      .mockReturnValueOnce(heldB.promise);
    const a = removeWorktreeForCleanup(qc, {
      repoPath: REPO,
      path: pathA,
      name: "a",
      branch: "a",
      then: "delete",
    });
    const b = removeWorktreeForCleanup(qc, {
      repoPath: REPO,
      path: pathB,
      name: "b",
      branch: "b",
      then: "delete",
    });
    expect(Object.keys(removals()[REPO]).sort()).toEqual([pathA, pathB]);
    expect(removals()[REPO][pathB].archiveWhenDone).toBe(false);
    heldB.resolve(outcome("sparedMoved"));
    expect(await b).toEqual({
      ok: true,
      branch: "keptMoved",
      deleted: null,
    });
    expect(Object.keys(removals()[REPO])).toEqual([pathA]);
    heldA.resolve(outcome("deleted"));
    expect(await a).toEqual({ ok: true, branch: "deleted", deleted: null });
  });
});

describe("removeWorktreeForCleanup fire-time re-check", () => {
  const cleanup = (path: string, then: "archive" | "delete" = "delete") =>
    removeWorktreeForCleanup(qc, {
      repoPath: REPO,
      path,
      name: BRANCH,
      branch: BRANCH,
      then,
    });

  it.each([
    ["holds another branch", "other-branch"],
    ["is detached", ""],
  ])("refuses when the worktree now %s", async (_state, holds) => {
    const path = "C:/repos/wt/switched";
    vi.mocked(listUserWorktrees).mockResolvedValueOnce([worktree(path, holds)]);
    expect(await cleanup(path)).toEqual({
      ok: false,
      reason: "the worktree no longer has this branch checked out",
    });
    expect(removeWorktree).not.toHaveBeenCalled();
    expectSilent();
  });

  it("refuses when the path left the list", async () => {
    vi.mocked(listUserWorktrees).mockResolvedValueOnce([
      worktree("C:/repos/wt/elsewhere", BRANCH),
    ]);
    expect(await cleanup("C:/repos/wt/gone")).toEqual({
      ok: false,
      reason: "the worktree was moved or removed",
    });
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it("fails safe when the list can't be read", async () => {
    vi.mocked(listUserWorktrees).mockRejectedValueOnce(
      new Error("git worktree list failed"),
    );
    expect(await cleanup("C:/repos/wt/unlisted", "archive")).toEqual({
      ok: false,
      reason: "the worktree list was unreadable",
    });
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(gitOpState).not.toHaveBeenCalled();
    expect(gitSetBranchArchived).not.toHaveBeenCalled();
  });

  it("matches a backslash path against the list's forward slashes", async () => {
    const path = "C:\\Repos\\WT\\back-slashed";
    vi.mocked(listUserWorktrees).mockResolvedValueOnce([
      worktree("C:/repos/wt/back-slashed", BRANCH),
    ]);
    expect(await cleanup(path)).toEqual({
      ok: true,
      branch: "deleted",
      deleted: null,
    });
    expect(listUserWorktrees).toHaveBeenCalledWith(REPO, { prune: false });
    // No list read on this route prunes.
    expect(
      vi
        .mocked(listUserWorktrees)
        .mock.calls.filter(([, opts]) => opts?.prune !== false),
    ).toEqual([]);
    expect(gitOpState).toHaveBeenCalledWith(path);
    expect(removeWorktree).toHaveBeenCalledWith(...sentTry(path, BRANCH));
  });

  it("tells two worktrees apart whose paths differ in case, where the system does", async () => {
    h.isWindows = false;
    const twins = (upper: string, lower: string) =>
      vi
        .mocked(listUserWorktrees)
        .mockResolvedValueOnce([
          worktree("/repos/WT", upper),
          worktree("/repos/wt", lower),
        ]);
    twins(BRANCH, "other");
    expect(await cleanup("/repos/wt")).toEqual({
      ok: false,
      reason: "the worktree no longer has this branch checked out",
    });
    expect(removeWorktree).not.toHaveBeenCalled();
    twins("other", BRANCH);
    expect(await cleanup("/repos/wt")).toEqual({
      ok: true,
      branch: "deleted",
      deleted: null,
    });
  });

  it("takes the worktree as written on a Mac, past a case twin listed first", async () => {
    Object.assign(h, { isWindows: false, isMac: true });
    vi.mocked(listUserWorktrees).mockResolvedValueOnce([
      worktree("/repos/WT", "other"),
      worktree("/repos/wt", BRANCH),
    ]);
    expect(await cleanup("/repos/wt")).toEqual({
      ok: true,
      branch: "deleted",
      deleted: null,
    });
    expect(vi.mocked(removeWorktree).mock.calls.map((c) => c[1])).toEqual([
      "/repos/wt",
    ]);
  });

  it.each([
    ["merging", "merge"],
    ["rebasing", "rebase"],
    ["cherryPicking", "cherry-pick"],
    ["reverting", "revert"],
  ] as const)("refuses while %s", async (flag, op) => {
    vi.mocked(gitOpState).mockResolvedValueOnce({
      ...QUIET_OP_STATE,
      [flag]: true,
    });
    expect(await cleanup(`C:/repos/wt/op-${op}`)).toEqual({
      ok: false,
      reason: `the worktree is in the middle of a ${op}`,
    });
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it("names the rebase when a rebase stopped inside a merge", async () => {
    vi.mocked(gitOpState).mockResolvedValueOnce({
      ...QUIET_OP_STATE,
      merging: true,
      rebasing: true,
    });
    expect(await cleanup("C:/repos/wt/op-both")).toEqual({
      ok: false,
      reason: "the worktree is in the middle of a rebase",
    });
  });

  it("refuses with the read's error when the op state can't be read", async () => {
    vi.mocked(gitOpState).mockRejectedValueOnce(
      new Error("Not a git repository."),
    );
    expect(await cleanup("C:/repos/wt/op-unreadable")).toEqual({
      ok: false,
      reason: "Not a git repository",
    });
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it("refuses a local-PR write that started during the re-read", async () => {
    const path = "C:/repos/wt/late-write";
    const list = deferred<UserWorktree[]>();
    vi.mocked(listUserWorktrees).mockReturnValueOnce(list.promise);
    const pending = cleanup(path);
    stageUpdate(REPO, BRANCH);
    list.resolve([worktree(path, BRANCH)]);
    expect(await pending).toEqual({
      ok: false,
      reason: "an update is running on this branch",
    });
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it("refuses a local-PR write that started during the op-state read", async () => {
    const path = "C:/repos/wt/late-write-op";
    const op = deferred<RepoOpState>();
    vi.mocked(gitOpState).mockReturnValueOnce(op.promise);
    const pending = cleanup(path);
    await waitFor(() => expect(gitOpState).toHaveBeenCalledWith(path));
    stageUpdate(REPO, BRANCH);
    op.resolve(QUIET_OP_STATE);
    expect(await pending).toEqual({
      ok: false,
      reason: "an update is running on this branch",
    });
    expect(removeWorktree).not.toHaveBeenCalled();
  });

  it("refuses for the caller's own reason that came up during the refusal read", async () => {
    const path = "C:/repos/wt/late-reason";
    const read = deferred<WorktreeRemoveRefusal>();
    h.refusal.mockReturnValueOnce(read.promise);
    let reason: string | null = null;
    const pending = removeWorktreeForCleanup(qc, {
      repoPath: REPO,
      path,
      name: BRANCH,
      branch: BRANCH,
      then: "delete",
      lateRefusal: () => reason,
    });
    await waitFor(() => expect(h.refusal).toHaveBeenCalledTimes(1));
    reason = "protected by a branch rule";
    read.resolve(NO_REFUSAL);
    expect(await pending).toEqual({
      ok: false,
      reason: "protected by a branch rule",
    });
    expect(releaseFolder).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(removals()).toEqual({});
  });

  it("settles the mark on a refusal, so the next call isn't refused as removing", async () => {
    const path = "C:/repos/wt/retry-after-refusal";
    vi.mocked(listUserWorktrees).mockResolvedValueOnce([]);
    expect(await cleanup(path)).toEqual({
      ok: false,
      reason: "the worktree was moved or removed",
    });
    expect(removals()).toEqual({});
    expect(await cleanup(path)).toEqual({
      ok: true,
      branch: "deleted",
      deleted: null,
    });
    expect(removeWorktree).toHaveBeenCalledTimes(1);
  });
});

describe("a removal marked under another viewer's repo key", () => {
  it("refuses both starters for the same folder in another spelling", async () => {
    const marked = "C:/repos/wt/cross-viewer";
    const respelled = "C:\\Repos\\WT\\cross-viewer";
    const held = deferred<WorktreeRemoveOutcome>();
    vi.mocked(removeWorktree).mockReturnValueOnce(held.promise);
    const first = removeWorktreeForCleanup(qc, {
      repoPath: "C:/repos/viewer-a",
      path: marked,
      name: BRANCH,
      branch: BRANCH,
      then: "delete",
    });
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path: respelled,
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({ ok: false, reason: "the worktree is being removed" });
    expect(
      useWorktreeRemovalStore.getState().startRemoval({
        repoPath: "C:/repos/viewer-b",
        path: respelled,
        name: BRANCH,
        branch: BRANCH,
        head: HEAD_TIP,
        archiveWhenDone: false,
        force: false,
      }),
    ).toBe("This worktree is already being removed.");
    expect(Object.keys(removals())).toEqual(["C:/repos/viewer-a"]);
    held.resolve(outcome("deleted"));
    expect(await first).toEqual({
      ok: true,
      branch: "deleted",
      deleted: null,
    });
    expect(removeWorktree).toHaveBeenCalledTimes(1);
  });

  it("refuses a promote of the same folder in another spelling", async () => {
    const held = deferred<WorktreeRemoveOutcome>();
    vi.mocked(removeWorktree).mockReturnValueOnce(held.promise);
    const first = removeWorktreeForCleanup(qc, {
      repoPath: "C:/repos/viewer-a",
      path: "C:/repos/wt/cross-promote",
      name: BRANCH,
      branch: BRANCH,
      then: "delete",
    });
    const respelled = "C:\\Repos\\WT\\cross-promote";
    expect(
      useWorktreeRemovalStore.getState().startPromote({
        mainPath: "C:/repos/main-cross",
        worktreePath: respelled,
        branch: BRANCH,
        willStash: false,
      }),
    ).toBe("This worktree is already being removed.");
    expect(isWorktreePromoting(respelled)).toBe(false);
    expect(validateRepo).not.toHaveBeenCalled();
    held.resolve(outcome("deleted"));
    expect(await first).toEqual({
      ok: true,
      branch: "deleted",
      deleted: null,
    });
  });
});

describe("the in-flight readers", () => {
  const entry = (
    path: string,
    promotePhase?: WorktreeRemoval["promotePhase"],
  ): WorktreeRemoval => ({
    path,
    name: BRANCH,
    branch: BRANCH,
    archiveWhenDone: false,
    startedAt: 0,
    promotePhase,
  });

  it("lists plain removals under every repo key in normalized spelling, never a promote's", () => {
    const plain = "C:\\Repos\\WT\\plain-in-flight";
    const promoted = "C:/repos/wt/promote-in-flight";
    useWorktreeRemovalStore.setState({
      byRepo: {
        "C:/repos/viewer-a": { [plain]: entry(plain) },
        "C:/repos/viewer-b": { [promoted]: entry(promoted, "removing") },
      },
    });
    try {
      const paths = plainRemovalPaths();
      expect(paths.has(normPath("C:/repos/wt/plain-in-flight"))).toBe(true);
      expect(paths.has(normPath(promoted))).toBe(false);
      expect(paths.size).toBe(1);
    } finally {
      useWorktreeRemovalStore.setState({ byRepo: {} });
    }
  });

  it.each(["removing", "stashing", "checking-out"] as const)(
    "names a branch a promote holds under any repo key while %s",
    (phase) => {
      const path = "C:/repos/wt/promote-tail";
      useWorktreeRemovalStore.setState({
        byRepo: {
          "C:/repos/viewer-b": { [path]: entry(path, phase) },
          "C:/repos/viewer-a": {
            "C:/repos/wt/plain-other": {
              ...entry("C:/repos/wt/plain-other"),
              branch: "plain-branch",
            },
          },
        },
      });
      try {
        expect(isBranchPromoting(BRANCH)).toBe(true);
        expect(isBranchPromoting("plain-branch")).toBe(false);
        expect(isBranchPromoting("unmarked")).toBe(false);
      } finally {
        useWorktreeRemovalStore.setState({ byRepo: {} });
      }
    },
  );
});

describe("the archive step leaves a branch checked out again unarchived", () => {
  const OTHER_HOLDER = "C:/repos/wt/other-holder";
  const SESSION_HOLDER = "C:/appdata/worktrees/sess1";
  const IN_USE_ARMS: [name: string, arrange: () => void][] = [
    [
      "current in this checkout",
      () => {
        vi.mocked(gitBranches).mockResolvedValueOnce([
          { name: BRANCH, archived: false, isCurrent: true },
        ] as Branches);
      },
    ],
    [
      "held by a linked worktree",
      () => {
        vi.mocked(listUserWorktrees).mockImplementation(async () => [
          ...(await listMarkedWorktrees()),
          worktree(OTHER_HOLDER, BRANCH),
        ]);
        vi.mocked(listWorktrees).mockResolvedValue([
          { id: "other-holder", path: OTHER_HOLDER, branch: BRANCH, base: "" },
        ]);
      },
    ],
    [
      // The user list leaves agent-session folders out whatever they hold.
      "held by a session-owned worktree",
      () => {
        vi.mocked(listWorktrees).mockResolvedValue([
          { id: "main", path: REPO, branch: "main", base: "" },
          { id: "sess1", path: SESSION_HOLDER, branch: BRANCH, base: "" },
        ]);
      },
    ],
  ];

  it.each(IN_USE_ARMS)("cleanup keeps it when %s", async (_arm, arrange) => {
    arrange();
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path: "C:/repos/wt/in-use",
        name: BRANCH,
        branch: BRANCH,
        then: "archive",
      }),
    ).toEqual({ ok: true, branch: "keptInUse", deleted: null });
    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(gitSetBranchArchived).not.toHaveBeenCalled();
    expectSilent();
  });

  it.each(IN_USE_ARMS)(
    "the delete dialog toasts it when %s",
    async (_arm, arrange) => {
      arrange();
      useWorktreeRemovalStore.getState().startRemoval({
        repoPath: REPO,
        path: "C:/repos/wt/dialog-in-use",
        name: BRANCH,
        branch: BRANCH,
        head: HEAD_TIP,
        archiveWhenDone: true,
        force: false,
      });
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          `Left ${BRANCH} unarchived — it's checked out again.`,
        ),
      );
      expect(toast.success).toHaveBeenCalledWith("Worktree removed");
      expect(gitSetBranchArchived).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "the branch list",
      () => {
        vi.mocked(gitBranches).mockRejectedValueOnce(new Error("no list"));
      },
    ],
    [
      "the worktree list",
      () => {
        vi.mocked(listWorktrees).mockRejectedValueOnce(new Error("no list"));
      },
    ],
  ])("archives anyway when %s can't be read", async (_read, arrange) => {
    arrange();
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path: "C:/repos/wt/in-use-unreadable",
        name: BRANCH,
        branch: BRANCH,
        then: "archive",
      }),
    ).toEqual({ ok: true, branch: "archived", deleted: null });
    expect(gitSetBranchArchived).toHaveBeenCalledWith(REPO, BRANCH, true);
  });
});

describe("removeWorktreeForCleanup's pinned delete", () => {
  const TIP = "1".repeat(40);
  const MOVED = "2".repeat(40);
  const args = (path: string) => ({
    repoPath: REPO,
    path,
    name: BRANCH,
    branch: BRANCH,
  });

  it("sends the pin only for a delete with a tip, on both attempts", async () => {
    const busy = new Error(
      "The folder is in use. Close any program using that folder and try again.",
    );
    const path = "C:/repos/wt/pinned-retry";
    vi.mocked(removeWorktree)
      .mockRejectedValueOnce(busy)
      .mockResolvedValueOnce({
        branchCleanup: "deleted",
        branchTip: TIP,
        branchKeptLocal: false,
        branchUpstream: null,
        branchSession: null,
        tipMoved: null,
      });
    expect(
      await removeWorktreeForCleanup(qc, {
        ...args(path),
        then: "delete",
        expectedTip: TIP,
      }),
    ).toEqual({
      ok: true,
      branch: "deleted",
      deleted: { tip: TIP, keptLocal: false, upstream: null, session: null },
    });
    expect(vi.mocked(removeWorktree).mock.calls).toEqual([
      sentTry(path, BRANCH, "first", { tip: TIP }),
      sentTry(path, BRANCH, "second", { tip: TIP }),
    ]);

    vi.mocked(removeWorktree).mockClear();
    const archivePath = "C:/repos/wt/pinned-archive";
    vi.mocked(removeWorktree).mockResolvedValueOnce(outcome("notRequested"));
    expect(
      await removeWorktreeForCleanup(qc, {
        ...args(archivePath),
        then: "archive",
        expectedTip: TIP,
      }),
    ).toEqual({ ok: true, branch: "archived", deleted: null });
    expect(vi.mocked(removeWorktree).mock.calls).toEqual([
      sentTry(archivePath, null),
    ]);
  });

  it("carries a deleted branch's Keep local mark, upstream and session from the removal", async () => {
    const path = "C:/repos/wt/pinned-facts";
    vi.mocked(removeWorktree).mockResolvedValueOnce({
      branchCleanup: "deleted",
      branchTip: TIP,
      branchKeptLocal: true,
      branchUpstream: "origin/x",
      branchSession: "s1",
      tipMoved: null,
    });
    expect(
      await removeWorktreeForCleanup(qc, {
        ...args(path),
        then: "delete",
        expectedTip: TIP,
      }),
    ).toEqual({
      ok: true,
      branch: "deleted",
      deleted: {
        tip: TIP,
        keptLocal: true,
        upstream: "origin/x",
        session: "s1",
      },
    });
  });

  it("a tip-moved answer removes nothing, prunes nothing and reports the measured tip", async () => {
    const path = "C:/repos/wt/pinned-moved";
    // tipMoved rides branchCleanup "sparedMoved", so it must be read first.
    vi.mocked(removeWorktree).mockResolvedValueOnce({
      branchCleanup: "sparedMoved",
      branchTip: null,
      branchKeptLocal: null,
      branchUpstream: null,
      branchSession: null,
      tipMoved: { expected: TIP, actual: MOVED },
    });
    expect(
      await removeWorktreeForCleanup(qc, {
        ...args(path),
        then: "delete",
        expectedTip: TIP,
      }),
    ).toEqual({
      ok: false,
      reason: CLEANUP_TIP_MOVED_REASON,
      movedTo: MOVED,
    });
    expect(pruneWorktrees).not.toHaveBeenCalled();
    expect(gitSetBranchArchived).not.toHaveBeenCalled();
    expect(removals()).toEqual({});
    expectSilent();
  });

  it("sparedMoved without tipMoved still removed the worktree and kept the branch", async () => {
    const path = "C:/repos/wt/pinned-spared";
    vi.mocked(removeWorktree).mockResolvedValueOnce(outcome("sparedMoved"));
    expect(
      await removeWorktreeForCleanup(qc, {
        ...args(path),
        then: "delete",
        expectedTip: TIP,
      }),
    ).toEqual({ ok: true, branch: "keptMoved", deleted: null });
    expect(pruneWorktrees).toHaveBeenCalledWith(REPO);
  });

  it("an already-gone branch (notRequested) carries no tip", async () => {
    const path = "C:/repos/wt/pinned-gone";
    vi.mocked(removeWorktree).mockResolvedValueOnce(outcome("notRequested"));
    expect(
      await removeWorktreeForCleanup(qc, {
        ...args(path),
        then: "delete",
        expectedTip: TIP,
      }),
    ).toEqual({ ok: true, branch: "deleted", deleted: null });
  });

  it("a pinned call that rejects is a plain failure", async () => {
    const path = "C:/repos/wt/pinned-rejected";
    vi.mocked(removeWorktree).mockRejectedValueOnce(
      new Error("git couldn't read the branch"),
    );
    const out = await removeWorktreeForCleanup(qc, {
      ...args(path),
      then: "delete",
      expectedTip: TIP,
    });
    expect(out.ok).toBe(false);
    expect(out).not.toHaveProperty("movedTo");
    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(pruneWorktrees).not.toHaveBeenCalled();
    expectSilent();
  });
});

describe("a promote over another worktree at the chosen path", () => {
  it("finds it in the list's own spelling and removes nothing", async () => {
    const mainPath = "C:/repos/main-for-another";
    const path = "C:\\Repos\\wt\\promoted-another";
    vi.mocked(validateRepo).mockResolvedValueOnce({
      root: mainPath,
    } as Awaited<ReturnType<typeof validateRepo>>);
    vi.mocked(beginPromoteWindow).mockResolvedValueOnce(null);
    // The user didn't choose that one, so its files aren't what is named.
    h.refusal.mockResolvedValue({ ...NO_REFUSAL, dirty: true });
    vi.mocked(listUserWorktrees).mockResolvedValue([
      worktree("C:/repos/wt/promoted-another", "other"),
    ]);
    expect(
      useWorktreeRemovalStore.getState().startPromote({
        mainPath,
        worktreePath: path,
        branch: BRANCH,
        willStash: false,
      }),
    ).toBeNull();
    await waitFor(() => expect(isWorktreePromoting(path)).toBe(false));
    expect(vi.mocked(toast.error).mock.calls.map((c) => c[0])).toEqual([
      `Nothing was removed: the worktree at ${path} is on other now, and you chose the one on ${BRANCH}.`,
    ]);
    expect(releaseFolder).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
  });

  it("isn't misled by its own worktree at a path of another case", async () => {
    h.isWindows = false;
    const mainPath = "/repos/main-for-case";
    const path = "/repos/wt";
    vi.mocked(validateRepo).mockResolvedValueOnce({
      root: mainPath,
    } as Awaited<ReturnType<typeof validateRepo>>);
    vi.mocked(beginPromoteWindow).mockResolvedValueOnce(null);
    vi.mocked(listUserWorktrees).mockResolvedValue([
      worktree("/repos/WT", BRANCH),
      worktree(path, "other"),
    ]);
    expect(
      useWorktreeRemovalStore.getState().startPromote({
        mainPath,
        worktreePath: path,
        branch: BRANCH,
        willStash: false,
      }),
    ).toBeNull();
    await waitFor(() => expect(isWorktreePromoting(path)).toBe(false));
    expect(vi.mocked(toast.error).mock.calls.map((c) => c[0])).toEqual([
      `Nothing was removed: the worktree at ${path} is on other now, and you chose the one on ${BRANCH}.`,
    ]);
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
  });
});

describe("a removal releases its folder first and forgets it only once deleted", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const listen = (path: string) => {
    const handlers = { onSuccess: vi.fn(), onError: vi.fn() };
    const unregister = registerRemovalListener(REPO, path, handlers);
    return { ...handlers, unregister };
  };
  const startRemoval = (path: string) =>
    useWorktreeRemovalStore.getState().startRemoval({
      repoPath: REPO,
      path,
      name: BRANCH,
      branch: BRANCH,
      head: HEAD_TIP,
      archiveWhenDone: false,
      force: false,
    });
  /** Records the order of release, delete and forget calls. */
  function logCalls() {
    const log: string[] = [];
    vi.mocked(releaseFolder).mockImplementation(async (folder) => {
      log.push(`release:${folder}`);
      return releaseHandle(folder);
    });
    forgetSpy.mockImplementation(async (folder) => {
      log.push(`forget:${folder}`);
    });
    return log;
  }
  afterEach(() => {
    vi.mocked(releaseFolder).mockImplementation(async (f) => releaseHandle(f));
    forgetSpy.mockImplementation(async () => undefined);
  });

  it("holds the delete until the release resolved, and the forget until the delete did", async () => {
    const path = "C:/repos/wt/release-order";
    const release = deferred<FolderRelease>();
    const removal = deferred<WorktreeRemoveOutcome>();
    vi.mocked(releaseFolder).mockReturnValueOnce(release.promise);
    vi.mocked(removeWorktree).mockReturnValueOnce(removal.promise);
    const listener = listen(path);
    expect(startRemoval(path)).toBeNull();
    await waitFor(() => expect(releaseFolder).toHaveBeenCalledWith(path));
    await settle();
    // (i) the release is pending: nothing is deleted yet.
    expect(removeWorktree).not.toHaveBeenCalled();
    release.resolve(releaseHandle(path));
    await waitFor(() =>
      expect(removeWorktree).toHaveBeenCalledWith(
        REPO,
        path,
        null,
        false,
        undefined,
        undefined,
        { branch: BRANCH, head: HEAD_TIP },
      ),
    );
    await settle();
    // (ii) the delete is pending: nothing is forgotten yet.
    expect(forgetSpy).not.toHaveBeenCalled();
    removal.resolve(outcome("deleted"));
    await waitFor(() => expect(listener.onSuccess).toHaveBeenCalledTimes(1));
    // (iii) the removal's own path, once.
    expect(forgetSpy).toHaveBeenCalledTimes(1);
    expect(forgetSpy).toHaveBeenCalledWith(path);
    listener.unregister();
  });

  it("forgets nothing when git refuses the delete", async () => {
    const path = "C:/repos/wt/release-refused";
    const refusal = new Error("contains modified or untracked files");
    vi.mocked(removeWorktree).mockRejectedValueOnce(refusal);
    const listener = listen(path);
    expect(startRemoval(path)).toBeNull();
    await waitFor(() =>
      expect(listener.onError).toHaveBeenCalledWith(refusal, false),
    );
    expect(releaseFolder).toHaveBeenCalledWith(path);
    expect(forgetSpy).not.toHaveBeenCalled();
    listener.unregister();
  });

  it("deletes nothing when the release rejects, settles the mark and toasts past the listener", async () => {
    const path = "C:/repos/wt/release-rejected";
    vi.mocked(releaseFolder).mockRejectedValueOnce(
      new Error("Couldn't stop the task"),
    );
    const listener = listen(path);
    expect(startRemoval(path)).toBeNull();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(forgetSpy).not.toHaveBeenCalled();
    expect(removals()).toEqual({});
    expect(listener.onError).not.toHaveBeenCalled();
    expect(listener.onSuccess).not.toHaveBeenCalled();
    listener.unregister();
  });

  it("a cleanup releases once before the first attempt and forgets once after the retry", async () => {
    const path = "C:/repos/wt/release-retry";
    const log = logCalls();
    const busy = new Error(
      "The folder is in use. Close any program using that folder and try again.",
    );
    vi.mocked(removeWorktree)
      .mockImplementationOnce(async () => {
        log.push("remove");
        throw busy;
      })
      .mockImplementationOnce(async () => {
        log.push("remove");
        return outcome("deleted");
      });
    expect(
      await removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
      }),
    ).toEqual({ ok: true, branch: "deleted", deleted: null });
    expect(log).toEqual([
      `release:${path}`,
      "remove",
      "remove",
      `forget:${path}`,
    ]);
    // Only the retry finishes what the first try left, unasked.
    expect(vi.mocked(removeWorktree).mock.calls).toEqual([
      sentTry(path, BRANCH),
      sentTry(path, BRANCH, "second"),
    ]);
    // One refusal read for the row, not one per attempt.
    expect(h.refusal).toHaveBeenCalledExactlyOnceWith({
      repoPath: REPO,
      path,
    });
  });

  it("a cleanup whose tip moved forgets nothing", async () => {
    const path = "C:/repos/wt/release-tip-moved";
    const log = logCalls();
    vi.mocked(removeWorktree).mockResolvedValueOnce({
      branchCleanup: "sparedMoved",
      branchTip: null,
      branchKeptLocal: null,
      branchUpstream: null,
      branchSession: null,
      tipMoved: { expected: "1".repeat(40), actual: "2".repeat(40) },
    });
    const out = await removeWorktreeForCleanup(qc, {
      repoPath: REPO,
      path,
      name: BRANCH,
      branch: BRANCH,
      then: "delete",
      expectedTip: "1".repeat(40),
    });
    expect(out).toMatchObject({ ok: false, reason: CLEANUP_TIP_MOVED_REASON });
    expect(log).toEqual([`release:${path}`]);
  });

  it("a cleanup whose release rejects removes nothing and reports the row failed", async () => {
    const path = "C:/repos/wt/release-cleanup-rejected";
    vi.mocked(releaseFolder).mockRejectedValueOnce(
      new Error("Couldn't stop the task"),
    );
    const out = await removeWorktreeForCleanup(qc, {
      repoPath: REPO,
      path,
      name: BRANCH,
      branch: BRANCH,
      then: "delete",
    });
    expect(out).toEqual({ ok: false, reason: "Couldn't stop the task" });
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(forgetSpy).not.toHaveBeenCalled();
    expectSilent();
  });

  it("a promote releases after its main-workspace switch and forgets after the removal", async () => {
    const mainPath = "C:/repos/main-for-release";
    const path = "C:/repos/wt/promoted-release";
    const log = logCalls();
    vi.mocked(validateRepo).mockImplementationOnce(async () => {
      log.push("validate");
      return { root: mainPath } as Awaited<ReturnType<typeof validateRepo>>;
    });
    vi.mocked(beginPromoteWindow).mockResolvedValueOnce(null);
    vi.mocked(gitCheckoutBranch).mockResolvedValueOnce(undefined);
    vi.mocked(removeWorktree).mockImplementationOnce(async () => {
      log.push("remove");
      return outcome("notRequested");
    });
    expect(
      useWorktreeRemovalStore.getState().startPromote({
        mainPath,
        worktreePath: path,
        branch: BRANCH,
        willStash: false,
      }),
    ).toBeNull();
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        `Promoted ${BRANCH} to your main workspace`,
      ),
    );
    expect(log).toEqual([
      "validate",
      `release:${path}`,
      "remove",
      `forget:${path}`,
    ]);
    // Read at fire time, once the removal step is reached.
    expect(h.refusal).toHaveBeenCalledExactlyOnceWith({
      repoPath: mainPath,
      path,
    });
    await waitFor(() => expect(isWorktreePromoting(path)).toBe(false));
  });

  it("a promote whose release rejects removes nothing and toasts", async () => {
    const mainPath = "C:/repos/main-for-release-rejected";
    const path = "C:/repos/wt/promoted-release-rejected";
    vi.mocked(validateRepo).mockResolvedValueOnce({
      root: mainPath,
    } as Awaited<ReturnType<typeof validateRepo>>);
    vi.mocked(beginPromoteWindow).mockResolvedValueOnce(null);
    vi.mocked(releaseFolder).mockRejectedValueOnce(
      new Error("Couldn't stop the task"),
    );
    expect(
      useWorktreeRemovalStore.getState().startPromote({
        mainPath,
        worktreePath: path,
        branch: BRANCH,
        willStash: false,
      }),
    ).toBeNull();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
    expect(forgetSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(isWorktreePromoting(path)).toBe(false));
  });
});

describe("an unforced removal git is certain to refuse never runs git and stops nothing", () => {
  // git 2.51.1's own refusals (measured in throwaway repos), as the backend
  // serializes `AppError::Git` for them: the runner's stderr, without git's
  // final newline (worktree.rs `assert_lock_refusal_text`), and `git_message`'s
  // trim of it as the message.
  const gitRefusal = (stderr: string) => ({
    kind: "git",
    message: stderr.trim(),
    code: 128,
    stderr,
  });
  const DIRTY_TEXT = (path: string) =>
    `fatal: '${path}' contains modified or untracked files, use --force to delete it`;
  const LOCKED_TEXT =
    "fatal: cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first";
  const LOCKED_REASON_TEXT =
    "fatal: cannot remove a locked working tree, lock reason: on a usb drive\nsecond line\nuse 'remove -f -f' to override or unlock first";
  const SUBMODULES_TEXT =
    "fatal: working trees containing submodules cannot be moved or removed";
  const DIRTY: WorktreeRemoveRefusal = { ...NO_REFUSAL, dirty: true };
  const LOCKED: WorktreeRemoveRefusal = {
    ...NO_REFUSAL,
    locked: true,
    lockReason: "",
  };
  const UNLISTED: WorktreeRemoveRefusal = {
    locked: null,
    lockReason: null,
    dirty: null,
    submodules: null,
    leftover: "files",
  };
  /** Each certain read, in git's check order (locked, submodules, dirty), with
   *  the refusal git answers it with. */
  const CERTAIN: [string, WorktreeRemoveRefusal, (path: string) => string][] = [
    ["a dirty tree", DIRTY, DIRTY_TEXT],
    ["a lock without a reason", LOCKED, () => LOCKED_TEXT],
    [
      "a lock with a two-line reason",
      { ...LOCKED, lockReason: "on a usb drive\nsecond line" },
      () => LOCKED_REASON_TEXT,
    ],
    // The runner drops every line naming a line-ending conversion
    // (`strip_eol_warnings`), git's refusal line included.
    [
      "a lock whose reason names a line-ending conversion",
      { ...LOCKED, lockReason: "LF will be replaced by CRLF" },
      () => "use 'remove -f -f' to override or unlock first",
    ],
    [
      "a submodule inside",
      { ...NO_REFUSAL, submodules: true },
      () => SUBMODULES_TEXT,
    ],
    [
      "a lock before unread axes",
      { locked: true, lockReason: "", dirty: null, submodules: null },
      () => LOCKED_TEXT,
    ],
    [
      "a submodule before a dirty tree",
      { locked: false, lockReason: null, dirty: true, submodules: true },
      () => SUBMODULES_TEXT,
    ],
    ["a folder with files that git doesn't list", UNLISTED, DIRTY_TEXT],
  ];

  // The app's own refusal, so the backend's line-ending filter never drops it.
  it("asks over a folder with files that git doesn't list, whatever its name", () => {
    const path = "C:/wt/LF will be replaced by LF";
    const refusal = worktreeRemoveRefusalError(path, UNLISTED);
    expect(refusal).toEqual(gitRefusal(DIRTY_TEXT(path)));
    expect(refusal && isUncommittedRefusal(refusal)).toBe(true);
  });

  const listen = (path: string) => {
    const handlers = { onSuccess: vi.fn(), onError: vi.fn() };
    const unregister = registerRemovalListener(REPO, path, handlers);
    return { ...handlers, unregister };
  };
  const startRemoval = (path: string, force: boolean) =>
    useWorktreeRemovalStore.getState().startRemoval({
      repoPath: REPO,
      path,
      name: BRANCH,
      branch: BRANCH,
      head: HEAD_TIP,
      archiveWhenDone: false,
      force,
    });
  const cleanup = (path: string) =>
    removeWorktreeForCleanup(qc, {
      repoPath: REPO,
      path,
      name: BRANCH,
      branch: BRANCH,
      then: "delete",
    });
  /** Records release, remove (with its force flag) and forget, in order. */
  function logCalls() {
    const log: string[] = [];
    vi.mocked(releaseFolder).mockImplementation(async (folder) => {
      log.push(`release:${folder}`);
      return releaseHandle(folder);
    });
    forgetSpy.mockImplementation(async (folder) => {
      log.push(`forget:${folder}`);
    });
    return log;
  }
  afterEach(() => {
    vi.mocked(releaseFolder).mockImplementation(async (f) => releaseHandle(f));
    forgetSpy.mockImplementation(async () => undefined);
  });

  it.each(CERTAIN)(
    "the delete dialog's route with %s: git's own refusal reaches the listener, as a real refusal does, with nothing stopped and git never run",
    async (_name, refusal, text) => {
      const path = "C:/repos/wt/dirty-run";
      h.refusal.mockResolvedValueOnce(refusal);
      let settledFirst = false;
      const listener = listen(path);
      listener.onError.mockImplementation(() => {
        settledFirst = Object.keys(removals()).length === 0;
      });
      expect(startRemoval(path, false)).toBeNull();
      await waitFor(() => expect(listener.onError).toHaveBeenCalledOnce());
      expect(listener.onError).toHaveBeenCalledWith(
        gitRefusal(text(path)),
        false,
      );
      expect(releaseFolder).not.toHaveBeenCalled();
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(forgetSpy).not.toHaveBeenCalled();
      expect(settledFirst).toBe(true);
      // git's real refusal of the same worktree hands the listener the same.
      h.refusal.mockResolvedValueOnce(NO_REFUSAL);
      vi.mocked(removeWorktree).mockRejectedValueOnce(gitRefusal(text(path)));
      expect(startRemoval(path, false)).toBeNull();
      await waitFor(() => expect(listener.onError).toHaveBeenCalledTimes(2));
      expect(listener.onError.mock.calls[1]).toEqual(
        listener.onError.mock.calls[0],
      );
      listener.unregister();
    },
  );

  it("a promote: git's own refusal toasts as a real refusal does, with nothing stopped and git never run", async () => {
    const mainPath = "C:/repos/main-for-refusal";
    const path = "C:/repos/wt/promoted-refused";
    const promote = () => {
      vi.mocked(validateRepo).mockResolvedValueOnce({
        root: mainPath,
      } as Awaited<ReturnType<typeof validateRepo>>);
      vi.mocked(beginPromoteWindow).mockResolvedValueOnce(null);
      expect(
        useWorktreeRemovalStore.getState().startPromote({
          mainPath,
          worktreePath: path,
          branch: BRANCH,
          willStash: false,
        }),
      ).toBeNull();
    };
    h.refusal.mockResolvedValueOnce(DIRTY);
    promote();
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    await waitFor(() => expect(isWorktreePromoting(path)).toBe(false));
    expect(JSON.stringify(vi.mocked(toast.error).mock.calls[0])).toContain(
      "contains modified or untracked files",
    );
    expect(releaseFolder).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
    expect(forgetSpy).not.toHaveBeenCalled();
    // git's real refusal of the same worktree toasts the same.
    h.refusal.mockResolvedValueOnce(NO_REFUSAL);
    vi.mocked(removeWorktree).mockRejectedValueOnce(
      gitRefusal(DIRTY_TEXT(path)),
    );
    promote();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(isWorktreePromoting(path)).toBe(false));
    expect(removeWorktree).toHaveBeenCalledOnce();
    // Its action handlers are fresh closures per toast; what it shows matches.
    const shown = (i: number) =>
      JSON.stringify(vi.mocked(toast.error).mock.calls[i]);
    expect(shown(1)).toBe(shown(0));
  });

  it.each<[string, () => void]>([
    [
      "a refusal read that fails",
      () => h.refusal.mockRejectedValueOnce(new Error("refusal read failed")),
    ],
    [
      "a read with no axis true",
      () =>
        h.refusal.mockResolvedValueOnce({
          locked: false,
          lockReason: null,
          dirty: null,
          submodules: false,
        }),
    ],
    [
      "a dirty tree behind an unread lock",
      () =>
        h.refusal.mockResolvedValueOnce({
          locked: null,
          lockReason: null,
          dirty: true,
          submodules: false,
        }),
    ],
    [
      "a lock whose reason couldn't be named",
      () => h.refusal.mockResolvedValueOnce({ ...LOCKED, lockReason: null }),
    ],
  ])(
    "%s predicts nothing: the release still precedes the delete, and nothing reports the read",
    async (_name, arrange) => {
      const path = "C:/repos/wt/status-unreadable";
      const log = logCalls();
      arrange();
      vi.mocked(removeWorktree).mockImplementationOnce(async () => {
        log.push("remove");
        return outcome("deleted");
      });
      const listener = listen(path);
      expect(startRemoval(path, false)).toBeNull();
      await waitFor(() => expect(listener.onSuccess).toHaveBeenCalledTimes(1));
      expect(log).toEqual([`release:${path}`, "remove", `forget:${path}`]);
      expect(listener.onError).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      listener.unregister();
    },
  );

  it("sends the worktree the user chose, forced or not", async () => {
    const path = "C:/repos/wt/chosen";
    const listener = listen(path);
    const listOn = (branch: string) =>
      vi
        .mocked(listUserWorktrees)
        .mockResolvedValue([{ ...worktree(path, branch), head: HEAD_TIP }]);
    listOn(BRANCH);
    expect(startRemoval(path, false)).toBeNull();
    await waitFor(() => expect(listener.onSuccess).toHaveBeenCalledTimes(1));
    expect(startRemoval(path, true)).toBeNull();
    await waitFor(() => expect(listener.onSuccess).toHaveBeenCalledTimes(2));
    listOn("");
    expect(
      useWorktreeRemovalStore.getState().startRemoval({
        repoPath: REPO,
        path,
        name: "chosen",
        branch: null,
        head: HEAD_TIP,
        archiveWhenDone: false,
        force: true,
      }),
    ).toBeNull();
    await waitFor(() => expect(listener.onSuccess).toHaveBeenCalledTimes(3));
    const sent = (force: boolean, branch: string) => {
      const shown = { branch, head: HEAD_TIP };
      return [REPO, path, null, force, undefined, undefined, shown];
    };
    expect(vi.mocked(removeWorktree).mock.calls).toStrictEqual([
      sent(false, BRANCH),
      sent(true, BRANCH),
      sent(true, ""),
    ]);
    expect(releaseFolder).toHaveBeenCalledTimes(3);
    listener.unregister();
  });

  it.each([false, true])(
    "removes and stops nothing while the list can't be read (forced: %s)",
    async (force) => {
      const path = "C:/repos/wt/no-list";
      const failed = new Error("git worktree list failed");
      vi.mocked(listUserWorktrees).mockRejectedValue(failed);
      const listener = listen(path);
      expect(startRemoval(path, force)).toBeNull();
      await waitFor(() => expect(Object.keys(removals())).toEqual([]));
      expect(listener.onError).not.toHaveBeenCalled();
      expect(listener.onSuccess).not.toHaveBeenCalled();
      expect(vi.mocked(toast.error).mock.calls.map((c) => c[0])).toEqual([
        failed.message,
      ]);
      expect(releaseFolder).not.toHaveBeenCalled();
      expect(removeWorktree).not.toHaveBeenCalled();
      listener.unregister();
    },
  );

  const IN_USE = (path: string) =>
    `Couldn't remove the worktree at ${path}: The process cannot access the file. (os error 32). Close any program using that folder (editor, terminal, file watcher) and try again`;

  /** A file in use stopped the first try, and the folder holds something new since. */
  const refuseSecondTry = (path: string) =>
    vi
      .mocked(removeWorktree)
      .mockRejectedValueOnce(new Error(`${IN_USE(path)}.`))
      .mockRejectedValueOnce(gitRefusal(DIRTY_TEXT(path)));

  it("a cleanup names what stopped its first try when the second one asks", async () => {
    const path = "C:/repos/wt/second-asks";
    refuseSecondTry(path);
    expect(await cleanup(path)).toEqual({ ok: false, reason: IN_USE(path) });
    expect(removeWorktree).toHaveBeenCalledTimes(2);
    expect(vi.mocked(removeWorktree).mock.calls[1][5]).toBe("second");
  });

  it("a cleanup names any other failure of its second try", async () => {
    const path = "C:/repos/wt/second-fails";
    vi.mocked(removeWorktree)
      .mockRejectedValueOnce(new Error(`${IN_USE(path)}.`))
      .mockRejectedValueOnce(new Error("Another one."));
    expect(await cleanup(path)).toEqual({ ok: false, reason: "Another one" });
    expect(removeWorktree).toHaveBeenCalledTimes(2);
  });

  // Another Git client can swap the worktree after the page's own look.
  it.each(
    (["a cleanup", "a promote"] as const).flatMap((route) => [
      [route, "a failed delete", "second"] as const,
      [route, "git's own failure", "last"] as const,
    ]),
  )(
    "%s whose second try, after %s, meets another worktree says so",
    async (route, stop, turn) => {
      const path = "C:/repos/wt/swapped";
      const isPromote = route === "a promote";
      const repo = isPromote ? "C:/repos/main-for-swapped" : REPO;
      const words = `Nothing was removed: the worktree at ${path} is on other now, and you chose the one on ${BRANCH}`;
      vi.mocked(removeWorktree)
        .mockRejectedValueOnce(
          stop === "a failed delete"
            ? new Error(`${IN_USE(path)}.`)
            : gitRefusal(`error: failed to delete '${path}': Invalid argument`),
        )
        .mockRejectedValueOnce({
          kind: "invalidArgument",
          message: `invalid argument: ${words}.`,
        });
      if (isPromote) {
        vi.mocked(validateRepo).mockResolvedValueOnce({
          root: repo,
        } as Awaited<ReturnType<typeof validateRepo>>);
        vi.mocked(beginPromoteWindow).mockResolvedValueOnce(null);
        useWorktreeRemovalStore.getState().startPromote({
          mainPath: repo,
          worktreePath: path,
          branch: BRANCH,
          willStash: false,
        });
        await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
        await waitFor(() => expect(isWorktreePromoting(path)).toBe(false));
        const toasted = JSON.stringify(vi.mocked(toast.error).mock.calls[0]);
        expect(toasted).toContain(words);
        expect(toasted).not.toContain("Close any program");
        expect(gitCheckoutBranch).not.toHaveBeenCalled();
      } else {
        expect(await cleanup(path)).toEqual({ ok: false, reason: words });
      }
      const branch = isPromote ? null : BRANCH;
      const sent = { repo, ...(isPromote ? { head: "" } : {}) };
      expect(vi.mocked(removeWorktree).mock.calls).toEqual([
        sentTry(path, branch, "first", sent),
        sentTry(path, branch, turn, sent),
      ]);
    },
  );

  it("a promote toasts what stopped its first try when the second one asks, and checks nothing out", async () => {
    const mainPath = "C:/repos/main-for-second";
    const path = "C:/repos/wt/promoted-second-asks";
    vi.mocked(validateRepo).mockResolvedValueOnce({
      root: mainPath,
    } as Awaited<ReturnType<typeof validateRepo>>);
    vi.mocked(beginPromoteWindow).mockResolvedValueOnce(null);
    refuseSecondTry(path);
    expect(
      useWorktreeRemovalStore.getState().startPromote({
        mainPath,
        worktreePath: path,
        branch: BRANCH,
        willStash: false,
      }),
    ).toBeNull();
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    await waitFor(() => expect(isWorktreePromoting(path)).toBe(false));
    const toasted = JSON.stringify(vi.mocked(toast.error).mock.calls[0]);
    expect(toasted).toContain(IN_USE(path));
    expect(toasted).not.toContain("modified or untracked files");
    expect(removeWorktree).toHaveBeenCalledTimes(2);
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
  });

  it("a forced removal reads no refusal and releases before the delete", async () => {
    const path = "C:/repos/wt/forced";
    const log = logCalls();
    vi.mocked(removeWorktree).mockImplementationOnce(async (_r, _p, _b, f) => {
      log.push(`remove:${f}`);
      return outcome("deleted");
    });
    const listener = listen(path);
    expect(startRemoval(path, true)).toBeNull();
    await waitFor(() => expect(listener.onSuccess).toHaveBeenCalledTimes(1));
    expect(h.refusal).not.toHaveBeenCalled();
    expect(log).toEqual([`release:${path}`, "remove:true", `forget:${path}`]);
    listener.unregister();
  });

  it("the dialog's Force remove after a predicted refusal releases first, and is git's only run", async () => {
    const path = "C:/repos/wt/refused-then-forced";
    const log = logCalls();
    h.refusal.mockResolvedValueOnce(DIRTY);
    vi.mocked(removeWorktree).mockImplementationOnce(async (_r, _p, _b, f) => {
      log.push(`remove:${f}`);
      return outcome("deleted");
    });
    const listener = listen(path);
    expect(startRemoval(path, false)).toBeNull();
    await waitFor(() =>
      expect(listener.onError).toHaveBeenCalledWith(
        gitRefusal(DIRTY_TEXT(path)),
        false,
      ),
    );
    // The entry settled before the listener ran, so the retry starts at once.
    expect(startRemoval(path, true)).toBeNull();
    await waitFor(() => expect(listener.onSuccess).toHaveBeenCalledTimes(1));
    expect(log).toEqual([`release:${path}`, "remove:true", `forget:${path}`]);
    expect(h.refusal).toHaveBeenCalledOnce();
    listener.unregister();
  });

  it.each<[string, (path: string) => void, (path: string) => void]>([
    [
      "a lock the read shows",
      () => h.refusal.mockResolvedValueOnce({ ...LOCKED, lockReason: "usb" }),
      () => {
        h.refusal.mockResolvedValueOnce(NO_REFUSAL);
        vi.mocked(removeWorktree).mockRejectedValueOnce(
          gitRefusal(LOCKED_TEXT.replace(";", `, lock reason: usb`)),
        );
      },
    ],
    [
      "a dirty read",
      () => h.refusal.mockResolvedValueOnce(DIRTY),
      (p) => {
        h.refusal.mockResolvedValueOnce(NO_REFUSAL);
        vi.mocked(removeWorktree).mockRejectedValueOnce(
          gitRefusal(DIRTY_TEXT(p)),
        );
      },
    ],
    [
      "a folder with files that git doesn't list",
      () => h.refusal.mockResolvedValueOnce(UNLISTED),
      (p) => {
        h.refusal.mockResolvedValueOnce(NO_REFUSAL);
        vi.mocked(removeWorktree).mockRejectedValueOnce(
          gitRefusal(DIRTY_TEXT(p)),
        );
      },
    ],
    [
      "a submodule inside",
      () =>
        h.refusal.mockResolvedValueOnce({ ...NO_REFUSAL, submodules: true }),
      () => {
        h.refusal.mockResolvedValueOnce(NO_REFUSAL);
        vi.mocked(removeWorktree).mockRejectedValueOnce(
          gitRefusal(SUBMODULES_TEXT),
        );
      },
    ],
  ])(
    "Clean up with %s: the row reads as git's real refusal would, with nothing stopped and git never run",
    async (_name, predict, refuse) => {
      const path = "C:/repos/wt/cleanup-certain";
      predict(path);
      const predicted = await cleanup(path);
      expect(predicted.ok).toBe(false);
      expect(releaseFolder).not.toHaveBeenCalled();
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(forgetSpy).not.toHaveBeenCalled();
      refuse(path);
      expect(await cleanup(path)).toEqual(predicted);
      expect(removeWorktree).toHaveBeenCalledOnce();
      expectSilent();
    },
  );

  it("Clean up: an unlocked row whose read is doubt is released first", async () => {
    const path = "C:/repos/wt/cleanup-doubt";
    const log = logCalls();
    h.refusal.mockResolvedValueOnce({
      locked: null,
      lockReason: null,
      dirty: null,
      submodules: null,
    });
    expect(await cleanup(path)).toEqual({
      ok: true,
      branch: "deleted",
      deleted: null,
    });
    expect(log).toEqual([`release:${path}`, `forget:${path}`]);
  });

  it("Clean up: a lock the fresh list shows is doubt when the read can't name it, and released first", async () => {
    const path = "C:/repos/wt/cleanup-list-locked";
    const log = logCalls();
    vi.mocked(listUserWorktrees).mockResolvedValueOnce([
      { ...worktree(path, BRANCH), isLocked: true, lockReason: "usb" },
    ]);
    h.refusal.mockResolvedValueOnce({ ...LOCKED, lockReason: null });
    expect(await cleanup(path)).toEqual({
      ok: true,
      branch: "deleted",
      deleted: null,
    });
    expect(log).toEqual([`release:${path}`, `forget:${path}`]);
    expect(removeWorktree).toHaveBeenCalledOnce();
  });

  describe("a pinned delete's predicted refusal answers as the backend's pin check first", () => {
    const TIP = "1".repeat(40);
    const MOVED = "2".repeat(40);
    const pinned = (path: string) =>
      removeWorktreeForCleanup(qc, {
        repoPath: REPO,
        path,
        name: BRANCH,
        branch: BRANCH,
        then: "delete",
        expectedTip: TIP,
      });
    const listHead = (path: string, head: string) =>
      vi
        .mocked(listUserWorktrees)
        .mockResolvedValueOnce([{ ...worktree(path, BRANCH), head }]);

    it.each([
      ["a dirty", DIRTY],
      ["a locked", { ...LOCKED, lockReason: "usb" }],
    ])(
      "%s row whose tip moved reads as the backend's moved answer, with nothing stopped and git never run",
      async (_name, read) => {
        const path = "C:/repos/wt/pinned-moved-refused";
        listHead(path, MOVED);
        h.refusal.mockResolvedValueOnce(read);
        const predicted = await pinned(path);
        expect(predicted).toEqual({
          ok: false,
          reason: CLEANUP_TIP_MOVED_REASON,
          movedTo: MOVED,
        });
        expect(releaseFolder).not.toHaveBeenCalled();
        expect(removeWorktree).not.toHaveBeenCalled();
        expect(pruneWorktrees).not.toHaveBeenCalled();
        // The backend's pin check, run before git's refusal, answers the same.
        h.refusal.mockResolvedValueOnce(NO_REFUSAL);
        vi.mocked(removeWorktree).mockResolvedValueOnce({
          ...outcome("sparedMoved"),
          tipMoved: { expected: TIP, actual: MOVED },
        });
        expect(await pinned(path)).toEqual(predicted);
        expectSilent();
      },
    );

    it("a row whose branch is gone (git lists its HEAD as the null id) reads as the backend's answer", async () => {
      const path = "C:/repos/wt/pinned-gone-refused";
      listHead(path, "0".repeat(64));
      h.refusal.mockResolvedValueOnce(DIRTY);
      const predicted = await pinned(path);
      expect(predicted).toEqual({
        ok: false,
        reason: `${BRANCH} no longer exists, so nothing was removed`,
      });
      expect(releaseFolder).not.toHaveBeenCalled();
      expect(removeWorktree).not.toHaveBeenCalled();
      h.refusal.mockResolvedValueOnce(NO_REFUSAL);
      vi.mocked(removeWorktree).mockRejectedValueOnce({
        kind: "command",
        message: `${BRANCH} no longer exists, so nothing was removed.`,
      });
      expect(await pinned(path)).toEqual(predicted);
    });

    it("a row still at its pin keeps git's refusal, in any letter case", async () => {
      const path = "C:/repos/wt/pinned-unmoved-refused";
      listHead(path, TIP);
      h.refusal.mockResolvedValueOnce({ ...LOCKED, lockReason: "usb" });
      expect(await pinned(path)).toEqual({
        ok: false,
        reason: "the worktree is locked",
      });
      const hex = "abcdef0123".repeat(4);
      listHead(path, hex);
      h.refusal.mockResolvedValueOnce(DIRTY);
      expect(
        await removeWorktreeForCleanup(qc, {
          repoPath: REPO,
          path,
          name: BRANCH,
          branch: BRANCH,
          then: "delete",
          expectedTip: hex.toUpperCase(),
        }),
      ).toEqual({ ok: false, reason: "the worktree has uncommitted changes" });
      expect(releaseFolder).not.toHaveBeenCalled();
      expect(removeWorktree).not.toHaveBeenCalled();
    });

    it("an archive carries no pin: a moved head keeps git's refusal", async () => {
      const path = "C:/repos/wt/archive-moved-refused";
      listHead(path, MOVED);
      h.refusal.mockResolvedValueOnce(DIRTY);
      expect(
        await removeWorktreeForCleanup(qc, {
          repoPath: REPO,
          path,
          name: BRANCH,
          branch: BRANCH,
          then: "archive",
          expectedTip: TIP,
        }),
      ).toEqual({ ok: false, reason: "the worktree has uncommitted changes" });
      expect(removeWorktree).not.toHaveBeenCalled();
    });

    it("a head that names no commit is doubt: released first, and the backend decides", async () => {
      const path = "C:/repos/wt/pinned-head-unnamed";
      const log = logCalls();
      listHead(path, "");
      h.refusal.mockResolvedValueOnce(DIRTY);
      vi.mocked(removeWorktree).mockImplementationOnce(async () => {
        log.push("remove");
        return {
          ...outcome("deleted"),
          branchTip: TIP,
          branchKeptLocal: false,
        };
      });
      expect(await pinned(path)).toEqual({
        ok: true,
        branch: "deleted",
        deleted: { tip: TIP, keptLocal: false, upstream: null, session: null },
      });
      expect(log).toEqual([`release:${path}`, "remove", `forget:${path}`]);
    });
  });

  describe("Clean up over another worktree inside the folder", () => {
    const path = "C:/repos/wt/cleanup-nested";
    // Its name is the word a dirty tree's refusal is read by.
    const reason =
      "Can't remove the worktree while another one is inside its folder — remove or move the one at C:/repos/wt/cleanup-nested/untracked-x first";
    const NESTED: AppError = {
      kind: "invalidArgument",
      message: `invalid argument: ${reason}.`,
    };

    it("gives the backend's sentence as the reason, with nothing stopped and git never asked", async () => {
      h.nested.mockResolvedValueOnce(NESTED);
      expect(await cleanup(path)).toEqual({ ok: false, reason });
      expect(h.nested).toHaveBeenCalledExactlyOnceWith({
        repoPath: REPO,
        path,
      });
      expect(h.refusal).not.toHaveBeenCalled();
      expect(releaseFolder).not.toHaveBeenCalled();
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(pruneWorktrees).not.toHaveBeenCalled();
      expectSilent();
    });

    it("gives the same reason when the backend's removal refuses, without a retry", async () => {
      vi.mocked(removeWorktree).mockRejectedValueOnce(NESTED);
      expect(await cleanup(path)).toEqual({ ok: false, reason });
      expect(removeWorktree).toHaveBeenCalledOnce();
    });

    it.each([
      ["a moved tip", "2".repeat(40)],
      ["a head that names no commit", ""],
    ])("answers before the pin check over %s", async (_name, head) => {
      vi.mocked(listUserWorktrees).mockResolvedValueOnce([
        { ...worktree(path, BRANCH), head },
      ]);
      h.nested.mockResolvedValueOnce(NESTED);
      expect(
        await removeWorktreeForCleanup(qc, {
          repoPath: REPO,
          path,
          name: BRANCH,
          branch: BRANCH,
          then: "delete",
          expectedTip: "1".repeat(40),
        }),
      ).toEqual({ ok: false, reason });
      expect(releaseFolder).not.toHaveBeenCalled();
      expect(removeWorktree).not.toHaveBeenCalled();
    });

    it("that couldn't be looked for goes on to git's refusal, then releases and removes", async () => {
      const log = logCalls();
      h.nested.mockImplementationOnce(async () => {
        log.push("nested");
        throw new Error("worktree list failed");
      });
      h.refusal.mockImplementationOnce(async () => {
        log.push("refusal");
        return NO_REFUSAL;
      });
      expect((await cleanup(path)).ok).toBe(true);
      expect(log).toEqual([
        "nested",
        "refusal",
        `release:${path}`,
        `forget:${path}`,
      ]);
    });
  });

  it.each([
    [
      "the branch changed",
      () =>
        vi
          .mocked(listUserWorktrees)
          .mockResolvedValueOnce([worktree("C:/repos/wt/fire-time", "other")]),
      "the worktree no longer has this branch checked out",
    ],
    [
      "the list is unreadable",
      () =>
        vi
          .mocked(listUserWorktrees)
          .mockRejectedValueOnce(new Error("git worktree list failed")),
      "the worktree list was unreadable",
    ],
    [
      "an op is in progress",
      () =>
        vi
          .mocked(gitOpState)
          .mockResolvedValueOnce({ ...QUIET_OP_STATE, merging: true }),
      "the worktree is in the middle of a merge",
    ],
  ])(
    "Clean up: a fire-time refusal (%s) reads no refusal",
    async (_name, arrange, reason) => {
      arrange();
      expect(await cleanup("C:/repos/wt/fire-time")).toEqual({
        ok: false,
        reason,
      });
      expect(h.refusal).not.toHaveBeenCalled();
      expect(releaseFolder).not.toHaveBeenCalled();
      expect(removeWorktree).not.toHaveBeenCalled();
    },
  );
});
