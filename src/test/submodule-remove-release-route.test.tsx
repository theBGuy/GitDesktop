import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { submoduleFolder } from "@/features/terminal/session-shells";
import { refuseHeldStart } from "@/features/terminal/sessions";
import {
  gitOpState,
  gitSubmoduleChanges,
  gitSubmoduleRemove,
  gitSubmodules,
} from "@/lib/git/api";
import { useRemoveSubmodule } from "@/lib/git/queries";
import type {
  RepoOpState,
  Submodule,
  SubmoduleChanges,
  SubmoduleRemoveOutcome,
} from "@/lib/git/types";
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
  gitSubmodules: vi.fn(),
  gitSubmoduleChanges: vi.fn(),
  gitSubmoduleRemove: vi.fn(),
}));

const ROOT = "C:/repos";
const REPO = "C:/repos/demo";
const SUB = "libs/x";
const FOLDER = submoduleFolder(REPO, SUB);

const REMOVED = {
  refusedDirty: false,
  refusedUnreadable: null,
} as unknown as SubmoduleRemoveOutcome;

// No operation, a listed path, a clean checkout: no refusal is predicted.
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

  it("a stop that succeeds removes, then forgets the run, and lifts the hold", async () => {
    await startTask("build", FOLDER);
    await expect(removeSubmodule()).resolves.toBe(REMOVED);
    expect(atRemove).toEqual(["exited"]);
    expect(liveRun(FOLDER)).toBeNull();
    await expectStartsAgain(FOLDER);
  });
});

const REFUSED = {
  refusedDirty: true,
  refusedUnreadable: null,
} as unknown as SubmoduleRemoveOutcome;
const PROBE_FAILED = new Error("probe failed");

describe("each refusal probe is judged on its own", () => {
  it.each<[string, () => void]>([
    [
      "an operation in progress while the list read rejects",
      () => {
        vi.mocked(gitOpState).mockResolvedValueOnce({
          ...QUIET_OP,
          merging: true,
        });
        vi.mocked(gitSubmodules).mockRejectedValueOnce(PROBE_FAILED);
      },
    ],
    [
      "a list read without the path",
      () => vi.mocked(gitSubmodules).mockResolvedValueOnce([]),
    ],
    [
      "a readable checkout with files changed inside",
      () =>
        vi
          .mocked(gitSubmoduleChanges)
          .mockResolvedValueOnce({ ...CLEAN_CHANGES, filesTotal: 1 }),
    ],
  ])(
    "%s is certain: nothing stops and starts there are held",
    async (_name, arrange) => {
      arrange();
      const run = await startTask("build", FOLDER);
      const held: boolean[] = [];
      vi.mocked(gitSubmoduleRemove).mockImplementationOnce(async () => {
        atRemove.push(liveRun(FOLDER)?.status ?? "none");
        held.push(refuseHeldStart(FOLDER, "the terminal"));
        return REFUSED;
      });
      await expect(removeSubmodule()).resolves.toBe(REFUSED);
      expect(atRemove).toEqual(["running"]);
      expect(held).toEqual([true]);
      expect(closesOf(run)).toBe(0);
      await expectStillRunningWithStop(run);
    },
  );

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

describe("a forced remove always stops first", () => {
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
