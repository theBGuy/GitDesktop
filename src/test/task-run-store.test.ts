import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  attachTerminalSession,
  disposeTerminalSessionsUnder,
  stopTerminalSession,
} from "@/features/terminal/sessions";
import type { PtyEvent } from "@/lib/pty";
import type { TaskDef } from "@/lib/scripts/types";
import {
  type ActiveRun,
  dockTaskRuns,
  forgetTaskRunsUnder,
  releaseTaskRunsUnder,
  runForFolder,
  runningTaskRuns,
  taskPtyId,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

const h = vi.hoisted(() => {
  class FakeFit {
    activate = () => undefined;
    fit = vi.fn();
    dispose = () => undefined;
  }
  class FakeTerminal {
    element: HTMLElement | undefined = undefined;
    cols: number;
    rows: number;
    constructor(options: { cols: number; rows: number }) {
      this.cols = options.cols;
      this.rows = options.rows;
    }
    open = vi.fn((host: HTMLElement) => {
      this.element = document.createElement("div");
      host.appendChild(this.element);
    });
    write = vi.fn();
    onData = vi.fn(() => ({ dispose: () => undefined }));
    loadAddon = vi.fn();
    focus = vi.fn();
    refresh = vi.fn();
    resize = vi.fn();
    dispose = vi.fn(() => {
      this.element?.remove();
    });
  }
  return {
    FakeTerminal,
    FakeFit,
    external: false,
    openTaskInTerminal: vi.fn(),
    repoIdentity: vi.fn(),
    pty: {
      ptyOpen: vi.fn(),
      ptyClose: vi.fn(),
      ptyWrite: vi.fn(),
      ptyResize: vi.fn(),
    },
  };
});

vi.mock("@/lib/pty", () => h.pty);
// The real registry runs; the stop entry point is only counted.
vi.mock("@/features/terminal/sessions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/terminal/sessions")>();
  return {
    ...actual,
    stopTerminalSession: vi.fn(actual.stopTerminalSession),
  };
});
vi.mock("@xterm/xterm", () => ({ Terminal: h.FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: h.FakeFit }));
vi.mock("@/lib/scripts/launch", () => ({
  get TASKS_USE_EXTERNAL_TERMINAL() {
    return h.external;
  },
  openTaskInTerminal: h.openTaskInTerminal,
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: h.repoIdentity,
}));

const ROOT = "C:/Repos";
const A = "C:/Repos/A";
const B = "C:/Repos/B";
const C = "C:/Repos/C";
const WT = "C:/Repos/A/.worktrees/wt1";
const A2 = "C:/Repos/A-2";

let taskSeq = 0;
function task(over: Partial<TaskDef> = {}): TaskDef {
  taskSeq++;
  return {
    id: `t${taskSeq}`,
    name: `Task ${taskSeq}`,
    description: "",
    interpreter: "bash",
    source: { kind: "inline", body: "echo hi" },
    args: "",
    argDocs: [],
    confirmBeforeRun: false,
    scope: "global",
    runConfirmedIn: [],
    ...over,
  };
}

function fileTask(confirmedIn: string[] = []): TaskDef {
  return task({
    source: { kind: "file", path: "run.sh" },
    runConfirmedIn: confirmedIn,
  });
}

const store = () => useTaskRunStore.getState();
const runIn = (folder: string | null) => runForFolder(store(), folder);

function open(folder: string | null, tab: "tasks" | "changes" = "tasks") {
  useUiStore.setState({
    view: folder === null ? "welcome" : "repo",
    repoPath: folder,
    repoName: folder === null ? null : `name-${folder.slice(-2)}`,
    repoTab: tab,
  });
}

/** Opens `folder` and runs a confirm-off inline task there. */
async function startIn(
  folder: string,
  t: TaskDef = task(),
): Promise<ActiveRun> {
  open(folder);
  await store().request(t);
  const run = runIn(folder);
  if (!run) throw new Error(`no run in ${folder}`);
  return run;
}

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const CLOSE_FAILED = { kind: "io", message: "close failed" };

async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

function exitEvent(run: ActiveRun, code: number | null) {
  const call = h.pty.ptyOpen.mock.calls.find((c) => c[0] === taskPtyId(run));
  if (!call) throw new Error(`no ptyOpen for ${taskPtyId(run)}`);
  (call[2] as (e: PtyEvent) => void)({ type: "exit", code });
}

/** Whether the registry still shows the run's session: an attach of a
 *  disposed or forgotten id leaves its host empty. */
async function sessionShows(run: ActiveRun): Promise<boolean> {
  await settle();
  const el = document.createElement("div");
  document.body.appendChild(el);
  const detach = attachTerminalSession(taskPtyId(run), el);
  const shows = el.childElementCount > 0;
  detach();
  el.remove();
  return shows;
}

const closedIds = () => h.pty.ptyClose.mock.calls.map((c) => c[0]);

beforeEach(() => {
  vi.clearAllMocks();
  h.external = false;
  h.pty.ptyOpen.mockImplementation(async () => undefined);
  h.pty.ptyClose.mockImplementation(async () => undefined);
  h.pty.ptyWrite.mockImplementation(async () => undefined);
  h.pty.ptyResize.mockImplementation(async () => undefined);
  h.openTaskInTerminal.mockImplementation(async () => undefined);
  h.repoIdentity.mockImplementation(async (p: string) => `id:${p}`);
  open(A);
  useTaskRunStore.setState({ runs: {}, pending: null });
});

afterEach(async () => {
  await forgetTaskRunsUnder(ROOT);
  await disposeTerminalSessionsUnder(ROOT);
  document.body.replaceChildren();
  expect(unmockedCommands).toEqual([]);
});

describe("task run slots", () => {
  it("keys a run on its folder in any spelling", async () => {
    const run = await startIn("C:\\Repos\\A");
    expect(runIn("c:/repos/a/")).toBe(run);
    expect(runIn("C:/Repos/A")).toBe(run);
    expect(runIn(B)).toBeNull();
    expect(runIn(null)).toBeNull();
  });

  it("never reuses a token across folders", async () => {
    const a = await startIn(A);
    const b = await startIn(B);
    expect(a.token).not.toBe(b.token);
    expect(taskPtyId(a)).not.toBe(taskPtyId(b));
  });

  it("starts the run in its folder with the dialog's arguments", async () => {
    open(A);
    useUiStore.setState({ repoName: "Alpha" });
    const t = task({ confirmBeforeRun: true, interpreter: "node" });
    await store().request(t);
    expect(store().pending).toEqual({
      task: t,
      reason: "confirm",
      firstRun: false,
      folder: A,
      repoName: "Alpha",
    });
    store().confirmPending("--x 'a b'");
    const run = runIn(A);
    expect(run).toMatchObject({
      task: t,
      args: "--x 'a b'",
      status: "running",
      code: null,
      folder: A,
      repoName: "Alpha",
      seen: true,
    });
    expect(typeof run?.startedAt).toBe("number");
    expect(store().pending).toBeNull();
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    expect(h.pty.ptyOpen.mock.calls[0][0]).toBe(taskPtyId(run as ActiveRun));
    expect(h.pty.ptyOpen.mock.calls[0][1]).toEqual({
      kind: "task",
      cwd: A,
      ports: [],
      interpreter: "node",
      body: "echo hi",
      path: undefined,
      args: ["--x", "a b"],
      cols: 80,
      rows: 24,
    });
    expect(useUiStore.getState().repoTab).toBe("tasks");
  });

  it("does nothing with no repository open", async () => {
    open(null);
    await store().request(task());
    expect(store().pending).toBeNull();
    expect(store().runs).toEqual({});
    expect(h.pty.ptyOpen).not.toHaveBeenCalled();
  });

  it("a task running in A does not prompt in B", async () => {
    const a = await startIn(A);
    open(B);
    await store().request(task());
    expect(useTaskRunStore.getState().pending).toBeNull();
    expect(runIn(B)?.status).toBe("running");
    expect(runIn(A)).toBe(a);
  });

  it("asks to replace a task still running in the same folder", async () => {
    await startIn(A);
    const next = task();
    await store().request(next);
    expect(store().pending).toMatchObject({
      task: next,
      reason: "replace",
      folder: A,
    });
  });

  it("a rerun asked for A while B is open starts in A", async () => {
    const a = await startIn(A);
    exitEvent(a, 0);
    open(B, "changes");
    store().rerun(A);
    expect(h.pty.ptyOpen.mock.lastCall?.[1].cwd).toBe(A);
    const again = runIn(A);
    expect(again?.token).not.toBe(a.token);
    expect(again?.task).toBe(a.task);
    expect(runIn(B)).toBeNull();
    expect(useUiStore.getState().repoTab).toBe("changes");
  });

  it("a run keeps going across a switch and a close to Welcome", async () => {
    const a = await startIn(A);
    open(B);
    open(null);
    await settle();
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
    expect(runIn(A)).toBe(a);
    expect(a.status).toBe("running");
  });

  it("a repository switch clears the run dialog and keeps every run", async () => {
    await startIn(A);
    await store().request(task({ confirmBeforeRun: true }));
    expect(store().pending).not.toBeNull();
    const runs = store().runs;
    open(B);
    expect(store().pending).toBeNull();
    expect(store().runs).toBe(runs);
  });

  it("asks once before a file task's first run here", async () => {
    await store().request(fileTask());
    expect(store().pending).toMatchObject({
      reason: "confirm",
      firstRun: true,
      folder: A,
    });
  });

  it("a repository switch during the first-run lookup starts nothing", async () => {
    const lookup = deferred<string>();
    h.repoIdentity.mockReturnValue(lookup.promise);
    const asked = store().request(fileTask());
    open(B);
    lookup.resolve("id:A");
    await asked;
    expect(store().pending).toBeNull();
    expect(store().runs).toEqual({});
    expect(h.pty.ptyOpen).not.toHaveBeenCalled();
  });

  it("a second request during the first-run lookup asks to replace", async () => {
    const lookup = deferred<string>();
    h.repoIdentity.mockReturnValue(lookup.promise);
    const t = fileTask([A]);
    const first = store().request(t);
    const second = store().request(t);
    lookup.resolve("id:A");
    await Promise.all([first, second]);
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    expect(store().pending).toMatchObject({ reason: "replace", folder: A });
  });

  it("ignores a replaced run's late exit", async () => {
    const first = await startIn(A);
    await store().request(task());
    store().confirmPending("");
    const second = runIn(A);
    expect(second?.token).not.toBe(first.token);
    store().markExited(A, first.token, 5);
    expect(runIn(A)).toBe(second);
    await settle();
    expect(closedIds()).toEqual([taskPtyId(first)]);
  });
});

describe("seen", () => {
  it("a run that exits while its Tasks tab shows is seen", async () => {
    const a = await startIn(A);
    exitEvent(a, 0);
    expect(runIn(A)).toMatchObject({ status: "exited", code: 0, seen: true });
    expect(dockTaskRuns(store())).toEqual([]);
  });

  it("a run that exits on another tab is unseen until its Tasks tab shows", async () => {
    const a = await startIn(A);
    useUiStore.setState({ repoTab: "changes" });
    exitEvent(a, 2);
    expect(runIn(A)).toMatchObject({ status: "exited", code: 2, seen: false });
    expect(dockTaskRuns(store()).map((r) => r.folder)).toEqual([A]);
    useUiStore.getState().setRepoTab("tasks");
    expect(runIn(A)?.seen).toBe(true);
  });

  it("Settings over the repository counts as not showing", async () => {
    const a = await startIn(A);
    useUiStore.setState({ view: "settings" });
    exitEvent(a, 1);
    expect(runIn(A)?.seen).toBe(false);
    useUiStore.setState({ view: "repo" });
    expect(runIn(A)?.seen).toBe(true);
  });

  it("another folder's Tasks tab is not showing; returning to this one is", async () => {
    const a = await startIn(A);
    open(B);
    exitEvent(a, null);
    expect(runIn(A)?.seen).toBe(false);
    open(A);
    expect(runIn(A)?.seen).toBe(true);
  });

  it("dismiss marks a run seen", async () => {
    const a = await startIn(A);
    open(B);
    exitEvent(a, 0);
    store().dismiss("c:\\repos\\a");
    expect(runIn(A)?.seen).toBe(true);
    expect(dockTaskRuns(store())).toEqual([]);
  });
});

describe("stop, clear, release and forget", () => {
  it("a Stop the user pressed leaves no dock row", async () => {
    const a = await startIn(A);
    useUiStore.setState({ repoTab: "changes" });
    await store().stop(A);
    exitEvent(a, null);
    expect(dockTaskRuns(store())).toEqual([]);
    expect(runIn(A)?.seen).toBe(true);
    expect(runIn(A)?.code).toBeNull();
  });

  it("a run that exits by itself with no Stop stays in the dock", async () => {
    const a = await startIn(A);
    useUiStore.setState({ repoTab: "changes" });
    exitEvent(a, null);
    expect(dockTaskRuns(store()).map((r) => r.token)).toEqual([a.token]);
    expect(runIn(A)?.seen).toBe(false);
  });

  it("a second Stop press while stopping issues nothing", async () => {
    const close = deferred();
    h.pty.ptyClose.mockReturnValue(close.promise);
    const a = await startIn(A);
    expect(runIn(A)?.stopping).toBe(false);
    await settle();
    const first = store().stop(A);
    expect(runIn(A)?.stopping).toBe(true);
    const second = store().stop(A);
    await settle();
    expect(stopTerminalSession).toHaveBeenCalledTimes(1);
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(1);
    expect(closedIds()).toEqual([taskPtyId(a)]);
    close.resolve();
    await Promise.all([first, second]);
    expect(runIn(A)).toMatchObject({ status: "running", stopping: true });
    exitEvent(a, null);
    expect(runIn(A)).toMatchObject({
      status: "exited",
      code: null,
      stopping: false,
      seen: true,
    });
  });

  it("stops one folder's run and leaves another folder's alone", async () => {
    const close = deferred();
    h.pty.ptyClose.mockReturnValue(close.promise);
    const a = await startIn(A);
    await startIn(B);
    const stopped = store().stop(A);
    expect(runIn(A)?.stopping).toBe(true);
    expect(runIn(B)?.stopping).toBe(false);
    close.resolve();
    await stopped;
    exitEvent(a, null);
    expect(runIn(B)).toMatchObject({ status: "running", stopping: false });
  });

  it.each([
    ["before", true],
    ["after", false],
  ])(
    "an exit landing %s the close resolves ends stopping",
    async (_n, early) => {
      const close = deferred();
      h.pty.ptyClose.mockReturnValue(close.promise);
      const a = await startIn(A);
      const stopped = store().stop(A);
      await settle();
      if (early) exitEvent(a, null);
      close.resolve();
      await stopped;
      if (!early) {
        expect(runIn(A)).toMatchObject({ status: "running", stopping: true });
        exitEvent(a, null);
      }
      expect(runIn(A)).toMatchObject({ status: "exited", stopping: false });
    },
  );

  it("a failed close gives the Stop back with a toast, and a later Stop closes afresh", async () => {
    const error = vi.spyOn(toast, "error");
    h.pty.ptyClose.mockImplementationOnce(() => Promise.reject(CLOSE_FAILED));
    const a = await startIn(A, task({ name: "build" }));
    await expect(store().stop(A)).resolves.toBeUndefined();
    expect(runIn(A)).toMatchObject({ status: "running", stopping: false });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toBe("Couldn't stop “build”");
    const again = store().stop(A);
    expect(runIn(A)?.stopping).toBe(true);
    await again;
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(2);
    expect(closedIds()).toEqual([taskPtyId(a), taskPtyId(a)]);
    expect(error).toHaveBeenCalledTimes(1);
    // The give-back dropped the pressed mark; the second press set it again.
    useUiStore.setState({ repoTab: "changes" });
    exitEvent(a, null);
    expect(runIn(A)?.seen).toBe(true);
    error.mockRestore();
  });

  it("a failed close after the run exited changes nothing and toasts nothing", async () => {
    const error = vi.spyOn(toast, "error");
    const close = deferred();
    h.pty.ptyClose.mockReturnValue(close.promise);
    const a = await startIn(A);
    const stopped = store().stop(A);
    await settle();
    exitEvent(a, null);
    close.reject(CLOSE_FAILED);
    await stopped;
    expect(runIn(A)).toMatchObject({ status: "exited", stopping: false });
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it.each([
    ["a rerun", () => store().rerun(A)],
    [
      "a confirmed replace",
      async () => {
        await store().request(task());
        store().confirmPending("");
      },
    ],
  ])(
    "%s while stopping starts a fresh run the old close's failure never touches",
    async (_n, replace) => {
      const error = vi.spyOn(toast, "error");
      const close = deferred();
      h.pty.ptyClose.mockReturnValueOnce(close.promise);
      const a = await startIn(A);
      await settle();
      const stopped = store().stop(A);
      expect(runIn(A)?.stopping).toBe(true);
      await replace();
      const next = runIn(A);
      expect(next?.token).not.toBe(a.token);
      expect(next).toMatchObject({ status: "running", stopping: false });
      close.reject(CLOSE_FAILED);
      await stopped;
      expect(runIn(A)).toBe(next);
      expect(error).not.toHaveBeenCalled();
      error.mockRestore();
    },
  );

  it("Stop without a running run closes nothing", async () => {
    const a = await startIn(A);
    exitEvent(a, 0);
    await store().stop(A);
    await store().stop(B);
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
  });

  it("clear disposes the session and removes the run", async () => {
    const a = await startIn(A);
    exitEvent(a, 0);
    store().clear(A);
    expect(runIn(A)).toBeNull();
    expect(await sessionShows(a)).toBe(false);
  });

  it("a released run stays as a stopped, unseen run", async () => {
    const a = await startIn(A);
    useUiStore.setState({ repoTab: "changes" });
    await releaseTaskRunsUnder(A);
    expect(runForFolder(useTaskRunStore.getState(), A)).not.toBeNull();
    const released = runIn(A);
    expect(released).toMatchObject({
      status: "exited",
      code: null,
      seen: false,
    });
    expect(dockTaskRuns(store())).toEqual([released]);
    expect(runningTaskRuns(store())).toEqual([]);
    expect(await sessionShows(a)).toBe(true);
    exitEvent(a, null);
    expect(runIn(A)).toBe(released);
  });

  it("release marks its runs stopping before the close, then exited", async () => {
    const close = deferred();
    h.pty.ptyClose.mockReturnValue(close.promise);
    await startIn(A);
    const sibling = await startIn(A2);
    await settle();
    const released = releaseTaskRunsUnder(A);
    expect(runIn(A)).toMatchObject({ status: "running", stopping: true });
    expect(runIn(A2)).toBe(sibling);
    close.resolve();
    await released;
    expect(runIn(A)).toMatchObject({
      status: "exited",
      code: null,
      stopping: false,
    });
  });

  it("release stops only running runs under the folder, nested worktree included", async () => {
    const wt = await startIn(WT);
    exitEvent(wt, 0);
    const wtExited = runIn(WT);
    const a = await startIn(A);
    const sibling = await startIn(A2);
    await releaseTaskRunsUnder(A);
    expect(closedIds()).toEqual([taskPtyId(a)]);
    expect(runIn(A)).toMatchObject({ status: "exited", code: null });
    expect(runIn(WT)).toBe(wtExited);
    expect(runIn(A2)).toBe(sibling);
    expect(sibling.status).toBe("running");
  });

  it("forget drops the records and disposes the sessions", async () => {
    const a = await startIn(A);
    const wt = await startIn(WT);
    const sibling = await startIn(A2);
    await forgetTaskRunsUnder(A);
    expect(runIn(A)).toBeNull();
    expect(runIn(WT)).toBeNull();
    expect(runIn(A2)).toBe(sibling);
    expect(closedIds().sort()).toEqual([taskPtyId(a), taskPtyId(wt)].sort());
    expect(await sessionShows(a)).toBe(false);
    expect(await sessionShows(sibling)).toBe(true);
  });

  it("release then forget leaves nothing under the folder", async () => {
    await startIn(A);
    await startIn(WT);
    const sibling = await startIn(A2);
    await releaseTaskRunsUnder(A);
    await forgetTaskRunsUnder(A);
    expect(Object.values(store().runs)).toEqual([sibling]);
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(2);
  });
});

describe("run lists", () => {
  it("orders by start across three folders and keeps one array per runs object", async () => {
    await startIn(C);
    const a = await startIn(A);
    await startIn(B);
    const running = runningTaskRuns(store());
    expect(running.map((r) => r.folder)).toEqual([C, A, B]);
    expect(runningTaskRuns(store())).toBe(running);
    exitEvent(a, 0);
    const dock = dockTaskRuns(store());
    expect(dock.map((r) => r.folder)).toEqual([C, A, B]);
    expect(dockTaskRuns(store())).toBe(dock);
    expect(runningTaskRuns(store()).map((r) => r.folder)).toEqual([C, B]);
  });
});

describe("DEV hand-off", () => {
  it("hands the run to an external terminal with no run record", async () => {
    h.external = true;
    const t = task({ args: "--flag" });
    await store().request(t);
    expect(h.openTaskInTerminal).toHaveBeenCalledWith(t, A, "--flag");
    expect(store().runs).toEqual({});
    expect(h.pty.ptyOpen).not.toHaveBeenCalled();
  });
});
