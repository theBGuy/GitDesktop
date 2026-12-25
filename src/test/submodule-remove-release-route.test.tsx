import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { submoduleFolder } from "@/features/terminal/session-shells";
import { refuseHeldStart } from "@/features/terminal/sessions";
import {
  gitOpState,
  gitStatus,
  gitSubmoduleChanges,
  gitSubmoduleRemove,
  gitSubmodules,
} from "@/lib/git/api";
import { useRemoveSubmodule } from "@/lib/git/queries";
import type {
  RepoOpState,
  RepoStatus,
  Submodule,
  SubmoduleChanges,
  SubmoduleRemoveOutcome,
} from "@/lib/git/types";
import { listUserWorktrees } from "@/lib/git/worktree";
import { pty } from "./pty-boundary";
import {
  closesOf,
  expectStartsAgain,
  expectStillRunningWithStop,
  liveRun,
  resetReleaseStack,
  startTask,
} from "./real-release-stack";
import { unmockedCommands } from "./setup";

// The registry, task store and agent-shell module are real; the PTY and the
// git calls are the seams.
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
    invoke: vi.fn((cmd: string, args?: Record<string, unknown>) =>
      cmd === "pty_close_all" ? Promise.resolve() : actual.invoke(cmd, args),
    ),
  };
});
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitOpState: vi.fn(),
  gitStatus: vi.fn(),
  gitSubmodules: vi.fn(),
  gitSubmoduleChanges: vi.fn(),
  gitSubmoduleRemove: vi.fn(),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: vi.fn(async () => []),
}));

const ROOT = "C:/repos";
const REPO = "C:/repos/demo";
const SUB = "libs/x";
const FOLDER = submoduleFolder(REPO, SUB);

const REMOVED = {
  refusedDirty: false,
  refusedUnreadable: null,
  refusedEmbedded: null,
} as unknown as SubmoduleRemoveOutcome;

// No unmerged path or unsettled .gitmodules, no operation, a listed path, a
// clean checkout: no refusal is predicted.
const QUIET_STATUS = { entries: [] } as unknown as RepoStatus;
const QUIET_OP = {
  merging: false,
  rebasing: false,
  cherryPicking: false,
  reverting: false,
  editPaused: false,
  rebaseStop: null,
} as unknown as RepoOpState;
const LISTED = [{ path: SUB }] as unknown as Submodule[];
const CLEAN_CHANGES = {
  checkout: "ok",
  fromSha: "a".repeat(40),
  toSha: "a".repeat(40),
  filesTotal: 0,
} as unknown as SubmoduleChanges;

/** What the store held for the submodule's run when git was asked to remove it. */
let atRemove: string[] = [];

beforeEach(() => {
  unmockedCommands.length = 0;
  atRemove = [];
  // A queued answer a case left unspent never reaches the next case.
  vi.mocked(gitStatus).mockReset();
  vi.mocked(gitStatus).mockResolvedValue(QUIET_STATUS);
  vi.mocked(gitOpState).mockReset();
  vi.mocked(gitOpState).mockResolvedValue(QUIET_OP);
  vi.mocked(gitSubmodules).mockReset();
  vi.mocked(gitSubmodules).mockResolvedValue(LISTED);
  vi.mocked(gitSubmoduleChanges).mockReset();
  vi.mocked(gitSubmoduleChanges).mockResolvedValue(CLEAN_CHANGES);
  vi.mocked(gitSubmoduleRemove).mockReset();
  vi.mocked(gitSubmoduleRemove).mockImplementation(async () => {
    const run = liveRun(FOLDER);
    atRemove.push(run ? run.status : "none");
    return REMOVED;
  });
});

afterEach(async () => {
  await resetReleaseStack(ROOT);
  expect(unmockedCommands).toEqual([]);
});

function removeSubmodule(force = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useRemoveSubmodule(REPO), { wrapper });
  return result.current.mutateAsync({
    path: SUB,
    force,
    deleteModuleData: false,
    deleteEmbeddedRepo: false,
  });
}

describe("the submodule remove over the real task store", () => {
  it("a stop that fails removes nothing, keeps the run with its Stop, and says why", async () => {
    const run = await startTask("build", FOLDER);
    pty.closeFails = true;
    await expect(removeSubmodule()).rejects.toThrow("Couldn't stop “build”");
    expect(gitSubmoduleRemove).not.toHaveBeenCalled();
    await expectStillRunningWithStop(run);
  });

  it.each([false, true])(
    "a worktree list that can't be read stops and removes as usual (force %s)",
    async (force) => {
      vi.mocked(listUserWorktrees).mockRejectedValueOnce(
        new Error("git took too long"),
      );
      const run = await startTask("build", FOLDER);
      await expect(removeSubmodule(force)).resolves.toBe(REMOVED);
      expect(atRemove).toEqual(["exited"]);
      expect(closesOf(run)).toBe(1);
    },
  );

  it("a stop that succeeds removes, then forgets the run, and lifts the hold", async () => {
    await startTask("build", FOLDER);
    await expect(removeSubmodule()).resolves.toBe(REMOVED);
    expect(atRemove).toEqual(["exited"]);
    expect(liveRun(FOLDER)).toBeNull();
    await expectStartsAgain(FOLDER);
  });
});

const PROBE_FAILED = new Error("probe failed");

/** The backend's own words for each refusal it answers before any removal. */
const BACKEND = {
  conflict:
    "invalid argument: Can't remove the submodule while a conflict is in progress — resolve the conflicts first.",
  op: "invalid argument: Can't remove the submodule while a merge, rebase, cherry-pick or revert is in progress — finish or abort it first.",
  untracked:
    "invalid argument: .gitmodules isn't tracked yet — stage it or remove it first.",
  unstaged:
    "invalid argument: Unstaged changes to .gitmodules — stage or discard them first.",
  notListed: `invalid argument: not a submodule: ${SUB}`,
};
const statusWith = (...entries: object[]) =>
  ({ entries }) as unknown as RepoStatus;

describe("the refusal is predicted in the backend's own check order", () => {
  it.each<[string, () => void, string | SubmoduleRemoveOutcome]>([
    [
      "unmerged paths during a merge, with the path unlisted",
      () => {
        vi.mocked(gitStatus).mockResolvedValueOnce(
          statusWith({ path: "a.txt", staged: null, unstaged: "conflicted" }),
        );
        vi.mocked(gitOpState).mockResolvedValueOnce({
          ...QUIET_OP,
          merging: true,
        });
        vi.mocked(gitSubmodules).mockResolvedValueOnce([]);
      },
      BACKEND.conflict,
    ],
    [
      "an operation in progress while the list read rejects",
      () => {
        vi.mocked(gitOpState).mockResolvedValueOnce({
          ...QUIET_OP,
          merging: true,
        });
        vi.mocked(gitSubmodules).mockRejectedValueOnce(PROBE_FAILED);
      },
      BACKEND.op,
    ],
    [
      "an untracked .gitmodules, with the path unlisted",
      () => {
        vi.mocked(gitStatus).mockResolvedValueOnce(
          statusWith({
            path: ".gitmodules",
            staged: null,
            unstaged: "untracked",
          }),
        );
        vi.mocked(gitSubmodules).mockResolvedValueOnce([]);
      },
      BACKEND.untracked,
    ],
    [
      "unstaged .gitmodules changes",
      () =>
        vi.mocked(gitStatus).mockResolvedValueOnce(
          statusWith({
            path: ".gitmodules",
            staged: "modified",
            unstaged: "modified",
          }),
        ),
      BACKEND.unstaged,
    ],
    [
      "a list read without the path",
      () => vi.mocked(gitSubmodules).mockResolvedValueOnce([]),
      BACKEND.notListed,
    ],
    [
      "a readable checkout with files changed inside",
      () =>
        vi
          .mocked(gitSubmoduleChanges)
          .mockResolvedValueOnce({ ...CLEAN_CHANGES, filesTotal: 1 }),
      {
        refusedDirty: true,
        refusedUnreadable: null,
        refusedEmbedded: null,
        moduleDataDeleted: false,
        moduleDataError: null,
      },
    ],
  ])(
    "%s is certain: the backend's answer, nothing stops, no remove runs",
    async (_name, arrange, answer) => {
      arrange();
      const run = await startTask("build", FOLDER);
      const removal = removeSubmodule();
      if (typeof answer === "string")
        await expect(removal).rejects.toEqual({
          kind: "invalidArgument",
          message: answer,
        });
      else await expect(removal).resolves.toEqual(answer);
      expect(gitSubmoduleRemove).not.toHaveBeenCalled();
      expect(refuseHeldStart(FOLDER, "the terminal")).toBe(false);
      expect(closesOf(run)).toBe(0);
      await expectStillRunningWithStop(run);
    },
  );

  // The real answer rendered through the same rejection: what the backend's
  // refusal and the prediction hand the dialog is one value.
  it("a not-listed path: the predicted refusal equals the backend's", async () => {
    vi.mocked(gitSubmodules).mockResolvedValueOnce([]);
    const predicted = await removeSubmodule().catch((e: unknown) => e);
    vi.mocked(gitSubmoduleRemove).mockRejectedValueOnce({
      kind: "invalidArgument",
      message: BACKEND.notListed,
    });
    const real = await removeSubmodule(true).catch((e: unknown) => e);
    expect(predicted).toEqual(real);
  });

  it.each<[string, () => void]>([
    [
      "a failed status read before an unlisted path",
      () => {
        vi.mocked(gitStatus).mockRejectedValueOnce(PROBE_FAILED);
        vi.mocked(gitSubmodules).mockResolvedValueOnce([]);
      },
    ],
    [
      "a failed operation read before files changed inside",
      () => {
        vi.mocked(gitOpState).mockRejectedValueOnce(PROBE_FAILED);
        vi.mocked(gitSubmoduleChanges).mockResolvedValueOnce({
          ...CLEAN_CHANGES,
          filesTotal: 1,
        });
      },
    ],
  ])("%s is doubt: the task stops first", async (_name, arrange) => {
    arrange();
    const run = await startTask("build", FOLDER);
    await expect(removeSubmodule()).resolves.toBe(REMOVED);
    expect(atRemove).toEqual(["exited"]);
    expect(closesOf(run)).toBe(1);
  });

  it.each<[string, boolean, () => void]>([
    [
      "an unreadable checkout",
      false,
      () =>
        vi
          .mocked(gitSubmoduleChanges)
          .mockResolvedValueOnce({ ...CLEAN_CHANGES, checkout: "unreadable" }),
    ],
    [
      "a forced remove over files changed inside",
      true,
      () =>
        vi
          .mocked(gitSubmoduleChanges)
          .mockResolvedValueOnce({ ...CLEAN_CHANGES, filesTotal: 1 }),
    ],
    [
      "every probe rejecting",
      false,
      () => {
        vi.mocked(gitOpState).mockRejectedValueOnce(PROBE_FAILED);
        vi.mocked(gitSubmodules).mockRejectedValueOnce(PROBE_FAILED);
        vi.mocked(gitSubmoduleChanges).mockRejectedValueOnce(PROBE_FAILED);
      },
    ],
  ])("%s is doubt: the task stops first", async (_name, force, arrange) => {
    arrange();
    const run = await startTask("build", FOLDER);
    await expect(removeSubmodule(force)).resolves.toBe(REMOVED);
    expect(atRemove).toEqual(["exited"]);
    expect(closesOf(run)).toBe(1);
    expect(liveRun(FOLDER)).toBeNull();
  });
});

describe("a forced remove with no worktree inside always stops first", () => {
  it.each<[string, () => void]>([
    [
      "a merge in progress",
      () =>
        vi.mocked(gitOpState).mockResolvedValue({ ...QUIET_OP, merging: true }),
    ],
    [
      "a list without the path",
      () => vi.mocked(gitSubmodules).mockResolvedValue([]),
    ],
  ])(
    "with %s: one close before git refuses, and the stopped run stays listed",
    async (_name, arrange) => {
      arrange();
      const run = await startTask("build", FOLDER);
      vi.mocked(gitSubmoduleRemove).mockImplementationOnce(async () => {
        atRemove.push(liveRun(FOLDER)?.status ?? "none");
        throw new Error("git refused");
      });
      await expect(removeSubmodule(true)).rejects.toThrow("git refused");
      expect(atRemove).toEqual(["exited"]);
      expect(closesOf(run)).toBe(1);
      expect(liveRun(FOLDER)).toMatchObject({
        token: run.token,
        status: "exited",
      });
      await expectStartsAgain(FOLDER);
    },
  );
});
