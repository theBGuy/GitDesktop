import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentSession, useSessionsStore } from "@/features/sessions/store";
import {
  launchSessionShell,
  shellPtyId,
  useSessionShellsStore,
} from "@/features/terminal/session-shells";
import {
  attachTerminalSession,
  refuseHeldStart,
  terminalSessionsUnder,
} from "@/features/terminal/sessions";
import {
  removeWorktree,
  squashWorktree,
  type WorktreeRemoveOutcome,
  type WorktreeRemoveRefusal,
} from "@/lib/git/worktree";
import type { PtyEvent } from "@/lib/pty";
import { taskPtyId } from "@/lib/stores/taskRun";
import { toastError } from "@/lib/toast";
import { type FakeTerminal, pty, STOP_DEADLINE } from "./pty-boundary";
import {
  expectStartsAgain,
  expectStillRunningWithStop,
  liveRun,
  resetReleaseStack,
  startTask,
} from "./real-release-stack";
import { unmockedCommands } from "./setup";

const h = vi.hoisted(() => ({
  refusal: vi.fn(
    async (
      _args?: Record<string, unknown>,
    ): Promise<WorktreeRemoveRefusal> => ({
      locked: false,
      dirty: false,
      submodules: false,
    }),
  ),
  /** Every terminal the registry built, so a test can read what it was written. */
  terms: [] as FakeTerminal[],
}));

// The registry, task store and agent-shell module are real; the PTY, the
// refusal read and the git calls are the seams.
vi.mock("@/lib/pty", async () => (await import("./pty-boundary")).pty);
vi.mock("@xterm/xterm", async () => {
  const { FakeTerminal } = await import("./pty-boundary");
  return {
    Terminal: class extends FakeTerminal {
      constructor(options: { cols: number; rows: number }) {
        super(options);
        h.terms.push(this);
      }
    },
  };
});
vi.mock("@xterm/addon-fit", async () => ({
  FitAddon: (await import("./pty-boundary")).FakeFit,
}));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return {
    ...actual,
    invoke: vi.fn((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "pty_close_all") return Promise.resolve();
      if (cmd === "git_worktree_remove_refusal") return h.refusal(args);
      return actual.invoke(cmd, args);
    }),
  };
});
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  pruneWorktrees: vi.fn(async () => undefined),
  removeWorktree: vi.fn(),
  squashWorktree: vi.fn(),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  removeTranscript: vi.fn(async () => undefined),
  setKept: vi.fn(async () => undefined),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));

const ROOT = "C:/repos";
const REPO = "C:/repos/demo";
const WT = "C:/repos/wt-1";
const ID = "wt-1";

const OUTCOME: WorktreeRemoveOutcome = {
  branchCleanup: "deleted",
  branchTip: null,
  branchKeptLocal: null,
  branchUpstream: null,
  tipMoved: null,
};

/** A finished worktree session, neither kept nor running. */
const session = {
  id: ID,
  repoPath: REPO,
  worktreePath: WT,
  branch: "gd/session/wt-1",
  base: "base",
  headHash: "base",
  isolation: "worktree",
  running: false,
  kept: false,
  turns: [],
} as unknown as AgentSession;

const find = () =>
  useSessionsStore.getState().sessions.find((s) => s.id === ID);

/** Keep's refusal read: nothing certain. */
const NONE: WorktreeRemoveRefusal = {
  locked: false,
  dirty: false,
  submodules: false,
};
/** A certain refusal: git refuses a dirty tree. */
const DIRTY: WorktreeRemoveRefusal = { ...NONE, dirty: true };

/** What the store held for the worktree's run when git was asked to remove it. */
let atRemove: string[] = [];
/** The same, when the squash ran. */
let atSquash: string[] = [];
/** Whether a start under the worktree was held while git removed it. */
let heldAtRemove: boolean[] = [];

beforeEach(() => {
  unmockedCommands.length = 0;
  h.terms.length = 0;
  atRemove = [];
  atSquash = [];
  heldAtRemove = [];
  vi.mocked(toastError).mockClear();
  // A queued answer a failing case left unspent never reaches the next case.
  h.refusal.mockReset();
  h.refusal.mockResolvedValue(NONE);
  vi.mocked(removeWorktree).mockReset();
  vi.mocked(removeWorktree).mockImplementation(async () => {
    const run = liveRun(WT);
    atRemove.push(run ? run.status : "none");
    heldAtRemove.push(refuseHeldStart(`${WT}/sub`, "the terminal"));
    return OUTCOME;
  });
  vi.mocked(squashWorktree).mockReset();
  vi.mocked(squashWorktree).mockImplementation(async () => {
    const run = liveRun(WT);
    atSquash.push(run ? run.status : "none");
    return true;
  });
  useSessionsStore.setState({
    sessions: [session],
    hydrated: true,
    activeId: null,
    busyId: null,
    creating: false,
  });
});

afterEach(async () => {
  await resetReleaseStack(ROOT);
  useSessionShellsStore.setState({ shells: {} });
  expect(unmockedCommands).toEqual([]);
});

const errorText = () =>
  String((vi.mocked(toastError).mock.calls[0]?.[0] as Error)?.message);

describe.each([
  ["Keep", () => useSessionsStore.getState().keep(ID, false)],
  ["Discard", () => useSessionsStore.getState().discard(ID)],
] as const)("%s over the real task store", (_name, end) => {
  it("a task's stop that fails removes nothing, keeps the run with its Stop, and says why", async () => {
    const run = await startTask("build", WT);
    pty.closeFails = true;
    await end();
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(errorText()).toContain("Couldn't stop “build”");
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(find()?.kept).toBe(false);
    expect(useSessionsStore.getState().busyId).toBeNull();
    await expectStillRunningWithStop(run);
  });

  it("the shell's stop that fails removes nothing and keeps the shell", async () => {
    launchSessionShell(session, []);
    await vi.waitFor(() => expect(pty.ptyOpen).toHaveBeenCalledTimes(1));
    pty.closeFails = true;
    await end();
    expect(errorText()).toContain("Couldn't stop the terminal");
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(useSessionShellsStore.getState().shells[ID]).toBeDefined();
  });

  it("a stop that succeeds removes, then forgets the run, and lifts the hold", async () => {
    await startTask("build", WT);
    await end();
    expect(toastError).not.toHaveBeenCalled();
    expect(atRemove).toEqual(["exited"]);
    expect(liveRun(WT)).toBeNull();
    await expectStartsAgain(WT);
  });
});

/** The finished session with commits a Keep would squash. */
const committed = { ...session, headHash: "head" } as AgentSession;

/** Launches the session's shell and resolves with its PTY id once its open went. */
async function launchShell(): Promise<string> {
  launchSessionShell(session, []);
  const shell = useSessionShellsStore.getState().shells[ID];
  if (!shell) throw new Error("the shell didn't launch");
  const id = shellPtyId(ID, shell.launch.token);
  await vi.waitFor(() =>
    expect(pty.ptyOpen.mock.calls.some(([open]) => open === id)).toBe(true),
  );
  return id;
}

const closed = (id: string) =>
  pty.ptyClose.mock.calls.some(([close]) => close === id);

/** Delivers `text` as output of PTY `id`, as the backend streams it. */
function emitOutput(id: string, text: string) {
  const call = pty.ptyOpen.mock.calls.find(([open]) => open === id);
  if (!call) throw new Error(`no ptyOpen for ${id}`);
  (call[2] as (e: PtyEvent) => void)({ type: "output", data: btoa(text) });
}

/** Attaches session `id` to a fresh host and resolves with what its terminal
 *  was written; never resolves (the wait fails) when the registry forgot it. */
async function attachedOutput(id: string): Promise<string> {
  const host = document.createElement("div");
  const detach = attachTerminalSession(id, host);
  try {
    const term = await vi.waitFor(() => {
      const shown = h.terms.find((t) =>
        t.open.mock.calls.some(([el]) => el === host),
      );
      if (!shown) throw new Error(`${id} isn't shown`);
      return shown;
    });
    const decoder = new TextDecoder();
    return term.write.mock.calls
      .map(([chunk]) =>
        typeof chunk === "string" ? chunk : decoder.decode(chunk),
      )
      .join("");
  } finally {
    detach();
  }
}

describe("Keep with a squash stops first", () => {
  beforeEach(() => {
    useSessionsStore.setState({ sessions: [committed] });
  });

  it("a task's failed close squashes and removes nothing, and keeps the shell its stop closed and that shell's session", async () => {
    const shellId = await launchShell();
    emitOutput(shellId, "shell said this");
    const run = await startTask("build", WT);
    pty.failingCloses.add(taskPtyId(run));
    await useSessionsStore.getState().keep(ID, true);
    expect(squashWorktree).not.toHaveBeenCalled();
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(errorText()).toContain("Couldn't stop “build”");
    expect(useSessionsStore.getState().busyId).toBeNull();
    expect(find()?.kept).toBe(false);
    // The shell's own close succeeded; remembered, not disposed, its output
    // stays for the dock to attach.
    expect(closed(shellId)).toBe(true);
    expect(useSessionShellsStore.getState().shells[ID]).toBeDefined();
    expect(terminalSessionsUnder(WT)).toContain(shellId);
    expect(await attachedOutput(shellId)).toContain("shell said this");
    pty.failingCloses.clear();
    await expectStartsAgain(WT);
  });

  it("a squash that fails after the stop removes nothing and leaves the stopped shell and task listed", async () => {
    const shellId = await launchShell();
    const run = await startTask("build", WT);
    vi.mocked(squashWorktree).mockRejectedValueOnce(new Error("squash failed"));
    await useSessionsStore.getState().keep(ID, true);
    expect(squashWorktree).toHaveBeenCalledTimes(1);
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(errorText()).toBe("squash failed");
    expect(useSessionsStore.getState().busyId).toBeNull();
    expect(closed(shellId)).toBe(true);
    expect(closed(taskPtyId(run))).toBe(true);
    expect(liveRun(WT)?.status).toBe("exited");
    expect(useSessionShellsStore.getState().shells[ID]).toBeDefined();
    await expectStartsAgain(WT);
  });

  it("never predicts: a certain refusal goes unread, and the stop still runs before the squash and the removal", async () => {
    h.refusal.mockResolvedValue(DIRTY);
    const run = await startTask("build", WT);
    await useSessionsStore.getState().keep(ID, true);
    expect(h.refusal).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    expect(closed(taskPtyId(run))).toBe(true);
    expect(atSquash).toEqual(["exited"]);
    expect(atRemove).toEqual(["exited"]);
    expect(find()?.kept).toBe(true);
  });
});

describe("Keep without a squash and a certain refusal", () => {
  it("stops nothing and holds starts under the worktree until the removal settles", async () => {
    h.refusal.mockResolvedValue(DIRTY);
    const run = await startTask("build", WT);
    let closesAtRemove = -1;
    const remove = vi.mocked(removeWorktree).getMockImplementation();
    vi.mocked(removeWorktree).mockImplementationOnce(async (...args) => {
      closesAtRemove = pty.ptyClose.mock.calls.length;
      return remove ? remove(...args) : OUTCOME;
    });
    await useSessionsStore.getState().keep(ID, false);
    expect(h.refusal).toHaveBeenCalledExactlyOnceWith({
      repoPath: REPO,
      path: WT,
    });
    expect(closesAtRemove).toBe(0);
    // git removed it anyway: what ran there is forgotten (its dispose closes it).
    expect(closed(taskPtyId(run))).toBe(true);
    expect(squashWorktree).not.toHaveBeenCalled();
    expect(atRemove).toEqual(["running"]);
    expect(heldAtRemove).toEqual([true]);
    expect(refuseHeldStart(`${WT}/sub`, "the terminal")).toBe(false);
    expect(liveRun(WT)).toBeNull();
    expect(find()?.kept).toBe(true);
  });

  it.each<[string, () => void]>([
    [
      "an unreadable axis",
      () => h.refusal.mockResolvedValue({ ...NONE, dirty: null }),
    ],
    [
      "a failed read",
      () => h.refusal.mockRejectedValue(new Error("refusal read failed")),
    ],
  ])("%s is doubt: it stops first", async (_name, arrange) => {
    arrange();
    const run = await startTask("build", WT);
    await useSessionsStore.getState().keep(ID, false);
    expect(h.refusal).toHaveBeenCalledExactlyOnceWith({
      repoPath: REPO,
      path: WT,
    });
    expect(toastError).not.toHaveBeenCalled();
    expect(closed(taskPtyId(run))).toBe(true);
    expect(atRemove).toEqual(["exited"]);
    expect(find()?.kept).toBe(true);
  });
});

describe("Discard stops the shell through its release", () => {
  it("keeps the shell docked while its close runs, and a failed close keeps it and removes nothing", async () => {
    await launchShell();
    const close = deferred();
    pty.ptyClose.mockImplementationOnce(() => close.promise);
    let dropped = false;
    const unsubscribe = useSessionShellsStore.subscribe((s) => {
      if (!s.shells[ID]) dropped = true;
    });
    try {
      const discarding = useSessionsStore.getState().discard(ID);
      await vi.waitFor(() => expect(pty.ptyClose).toHaveBeenCalledTimes(1));
      expect(useSessionShellsStore.getState().shells[ID]?.open).toBe(true);
      expect(dropped).toBe(false);
      close.reject(STOP_DEADLINE);
      await discarding;
    } finally {
      unsubscribe();
    }
    expect(dropped).toBe(false);
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(errorText()).toBe(
      `Couldn't stop the terminal: ${STOP_DEADLINE.message}`,
    );
    expect(find()).toBeDefined();
  });
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
