import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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
  forgetTaskRunsUnder,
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

const store = () => useTaskRunStore.getState();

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
    await forgetTaskRunsUnder(ROOT);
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
});
