import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  render,
  screen,
  cleanup as unmountRendered,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeleteWorktreeDialog } from "@/features/repository/DeleteWorktreeDialog";
import {
  refuseHeldStart,
  startTerminalSession,
  terminalSessionsUnder,
} from "@/features/terminal/sessions";
import { gitCheckoutBranch, gitStashAll, validateRepo } from "@/lib/git/api";
import {
  listUserWorktrees,
  pruneWorktrees,
  removeWorktree,
  type UserWorktree,
  type WorktreeRemoveOutcome,
  type WorktreeRemoveRefusal,
} from "@/lib/git/worktree";
import { taskPtyId } from "@/lib/stores/taskRun";
import {
  isWorktreePromoting,
  removeWorktreeForCleanup,
  useWorktreeRemovalStore,
} from "@/lib/stores/worktree-removal";
import type { AppError } from "@/lib/tauri/invoke";
import { pty, STOP_DEADLINE } from "./pty-boundary";
import {
  closesOf,
  expectStartsAgain,
  expectStillRunningWithStop,
  liveRun,
  resetReleaseStack,
  startTask,
} from "./real-release-stack";
import { unmockedCommands } from "./setup";

const h = vi.hoisted(() => ({
  closeAll: vi.fn((): Promise<void> => Promise.resolve()),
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

// The registry, task store and agent-shell module are real; the PTY, the
// page-load close-all, the refusal read and the git calls are the seams.
vi.mock("@/lib/pty", async () => (await import("./pty-boundary")).pty);
vi.mock("@xterm/xterm", async () => ({
  Terminal: (await import("./pty-boundary")).FakeTerminal,
}));
vi.mock("@xterm/addon-fit", async () => ({
  FitAddon: (await import("./pty-boundary")).FakeFit,
}));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return {
    ...actual,
    invoke: vi.fn((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "pty_close_all") return h.closeAll();
      if (cmd === "git_worktree_nested_refusal") return h.nested(args);
      if (cmd === "git_worktree_remove_refusal") return h.refusal(args);
      return actual.invoke(cmd, args);
    }),
  };
});
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitCheckoutBranch: vi.fn(async () => undefined),
  gitStashAll: vi.fn(async () => undefined),
  // The delete dialog's archive offer reads these.
  gitBranches: vi.fn(async () => []),
  gitDefaultBranch: vi.fn(async () => "main"),
  validateRepo: vi.fn(),
  // No operation in progress: Clean up's fire-time re-check passes.
  gitOpState: vi.fn(async () => ({
    merging: false,
    rebasing: false,
    cherryPicking: false,
    reverting: false,
    editPaused: false,
    rebaseStop: null,
  })),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  beginPromoteWindow: vi.fn(async () => null),
  listUserWorktrees: vi.fn(),
  pruneWorktrees: vi.fn(async () => undefined),
  removeWorktree: vi.fn(),
}));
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

const ROOT = "C:/repos";
const REPO = "C:/repos/demo";
const WT = "C:/repos/wt-feat";
const BRANCH = "feat";
const HEAD = "e".repeat(40);

const OUTCOME: WorktreeRemoveOutcome = {
  branchCleanup: "deleted",
  branchTip: null,
  branchKeptLocal: null,
  branchUpstream: null,
  branchSession: null,
  tipMoved: null,
};

const worktree: UserWorktree = {
  path: WT,
  branch: BRANCH,
  head: "a".repeat(40),
  isMain: false,
  isDetached: false,
  isLocked: false,
  lockReason: "",
  lastActivityMs: null,
};

/** The refusal read with nothing certain. */
const NONE: WorktreeRemoveRefusal = {
  locked: false,
  lockReason: null,
  dirty: false,
  submodules: false,
};
const UNREAD: WorktreeRemoveRefusal = {
  locked: null,
  lockReason: null,
  dirty: null,
  submodules: null,
};
/** A certain refusal: git refuses a dirty tree. */
const DIRTY: WorktreeRemoveRefusal = { ...NONE, dirty: true };
const DIRTY_REFUSAL = new Error(
  "fatal: 'C:/repos/wt-feat' contains modified or untracked files, use --force to delete it",
);
/** git 2.51.1's dirty refusal of `WT`, as the backend rejects with it. */
const GIT_DIRTY = {
  kind: "git",
  message: DIRTY_REFUSAL.message,
  code: 128,
  stderr: DIRTY_REFUSAL.message,
};
const LEFTOVER = { kind: "command", message: "pty table busy" };
const LEFTOVER_REJECTION =
  "Couldn't stop terminals left running from before the app reloaded: pty table busy";

const NESTED_SENTENCE =
  "Can't remove the worktree while another one is inside its folder — remove or move the one at C:/repos/wt-feat/.claude/worktrees/x first.";
/** The backend's refusal while another worktree is inside `WT`. */
const NESTED: AppError = {
  kind: "invalidArgument",
  message: `invalid argument: ${NESTED_SENTENCE}`,
};

/** What the store held for the worktree's run when git was asked to remove it. */
let atRemove: string[] = [];

beforeEach(() => {
  unmockedCommands.length = 0;
  atRemove = [];
  // A queued answer a failing case left unspent never reaches the next case.
  h.closeAll.mockReset();
  h.refusal.mockReset();
  h.refusal.mockResolvedValue(NONE);
  h.nested.mockReset();
  h.nested.mockResolvedValue(null);
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(listUserWorktrees).mockResolvedValue([worktree]);
  vi.mocked(removeWorktree).mockReset();
  vi.mocked(removeWorktree).mockImplementation(async () => {
    const run = liveRun(WT);
    atRemove.push(run ? run.status : "none");
    return OUTCOME;
  });
});

afterEach(async () => {
  await resetReleaseStack(ROOT);
  useWorktreeRemovalStore.setState({ byRepo: {} });
  expect(unmockedCommands).toEqual([]);
});

const startRemove = (force = false) =>
  useWorktreeRemovalStore.getState().startRemoval({
    repoPath: REPO,
    path: WT,
    name: "wt-feat",
    branch: BRANCH,
    head: HEAD,
    archiveWhenDone: false,
    force,
  });

const cleanup = () =>
  removeWorktreeForCleanup(new QueryClient(), {
    repoPath: REPO,
    path: WT,
    name: "wt-feat",
    branch: BRANCH,
    then: "delete",
    expectedTip: "a".repeat(40),
  });

describe("the worktree removal over the real task store", () => {
  it("a stop that fails removes nothing, keeps the run with its Stop, and says why", async () => {
    const run = await startTask("build", WT);
    pty.closeFails = true;
    expect(startRemove()).toBeNull();
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.error).mock.calls[0][0]).toContain(
      "Couldn't stop “build”",
    );
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(useWorktreeRemovalStore.getState().byRepo).toEqual({});
    await expectStillRunningWithStop(run);
  });

  it("a stop that succeeds removes, then forgets the run, and lifts the hold", async () => {
    await startTask("build", WT);
    startRemove();
    await vi.waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Worktree removed"),
    );
    // Stopped before git was asked, still listed until the removal landed.
    expect(atRemove).toEqual(["exited"]);
    expect(liveRun(WT)).toBeNull();
    expect(pruneWorktrees).toHaveBeenCalled();
    await expectStartsAgain(WT);
  });
});

describe("the delete dialog over a stop that fails", () => {
  afterEach(() => unmountRendered());

  it("toasts once, never asks git, and offers Remove again beside the still-running task", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    const run = await startTask("long", WT);
    pty.closeFails = true;
    render(
      createElement(
        QueryClientProvider,
        {
          client: new QueryClient({
            defaultOptions: { queries: { retry: false } },
          }),
        },
        createElement(DeleteWorktreeDialog, {
          repoPath: REPO,
          worktree,
          onClose,
        }),
      ),
    );
    await user.click(await screen.findByRole("button", { name: "Remove" }));
    // The removal's entry lives from the press until it settles.
    await vi.waitFor(() =>
      expect(useWorktreeRemovalStore.getState().byRepo).toEqual({}),
    );
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.error).mock.calls[0][0]).toContain(
      "Couldn't stop “long”",
    );
    expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Force remove" })).toBeNull();
    expect(screen.queryByText(/Removing a worktree can take/)).toBeNull();
    expect(screen.queryByRole("status", { name: "Loading" })).toBeNull();
    expect(
      screen.getByText(
        "“long” is still running in this worktree. Removing the worktree stops it.",
      ),
    ).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    await expectStillRunningWithStop(run);
  });
});

describe("Clean up branches' removal over the real task store", () => {
  it("a stop that fails removes nothing, keeps the run with its Stop, and says why", async () => {
    const run = await startTask("build", WT);
    pty.closeFails = true;
    const result = await cleanup();
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toContain("Couldn't stop “build”");
    expect(removeWorktree).not.toHaveBeenCalled();
    await expectStillRunningWithStop(run);
  });

  it("a stop that succeeds removes, then forgets the run, and lifts the hold", async () => {
    await startTask("build", WT);
    const result = await cleanup();
    expect(result).toEqual({ ok: true, branch: "deleted", deleted: null });
    expect(atRemove).toEqual(["exited"]);
    expect(liveRun(WT)).toBeNull();
    await expectStartsAgain(WT);
  });
});

describe("a predicted refusal stops nothing and never runs git", () => {
  it("the task keeps running, nothing is held, and the toast is git's real refusal's", async () => {
    h.refusal.mockResolvedValue(DIRTY);
    const run = await startTask("build", WT);
    startRemove();
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(useWorktreeRemovalStore.getState().byRepo).toEqual({}),
    );
    const predicted = vi.mocked(toast.error).mock.calls;
    const predictedCalls = [...predicted];
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(refuseHeldStart(`${WT}/sub`, "the terminal")).toBe(false);
    expect(pty.ptyClose).not.toHaveBeenCalled();
    await expectStillRunningWithStop(run);
    // git's real refusal, reached with nothing predicted, toasts the same.
    vi.mocked(toast.error).mockClear();
    h.refusal.mockResolvedValue(NONE);
    vi.mocked(removeWorktree).mockRejectedValueOnce(GIT_DIRTY);
    startRemove();
    await vi.waitFor(() => expect(removeWorktree).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(vi.mocked(toast.error).mock.calls.map((c) => c[0])).toEqual(
        predictedCalls.map((c) => c[0]),
      ),
    );
  });
});

describe("a release closes what the registry remembers under the folder", () => {
  it("a session with no task or shell record gets a close before git runs", async () => {
    const id = "orphan:1";
    expect(
      startTerminalSession(id, { kind: "host", cwd: `${WT}/sub`, ports: [] }),
    ).toBe(true);
    await vi.waitFor(() =>
      expect(pty.ptyOpen.mock.calls.some(([open]) => open === id)).toBe(true),
    );
    let closedAtRemove = false;
    vi.mocked(removeWorktree).mockImplementationOnce(async () => {
      closedAtRemove = pty.ptyClose.mock.calls.some(([c]) => c === id);
      return OUTCOME;
    });
    startRemove();
    await vi.waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Worktree removed"),
    );
    expect(closedAtRemove).toBe(true);
    expect(terminalSessionsUnder(WT)).toEqual([]);
  });

  it("a session that already exited is closed too", async () => {
    const id = "orphan:2";
    let exited = false;
    startTerminalSession(id, { kind: "host", cwd: WT, ports: [] }, () => {
      exited = true;
    });
    await vi.waitFor(() =>
      expect(pty.ptyOpen.mock.calls.some(([open]) => open === id)).toBe(true),
    );
    const onEvent = pty.ptyOpen.mock.calls.find(([open]) => open === id)?.[2];
    (onEvent as (e: { type: "exit"; code: number }) => void)({
      type: "exit",
      code: 0,
    });
    expect(exited).toBe(true);
    pty.closeFails = true;
    startRemove();
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(
      `Couldn't stop the terminal: ${STOP_DEADLINE.message}`,
    );
    expect(removeWorktree).not.toHaveBeenCalled();
  });
});

/** Answers for the refusal read, each with whether git's refusal is certain. */
const READS: [string, boolean, () => void][] = [
  ["a dirty tree", true, () => h.refusal.mockResolvedValue(DIRTY)],
  [
    "a lock",
    true,
    () =>
      h.refusal.mockResolvedValue({ ...NONE, locked: true, lockReason: "" }),
  ],
  [
    "a lock whose reason couldn't be named",
    false,
    () => h.refusal.mockResolvedValue({ ...NONE, locked: true }),
  ],
  [
    "a submodule inside",
    true,
    () => h.refusal.mockResolvedValue({ ...NONE, submodules: true }),
  ],
  ["every axis false", false, () => h.refusal.mockResolvedValue(NONE)],
  ["every axis unreadable", false, () => h.refusal.mockResolvedValue(UNREAD)],
  [
    "a folder with files that git doesn't list",
    true,
    () => h.refusal.mockResolvedValue({ ...UNREAD, leftover: "files" }),
  ],
  [
    "a folder without a file that git doesn't list",
    false,
    () => h.refusal.mockResolvedValue({ ...UNREAD, leftover: "empty" }),
  ],
  [
    "the status axis unreadable, the rest false",
    false,
    () => h.refusal.mockResolvedValue({ ...NONE, dirty: null }),
  ],
  [
    "a failed read",
    false,
    () => h.refusal.mockRejectedValue(new Error("refusal read failed")),
  ],
];

describe("the dialog removal reads git's refusal at the IPC", () => {
  it.each(READS)("%s (certain: %s)", async (_name, certain, arrange) => {
    arrange();
    const run = await startTask("build", WT);
    const held: boolean[] = [];
    let closesAtRemove = -1;
    vi.mocked(removeWorktree).mockImplementationOnce(async () => {
      atRemove.push(liveRun(WT)?.status ?? "none");
      held.push(refuseHeldStart(`${WT}/sub`, "the terminal"));
      closesAtRemove = closesOf(run);
      return OUTCOME;
    });
    startRemove();
    await vi.waitFor(() =>
      expect(useWorktreeRemovalStore.getState().byRepo).toEqual({}),
    );
    expect(h.refusal).toHaveBeenCalledExactlyOnceWith({
      repoPath: REPO,
      path: WT,
    });
    if (certain) {
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
      expect(closesOf(run)).toBe(0);
      await expectStillRunningWithStop(run);
      return;
    }
    await vi.waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Worktree removed"),
    );
    expect(removeWorktree).toHaveBeenCalledTimes(1);
    expect(held).toEqual([true]);
    expect(atRemove).toEqual(["exited"]);
    expect(closesAtRemove).toBe(1);
  });

  it("a forced removal never reads it and stops first", async () => {
    h.refusal.mockResolvedValue(DIRTY);
    await startTask("build", WT);
    useWorktreeRemovalStore.getState().startRemoval({
      repoPath: REPO,
      path: WT,
      name: "wt-feat",
      branch: BRANCH,
      head: HEAD,
      archiveWhenDone: false,
      force: true,
    });
    await vi.waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Worktree removed"),
    );
    expect(h.refusal).not.toHaveBeenCalled();
    expect(atRemove).toEqual(["exited"]);
  });
});

describe("a removal over another worktree inside the folder", () => {
  it.each([false, true])(
    "is refused with the task still running (forced: %s)",
    async (force) => {
      h.nested.mockResolvedValue(NESTED);
      const run = await startTask("build", WT);
      startRemove(force);
      await vi.waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
      expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(NESTED_SENTENCE);
      expect(useWorktreeRemovalStore.getState().byRepo).toEqual({});
      expect(h.nested).toHaveBeenCalledExactlyOnceWith({
        repoPath: REPO,
        path: WT,
      });
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(pruneWorktrees).not.toHaveBeenCalled();
      expect(closesOf(run)).toBe(0);
      await expectStillRunningWithStop(run);
    },
  );

  it.each([false, true])(
    "that couldn't be looked for stops the task and leaves it to the backend (forced: %s)",
    async (force) => {
      h.nested.mockRejectedValue(new Error("worktree list failed"));
      await startTask("build", WT);
      startRemove(force);
      await vi.waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("Worktree removed"),
      );
      expect(h.refusal).toHaveBeenCalledTimes(force ? 0 : 1);
      expect(atRemove).toEqual(["exited"]);
      expect(toast.error).not.toHaveBeenCalled();
    },
  );
});

describe("a promote reads git's refusal at fire time", () => {
  const MAIN = "C:/repos/main";
  /** The promote's steps in order, as the seams saw them. */
  let steps: string[] = [];

  beforeEach(() => {
    steps = [];
    vi.mocked(validateRepo).mockImplementation(async () => {
      steps.push("validate");
      return { root: MAIN } as Awaited<ReturnType<typeof validateRepo>>;
    });
  });

  const promote = (willStash = false) =>
    useWorktreeRemovalStore.getState().startPromote({
      mainPath: MAIN,
      worktreePath: WT,
      branch: BRANCH,
      willStash,
    });

  it.each(READS)("%s (certain: %s)", async (_name, certain, arrange) => {
    arrange();
    const read = h.refusal.getMockImplementation();
    h.refusal.mockImplementation(async (args) => {
      steps.push("refusal");
      if (!read) throw new Error("no refusal answer");
      return read(args);
    });
    const run = await startTask("build", WT);
    let closesAtRemove = -1;
    const held: boolean[] = [];
    vi.mocked(removeWorktree).mockImplementationOnce(async () => {
      steps.push("remove");
      atRemove.push(liveRun(WT)?.status ?? "none");
      held.push(refuseHeldStart(`${WT}/sub`, "the terminal"));
      closesAtRemove = closesOf(run);
      // git refuses what it is certain to refuse; doubt removes.
      if (certain) throw DIRTY_REFUSAL;
      return OUTCOME;
    });
    expect(promote()).toBeNull();
    await vi.waitFor(() => expect(isWorktreePromoting(WT)).toBe(false));
    expect(steps).toEqual(
      certain ? ["validate", "refusal"] : ["validate", "refusal", "remove"],
    );
    expect(h.refusal).toHaveBeenCalledExactlyOnceWith({
      repoPath: MAIN,
      path: WT,
    });
    if (certain) {
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(closesOf(run)).toBe(0);
      expect(gitCheckoutBranch).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledOnce();
      await expectStillRunningWithStop(run);
    } else {
      expect(held).toEqual([true]);
      expect(atRemove).toEqual(["exited"]);
      expect(closesAtRemove).toBe(1);
      expect(gitCheckoutBranch).toHaveBeenCalledWith(MAIN, BRANCH);
      expect(liveRun(WT)).toBeNull();
    }
  });

  it("another worktree inside the folder refuses it before anything stops, and says why", async () => {
    h.nested.mockResolvedValue(NESTED);
    const run = await startTask("build", WT);
    expect(promote()).toBeNull();
    await vi.waitFor(() => expect(isWorktreePromoting(WT)).toBe(false));
    expect(h.nested).toHaveBeenCalledExactlyOnceWith({
      repoPath: MAIN,
      path: WT,
    });
    expect(vi.mocked(toast.error).mock.calls.map((c) => c[0])).toEqual([
      NESTED_SENTENCE,
    ]);
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
    expect(closesOf(run)).toBe(0);
    await expectStillRunningWithStop(run);
  });

  const LIST_FAILED: AppError = {
    kind: "command",
    message: "couldn't read the worktree list",
  };
  it.each<[string, () => void, string]>([
    [
      "a worktree on another branch at the path",
      () =>
        vi
          .mocked(listUserWorktrees)
          .mockResolvedValue([{ ...worktree, branch: "other" }]),
      `Nothing was removed: the worktree at ${WT} is on other now, and you chose the one on ${BRANCH}.`,
    ],
    [
      "a detached worktree at the path",
      () =>
        vi
          .mocked(listUserWorktrees)
          .mockResolvedValue([
            { ...worktree, branch: "", head: HEAD, isDetached: true },
          ]),
      `Nothing was removed: the worktree at ${WT} is on commit eeeeeee now, and you chose the one on ${BRANCH}.`,
    ],
    [
      "a worktree list that can't be read",
      () => vi.mocked(listUserWorktrees).mockRejectedValue(LIST_FAILED),
      LIST_FAILED.message,
    ],
  ])(
    "%s stops it before anything is released, stashed or removed",
    async (_name, arrange, said) => {
      arrange();
      const run = await startTask("build", WT);
      expect(promote(true)).toBeNull();
      await vi.waitFor(() => expect(isWorktreePromoting(WT)).toBe(false));
      expect(vi.mocked(toast.error).mock.calls.map((c) => c[0])).toEqual([
        said,
      ]);
      expect(listUserWorktrees).toHaveBeenCalledWith(MAIN, { prune: false });
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(gitStashAll).not.toHaveBeenCalled();
      expect(gitCheckoutBranch).not.toHaveBeenCalled();
      expect(useWorktreeRemovalStore.getState().byRepo).toEqual({});
      expect(closesOf(run)).toBe(0);
      await expectStillRunningWithStop(run);
    },
  );

  it("a folder that the list doesn't hold goes on to the removal, which decides", async () => {
    vi.mocked(listUserWorktrees).mockResolvedValue([
      { ...worktree, path: "C:/repos/wt-other", branch: "other" },
    ]);
    expect(promote()).toBeNull();
    await vi.waitFor(() => expect(isWorktreePromoting(WT)).toBe(false));
    expect(removeWorktree).toHaveBeenCalledExactlyOnceWith(
      MAIN,
      WT,
      null,
      false,
      undefined,
      "first",
      { branch: BRANCH, head: "" },
    );
    expect(gitCheckoutBranch).toHaveBeenCalledWith(MAIN, BRANCH);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("a task's close that fails removes, stashes and checks out nothing, keeps the run's Stop, and lifts the promote's hold", async () => {
    const run = await startTask("build", WT);
    pty.failingCloses.add(taskPtyId(run));
    expect(
      useWorktreeRemovalStore.getState().startPromote({
        mainPath: MAIN,
        worktreePath: WT,
        branch: BRANCH,
        willStash: true,
      }),
    ).toBeNull();
    await vi.waitFor(() => expect(isWorktreePromoting(WT)).toBe(false));
    expect(steps).toEqual(["validate"]);
    expect(closesOf(run)).toBe(1);
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(gitStashAll).not.toHaveBeenCalled();
    expect(gitCheckoutBranch).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.error).mock.calls[0][0]).toContain(
      "Couldn't stop “build”",
    );
    expect(refuseHeldStart(`${WT}/sub`, "the terminal")).toBe(false);
    pty.failingCloses.clear();
    await expectStillRunningWithStop(run);
    await expectStartsAgain(WT);
  });
});

/** The stack above the mocks re-imported, so its page-load close has not yet
 *  succeeded (the latch is module state); the mocked seams stay shared. */
async function unlatched() {
  vi.resetModules();
  const removal = await import("@/lib/stores/worktree-removal");
  const registry = await import("@/features/terminal/sessions");
  const tasks = await import("@/lib/stores/taskRun");
  const remove = () =>
    removal.useWorktreeRemovalStore.getState().startRemoval({
      repoPath: REPO,
      path: WT,
      name: "wt-feat",
      branch: BRANCH,
      head: HEAD,
      archiveWhenDone: false,
      force: false,
    });
  /** Confirms a task in WT on this stack; resolves with its record once it
   *  landed. */
  const start = async (name: string) => {
    tasks.useTaskRunStore.setState({
      pending: {
        task: {
          id: `unlatched-${name}`,
          name,
          description: "",
          interpreter: "bash",
          source: { kind: "inline", body: "echo hi" },
          args: "",
          argDocs: [],
          confirmBeforeRun: false,
          scope: "global",
          runConfirmedIn: [],
        },
        reason: "confirm",
        firstRun: false,
        folder: WT,
        repoName: "demo",
      },
    });
    tasks.useTaskRunStore.getState().confirmPending("");
    await vi.waitFor(() =>
      expect(
        tasks.runForFolder(tasks.useTaskRunStore.getState(), WT)?.task.name,
      ).toBe(name),
    );
    const run = tasks.runForFolder(tasks.useTaskRunStore.getState(), WT);
    if (!run) throw new Error(`“${name}” did not start`);
    return run;
  };
  const cleanUp = () => registry.disposeTerminalSessionsUnder(ROOT);
  return { registry, tasks, remove, start, cleanUp };
}

describe("a failed page-load close", () => {
  it("rejects the release: the hold lifts, git is never asked, and a later removal retries it", async () => {
    const stack = await unlatched();
    try {
      h.closeAll.mockRejectedValueOnce(LEFTOVER);
      stack.remove();
      await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
      expect(vi.mocked(toast.error).mock.calls[0][0]).toBe(LEFTOVER_REJECTION);
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(stack.registry.refuseHeldStart(WT, "the terminal")).toBe(false);

      stack.remove();
      await vi.waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("Worktree removed"),
      );
      expect(removeWorktree).toHaveBeenCalledTimes(1);
      expect(h.closeAll).toHaveBeenCalledTimes(2);
    } finally {
      await stack.cleanUp();
    }
  });

  it("a predicted refusal needs no close: git's refusal shows, and nothing opens, closes or runs git", async () => {
    const stack = await unlatched();
    try {
      h.closeAll.mockRejectedValueOnce(LEFTOVER);
      // Its open waits on the page-load close, so it never goes out.
      await stack.start("blocked");
      await vi.waitFor(() =>
        expect(
          stack.tasks.runForFolder(stack.tasks.useTaskRunStore.getState(), WT)
            ?.status,
        ).toBe("exited"),
      );
      h.refusal.mockResolvedValue(DIRTY);
      stack.remove();
      // The refusal's toast settles the removal, so the checks below see its end.
      await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
      expect(vi.mocked(toast.error).mock.calls[0][0]).toContain(
        "'C:/repos/wt-feat' contains modified or untracked files",
      );
      expect(h.refusal).toHaveBeenCalledTimes(1);
      expect(vi.mocked(toast.error).mock.calls.map((c) => c[0])).not.toContain(
        LEFTOVER_REJECTION,
      );
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(stack.registry.refuseHeldStart(WT, "the terminal")).toBe(false);
      expect(pty.ptyOpen).not.toHaveBeenCalled();
      expect(pty.ptyClose).not.toHaveBeenCalled();
      // Only the blocked open asked for the page-load close.
      expect(h.closeAll).toHaveBeenCalledTimes(1);

      // A run started later (its open retries the page-load close, which now
      // succeeds) keeps running through another predicted refusal.
      const run = await stack.start("build");
      await vi.waitFor(() => expect(pty.ptyOpen).toHaveBeenCalledTimes(1));
      stack.remove();
      await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
      expect(vi.mocked(toast.error).mock.calls[1][0]).toContain(
        "'C:/repos/wt-feat' contains modified or untracked files",
      );
      expect(h.refusal).toHaveBeenCalledTimes(2);
      expect(removeWorktree).not.toHaveBeenCalled();
      expect(pty.ptyClose).not.toHaveBeenCalled();
      expect(h.closeAll).toHaveBeenCalledTimes(2);
      const cur = stack.tasks.runForFolder(
        stack.tasks.useTaskRunStore.getState(),
        WT,
      );
      expect(cur?.token).toBe(run.token);
      expect(cur?.status).toBe("running");
    } finally {
      await stack.cleanUp();
    }
  });
});
