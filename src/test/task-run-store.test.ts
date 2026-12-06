import { toast } from "sonner";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { releaseFolder } from "@/features/terminal/session-shells";
import {
  attachTerminalSession,
  closeLeftoverTerminals,
  disposeTerminalSession,
  disposeTerminalSessionsUnder,
  holdFolderStarts,
  requestTerminalFocus,
  stopTerminalSession,
} from "@/features/terminal/sessions";
import { appAnnouncementSnapshot } from "@/lib/app-announce";
import type { PtyEvent } from "@/lib/pty";
import type { TaskDef } from "@/lib/scripts/types";
import {
  type ActiveRun,
  dockTaskRuns,
  forgetTaskRuns,
  holdExitAnnouncements,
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
vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return {
    ...actual,
    invoke: vi.fn((cmd: string, args?: Record<string, unknown>) =>
      cmd === "pty_close_all" ? Promise.resolve() : actual.invoke(cmd, args),
    ),
  };
});
// The real registry runs; the stop, dispose and focus entry points are only
// counted.
vi.mock("@/features/terminal/sessions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/terminal/sessions")>();
  return {
    ...actual,
    stopTerminalSession: vi.fn(actual.stopTerminalSession),
    disposeTerminalSession: vi.fn(actual.disposeTerminalSession),
    requestTerminalFocus: vi.fn(actual.requestTerminalFocus),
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

// The registry's first open waits on the page-load close-all; settle it once
// so every open below is sent in the step that starts it.
beforeAll(() => closeLeftoverTerminals());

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
  await forgetTaskRuns(Object.values(useTaskRunStore.getState().runs));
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
    store().rerun(A, a.token);
    await settle();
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

  it("asks before a file task's first run here, and starts a task already confirmed here directly", async () => {
    const t = fileTask();
    await store().request(t);
    expect(store().pending).toMatchObject({
      reason: "confirm",
      firstRun: true,
      folder: A,
    });
    store().confirmPending("");
    const first = runIn(A);
    expect(first?.status).toBe("running");
    exitEvent(first as ActiveRun, 0);
    // The run dialog records the confirmation on the task under the folder's
    // identity; the next request carries it.
    await store().request({ ...t, runConfirmedIn: [`id:${A}`] });
    await settle();
    expect(store().pending).toBeNull();
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(2);
    expect(runIn(A)).toMatchObject({ status: "running" });
    expect(runIn(A)?.token).not.toBe(first?.token);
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
    await settle();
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
    store().dismiss("c:\\repos\\a", a.token);
    expect(runIn(A)?.seen).toBe(true);
    expect(dockTaskRuns(store())).toEqual([]);
  });
});

describe("stop, clear, release and forget", () => {
  it("a Stop the user pressed leaves no dock row", async () => {
    const a = await startIn(A);
    useUiStore.setState({ repoTab: "changes" });
    await store().stop(A, a.token);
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
    const first = store().stop(A, a.token);
    expect(runIn(A)?.stopping).toBe(true);
    const second = store().stop(A, a.token);
    await settle();
    expect(stopTerminalSession).toHaveBeenCalledTimes(1);
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(1);
    expect(closedIds()).toEqual([taskPtyId(a)]);
    close.resolve();
    await Promise.all([first, second]);
    // The close's settle marks the run exited; its later exit changes nothing.
    expect(runIn(A)).toMatchObject({
      status: "exited",
      code: null,
      stopping: false,
      seen: true,
    });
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
    const stopped = store().stop(A, a.token);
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
    "the close's settle ends stopping, the exit landing %s it",
    async (_n, early) => {
      const close = deferred();
      h.pty.ptyClose.mockReturnValue(close.promise);
      const a = await startIn(A);
      const stopped = store().stop(A, a.token);
      await settle();
      if (early) exitEvent(a, null);
      expect(runIn(A)).toMatchObject({ status: "running", stopping: true });
      close.resolve();
      await stopped;
      expect(runIn(A)).toMatchObject({ status: "exited", stopping: false });
      if (!early) exitEvent(a, null);
      expect(runIn(A)).toMatchObject({ status: "exited", stopping: false });
    },
  );

  it("a failed close gives the Stop back with a toast, and a later Stop closes afresh", async () => {
    const error = vi.spyOn(toast, "error");
    h.pty.ptyClose.mockImplementationOnce(() => Promise.reject(CLOSE_FAILED));
    const a = await startIn(A, task({ name: "build" }));
    await expect(store().stop(A, a.token)).resolves.toBeUndefined();
    expect(runIn(A)).toMatchObject({ status: "running", stopping: false });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toBe("Couldn't stop “build”");
    // The give-back dropped the pressed mark; the second press sets it again.
    useUiStore.setState({ repoTab: "changes" });
    const again = store().stop(A, a.token);
    expect(runIn(A)?.stopping).toBe(true);
    await again;
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(2);
    expect(closedIds()).toEqual([taskPtyId(a), taskPtyId(a)]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(runIn(A)).toMatchObject({ status: "exited", seen: true });
    error.mockRestore();
  });

  it("a failed close after the exit arrived gives the Stop back and toasts once", async () => {
    const error = vi.spyOn(toast, "error");
    const close = deferred();
    h.pty.ptyClose.mockReturnValueOnce(close.promise);
    const a = await startIn(A, task({ name: "build" }));
    const stopped = store().stop(A, a.token);
    await settle();
    exitEvent(a, null);
    close.reject(CLOSE_FAILED);
    await stopped;
    expect(runIn(A)).toMatchObject({ status: "running", stopping: false });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toBe("Couldn't stop “build”");
    await store().stop(A, a.token);
    expect(closedIds()).toEqual([taskPtyId(a), taskPtyId(a)]);
    expect(runIn(A)).toMatchObject({ status: "exited", code: null });
    error.mockRestore();
  });

  it.each([
    ["a rerun", (a: ActiveRun) => store().rerun(A, a.token)],
    [
      "a confirmed replace",
      async () => {
        await store().request(task());
        store().confirmPending("");
      },
    ],
  ])(
    "%s while stopping waits on that close; its failure keeps the old run and toasts once",
    async (_n, replace) => {
      const error = vi.spyOn(toast, "error");
      const close = deferred();
      h.pty.ptyClose.mockReturnValueOnce(close.promise);
      const a = await startIn(A);
      await settle();
      const stopped = store().stop(A, a.token);
      expect(runIn(A)?.stopping).toBe(true);
      await replace(a);
      expect(runIn(A)?.token).toBe(a.token);
      close.reject(CLOSE_FAILED);
      await stopped;
      await settle();
      expect(runIn(A)).toMatchObject({
        token: a.token,
        status: "running",
        stopping: false,
      });
      expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledTimes(1);
      error.mockRestore();
    },
  );

  it("Stop without a running run closes nothing", async () => {
    const a = await startIn(A);
    exitEvent(a, 0);
    await store().stop(A, a.token);
    await store().stop(B, a.token);
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
  });

  it("clear closes the run, then disposes the session and removes the run", async () => {
    const a = await startIn(A);
    exitEvent(a, 0);
    await store().clear(A, a.token);
    expect(closedIds()).toEqual([taskPtyId(a)]);
    expect(runIn(A)).toBeNull();
    expect(await sessionShows(a)).toBe(false);
  });

  it.each([
    ["Run", (t: TaskDef) => store().request(t)],
    ["Rerun", (_t: TaskDef, a: ActiveRun) => store().rerun(A, a.token)],
  ] as const)(
    "a %s pressed while a Clear's close is in flight starts over the cleared run",
    async (_name, press) => {
      const t = task();
      const a = await startIn(A, t);
      exitEvent(a, 0);
      const close = deferred();
      h.pty.ptyClose.mockReturnValueOnce(close.promise);
      const cleared = store().clear(A, a.token);
      await press(t, a);
      expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
      close.resolve();
      await cleared;
      await settle();
      expect(closedIds()).toEqual([taskPtyId(a)]);
      expect(h.pty.ptyOpen).toHaveBeenCalledTimes(2);
      const next = runIn(A);
      expect(next).toMatchObject({ status: "running" });
      expect(next?.token).not.toBe(a.token);
      const disposals = vi
        .mocked(disposeTerminalSession)
        .mock.calls.filter(([id]) => id === taskPtyId(a));
      expect(disposals).toHaveLength(1);
      expect(await sessionShows(a)).toBe(false);
      if (next) expect(await sessionShows(next)).toBe(true);
    },
  );

  it("a Clear whose close fails keeps the run and toasts once; a later Run closes the old PTY before it opens", async () => {
    const error = vi.spyOn(toast, "error");
    const t = task({ name: "build" });
    const a = await startIn(A, t);
    exitEvent(a, 0);
    const exited = runIn(A);
    h.pty.ptyClose.mockRejectedValueOnce(CLOSE_FAILED);
    await expect(store().clear(A, a.token)).resolves.toBeUndefined();
    expect(runIn(A)).toBe(exited);
    expect(await sessionShows(a)).toBe(true);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toBe("Couldn't stop “build”");
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);

    await store().request(t);
    await settle();
    expect(closedIds()).toEqual([taskPtyId(a), taskPtyId(a)]);
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(2);
    expect(h.pty.ptyClose.mock.invocationCallOrder[1]).toBeLessThan(
      h.pty.ptyOpen.mock.invocationCallOrder[1],
    );
    expect(runIn(A)).toMatchObject({ status: "running" });
    expect(runIn(A)?.token).not.toBe(a.token);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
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

  it("release closes every run under the folder, an exited one and a nested worktree included", async () => {
    const wt = await startIn(WT);
    exitEvent(wt, 0);
    const wtExited = runIn(WT);
    const a = await startIn(A);
    const sibling = await startIn(A2);
    await releaseTaskRunsUnder(A);
    expect(closedIds().sort()).toEqual([taskPtyId(a), taskPtyId(wt)].sort());
    expect(runIn(A)).toMatchObject({ status: "exited", code: null });
    expect(runIn(WT)).toBe(wtExited);
    expect(runIn(A2)).toBe(sibling);
    expect(sibling.status).toBe("running");
  });

  it("forget drops the records and disposes the sessions", async () => {
    const a = await startIn(A);
    const wt = await startIn(WT);
    const sibling = await startIn(A2);
    await forgetTaskRuns([a, wt]);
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
    const { runs } = await releaseTaskRunsUnder(A);
    await forgetTaskRuns(runs);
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

describe("replace, release refusal, start hold and the stopped announcement", () => {
  it("Stop & run waits for the old run's close, then starts the new one", async () => {
    const old = await startIn(A);
    const close = deferred();
    h.pty.ptyClose.mockImplementationOnce(() => close.promise);
    store().rerun(A, old.token);
    expect(runIn(A)?.token).toBe(old.token);
    expect(runIn(A)?.stopping).toBe(true);
    await settle();
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    close.resolve();
    await settle();
    expect(runIn(A)?.token).not.toBe(old.token);
    expect(runIn(A)?.status).toBe("running");
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(2);
  });

  it("a failed replace keeps the old run running and starts nothing", async () => {
    const error = vi.spyOn(toast, "error");
    const old = await startIn(A);
    const t = task();
    store().request(t);
    expect(store().pending?.reason).toBe("replace");
    h.pty.ptyClose.mockRejectedValueOnce(CLOSE_FAILED);
    store().confirmPending("");
    await settle();
    expect(runIn(A)).toMatchObject({
      token: old.token,
      status: "running",
      stopping: false,
    });
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toBe(`Couldn't stop “${old.task.name}”`);
    error.mockRestore();
  });

  it("a newer request retires one still waiting on the old close", async () => {
    const old = await startIn(A);
    const close = deferred();
    h.pty.ptyClose.mockImplementationOnce(() => close.promise);
    store().rerun(A, old.token);
    const second = task();
    useTaskRunStore.setState({
      pending: {
        task: second,
        reason: "replace",
        firstRun: false,
        folder: A,
        repoName: "a",
        stopToken: old.token,
      },
    });
    store().confirmPending("");
    close.resolve();
    await settle();
    expect(runIn(A)?.task).toBe(second);
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(2);
  });

  it("a release whose close fails keeps the run running and every record", async () => {
    const run = await startIn(A);
    const other = await startIn(B);
    h.pty.ptyClose.mockRejectedValueOnce(CLOSE_FAILED);
    const release = await releaseTaskRunsUnder(A);
    expect(release.failed).toEqual([{ run, error: CLOSE_FAILED }]);
    expect(release.runs).toEqual([run]);
    expect(runIn(A)).toMatchObject({ status: "running", stopping: false });
    expect(runIn(B)?.token).toBe(other.token);
    // Stop stays usable: a press issues a fresh close.
    await store().stop(A, run.token);
    expect(closedIds()).toEqual([taskPtyId(run), taskPtyId(run)]);
  });

  it("a release marks exited only the runs whose close succeeded", async () => {
    const a = await startIn(A);
    const nested = await startIn(`${A}/sub`);
    h.pty.ptyClose.mockImplementation(async (id: string) => {
      if (id === taskPtyId(nested)) throw CLOSE_FAILED;
    });
    const release = await releaseTaskRunsUnder(A);
    expect(release.failed.map((f) => f.run)).toEqual([nested]);
    expect(runIn(A)?.status).toBe("exited");
    expect(runIn(`${A}/sub`)?.status).toBe("running");
    expect(a.token).not.toBe(nested.token);
  });

  it("refuses a start under a folder being released, then allows it", async () => {
    const { toast } = await import("sonner");
    const error = vi.spyOn(toast, "error").mockImplementation(() => 0);
    const lift = holdFolderStarts(A);
    const t = task();
    open(A);
    await store().request(t);
    expect(runIn(A)).toBeNull();
    expect(error).toHaveBeenCalledWith(
      `Can't run “${t.name}” while its folder is being removed or moved.`,
    );
    lift();
    await store().request(t);
    expect(runIn(A)?.status).toBe("running");
    error.mockRestore();
  });

  it("announces a run the user stopped once, from its close, and not its exit", async () => {
    const run = await startIn(A);
    const before = appAnnouncementSnapshot().seq;
    await store().stop(A, run.token);
    expect(appAnnouncementSnapshot().seq).toBe(before + 1);
    exitEvent(run, null);
    expect(appAnnouncementSnapshot()).toEqual({
      text: `“${run.task.name}” stopped.`,
      seq: before + 1,
    });
  });
});

describe("a run that ends on its own is announced", () => {
  /** Opens `folder` under the repository name `name` and runs `t` there. */
  async function startNamed(folder: string, name: string, t: TaskDef) {
    open(folder);
    useUiStore.setState({ repoName: name });
    await store().request(t);
    const run = runIn(folder);
    if (!run) throw new Error(`no run in ${folder}`);
    return run;
  }

  it.each<[number | null, string]>([
    [0, "finished."],
    [3, "failed with exit code 3."],
    [null, "ended."],
  ])("exit code %s while its folder is on screen", async (code, words) => {
    const run = await startIn(A, task({ name: "build" }));
    useUiStore.setState({ repoTab: "changes" });
    const before = appAnnouncementSnapshot().seq;
    exitEvent(run, code);
    expect(appAnnouncementSnapshot()).toEqual({
      text: `“build” ${words}`,
      seq: before + 1,
    });
  });

  it.each<[number | null, string]>([
    [0, "finished."],
    [3, "failed with exit code 3."],
    [null, "ended."],
  ])(
    "exit code %s off screen names the folder by its dock label",
    async (code, words) => {
      const run = await startNamed(A, "app", task({ name: "build" }));
      await startNamed(A2, "app", task({ name: "build" }));
      open(B);
      exitEvent(run, code);
      expect(appAnnouncementSnapshot().text).toBe(`“build” in A ${words}`);
    },
  );

  it("Settings over its folder counts as off screen", async () => {
    const run = await startNamed(A, "alpha", task({ name: "build" }));
    useUiStore.setState({ view: "settings" });
    exitEvent(run, 0);
    expect(appAnnouncementSnapshot().text).toBe("“build” in alpha finished.");
  });

  it("an exit while a release or a replace closes the run is not announced", async () => {
    const run = await startIn(A);
    const before = appAnnouncementSnapshot().seq;
    const close = deferred();
    h.pty.ptyClose.mockImplementationOnce(() => close.promise);
    const release = releaseTaskRunsUnder(A);
    exitEvent(run, 0);
    close.resolve();
    await release;
    expect(runIn(A)?.status).toBe("exited");
    const next = await startIn(B);
    store().rerun(B, next.token);
    exitEvent(next, 0);
    await settle();
    expect(runIn(B)?.token).not.toBe(next.token);
    expect(appAnnouncementSnapshot().seq).toBe(before);
  });
});

describe("an app-wide stop holds own-exit announcements", () => {
  it("an exit under a hold is marked exited silently, and one after the last release is announced", async () => {
    const a = await startIn(A, task({ name: "build" }));
    const b = await startIn(B, task({ name: "lint" }));
    const before = appAnnouncementSnapshot().seq;
    const first = holdExitAnnouncements();
    const second = holdExitAnnouncements();
    first();
    first();
    exitEvent(a, 0);
    expect(runIn(A)?.status).toBe("exited");
    expect(appAnnouncementSnapshot().seq).toBe(before);
    second();
    exitEvent(b, 0);
    expect(appAnnouncementSnapshot()).toEqual({
      text: "“lint” finished.",
      seq: before + 1,
    });
  });
});

describe("a confirm whose folder started a run meanwhile", () => {
  it("asks again to stop that run, with the arguments entered, and stops it only on that answer", async () => {
    const old = await startIn(A);
    exitEvent(old, 0);
    const close = deferred();
    h.pty.ptyClose.mockImplementationOnce(() => close.promise);
    store().rerun(A, old.token);
    const t = task({ confirmBeforeRun: true });
    await store().request(t);
    expect(store().pending).toMatchObject({ reason: "confirm" });
    close.resolve();
    await settle();
    const live = runIn(A) as ActiveRun;
    expect(live.token).not.toBe(old.token);
    expect(live.status).toBe("running");
    const closes = closedIds().length;

    store().confirmPending("--fast");
    expect(store().pending).toMatchObject({
      task: t,
      reason: "replace",
      stopToken: live.token,
      args: "--fast",
    });
    await settle();
    expect(runIn(A)).toBe(live);
    expect(closedIds()).toHaveLength(closes);

    store().confirmPending("--fast");
    await settle();
    expect(closedIds()).toContain(taskPtyId(live));
    expect(runIn(A)).toMatchObject({ task: t, args: "--fast" });
  });

  it("a replace prompt for a run since replaced asks again for the newer run", async () => {
    const old = await startIn(A);
    const first = task();
    await store().request(first);
    const close = deferred();
    h.pty.ptyClose.mockImplementationOnce(() => close.promise);
    store().confirmPending("");
    const second = task();
    await store().request(second);
    expect(store().pending).toMatchObject({
      reason: "replace",
      stopToken: old.token,
    });
    close.resolve();
    await settle();
    const live = runIn(A) as ActiveRun;
    expect(live.task).toBe(first);
    const closes = closedIds().length;

    store().confirmPending("");
    expect(store().pending).toMatchObject({
      task: second,
      reason: "replace",
      stopToken: live.token,
    });
    await settle();
    expect(runIn(A)).toBe(live);
    expect(closedIds()).toHaveLength(closes);
  });
});

describe("one owner per run's stop", () => {
  it("two confirmed replacements sharing a failed close keep the old run, toast once and start nothing; a later Stop closes afresh", async () => {
    const error = vi.spyOn(toast, "error");
    const old = await startIn(A, task({ name: "build" }));
    const close = deferred();
    h.pty.ptyClose.mockReturnValueOnce(close.promise);
    await store().request(task());
    store().confirmPending("");
    await store().request(task());
    expect(store().pending?.reason).toBe("replace");
    store().confirmPending("");
    await settle();
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(1);
    close.reject(CLOSE_FAILED);
    await settle();
    expect(runIn(A)).toMatchObject({
      token: old.token,
      status: "running",
      stopping: false,
    });
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toBe("Couldn't stop “build”");
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    await store().stop(A, old.token);
    expect(closedIds()).toEqual([taskPtyId(old), taskPtyId(old)]);
    error.mockRestore();
  });

  it("a pressed Stop joined by Stop & run, its close resolving before the exit, is announced once and the new run starts", async () => {
    const old = await startIn(A);
    const close = deferred();
    h.pty.ptyClose.mockReturnValueOnce(close.promise);
    const before = appAnnouncementSnapshot().seq;
    const stopped = store().stop(A, old.token);
    await store().request(task());
    expect(store().pending?.reason).toBe("replace");
    store().confirmPending("");
    close.resolve();
    await stopped;
    await settle();
    const next = runIn(A);
    expect(next?.token).not.toBe(old.token);
    expect(next?.status).toBe("running");
    exitEvent(old, null);
    expect(runIn(A)).toBe(next);
    expect(appAnnouncementSnapshot()).toEqual({
      text: `“${old.task.name}” stopped.`,
      seq: before + 1,
    });
  });

  it("a release joined to a pressed Stop whose close fails after the exit arrived rejects, and the run keeps a usable Stop", async () => {
    const close = deferred();
    h.pty.ptyClose.mockReturnValueOnce(close.promise);
    const a = await startIn(A, task({ name: "build" }));
    const stopped = store().stop(A, a.token);
    await settle();
    exitEvent(a, null);
    const release = releaseFolder(A);
    close.reject(CLOSE_FAILED);
    await expect(release).rejects.toThrow("Couldn't stop “build”");
    await stopped;
    expect(runIn(A)).toMatchObject({
      token: a.token,
      status: "running",
      stopping: false,
    });
    await store().stop(A, a.token);
    expect(closedIds()).toEqual([taskPtyId(a), taskPtyId(a)]);
    expect(runIn(A)).toMatchObject({ status: "exited", code: null });
  });

  it("stop, rerun, clear and dismiss with a stale token leave the newer run alone", async () => {
    const old = await startIn(A);
    exitEvent(old, 0);
    store().rerun(A, old.token);
    await settle();
    const next = runIn(A) as ActiveRun;
    expect(next.token).not.toBe(old.token);
    await store().stop(A, old.token);
    store().rerun(A, old.token);
    store().clear(A, old.token);
    await settle();
    expect(runIn(A)).toBe(next);
    expect(closedIds()).not.toContain(taskPtyId(next));
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(2);
    useUiStore.setState({ repoTab: "changes" });
    exitEvent(next, 1);
    store().dismiss(A, old.token);
    expect(runIn(A)).toMatchObject({ token: next.token, seen: false });
  });

  it("a rerun over a run reading exited over a live PTY closes first: a failed close starts nothing, a resolved one starts the new run", async () => {
    const error = vi.spyOn(toast, "error");
    h.pty.ptyClose.mockRejectedValueOnce(CLOSE_FAILED);
    const a = await startIn(A, task({ name: "build" }));
    await store().stop(A, a.token);
    exitEvent(a, 1);
    expect(runIn(A)).toMatchObject({ status: "exited", code: 1 });
    expect(error).toHaveBeenCalledTimes(1);
    h.pty.ptyClose.mockRejectedValueOnce(CLOSE_FAILED);
    store().rerun(A, a.token);
    await settle();
    expect(closedIds()).toEqual([taskPtyId(a), taskPtyId(a)]);
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    expect(runIn(A)).toMatchObject({ token: a.token, status: "exited" });
    expect(error).toHaveBeenCalledTimes(2);
    expect(error.mock.calls[1][0]).toBe("Couldn't stop “build”");
    store().rerun(A, a.token);
    await settle();
    expect(closedIds()).toHaveLength(3);
    expect(runIn(A)?.token).not.toBe(a.token);
    expect(runIn(A)?.status).toBe("running");
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });

  it("a rerun over a run that exited by itself starts after one resolved close", async () => {
    const close = deferred();
    h.pty.ptyClose.mockReturnValueOnce(close.promise);
    const a = await startIn(A);
    exitEvent(a, 0);
    store().rerun(A, a.token);
    await settle();
    expect(closedIds()).toEqual([taskPtyId(a)]);
    expect(runIn(A)?.token).toBe(a.token);
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    close.resolve();
    await settle();
    expect(runIn(A)?.token).not.toBe(a.token);
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(2);
    expect(closedIds()).toEqual([taskPtyId(a)]);
  });

  it("a release closes an exited run under the folder, and a failed close of it fails the release", async () => {
    const a = await startIn(A, task({ name: "build" }));
    exitEvent(a, 0);
    const exited = runIn(A);
    h.pty.ptyClose.mockRejectedValueOnce(CLOSE_FAILED);
    const release = await releaseTaskRunsUnder(A);
    expect(closedIds()).toEqual([taskPtyId(a)]);
    expect(release.failed).toEqual([{ run: exited, error: CLOSE_FAILED }]);
    expect(runIn(A)).toBe(exited);
    h.pty.ptyClose.mockRejectedValueOnce(CLOSE_FAILED);
    await expect(releaseFolder(A)).rejects.toThrow("Couldn't stop “build”");
    expect(closedIds()).toEqual([taskPtyId(a), taskPtyId(a)]);
    expect(runIn(A)).toBe(exited);
  });

  it("a press and a release joined to one failing close toast nothing from the store, and the release lists the run", async () => {
    const error = vi.spyOn(toast, "error");
    const close = deferred();
    h.pty.ptyClose.mockReturnValueOnce(close.promise);
    const a = await startIn(A);
    const stopped = store().stop(A, a.token);
    const released = releaseTaskRunsUnder(A);
    close.reject(CLOSE_FAILED);
    await stopped;
    const release = await released;
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(1);
    expect(release.failed.map((f) => [f.run.token, f.error])).toEqual([
      [a.token, CLOSE_FAILED],
    ]);
    expect(error).not.toHaveBeenCalled();
    expect(runIn(A)).toMatchObject({ status: "running", stopping: false });
    error.mockRestore();
  });

  it("an exit during a pressed Stop's close waits for it; then the run reads exited with that code, announced once", async () => {
    const close = deferred();
    h.pty.ptyClose.mockReturnValueOnce(close.promise);
    const a = await startIn(A);
    const before = appAnnouncementSnapshot().seq;
    const stopped = store().stop(A, a.token);
    await settle();
    exitEvent(a, 0);
    expect(runIn(A)).toMatchObject({ status: "running", stopping: true });
    expect(appAnnouncementSnapshot().seq).toBe(before);
    close.resolve();
    await stopped;
    expect(appAnnouncementSnapshot()).toEqual({
      text: `“${a.task.name}” stopped.`,
      seq: before + 1,
    });
    expect(runIn(A)).toMatchObject({
      status: "exited",
      code: 0,
      stopping: false,
    });
  });
});

describe("a start that waited on its folder's previous run", () => {
  const focusRequests = () =>
    vi.mocked(requestTerminalFocus).mock.calls.map(([id]) => id);

  /** Runs a task in A, then asks a rerun from `tab` whose start waits on the old
   *  run's close; the returned step resolves that close and gives the new run. */
  async function waitingRerun(tab: "tasks" | "changes") {
    const old = await startIn(A);
    useUiStore.setState({ repoTab: tab });
    const close = deferred();
    h.pty.ptyClose.mockImplementationOnce(() => close.promise);
    vi.mocked(requestTerminalFocus).mockClear();
    store().rerun(A, old.token);
    await settle();
    expect(runIn(A)?.token).toBe(old.token);
    return async () => {
      close.resolve();
      await settle();
      const next = runIn(A);
      expect(next?.token).not.toBe(old.token);
      expect(next?.status).toBe("running");
      return next as ActiveRun;
    };
  }

  /** A Base UI dialog popup as the vendored DialogContent renders it: open, or
   *  playing its exit (`data-open` swapped for `data-closed`). */
  function dialog(state: "open" | "closing"): HTMLElement {
    const el = document.createElement("div");
    el.setAttribute("data-slot", "dialog-content");
    el.setAttribute(state === "open" ? "data-open" : "data-closed", "");
    document.body.appendChild(el);
    return el;
  }

  function focusNew(
    tag: "input" | "button" | "textarea",
    into: HTMLElement = document.body,
  ): HTMLElement {
    const el = document.createElement(tag);
    into.appendChild(el);
    el.focus();
    expect(document.activeElement).toBe(el);
    return el;
  }

  it.each(["input", "button"] as const)(
    "focus on an open dialog's %s keeps it: no focus request, no tab switch",
    async (tag) => {
      const finish = await waitingRerun("changes");
      const held = focusNew(tag, dialog("open"));
      await finish();
      expect(focusRequests()).toEqual([]);
      expect(useUiStore.getState().repoTab).toBe("changes");
      expect(document.activeElement).toBe(held);
    },
  );

  it("focus in a text field outside a dialog (another terminal's input) keeps it", async () => {
    const finish = await waitingRerun("changes");
    const held = focusNew("textarea");
    held.setAttribute("aria-label", "Terminal input");
    await finish();
    expect(focusRequests()).toEqual([]);
    expect(useUiStore.getState().repoTab).toBe("changes");
  });

  it("a tab change during the wait starts it in the background", async () => {
    const finish = await waitingRerun("tasks");
    useUiStore.getState().setRepoTab("changes");
    await finish();
    expect(focusRequests()).toEqual([]);
    expect(useUiStore.getState().repoTab).toBe("changes");
    expect(runningTaskRuns(store()).map((r) => r.folder)).toEqual([A]);
  });

  it("Settings opened during the wait starts it in the background", async () => {
    const finish = await waitingRerun("changes");
    useUiStore.setState({ view: "settings" });
    await finish();
    expect(focusRequests()).toEqual([]);
    expect(useUiStore.getState().repoTab).toBe("changes");
    useUiStore.setState({ view: "repo" });
    expect(focusRequests()).toEqual([]);
    expect(useUiStore.getState().repoTab).toBe("changes");
  });

  it.each(["body", "button"] as const)(
    "focus on the %s, on the tab it was asked from, takes the Tasks tab and focus",
    async (on) => {
      const finish = await waitingRerun("changes");
      if (on === "button") focusNew("button");
      const next = await finish();
      expect(focusRequests()).toEqual([taskPtyId(next)]);
      expect(useUiStore.getState().repoTab).toBe("tasks");
    },
  );

  it("a closing dialog holding focus in its field does not keep it", async () => {
    const finish = await waitingRerun("changes");
    focusNew("input", dialog("closing"));
    const next = await finish();
    expect(focusRequests()).toEqual([taskPtyId(next)]);
    expect(useUiStore.getState().repoTab).toBe("tasks");
  });

  it("an immediate start still takes the Tasks tab and focus", async () => {
    open(A, "changes");
    focusNew("input", dialog("open"));
    await store().request(task());
    const run = runIn(A);
    expect(run?.status).toBe("running");
    expect(focusRequests()).toEqual([taskPtyId(run as ActiveRun)]);
    expect(useUiStore.getState().repoTab).toBe("tasks");
  });
});
