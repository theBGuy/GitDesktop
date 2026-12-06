import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  consumeShellFocusRequest,
  endSessionShell,
  holdFolder,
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
  closeLeftoverTerminals,
  disposeTerminalSession,
  disposeTerminalSessionsUnder,
  refuseHeldStart,
  requestTerminalFocus,
  type StopResult,
  startTerminalSession,
  stopTerminalSession,
} from "@/features/terminal/sessions";
import { stopTestContainer } from "@/lib/ai/sandbox";
import type { TaskDef } from "@/lib/scripts/types";
import {
  type ActiveRun,
  forgetTaskRuns,
  forgetTaskRunsUnder,
  releaseTaskRunsUnder,
} from "@/lib/stores/taskRun";
import { toastError } from "@/lib/toast";

// The page-load close-all is the one invoke this module reaches.
vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return {
    ...actual,
    invoke: vi.fn((cmd: string, args?: Record<string, unknown>) =>
      cmd === "pty_close_all" ? Promise.resolve() : actual.invoke(cmd, args),
    ),
  };
});
// `isWindows` is read once at import, and jsdom's empty platform reads as
// neither: these cases spell Windows folders with backslashes.
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return true;
  },
}));
// The page-load latch is real (it latches in the first beforeEach); a case
// stubs one answer to reach its pending or failed arm.
vi.mock("@/features/terminal/sessions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/terminal/sessions")>();
  return {
    ...actual,
    closeLeftoverTerminals: vi.fn(actual.closeLeftoverTerminals),
    startTerminalSession: vi.fn(() => true),
    attachTerminalSession: vi.fn(() => () => undefined),
    stopTerminalSession: vi.fn(async () => ({ ok: true as const })),
    disposeTerminalSession: vi.fn(async () => undefined),
    disposeTerminalSessionsUnder: vi.fn(async () => undefined),
    requestTerminalFocus: vi.fn(),
  };
});
vi.mock("@/lib/stores/taskRun", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/stores/taskRun")>()),
  releaseTaskRunsUnder: vi.fn(async () => ({ runs: [], failed: [] })),
  forgetTaskRunsUnder: vi.fn(async () => undefined),
  forgetTaskRuns: vi.fn(async () => undefined),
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

beforeEach(async () => {
  // A stubbed answer a failing case left unspent never reaches the next case.
  vi.mocked(closeLeftoverTerminals).mockReset();
  // A release's snapshot outlives its test until a forget consumes it.
  const held = await holdFolder("C:/wt/feat");
  await held.forget();
  held.done();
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
  it("drops the record at once, stops, then resolves after the dispose", async () => {
    const s = host();
    launchSessionShell(s, []);
    const id = shellPtyId(s.id, tokenOf(s.id));
    const dispose = deferred();
    vi.mocked(disposeTerminalSession).mockReturnValueOnce(dispose.promise);
    const ended = endSessionShell(s.id);
    expect(shellOf(s.id)).toBeUndefined();
    expect(consumeShellFocusRequest(s.id)).toBe(false);
    expect(stopTerminalSession).toHaveBeenCalledWith(id);
    expect(await state(ended)).toBe("pending");
    expect(disposeTerminalSession).toHaveBeenCalledWith(id);
    dispose.resolve();
    expect(await state(ended)).toBe("resolved");
  });

  it("gives the record back and rejects when the close fails", async () => {
    const s = host();
    launchSessionShell(s, []);
    const record = shellOf(s.id);
    vi.mocked(stopTerminalSession).mockResolvedValueOnce({
      ok: false,
      error: new Error("The process didn't exit within 5 seconds."),
    });
    await expect(endSessionShell(s.id)).rejects.toThrow(
      "Couldn't stop the terminal: The process didn't exit within 5 seconds.",
    );
    expect(shellOf(s.id)).toBe(record);
    expect(disposeTerminalSession).not.toHaveBeenCalled();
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
  it("stops exactly the shells under the folder and keeps every record", async () => {
    const inside = host("C:/wt/feat");
    const variant = host("c:\\WT\\Feat\\sub");
    const sibling = host("C:/wt/feat-2");
    for (const s of [inside, variant, sibling]) launchSessionShell(s, []);
    const ids = [inside, variant].map((s) => shellPtyId(s.id, tokenOf(s.id)));
    const before = useSessionShellsStore.getState().shells;

    (await releaseFolder("C:/wt/feat")).done();

    expect(useSessionShellsStore.getState().shells).toBe(before);
    expect(releaseTaskRunsUnder).toHaveBeenCalledTimes(1);
    expect(releaseTaskRunsUnder).toHaveBeenCalledWith("C:/wt/feat");
    expect(vi.mocked(stopTerminalSession).mock.calls).toEqual(
      ids.map((id) => [id]),
    );
    expect(disposeTerminalSession).not.toHaveBeenCalled();
    expect(disposeTerminalSessionsUnder).not.toHaveBeenCalled();
  });

  it("stays pending until every shell stop and the task release settle", async () => {
    const s = host("C:/wt/feat");
    launchSessionShell(s, []);
    const stop = deferred<{ ok: true }>();
    vi.mocked(stopTerminalSession).mockReturnValueOnce(stop.promise);
    const release = deferred<{ runs: ActiveRun[]; failed: [] }>();
    vi.mocked(releaseTaskRunsUnder).mockReturnValueOnce(release.promise);
    const released = releaseFolder("C:/wt/feat");
    expect(await state(released)).toBe("pending");
    stop.resolve({ ok: true });
    expect(await state(released)).toBe("pending");
    release.resolve({ runs: [], failed: [] });
    expect(await state(released)).toBe("resolved");
    (await released).done();
  });

  it("rejects naming what kept running, with the first failure's text", async () => {
    const build = run("C:/wt/feat", "build", 1);
    const lint = run("C:/wt/feat/sub", "lint", 2);
    vi.mocked(releaseTaskRunsUnder).mockResolvedValueOnce({
      runs: [build, lint],
      failed: [
        {
          run: build,
          error: new Error("The process didn't exit within 5 seconds."),
        },
        { run: lint, error: new Error("second") },
      ],
    });
    const s = host("C:/wt/feat");
    launchSessionShell(s, []);
    vi.mocked(stopTerminalSession).mockResolvedValueOnce({
      ok: false,
      error: new Error("third"),
    });
    await expect(releaseFolder("C:/wt/feat")).rejects.toThrow(
      "Couldn't stop “build”, “lint”, the terminal: The process didn't exit within 5 seconds.",
    );
    expect(shellOf(s.id)).toBeDefined();
    // A failed release hands out no handle, so its hold lifts with the reject.
    const fresh = host("C:/wt/feat/nested");
    launchSessionShell(fresh, []);
    expect(shellOf(fresh.id)).toBeDefined();
  });

  it("holds launches and restarts under the folder until the handle's done", async () => {
    const running = host("C:/wt/feat");
    launchSessionShell(running, []);
    const fresh = host("C:/wt/feat/nested");
    const elsewhere = host("C:/wt/other");
    const release = deferred<{ runs: ActiveRun[]; failed: [] }>();
    vi.mocked(releaseTaskRunsUnder).mockReturnValueOnce(release.promise);
    vi.mocked(startTerminalSession).mockClear();
    const released = releaseFolder("C:/wt/feat");

    launchSessionShell(fresh, []);
    restartSessionShell(running);
    launchSessionShell(elsewhere, []);
    expect(shellOf(fresh.id)).toBeUndefined();
    expect(vi.mocked(startTerminalSession).mock.calls).toHaveLength(1);
    expect(vi.mocked(startTerminalSession).mock.calls[0][1].cwd).toBe(
      "C:/wt/other",
    );

    release.resolve({ runs: [], failed: [] });
    const handle = await released;
    // Still held while the caller's delete or move runs.
    launchSessionShell(fresh, []);
    expect(shellOf(fresh.id)).toBeUndefined();
    handle.done();
    handle.done();
    launchSessionShell(fresh, []);
    expect(shellOf(fresh.id)).toBeDefined();
  });
});

describe("holdFolder's forget", () => {
  it("held, not released: forgets the task runs, then sweeps the folder's terminals", async () => {
    const forget = deferred();
    vi.mocked(forgetTaskRunsUnder).mockReturnValueOnce(forget.promise);
    const handle = await holdFolder("C:/wt/feat");
    const forgotten = handle.forget();
    expect(forgetTaskRunsUnder).toHaveBeenCalledWith("C:/wt/feat");
    await state(forgotten);
    expect(disposeTerminalSessionsUnder).not.toHaveBeenCalled();
    forget.resolve();
    await forgotten;
    handle.done();
    expect(disposeTerminalSessionsUnder).toHaveBeenCalledWith("C:/wt/feat");
    expect(releaseTaskRunsUnder).not.toHaveBeenCalled();
    expect(stopTerminalSession).not.toHaveBeenCalled();
  });

  it("held, not released: drops the shell records under the folder before the sweep, late launches included", async () => {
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
    // Lifted first, so the late launch below isn't refused by the hold.
    const handle = await holdFolder("C:/wt/feat");
    handle.done();
    const forgotten = handle.forget();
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

  it("a release handle's forget drops what it covered and never a shell launched since", async () => {
    const inside = host("C:/wt/feat");
    launchSessionShell(inside, []);
    const insideId = shellPtyId(inside.id, tokenOf(inside.id));
    const build = run("C:/wt/feat", "build", 7);
    vi.mocked(releaseTaskRunsUnder).mockResolvedValueOnce({
      runs: [build],
      failed: [],
    });
    const handle = await releaseFolder("C:/wt/feat");
    handle.done();
    const late = host("C:/wt/feat/nested");
    launchSessionShell(late, []);

    await handle.forget();
    expect(forgetTaskRuns).toHaveBeenCalledWith([build]);
    expect(forgetTaskRunsUnder).not.toHaveBeenCalled();
    expect(disposeTerminalSessionsUnder).not.toHaveBeenCalled();
    expect(vi.mocked(disposeTerminalSession).mock.calls).toEqual([[insideId]]);
    expect(shellOf(inside.id)).toBeUndefined();
    expect(shellOf(late.id)).toBeDefined();
  });
});

describe("the page-load close", () => {
  const LEFTOVER = { kind: "command", message: "pty table busy" };
  const REJECTION =
    "Couldn't stop terminals left running from before the app reloaded: pty table busy";
  const failed = { ok: false as const, error: LEFTOVER };

  it("a failed one rejects the release, lifts its hold and stops nothing; the next release retries", async () => {
    launchSessionShell(host("C:/wt/feat"), []);
    vi.mocked(closeLeftoverTerminals).mockResolvedValueOnce(failed);
    const refused = releaseFolder("C:/wt/feat");
    // A handle handed out anyway is lifted, so its hold never reaches a later case.
    refused.then(
      (h) => h.done(),
      () => undefined,
    );
    await expect(refused).rejects.toThrow(REJECTION);
    expect(refuseHeldStart("C:/wt/feat", "the terminal")).toBe(false);
    expect(releaseTaskRunsUnder).not.toHaveBeenCalled();
    expect(stopTerminalSession).not.toHaveBeenCalled();

    const handle = await releaseFolder("C:/wt/feat");
    expect(closeLeftoverTerminals).toHaveBeenCalledTimes(2);
    expect(releaseTaskRunsUnder).toHaveBeenCalledWith("C:/wt/feat");
    expect(stopTerminalSession).toHaveBeenCalledTimes(1);
    handle.done();
  });

  it("holdFolder holds nothing while it runs, and holds once it succeeded", async () => {
    const attempt = deferred<StopResult>();
    vi.mocked(closeLeftoverTerminals).mockReturnValueOnce(attempt.promise);
    const held = holdFolder("C:/wt/feat");
    expect(await state(held)).toBe("pending");
    expect(refuseHeldStart("C:/wt/feat/sub", "the terminal")).toBe(false);
    attempt.resolve({ ok: true });
    const handle = await held;
    expect(refuseHeldStart("C:/wt/feat/sub", "the terminal")).toBe(true);
    handle.done();
    expect(refuseHeldStart("C:/wt/feat/sub", "the terminal")).toBe(false);
    expect(releaseTaskRunsUnder).not.toHaveBeenCalled();
    expect(stopTerminalSession).not.toHaveBeenCalled();
  });

  it("holdFolder rejects without a hold when it fails, and a later hold retries it", async () => {
    vi.mocked(closeLeftoverTerminals).mockResolvedValueOnce(failed);
    await expect(holdFolder("C:/wt/feat")).rejects.toThrow(REJECTION);
    expect(refuseHeldStart("C:/wt/feat", "the terminal")).toBe(false);
    const handle = await holdFolder("C:/wt/feat");
    expect(closeLeftoverTerminals).toHaveBeenCalledTimes(2);
    expect(refuseHeldStart("C:/wt/feat", "the terminal")).toBe(true);
    handle.done();
  });
});

describe("a shell start under a held folder", () => {
  const HELD =
    "Can't open the terminal while its folder is being removed or moved.";

  it("a launch toasts the open refusal and starts nothing", async () => {
    const error = vi.spyOn(toast, "error").mockImplementation(() => 0);
    const handle = await holdFolder("C:/wt/feat");
    try {
      const s = host("C:/wt/feat/sub");
      launchSessionShell(s, []);
      expect(error.mock.calls).toEqual([[HELD]]);
      expect(startTerminalSession).not.toHaveBeenCalled();
      expect(shellOf(s.id)).toBeUndefined();
    } finally {
      handle.done();
      error.mockRestore();
    }
  });

  it("a restart toasts the open refusal, starts nothing and keeps the shell", async () => {
    const s = host("C:/wt/feat/sub");
    launchSessionShell(s, []);
    const record = shellOf(s.id);
    vi.clearAllMocks();
    const error = vi.spyOn(toast, "error").mockImplementation(() => 0);
    const handle = await holdFolder("C:/wt/feat");
    try {
      restartSessionShell(s);
      expect(error.mock.calls).toEqual([[HELD]]);
      expect(startTerminalSession).not.toHaveBeenCalled();
      expect(disposeTerminalSession).not.toHaveBeenCalled();
      expect(shellOf(s.id)).toBe(record);
    } finally {
      handle.done();
      error.mockRestore();
    }
  });
});
