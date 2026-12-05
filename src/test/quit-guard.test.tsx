import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { act, useEffect } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { installUpdateWithToast } from "@/features/updates/install";
import * as api from "@/lib/git/api";
import { confirmAppExit, useQuitGuard } from "@/lib/parked-writes";
import { queryClient } from "@/lib/query-client";
import type { TaskDef } from "@/lib/scripts/types";
import { useMutation } from "@/lib/started-mutation";
import { useConfirm } from "@/lib/stores/confirm";
import {
  type ActiveRun,
  taskFolderKey,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { invoke } from "@/lib/tauri/invoke";
import { toastComposedError, toastError } from "@/lib/toast";
import { installUpdate, type Update } from "@/lib/updater";
import { unmockedCommands } from "./setup";

const h = vi.hoisted(() => ({
  listeners: new Map<string, () => void>(),
  /** Commands in call order, with "request" logged when a prompt opens. */
  log: [] as string[],
  closeAll: null as Promise<void> | null,
  /** The latest `beforeInstall` answer the mocked installer awaited. */
  before: null as Promise<boolean> | null,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: () => void) => {
    h.listeners.set(name, cb);
    return () => h.listeners.delete(name);
  }),
}));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: vi.fn(async (cmd: string) => {
    h.log.push(cmd);
    if (cmd === "pty_close_all" && h.closeAll) return h.closeAll;
    return undefined;
  }),
}));
vi.mock("@/lib/updater", () => ({
  installUpdate: vi.fn(),
}));
// The task store imports the registry; no test here starts a process, and these
// stay inert so a stray call can't reach the PTY commands.
vi.mock("@/features/terminal/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/terminal/sessions")>()),
  startTerminalSession: vi.fn(() => true),
  attachTerminalSession: vi.fn(() => () => undefined),
  stopTerminalSession: vi.fn(async () => ({ ok: true as const })),
  disposeTerminalSession: vi.fn(async () => undefined),
  disposeTerminalSessionsUnder: vi.fn(async () => undefined),
  requestTerminalFocus: vi.fn(),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
  toastComposedError: vi.fn(),
}));

const UPDATE = { version: "9.9.9" } as Update;

let taskSeq = 0;
function task(name: string): TaskDef {
  taskSeq++;
  return {
    id: `t${taskSeq}`,
    name,
    description: "",
    interpreter: "bash",
    source: { kind: "inline", body: "echo hi" },
    args: "",
    argDocs: [],
    confirmBeforeRun: false,
    scope: "global",
    runConfirmedIn: [],
  };
}

let tokenSeq = 0;
function run(name: string, folder: string, repoName: string): ActiveRun {
  tokenSeq++;
  return {
    task: task(name),
    args: "",
    token: tokenSeq,
    status: "running",
    code: null,
    folder,
    repoName,
    startedAt: 0,
    seen: true,
  };
}

function seed(...runs: ActiveRun[]) {
  useTaskRunStore.setState({
    runs: Object.fromEntries(runs.map((r) => [taskFolderKey(r.folder), r])),
  });
}

const BUILD = () => run("build", "C:/repos/GitDesktop", "GitDesktop");
const calls = (cmd: string) =>
  vi
    .mocked(invoke)
    .mock.calls.filter((c) => c[0] === cmd)
    .map((c) => c[1]);
const request = () => useConfirm.getState().request;

/** A network write pressed offline: it parks in the app cache until reconnect. */
function Parker() {
  const { mutateAsync } = useMutation({
    mutationFn: () => api.gitFetch("C:/repos/GitDesktop"),
  });
  useEffect(() => {
    mutateAsync().catch(() => undefined);
  }, [mutateAsync]);
  return null;
}

async function park() {
  act(() => onlineManager.setOnline(false));
  render(
    <QueryClientProvider client={queryClient}>
      <Parker />
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(
      queryClient.getMutationCache().findAll({
        status: "pending",
        predicate: (m) => m.state.isPaused,
      }),
    ).toHaveLength(1),
  );
}

function Guard() {
  useQuitGuard();
  return null;
}

async function mountGuard() {
  const view = render(<Guard />);
  await waitFor(() => expect(h.listeners.has("quit-requested")).toBe(true));
  return view;
}

function quit() {
  const cb = h.listeners.get("quit-requested");
  if (!cb) throw new Error("no quit-requested listener");
  cb();
}

async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let unlog: () => void = () => undefined;

beforeEach(() => {
  h.closeAll = null;
  h.before = null;
  h.log.length = 0;
  vi.mocked(invoke).mockClear();
  vi.mocked(toastError).mockClear();
  vi.mocked(toastComposedError).mockClear();
  useTaskRunStore.setState({ runs: {}, pending: null });
  // Installs as far as `beforeInstall` and answers with it, as the real one
  // does for a decline (an accept would install and relaunch).
  vi.mocked(installUpdate).mockImplementation(async (_u, _p, beforeInstall) => {
    h.before = beforeInstall ? beforeInstall() : Promise.resolve(true);
    return h.before;
  });
  unlog = useConfirm.subscribe((s, prev) => {
    if (s.request && !prev.request) h.log.push("request");
  });
});

afterEach(() => {
  unlog();
  useConfirm.getState().answer(false);
  cleanup();
  queryClient.getMutationCache().clear();
  act(() => onlineManager.setOnline(true));
});

afterAll(() => expect(unmockedCommands).toEqual([]));

// First on purpose: the mirror is module state, so only the first mount in this
// file reports from a clean slate.
describe("running-task mirror", () => {
  it("reports on mount and on every change, until unmounted", async () => {
    const view = await mountGuard();
    await waitFor(() =>
      expect(calls("set_running_tasks")).toEqual([{ running: false }]),
    );
    const r = BUILD();
    act(() => seed(r));
    await waitFor(() =>
      expect(calls("set_running_tasks")).toEqual([
        { running: false },
        { running: true },
      ]),
    );
    act(() => seed({ ...r, status: "exited", code: 0, seen: false }));
    await waitFor(() =>
      expect(calls("set_running_tasks")).toEqual([
        { running: false },
        { running: true },
        { running: false },
      ]),
    );
    view.unmount();
    act(() => seed(BUILD()));
    await settle();
    expect(calls("set_running_tasks")).toHaveLength(3);
  });
});

describe("quit prompt", () => {
  async function askedQuit() {
    await mountGuard();
    vi.mocked(invoke).mockClear();
    h.log.length = 0;
    quit();
    await waitFor(() => expect(request()).not.toBeNull());
    expect(h.log.indexOf("quit_prompt_shown")).toBeGreaterThanOrEqual(0);
    expect(h.log.indexOf("quit_prompt_shown")).toBeLessThan(
      h.log.indexOf("request"),
    );
    return request();
  }

  function expectPrompt(title: string, body: string) {
    expect(request()).toMatchObject({
      title,
      body,
      confirmLabel: "Quit anyway",
      confirmVariant: "destructive",
      stamp: null,
    });
  }

  it("names the one running task; confirming quits", async () => {
    seed(BUILD());
    await askedQuit();
    expectPrompt(
      "Quit while a task is running?",
      "“build” is still running in GitDesktop. Quitting stops it.",
    );
    act(() => useConfirm.getState().answer(true));
    await waitFor(() => expect(calls("quit_app")).toHaveLength(1));
    expect(calls("quit_prompt_closed")).toHaveLength(0);
  });

  it("names three tasks in three repositories; declining keeps running", async () => {
    seed(
      BUILD(),
      run("test", "C:/repos/site", "site"),
      run("lint", "C:/repos/api", "api"),
    );
    await askedQuit();
    expectPrompt(
      "Quit while 3 tasks are running?",
      "Still running: “build” in GitDesktop, “test” in site, “lint” in api. Quitting stops them.",
    );
    act(() => useConfirm.getState().answer(false));
    await waitFor(() => expect(calls("quit_prompt_closed")).toHaveLength(1));
    expect(calls("quit_app")).toHaveLength(0);
  });

  it("names two same-named tasks by their repositories", async () => {
    seed(
      run("build", "C:/repos/app", "app"),
      run("build", "C:/repos/app/.worktrees/wt", "app-wt"),
    );
    await askedQuit();
    expectPrompt(
      "Quit while 2 tasks are running?",
      "Still running: “build” in app, “build” in app-wt. Quitting stops them.",
    );
  });

  it("adds the unsent-changes sentence when writes are parked too", async () => {
    seed(BUILD());
    await park();
    await askedQuit();
    expectPrompt(
      "Quit while a task is running?",
      "“build” is still running in GitDesktop. Quitting stops it. Some changes are also waiting to send once you're back online, and quitting discards them.",
    );
  });

  it("keeps the parked-writes prompt for parked writes alone", async () => {
    await park();
    await askedQuit();
    expectPrompt(
      "Quit with unsent changes?",
      "Some changes are waiting to send once you're back online. Quitting now discards them.",
    );
  });

  it("quits without asking when nothing would be lost", async () => {
    await mountGuard();
    vi.mocked(invoke).mockClear();
    quit();
    await waitFor(() => expect(calls("quit_app")).toHaveLength(1));
    expect(request()).toBeNull();
    expect(calls("quit_prompt_shown")).toHaveLength(0);
  });
});

describe("update prompt", () => {
  it("asks before installing over a running task", async () => {
    seed(run("build", "C:/repos/alpha", "alpha"));
    const onProceed = vi.fn();
    const declined = installUpdateWithToast(UPDATE, onProceed);
    await waitFor(() =>
      expect(request()?.title).toBe(
        "Install the update while a task is running?",
      ),
    );
    expect(request()).toMatchObject({
      body: "“build” is still running in alpha. Restarting to install the update stops it.",
      confirmLabel: "Install anyway",
      confirmVariant: "destructive",
      stamp: null,
    });
    act(() => useConfirm.getState().answer(false));
    await declined;
    expect(onProceed).not.toHaveBeenCalled();

    const accepted = installUpdateWithToast(UPDATE, onProceed);
    await waitFor(() => expect(request()).not.toBeNull());
    act(() => useConfirm.getState().answer(true));
    await accepted;
    expect(onProceed).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      false,
      "Still running: “build” in GitDesktop, “test” in site, “lint” in api. Restarting to install the update stops them.",
    ],
    [
      true,
      "Still running: “build” in GitDesktop, “test” in site, “lint” in api. Restarting to install the update stops them. Some changes are also waiting to send once you're back online, and restarting discards them.",
    ],
  ])("words several tasks (parked %s)", async (parked, body) => {
    if (parked) await park();
    seed(
      BUILD(),
      run("test", "C:/repos/site", "site"),
      run("lint", "C:/repos/api", "api"),
    );
    const answer = confirmAppExit("update");
    await waitFor(() => expect(request()).not.toBeNull());
    expect(request()).toMatchObject({
      title: "Install the update while 3 tasks are running?",
      body,
      confirmLabel: "Install anyway",
    });
    act(() => useConfirm.getState().answer(true));
    await expect(answer).resolves.toBe(true);
  });

  it("keeps the parked-writes update prompt for parked writes alone", async () => {
    await park();
    const answer = confirmAppExit("update");
    await waitFor(() => expect(request()).not.toBeNull());
    expect(request()).toMatchObject({
      title: "Install the update with unsent changes?",
      body: "Some changes are waiting to send once you're back online. Restarting to install the update discards them.",
      confirmLabel: "Install anyway",
    });
    act(() => useConfirm.getState().answer(false));
    await expect(answer).resolves.toBe(false);
  });
});

describe("terminals close before the install", () => {
  it("closes them only after the confirm, and waits for it", async () => {
    seed(BUILD());
    const close = deferred<void>();
    h.closeAll = close.promise;
    const done = installUpdateWithToast(UPDATE);
    await waitFor(() => expect(request()).not.toBeNull());
    await settle();
    expect(calls("pty_close_all")).toHaveLength(0);

    act(() => useConfirm.getState().answer(true));
    await waitFor(() => expect(calls("pty_close_all")).toHaveLength(1));
    let answered: boolean | undefined;
    h.before?.then((v) => {
      answered = v;
    });
    await settle();
    expect(answered).toBeUndefined();

    close.resolve();
    await done;
    expect(answered).toBe(true);
    expect(calls("pty_close_all")).toHaveLength(1);
  });

  it("closes nothing when the confirm is declined", async () => {
    seed(BUILD());
    const done = installUpdateWithToast(UPDATE);
    await waitFor(() => expect(request()).not.toBeNull());
    act(() => useConfirm.getState().answer(false));
    await done;
    await expect(h.before).resolves.toBe(false);
    expect(calls("pty_close_all")).toHaveLength(0);
  });

  it("closes them even when nothing needed asking", async () => {
    await installUpdateWithToast(UPDATE);
    expect(request()).toBeNull();
    expect(calls("pty_close_all")).toHaveLength(1);
    await expect(h.before).resolves.toBe(true);
  });

  it("reports a failed close-all and installs anyway", async () => {
    const error = new Error("close-all failed");
    h.closeAll = Promise.reject(error);
    h.closeAll.catch(() => undefined);
    await installUpdateWithToast(UPDATE);
    await expect(h.before).resolves.toBe(true);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith(error);
  });

  it("says the terminals were stopped when the install fails after closing them", async () => {
    const error = new Error("install failed");
    vi.mocked(installUpdate).mockImplementation(
      async (_u, _p, beforeInstall) => {
        if (beforeInstall && !(await beforeInstall())) return false;
        throw error;
      },
    );
    await installUpdateWithToast(UPDATE);
    expect(calls("pty_close_all")).toHaveLength(1);
    expect(toastComposedError).toHaveBeenCalledTimes(1);
    expect(toastComposedError).toHaveBeenCalledWith({
      title:
        "Couldn't install the update. Running tasks and terminals were stopped.",
      errors: [error],
    });
    expect(toastError).not.toHaveBeenCalled();
  });

  it("keeps the plain failure toast when the download fails", async () => {
    const error = new Error("download failed");
    vi.mocked(installUpdate).mockImplementation(async () => {
      throw error;
    });
    await installUpdateWithToast(UPDATE);
    expect(calls("pty_close_all")).toHaveLength(0);
    expect(toastError).toHaveBeenCalledWith(error);
    expect(toastComposedError).not.toHaveBeenCalled();
  });
});
