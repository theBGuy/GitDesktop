import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { TaskRunConfirm } from "@/features/scripts/TaskRunConfirm";
import {
  closeLeftoverTerminals,
  disposeTerminalSessionsUnder,
} from "@/features/terminal/sessions";
import { repoIdentityQueryOptions } from "@/lib/git/repo-identity-query";
import type { PtyEvent } from "@/lib/pty";
import type { TaskDef } from "@/lib/scripts/types";
import {
  type ActiveRun,
  forgetTaskRuns,
  runForFolder,
  taskPtyId,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { useUiStore } from "@/lib/stores/ui";
import { unmockedCommands } from "./setup";

const h = vi.hoisted(() => ({
  identity: vi.fn(async (p: string) => `id:${p}`),
  saveTask: vi.fn(async (_task: TaskDef) => undefined),
  pty: {
    ptyOpen: vi.fn(),
    ptyClose: vi.fn(),
    ptyWrite: vi.fn(),
    ptyResize: vi.fn(),
  },
}));

vi.mock("@/lib/pty", () => h.pty);
vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return {
    ...actual,
    invoke: vi.fn((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "pty_close_all") return Promise.resolve();
      if (cmd === "resolve_task_script") {
        return Promise.resolve({ path: "C:/Repos/A/run.sh", exists: true });
      }
      return actual.invoke(cmd, args);
    }),
  };
});
vi.mock("@/lib/scripts/launch", () => ({
  TASKS_USE_EXTERNAL_TERMINAL: false,
  openTaskInTerminal: vi.fn(),
}));
// The store's first-run lookup and the dialog's repo keys both read the
// folder's identity.
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: h.identity,
  repoIdentityStrict: h.identity,
}));
// The task write is the dialog's confirmation record; the real mutation hook
// runs over it.
vi.mock("@/lib/scripts/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/scripts/store")>()),
  updateTask: h.saveTask,
}));

const ROOT = "C:/Repos";
const A = "C:/Repos/A";

function fileTask(): TaskDef {
  return {
    id: "file-task",
    name: "Deploy",
    description: "",
    interpreter: "bash",
    source: { kind: "file", path: "run.sh" },
    args: "",
    argDocs: [],
    confirmBeforeRun: false,
    scope: "global",
    runConfirmedIn: [],
  };
}

function inlineTask(): TaskDef {
  return {
    ...fileTask(),
    id: "inline-task",
    name: "Build",
    source: { kind: "inline", body: "echo hi" },
  };
}

const store = () => useTaskRunStore.getState();

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Opens the file task's first-run prompt while a re-run of an exited run in
 *  the folder waits on its close, then lets that close land: a run is live in
 *  the folder that the open prompt doesn't stop. */
async function firstRunPromptThenRunStarts() {
  render(
    <QueryClientProvider client={client}>
      <TaskRunConfirm />
    </QueryClientProvider>,
  );
  await act(() => store().request(inlineTask()));
  const old = runForFolder(store(), A) as ActiveRun;
  exitEvent(old, 0);
  const close = deferred();
  h.pty.ptyClose.mockImplementationOnce(() => close.promise);
  act(() => store().rerun(A, old.token));
  await act(() => store().request(fileTask()));
  expect(store().pending).toMatchObject({ reason: "confirm", firstRun: true });
  await screen.findByRole("dialog");
  await waitFor(() =>
    expect(client.getQueryData(repoIdentityQueryOptions(A).queryKey)).toBe(
      `id:${A}`,
    ),
  );
  await act(async () => close.resolve());
  await waitFor(() =>
    expect(runForFolder(store(), A)).toMatchObject({
      task: { id: "inline-task" },
      status: "running",
    }),
  );
  const live = runForFolder(store(), A) as ActiveRun;
  expect(live.token).not.toBe(old.token);
  return live;
}

function exitEvent(run: ActiveRun, code: number | null) {
  const call = h.pty.ptyOpen.mock.calls.find((c) => c[0] === taskPtyId(run));
  if (!call) throw new Error(`no ptyOpen for ${taskPtyId(run)}`);
  act(() => (call[2] as (e: PtyEvent) => void)({ type: "exit", code }));
}

let client: QueryClient;

// The registry's first open waits on the page-load close-all; settle it once.
beforeAll(() => closeLeftoverTerminals());

beforeEach(() => {
  vi.clearAllMocks();
  h.pty.ptyOpen.mockImplementation(async () => undefined);
  h.pty.ptyClose.mockImplementation(async () => undefined);
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  useTaskRunStore.setState({ runs: {}, pending: null });
  useUiStore.setState({
    view: "repo",
    repoPath: A,
    repoName: "A",
    repoTab: "tasks",
  });
});

afterEach(async () => {
  cleanup();
  await act(async () => {
    await forgetTaskRuns(Object.values(useTaskRunStore.getState().runs));
    await disposeTerminalSessionsUnder(ROOT);
  });
  document.body.replaceChildren();
  expect(unmockedCommands).toEqual([]);
});

describe("a file task's first run through the run dialog", () => {
  it("records the folder's key on the task, and the saved task then starts without asking", async () => {
    render(
      <QueryClientProvider client={client}>
        <TaskRunConfirm />
      </QueryClientProvider>,
    );
    await act(() => store().request(fileTask()));
    expect(store().pending).toMatchObject({
      reason: "confirm",
      firstRun: true,
    });
    await screen.findByRole("dialog");
    // The dialog records its most-preferred key, the identity once resolved.
    await waitFor(() =>
      expect(client.getQueryData(repoIdentityQueryOptions(A).queryKey)).toBe(
        `id:${A}`,
      ),
    );

    await userEvent.click(screen.getByRole("button", { name: "Run" }));

    await waitFor(() => expect(h.saveTask).toHaveBeenCalledTimes(1));
    const saved = h.saveTask.mock.calls[0][0];
    expect(saved).toMatchObject({
      id: "file-task",
      runConfirmedIn: [`id:${A}`],
    });
    const first = runForFolder(store(), A);
    expect(first?.status).toBe("running");
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    exitEvent(first as ActiveRun, 0);

    await act(() => store().request(saved));
    expect(store().pending).toBeNull();
    await waitFor(() => expect(h.pty.ptyOpen).toHaveBeenCalledTimes(2));
    const second = runForFolder(store(), A);
    expect(second?.status).toBe("running");
    expect(second?.token).not.toBe(first?.token);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a Run the store turns into a Stop & run re-ask records nothing, and cancelling that re-ask records nothing", async () => {
    const live = await firstRunPromptThenRunStarts();

    await userEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(store().pending).toMatchObject({
      reason: "replace",
      stopToken: live.token,
    });
    await screen.findByRole("button", { name: "Stop & run" });
    expect(h.saveTask).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(store().pending).toBeNull();
    expect(runForFolder(store(), A)).toBe(live);
    // Give a stray fire-and-forget write every chance to land.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(h.saveTask).not.toHaveBeenCalled();
  });

  it("a confirmed Stop & run after the re-ask records the folder's key once and starts the task", async () => {
    const live = await firstRunPromptThenRunStarts();

    await userEvent.click(screen.getByRole("button", { name: "Run" }));
    await userEvent.click(
      await screen.findByRole("button", { name: "Stop & run" }),
    );

    await waitFor(() => expect(h.saveTask).toHaveBeenCalledTimes(1));
    expect(h.saveTask.mock.calls[0][0]).toMatchObject({
      id: "file-task",
      runConfirmedIn: [`id:${A}`],
    });
    await waitFor(() =>
      expect(runForFolder(store(), A)).toMatchObject({
        task: { id: "file-task" },
        status: "running",
      }),
    );
    expect(runForFolder(store(), A)?.token).not.toBe(live.token);
    expect(h.saveTask).toHaveBeenCalledTimes(1);
  });
});

describe("the Stop & run re-ask in place", () => {
  const cancel = () => screen.getByRole("button", { name: "Cancel" });

  it("moves focus to Cancel when Run turns into the re-ask", async () => {
    await firstRunPromptThenRunStarts();
    await userEvent.click(screen.getByRole("button", { name: "Run" }));
    await screen.findByRole("button", { name: "Stop & run" });
    expect(document.activeElement).toBe(cancel());
  });

  it("moves focus to Cancel when the Arguments field's Enter turns into the re-ask", async () => {
    await firstRunPromptThenRunStarts();
    const field = screen.getByLabelText("Arguments");
    act(() => field.focus());
    await userEvent.keyboard("{Enter}");
    expect(store().pending).toMatchObject({ reason: "replace" });
    await screen.findByRole("button", { name: "Stop & run" });
    expect(document.activeElement).toBe(cancel());
  });

  it("a double-click's second click never presses Stop & run; a single click still does", async () => {
    const live = await firstRunPromptThenRunStarts();
    await userEvent.click(screen.getByRole("button", { name: "Run" }));
    const stopRun = await screen.findByRole("button", { name: "Stop & run" });

    fireEvent.click(stopRun, { detail: 2 });
    expect(store().pending).toMatchObject({
      reason: "replace",
      stopToken: live.token,
    });
    expect(runForFolder(store(), A)).toBe(live);
    expect(screen.getByRole("dialog")).toBeTruthy();

    fireEvent.click(stopRun, { detail: 1 });
    expect(store().pending).toBeNull();
    await waitFor(() =>
      expect(runForFolder(store(), A)).toMatchObject({
        task: { id: "file-task" },
        status: "running",
      }),
    );
  });

  it("a double-click on Run leaves focus on Cancel, so a fresh Enter cancels and the live run keeps running", async () => {
    const live = await firstRunPromptThenRunStarts();
    // The second press's mousedown focuses the button before its detail-2
    // click, as a browser does.
    await userEvent.dblClick(screen.getByRole("button", { name: "Run" }));
    await screen.findByRole("button", { name: "Stop & run" });
    expect(store().pending).toMatchObject({ reason: "replace" });
    expect(document.activeElement).toBe(cancel());

    await userEvent.keyboard("{Enter}");
    expect(store().pending).toBeNull();
    expect(runForFolder(store(), A)).toBe(live);
    expect(live.status).toBe("running");
  });

  it("a held Enter landing on Cancel keeps the re-ask; a fresh Enter cancels it", async () => {
    const live = await firstRunPromptThenRunStarts();
    await userEvent.click(screen.getByRole("button", { name: "Run" }));
    await screen.findByRole("button", { name: "Stop & run" });
    expect(document.activeElement).toBe(cancel());

    // A browser activates a focused button on an Enter keydown nobody prevented.
    if (fireEvent.keyDown(cancel(), { key: "Enter", repeat: true })) {
      fireEvent.click(cancel(), { detail: 0 });
    }
    expect(store().pending).toMatchObject({ reason: "replace" });

    await userEvent.keyboard("{Enter}");
    expect(store().pending).toBeNull();
    expect(runForFolder(store(), A)).toBe(live);
  });

  it("the header is a polite, atomic live region", async () => {
    await firstRunPromptThenRunStarts();
    const header = screen
      .getByRole("dialog")
      .querySelector('[data-slot="dialog-header"]');
    expect(header?.getAttribute("aria-live")).toBe("polite");
    expect(header?.getAttribute("aria-atomic")).toBe("true");
  });
});

describe("where the run prompt opens", () => {
  const renderPrompt = () =>
    render(
      <QueryClientProvider client={client}>
        <TaskRunConfirm />
      </QueryClientProvider>,
    );

  it("starts on Arguments on a plain open", async () => {
    renderPrompt();
    await act(() => store().request(fileTask()));
    await screen.findByRole("dialog");
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Arguments")),
    );
  });

  it("starts on Cancel when it opens over a running task", async () => {
    renderPrompt();
    await act(() => store().request(inlineTask()));
    expect(runForFolder(store(), A)?.status).toBe("running");
    await act(() => store().request(fileTask()));
    expect(store().pending).toMatchObject({ reason: "replace" });
    await screen.findByRole("dialog");
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Cancel" }),
      ),
    );
  });
});
