import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  consumeShellFocusRequest,
  endSessionShell,
  forgetFolder,
  launchSessionShell,
  releaseFolder,
  restartSessionShell,
  runningTasksUnder,
  setSessionShellOpen,
  shellPtyId,
  stopSessionShell,
  submoduleFolder,
  toggleSessionShell,
  useSessionShellsStore,
} from "@/features/terminal/session-shells";
import {
  disposeTerminalSession,
  disposeTerminalSessionsUnder,
  requestTerminalFocus,
  startTerminalSession,
  stopTerminalSession,
} from "@/features/terminal/sessions";
import { stopTestContainer } from "@/lib/ai/sandbox";
import type { TaskDef } from "@/lib/scripts/types";
import {
  type ActiveRun,
  forgetTaskRunsUnder,
  releaseTaskRunsUnder,
} from "@/lib/stores/taskRun";
import { toastError } from "@/lib/toast";

vi.mock("@/features/terminal/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/terminal/sessions")>()),
  startTerminalSession: vi.fn(() => true),
  attachTerminalSession: vi.fn(() => () => undefined),
  stopTerminalSession: vi.fn(async () => ({ ok: true as const })),
  disposeTerminalSession: vi.fn(async () => undefined),
  disposeTerminalSessionsUnder: vi.fn(async () => undefined),
  requestTerminalFocus: vi.fn(),
}));
vi.mock("@/lib/stores/taskRun", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stores/taskRun")>()),
  releaseTaskRunsUnder: vi.fn(async () => undefined),
  forgetTaskRunsUnder: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ai/sandbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/sandbox")>()),
  stopTestContainer: vi.fn(async () => undefined),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));

let seq = 0;
function host(worktreePath = "C:/wt/feat") {
  return {
    id: `shell-${++seq}`,
    worktreePath,
    isolation: "worktree" as const,
  };
}
function container(worktreePath = "C:/wt/box") {
  return {
    id: `shell-${++seq}`,
    worktreePath,
    isolation: "container" as const,
  };
}

const shellOf = (id: string) => useSessionShellsStore.getState().shells[id];
const tokenOf = (id: string) => {
  const shell = shellOf(id);
  if (!shell) throw new Error(`no shell record for ${id}`);
  return shell.launch.token;
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Resolves to "pending" when `p` has not settled after the microtask queue drains. */
async function state(p: Promise<unknown>): Promise<string> {
  let out = "pending";
  p.then(
    () => {
      out = "resolved";
    },
    () => {
      out = "rejected";
    },
  );
  await new Promise((r) => setTimeout(r, 0));
  return out;
}

function run(folder: string, name: string, token: number): ActiveRun {
  return {
    task: { id: `task-${token}`, name } as TaskDef,
    args: "",
    token,
    status: "running",
    code: null,
    folder,
    repoName: "repo",
    startedAt: token,
    seen: true,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  useSessionShellsStore.setState({ shells: {} });
});

afterEach(() => {
  // Focus is TerminalDock's to request, after the commit that shows the dock.
  expect(requestTerminalFocus).not.toHaveBeenCalled();
});

describe("launchSessionShell", () => {
  it("starts a host shell once with the start call and records it open", () => {
    const s = host();
    launchSessionShell(s, []);
    const token = tokenOf(s.id);
    expect(startTerminalSession).toHaveBeenCalledTimes(1);
    expect(startTerminalSession).toHaveBeenCalledWith(`${s.id}:${token}`, {
      kind: "host",
      cwd: "C:/wt/feat",
      ports: [],
    });
    expect(shellOf(s.id)).toEqual({
      launch: { ports: [], token },
      open: true,
      cwd: "C:/wt/feat",
    });
    expect(consumeShellFocusRequest(s.id)).toBe(true);
    expect(consumeShellFocusRequest(s.id)).toBe(false);
  });

  it("starts a container shell with its ports", () => {
    const s = container();
    launchSessionShell(s, ["5173"]);
    expect(startTerminalSession).toHaveBeenCalledWith(
      shellPtyId(s.id, tokenOf(s.id)),
      { kind: "container", cwd: "C:/wt/box", ports: ["5173"] },
    );
    expect(shellOf(s.id)?.launch.ports).toEqual(["5173"]);
  });

  it("a second launch only opens the dock", () => {
    const s = host();
    launchSessionShell(s, []);
    consumeShellFocusRequest(s.id);
    setSessionShellOpen(s.id, false);
    launchSessionShell(s, ["9999"]);
    expect(startTerminalSession).toHaveBeenCalledTimes(1);
    expect(shellOf(s.id)?.open).toBe(true);
    expect(shellOf(s.id)?.launch.ports).toEqual([]);
    expect(consumeShellFocusRequest(s.id)).toBe(true);
  });

  it("a launch on an already open dock marks no focus", () => {
    const s = host();
    launchSessionShell(s, []);
    consumeShellFocusRequest(s.id);
    launchSessionShell(s, []);
    expect(consumeShellFocusRequest(s.id)).toBe(false);
  });

  it("two sessions' shells coexist", () => {
    const a = host("C:/wt/a");
    const b = host("C:/wt/b");
    launchSessionShell(a, []);
    const recordA = shellOf(a.id);
    const idA = shellPtyId(a.id, tokenOf(a.id));
    vi.clearAllMocks();
    launchSessionShell(b, []);
    expect(shellOf(a.id)).toBe(recordA);
    expect(startTerminalSession).toHaveBeenCalledTimes(1);
    expect(vi.mocked(startTerminalSession).mock.calls[0]?.[0]).not.toBe(idA);
    expect(disposeTerminalSession).not.toHaveBeenCalled();
    expect(stopTerminalSession).not.toHaveBeenCalled();
  });
});

describe("restartSessionShell", () => {
  it("disposes the old id and starts a never-used token with the same ports", () => {
    const s = container();
    launchSessionShell(s, ["5173"]);
    consumeShellFocusRequest(s.id);
    const old = tokenOf(s.id);
    // Another session's launch spends a token in between.
    launchSessionShell(host(), []);
    restartSessionShell(s);
    const next = tokenOf(s.id);
    expect(next).toBeGreaterThan(old + 1);
    expect(disposeTerminalSession).toHaveBeenCalledTimes(1);
    expect(disposeTerminalSession).toHaveBeenCalledWith(shellPtyId(s.id, old));
    expect(startTerminalSession).toHaveBeenLastCalledWith(
      shellPtyId(s.id, next),
      { kind: "container", cwd: "C:/wt/box", ports: ["5173"] },
    );
    expect(shellOf(s.id)?.launch.ports).toEqual(["5173"]);
    expect(shellOf(s.id)?.open).toBe(true);
    expect(consumeShellFocusRequest(s.id)).toBe(true);
    expect(consumeShellFocusRequest(s.id)).toBe(false);
  });

  it("leaves a closed dock closed", () => {
    const s = host();
    launchSessionShell(s, []);
    setSessionShellOpen(s.id, false);
    restartSessionShell(s);
    expect(shellOf(s.id)?.open).toBe(false);
  });

  it("does nothing without a record", () => {
    const s = host();
    restartSessionShell(s);
    expect(startTerminalSession).not.toHaveBeenCalled();
    expect(disposeTerminalSession).not.toHaveBeenCalled();
    expect(shellOf(s.id)).toBeUndefined();
  });
});

describe("stopSessionShell", () => {
  it("stops the container, drops the record and disposes the shell", () => {
    const s = container();
    launchSessionShell(s, ["5173"]);
    const id = shellPtyId(s.id, tokenOf(s.id));
    stopSessionShell(s);
    expect(stopTestContainer).toHaveBeenCalledWith("C:/wt/box");
    expect(shellOf(s.id)).toBeUndefined();
    expect(disposeTerminalSession).toHaveBeenCalledWith(id);
    expect(consumeShellFocusRequest(s.id)).toBe(false);
  });

  it("toasts a failed container stop", async () => {
    const error = new Error("docker gone");
    vi.mocked(stopTestContainer).mockRejectedValueOnce(error);
    const s = container();
    launchSessionShell(s, []);
    stopSessionShell(s);
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith(error));
    expect(shellOf(s.id)).toBeUndefined();
  });
});

describe("toggleSessionShell", () => {
  it("launches a host session's shell when it has none", () => {
    const s = host();
    toggleSessionShell(s);
    expect(startTerminalSession).toHaveBeenCalledWith(
      shellPtyId(s.id, tokenOf(s.id)),
      { kind: "host", cwd: "C:/wt/feat", ports: [] },
    );
    expect(shellOf(s.id)?.open).toBe(true);
  });

  it("starts nothing for a container session without a record", () => {
    const s = container();
    toggleSessionShell(s);
    expect(startTerminalSession).not.toHaveBeenCalled();
    expect(shellOf(s.id)).toBeUndefined();
  });

  it("flips the dock once launched, marking focus only on open", () => {
    const s = container();
    launchSessionShell(s, []);
    consumeShellFocusRequest(s.id);
    toggleSessionShell(s);
    expect(shellOf(s.id)?.open).toBe(false);
    expect(consumeShellFocusRequest(s.id)).toBe(false);
    toggleSessionShell(s);
    expect(shellOf(s.id)?.open).toBe(true);
    expect(consumeShellFocusRequest(s.id)).toBe(true);
    expect(startTerminalSession).toHaveBeenCalledTimes(1);
  });
});

describe("setSessionShellOpen and the focus mark", () => {
  it("is a no-op without a record", () => {
    const s = host();
    setSessionShellOpen(s.id, true);
    expect(shellOf(s.id)).toBeUndefined();
    expect(consumeShellFocusRequest(s.id)).toBe(false);
  });

  it("marks closed→open once, never a same-value open, and clears on close", () => {
    const s = host();
    launchSessionShell(s, []);
    consumeShellFocusRequest(s.id);
    setSessionShellOpen(s.id, true);
    expect(consumeShellFocusRequest(s.id)).toBe(false);

    setSessionShellOpen(s.id, false);
    setSessionShellOpen(s.id, true);
    expect(consumeShellFocusRequest(s.id)).toBe(true);
    expect(consumeShellFocusRequest(s.id)).toBe(false);

    // A mark left unconsumed goes with the close.
    setSessionShellOpen(s.id, false);
    expect(consumeShellFocusRequest(s.id)).toBe(false);
  });

  it("a launch's mark goes with a close before any dock consumed it", () => {
    const s = host();
    launchSessionShell(s, []);
    setSessionShellOpen(s.id, false);
    expect(consumeShellFocusRequest(s.id)).toBe(false);
  });
});

describe("endSessionShell", () => {
  it("drops the record at once and resolves after the dispose", async () => {
    const s = host();
    launchSessionShell(s, []);
    const id = shellPtyId(s.id, tokenOf(s.id));
    const dispose = deferred();
    vi.mocked(disposeTerminalSession).mockReturnValueOnce(dispose.promise);
    const ended = endSessionShell(s.id);
    expect(shellOf(s.id)).toBeUndefined();
    expect(consumeShellFocusRequest(s.id)).toBe(false);
    expect(disposeTerminalSession).toHaveBeenCalledWith(id);
    expect(await state(ended)).toBe("pending");
    dispose.resolve();
    expect(await state(ended)).toBe("resolved");
  });

  it("resolves without a record", async () => {
    await expect(endSessionShell("shell-none")).resolves.toBeUndefined();
    expect(disposeTerminalSession).not.toHaveBeenCalled();
  });
});

describe("runningTasksUnder", () => {
  const target = run("C:/wt/feat", "build", 1);
  const sibling = run("C:/wt/feat-2", "lint", 2);
  const variant = run("c:\\WT\\Feat", "test", 3);
  const nested = run("C:/wt/feat/.worktrees/x", "serve", 4);
  const elsewhere = run("C:/other", "docs", 5);

  it("keeps the runs in or under the folder, in order", () => {
    expect(
      runningTasksUnder(
        [target, sibling, variant, nested, elsewhere],
        "C:/wt/feat",
      ),
    ).toEqual([target, variant, nested]);
  });

  it("is empty for no runs or none under the folder", () => {
    expect(runningTasksUnder([], "C:/wt/feat")).toEqual([]);
    expect(runningTasksUnder([sibling, elsewhere], "C:/wt/feat")).toEqual([]);
  });
});

describe("submoduleFolder", () => {
  it("joins a repository path ending in a separator", () => {
    expect(submoduleFolder("C:\\repo\\", "libs/x")).toBe("C:\\repo/libs/x");
    expect(submoduleFolder("C:/repo/", "libs/x")).toBe("C:/repo/libs/x");
    expect(submoduleFolder("C:/repo", "libs/x")).toBe("C:/repo/libs/x");
  });
});

describe("releaseFolder", () => {
  it("drops exactly the shells under the folder before the first await", async () => {
    const inside = host("C:/wt/feat");
    const variant = host("c:\\WT\\Feat\\sub");
    const sibling = host("C:/wt/feat-2");
    for (const s of [inside, variant, sibling]) launchSessionShell(s, []);
    const ids = [inside, variant].map((s) => shellPtyId(s.id, tokenOf(s.id)));
    const siblingRecord = shellOf(sibling.id);

    const released = releaseFolder("C:/wt/feat");
    expect(shellOf(inside.id)).toBeUndefined();
    expect(shellOf(variant.id)).toBeUndefined();
    expect(shellOf(sibling.id)).toBe(siblingRecord);
    expect(consumeShellFocusRequest(inside.id)).toBe(false);
    await released;

    expect(releaseTaskRunsUnder).toHaveBeenCalledTimes(1);
    expect(releaseTaskRunsUnder).toHaveBeenCalledWith("C:/wt/feat");
    expect(vi.mocked(disposeTerminalSession).mock.calls).toEqual(
      ids.map((id) => [id]),
    );
    expect(disposeTerminalSessionsUnder).not.toHaveBeenCalled();
    expect(forgetTaskRunsUnder).not.toHaveBeenCalled();
  });

  it("stays pending until every shell disposal resolves", async () => {
    const s = host("C:/wt/feat");
    launchSessionShell(s, []);
    const dispose = deferred();
    vi.mocked(disposeTerminalSession).mockReturnValueOnce(dispose.promise);
    const released = releaseFolder("C:/wt/feat");
    expect(await state(released)).toBe("pending");
    dispose.resolve();
    expect(await state(released)).toBe("resolved");
  });

  it("stays pending until the task release resolves", async () => {
    const release = deferred();
    vi.mocked(releaseTaskRunsUnder).mockReturnValueOnce(release.promise);
    const released = releaseFolder("C:/wt/feat");
    expect(await state(released)).toBe("pending");
    release.resolve();
    expect(await state(released)).toBe("resolved");
  });

  it("rejects when the task release or a disposal rejects", async () => {
    const error = new Error("still running");
    vi.mocked(releaseTaskRunsUnder).mockRejectedValueOnce(error);
    await expect(releaseFolder("C:/wt/feat")).rejects.toBe(error);

    const s = host("C:/wt/feat");
    launchSessionShell(s, []);
    vi.mocked(disposeTerminalSession).mockRejectedValueOnce(error);
    await expect(releaseFolder("C:/wt/feat")).rejects.toBe(error);
  });
});

describe("forgetFolder", () => {
  it("forgets the task runs, then sweeps the folder's terminals", async () => {
    const forget = deferred();
    vi.mocked(forgetTaskRunsUnder).mockReturnValueOnce(forget.promise);
    const forgotten = forgetFolder("C:/wt/feat");
    expect(forgetTaskRunsUnder).toHaveBeenCalledWith("C:/wt/feat");
    await state(forgotten);
    expect(disposeTerminalSessionsUnder).not.toHaveBeenCalled();
    forget.resolve();
    await forgotten;
    expect(disposeTerminalSessionsUnder).toHaveBeenCalledWith("C:/wt/feat");
    expect(releaseTaskRunsUnder).not.toHaveBeenCalled();
  });

  it("drops the shell records under the folder before the sweep, late launches included", async () => {
    const inside = host("C:/wt/feat");
    const variant = host("c:\\WT\\Feat\\sub");
    const sibling = host("C:/wt/feat-2");
    for (const s of [inside, variant, sibling]) launchSessionShell(s, []);
    const siblingRecord = shellOf(sibling.id);

    const forget = deferred();
    vi.mocked(forgetTaskRunsUnder).mockReturnValueOnce(forget.promise);
    let atSweep: string[] | undefined;
    vi.mocked(disposeTerminalSessionsUnder).mockImplementationOnce(async () => {
      atSweep = Object.keys(useSessionShellsStore.getState().shells);
    });
    const forgotten = forgetFolder("C:/wt/feat");
    // Launched while the task runs are being forgotten; its focus mark is pending.
    const late = host("C:/wt/feat/nested");
    launchSessionShell(late, []);
    expect(await state(forgotten)).toBe("pending");
    expect(shellOf(late.id)).toBeDefined();

    forget.resolve();
    await forgotten;
    expect(shellOf(late.id)).toBeUndefined();
    expect(shellOf(inside.id)).toBeUndefined();
    expect(shellOf(variant.id)).toBeUndefined();
    expect(shellOf(sibling.id)).toBe(siblingRecord);
    expect(atSweep).toEqual([sibling.id]);
    expect(consumeShellFocusRequest(late.id)).toBe(false);
    expect(consumeShellFocusRequest(inside.id)).toBe(false);
    expect(consumeShellFocusRequest(sibling.id)).toBe(true);
    expect(disposeTerminalSession).not.toHaveBeenCalled();
    expect(disposeTerminalSessionsUnder).toHaveBeenCalledTimes(1);
  });
});
