import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Activity, createElement, StrictMode } from "react";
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
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { TaskRunConfirm } from "@/features/scripts/TaskRunConfirm";
import { TaskRunView } from "@/features/scripts/TaskRunView";
import {
  closeLeftoverTerminals as closeLeftoverTerminalsForTests,
  disposeTerminalSessionsUnder,
} from "@/features/terminal/sessions";
import type { PtyEvent } from "@/lib/pty";
import type { TaskDef } from "@/lib/scripts/types";
import {
  type ActiveRun,
  forgetTaskRuns,
  runForFolder,
  taskFolderKey,
  taskPtyId,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { useUiStore } from "@/lib/stores/ui";
import { CHECKOUT } from "./fixtures/agent/panel-sessions";
import { summary } from "./fixtures/agent/summaries";
import { unmockedCommands } from "./setup";

const h = vi.hoisted(() => {
  const byElement = new WeakMap<Element, FakeTerminal>();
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
      const el = document.createElement("div");
      el.className = "xterm";
      el.appendChild(document.createElement("textarea"));
      this.element = el;
      byElement.set(el, this);
      host.appendChild(el);
    });
    write = vi.fn();
    onData = vi.fn(() => ({ dispose: () => undefined }));
    loadAddon = vi.fn();
    focus = vi.fn(() => {
      this.element?.querySelector("textarea")?.focus();
    });
    refresh = vi.fn();
    resize = vi.fn();
    dispose = vi.fn(() => {
      this.element?.remove();
    });
  }
  return {
    byElement,
    FakeTerminal,
    FakeFit,
    pty: {
      ptyOpen: vi.fn(),
      ptyClose: vi.fn(),
      ptyWrite: vi.fn(),
      ptyResize: vi.fn(),
    },
  };
});

vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return {
    ...actual,
    invoke: vi.fn((cmd: string, args?: Record<string, unknown>) =>
      cmd === "pty_close_all" ? Promise.resolve() : actual.invoke(cmd, args),
    ),
  };
});
vi.mock("@/lib/pty", () => h.pty);
vi.mock("@xterm/xterm", () => ({ Terminal: h.FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: h.FakeFit }));
vi.mock("@/lib/scripts/launch", () => ({
  TASKS_USE_EXTERNAL_TERMINAL: false,
  openTaskInTerminal: vi.fn(),
}));
vi.mock("@/lib/scripts/queries", () => ({
  useResolvedTaskScript: () => ({ data: undefined }),
  useTaskRepoKeys: () => ({ keys: [] }),
  useUpdateTask: () => ({ mutateAsync: async () => undefined }),
}));

const ROOT = "C:/Repos";
const A = "C:/Repos/A";
const B = "C:/Repos/B";
const EMPTY = "Run a task to see its output here";

let taskSeq = 0;
function task(name?: string): TaskDef {
  taskSeq++;
  return {
    id: `v${taskSeq}`,
    name: name ?? `Task ${taskSeq}`,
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

function open(folder: string | null, tab: "tasks" | "changes" = "tasks") {
  act(() => {
    useUiStore.setState({
      view: folder === null ? "welcome" : "repo",
      repoPath: folder,
      repoName: folder,
      repoTab: tab,
    });
  });
}

async function startIn(
  folder: string,
  t: TaskDef = task(),
): Promise<ActiveRun> {
  open(folder);
  await act(() => useTaskRunStore.getState().request(t));
  const run = runForFolder(useTaskRunStore.getState(), folder);
  if (!run) throw new Error(`no run in ${folder}`);
  return run;
}

function exitEvent(run: ActiveRun, code: number | null) {
  const call = h.pty.ptyOpen.mock.calls.find((c) => c[0] === taskPtyId(run));
  if (!call) throw new Error(`no ptyOpen for ${taskPtyId(run)}`);
  act(() => (call[2] as (e: PtyEvent) => void)({ type: "exit", code }));
}

function pane(mode: "visible" | "hidden" = "visible") {
  return createElement(Activity, { mode, children: <TaskRunView /> });
}

/** The terminal element once the pane's host holds it. */
async function shownTerminal(container: HTMLElement): Promise<HTMLElement> {
  await waitFor(() => expect(container.querySelector(".xterm")).not.toBeNull());
  return container.querySelector(".xterm") as HTMLElement;
}

function termOf(el: Element) {
  const term = h.byElement.get(el);
  if (!term) throw new Error("no fake terminal for element");
  return term;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.pty.ptyOpen.mockImplementation(async () => undefined);
  h.pty.ptyClose.mockImplementation(async () => undefined);
  h.pty.ptyWrite.mockImplementation(async () => undefined);
  h.pty.ptyResize.mockImplementation(async () => undefined);
  useTaskRunStore.setState({ runs: {}, pending: null });
  open(A);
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

// The registry's first open waits on the page-load close-all; settle it once
// so every open below is sent in the step that starts it.
beforeAll(() => closeLeftoverTerminalsForTests());

describe("TaskRunView", () => {
  it("shows the open folder's run, and its controls act on that run", async () => {
    const { container } = render(pane());
    const run = await startIn(A);
    await shownTerminal(container);

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() =>
      expect(h.pty.ptyClose).toHaveBeenCalledWith(taskPtyId(run)),
    );
    // The close's settle reads Stopped; the exit that follows changes nothing.
    await waitFor(() => expect(screen.getByText("Stopped")).toBeTruthy());
    exitEvent(run, null);
    expect(screen.getByText("Stopped")).toBeTruthy();

    // A rerun starts once the previous run's close settled.
    fireEvent.click(screen.getByRole("button", { name: "Rerun" }));
    await waitFor(() =>
      expect(runForFolder(useTaskRunStore.getState(), A)?.token).not.toBe(
        run.token,
      ),
    );
    const again = runForFolder(useTaskRunStore.getState(), A);
    expect(h.pty.ptyOpen.mock.lastCall?.[1].cwd).toBe(A);
    await waitFor(() =>
      expect(container.querySelectorAll(".xterm")).toHaveLength(1),
    );

    exitEvent(again as ActiveRun, 0);
    fireEvent.click(screen.getByRole("button", { name: "Clear the run" }));
    // Clear removes the run once its close settled.
    await waitFor(() => expect(screen.getByText(EMPTY)).toBeTruthy());
    expect(runForFolder(useTaskRunStore.getState(), A)).toBeNull();
  });

  it("a Clear whose close fails keeps the run on screen with Clear usable", async () => {
    const error = vi.spyOn(toast, "error");
    const { container } = render(pane());
    const run = await startIn(A, task("build"));
    await shownTerminal(container);
    exitEvent(run, 0);
    h.pty.ptyClose.mockRejectedValueOnce({ kind: "io", message: "no" });
    fireEvent.click(screen.getByRole("button", { name: "Clear the run" }));
    await waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(error.mock.calls[0][0]).toBe("Couldn't stop “build”");
    expect(runForFolder(useTaskRunStore.getState(), A)?.token).toBe(run.token);
    expect(container.querySelector(".xterm")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear the run" }));
    await waitFor(() => expect(screen.getByText(EMPTY)).toBeTruthy());
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });

  it("a run keeps going across a repository switch and a close to Welcome", async () => {
    const { container } = render(pane());
    const run = await startIn(A);
    const el = await shownTerminal(container);

    open(B);
    expect(screen.getByText(EMPTY)).toBeTruthy();
    open(null);
    expect(screen.getByText(EMPTY)).toBeTruthy();
    open(A);
    expect(await shownTerminal(container)).toBe(el);
    expect(runForFolder(useTaskRunStore.getState(), A)).toBe(run);
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
  });

  it("a run can never start in a folder other than the one recorded", async () => {
    await startIn(A);
    open(B);
    open(null);
    open(B);
    const { container } = render(<StrictMode>{pane()}</StrictMode>);
    expect(screen.getByText(EMPTY)).toBeTruthy();
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    expect(h.pty.ptyOpen.mock.calls[0][1].cwd).toBe(A);

    open(A);
    const el = await shownTerminal(container);
    expect(el.parentElement?.children).toHaveLength(1);
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
  });

  it("Run and Rerun focus the new terminal once; a hide and show never does", async () => {
    const button = document.createElement("button");
    document.body.appendChild(button);
    const { container, rerender } = render(pane());
    button.focus();

    const run = await startIn(A);
    const term = termOf(await shownTerminal(container));
    await waitFor(() => expect(term.focus).toHaveBeenCalledTimes(1));
    expect(container.contains(document.activeElement)).toBe(true);

    button.focus();
    rerender(pane("hidden"));
    rerender(pane("visible"));
    await shownTerminal(container);
    expect(term.focus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(button);

    exitEvent(run, 0);
    fireEvent.click(screen.getByRole("button", { name: "Rerun" }));
    await waitFor(() => {
      const el = container.querySelector(".xterm");
      expect(el).not.toBeNull();
      expect(termOf(el as Element)).not.toBe(term);
    });
    const next = termOf(await shownTerminal(container));
    await waitFor(() => expect(next.focus).toHaveBeenCalledTimes(1));
    expect(term.focus).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Stop", null],
    ["Rerun", 0],
  ])(
    "%s drawn for one run never acts on a newer run in its folder",
    async (label, code) => {
      const { container } = render(pane());
      const run = await startIn(A);
      await shownTerminal(container);
      if (code !== null) exitEvent(run, code);
      const button = screen.getByRole("button", { name: label });
      const shown = runForFolder(useTaskRunStore.getState(), A) as ActiveRun;
      const newer: ActiveRun = { ...shown, token: shown.token + 1000 };
      const opens = h.pty.ptyOpen.mock.calls.length;
      // One step: the store moves on and the press lands before the pane re-renders.
      act(() => {
        useTaskRunStore.setState((s) => ({
          runs: { ...s.runs, [taskFolderKey(A)]: newer },
        }));
        fireEvent.click(button);
      });
      // Settled on its own first: a stale press that acted would have closed
      // and replaced the newer run by now.
      await act(() => new Promise((r) => setTimeout(r, 0)));
      expect(runForFolder(useTaskRunStore.getState(), A)).toBe(newer);
      expect(h.pty.ptyOpen).toHaveBeenCalledTimes(opens);
      expect(h.pty.ptyClose).not.toHaveBeenCalled();
      // Drawn for the newer run, the same control acts once its close settled.
      if (code !== null) {
        fireEvent.click(screen.getByRole("button", { name: label }));
        await waitFor(() =>
          expect(runForFolder(useTaskRunStore.getState(), A)?.token).not.toBe(
            newer.token,
          ),
        );
        expect(h.pty.ptyOpen).toHaveBeenCalledTimes(opens + 1);
      }
    },
  );

  it("Clear drawn for one run never clears a newer run in its folder", async () => {
    const { container } = render(pane());
    const run = await startIn(A);
    await shownTerminal(container);
    exitEvent(run, 0);
    const button = screen.getByRole("button", { name: "Clear the run" });
    const shown = runForFolder(useTaskRunStore.getState(), A) as ActiveRun;
    const newer: ActiveRun = { ...shown, token: shown.token + 1000 };
    const closes = h.pty.ptyClose.mock.calls.length;
    // One step: the store moves on and the press lands before the pane re-renders.
    act(() => {
      useTaskRunStore.setState((s) => ({
        runs: { ...s.runs, [taskFolderKey(A)]: newer },
      }));
      fireEvent.click(button);
    });
    // Settled on its own first: a stale press that acted would have removed
    // the newer run by now.
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(runForFolder(useTaskRunStore.getState(), A)).toBe(newer);
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(closes);
    // Drawn for the newer run, the same control clears it.
    fireEvent.click(screen.getByRole("button", { name: "Clear the run" }));
    await waitFor(() =>
      expect(runForFolder(useTaskRunStore.getState(), A)).toBeNull(),
    );
  });
});

describe("TaskRunView's Stop while it stops", () => {
  const REASON = "Stopping the task and the programs it started";

  /** The next `ptyClose`, settled by the test once the registry issued it. */
  function heldPtyClose() {
    type Held = { resolve: () => void; reject: (e: unknown) => void };
    const held: { current: Held | null } = { current: null };
    h.pty.ptyClose.mockImplementationOnce(
      () =>
        new Promise<void>((resolve, reject) => {
          held.current = { resolve, reject };
        }),
    );
    const issued = async (): Promise<Held> => {
      await waitFor(() => expect(held.current).not.toBeNull());
      return held.current as Held;
    };
    return {
      resolve: async () => {
        const c = await issued();
        await act(async () => c.resolve());
      },
      reject: async (e: unknown) => {
        const c = await issued();
        await act(async () => c.reject(e));
      },
    };
  }

  /** The header's first action, by its visible label. */
  const action = (name: string) => screen.getByRole("button", { name });

  it.each([
    ["before", true],
    ["after", false],
  ])(
    "holds Stop as Stopping… until the close resolves, then the same element reads Rerun with focus (exit %s it)",
    async (_n, early) => {
      const { container } = render(pane());
      const run = await startIn(A);
      await shownTerminal(container);
      const close = heldPtyClose();
      const stop = action("Stop");
      act(() => stop.focus());
      await userEvent.keyboard("{Enter}");

      expect(action("Stopping…")).toBe(stop);
      expect(document.activeElement).toBe(stop);
      expect(stop.getAttribute("aria-disabled")).toBe("true");
      const described = (stop.getAttribute("aria-describedby") ?? "").split(
        " ",
      );
      expect(
        described.map((id) => document.getElementById(id)?.textContent),
      ).toContain(REASON);
      expect(screen.getByText("Running")).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: "Clear the run" }),
      ).toBeNull();
      await userEvent.click(stop);
      await waitFor(() => expect(h.pty.ptyClose).toHaveBeenCalledTimes(1));

      if (early) {
        exitEvent(run, null);
        expect(action("Stopping…")).toBe(stop);
      }
      await close.resolve();
      expect(action("Rerun")).toBe(stop);
      if (!early) exitEvent(run, null);

      expect(action("Rerun")).toBe(stop);
      expect(document.activeElement).toBe(stop);
      expect(stop.getAttribute("aria-disabled")).toBeNull();
      const clear = action("Clear the run");
      expect(
        stop.compareDocumentPosition(clear) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(h.pty.ptyClose).toHaveBeenCalledTimes(1);

      const opens = h.pty.ptyOpen.mock.calls.length;
      expect(fireEvent.keyDown(stop, { key: "Enter", repeat: true })).toBe(
        false,
      );
      expect(h.pty.ptyOpen).toHaveBeenCalledTimes(opens);
      expect(runForFolder(useTaskRunStore.getState(), A)?.token).toBe(
        run.token,
      );
    },
  );

  it("shows a Stop pressed in the dock as Stopping…", async () => {
    const { container } = render(pane());
    const run = await startIn(A);
    await shownTerminal(container);
    const close = heldPtyClose();
    const stop = action("Stop");
    act(() => {
      void useTaskRunStore.getState().stop(A, run.token);
    });
    expect(action("Stopping…")).toBe(stop);
    await close.resolve();
  });

  it("gives the Stop back when the close fails", async () => {
    const error = vi.spyOn(toast, "error");
    const { container } = render(pane());
    await startIn(A, task("build"));
    await shownTerminal(container);
    const close = heldPtyClose();
    const stop = action("Stop");
    fireEvent.click(stop);
    expect(action("Stopping…")).toBe(stop);
    await waitFor(() => expect(h.pty.ptyClose).toHaveBeenCalledTimes(1));
    await close.reject({ kind: "io", message: "close failed" });
    await waitFor(() => expect(action("Stop")).toBe(stop));
    expect(stop.getAttribute("aria-disabled")).toBeNull();
    expect(error.mock.calls[0]?.[0]).toBe("Couldn't stop “build”");
    error.mockRestore();
  });
});

// After the other view cases: the view's chunk stays mocked from here on, and
// this case runs on fresh copies of the stores and the registry.
describe("TaskRunView when the terminal view's chunk fails to load", () => {
  it("shows the failure in the pane, and Retry mounts the terminal", async () => {
    let failures = 2;
    vi.doMock("@/features/terminal/Terminal", async (importOriginal) => {
      if (failures > 0) {
        failures--;
        throw new Error("chunk failed to load");
      }
      return importOriginal();
    });
    vi.resetModules();
    const { TaskRunView: FreshView } = await import(
      "@/features/scripts/TaskRunView"
    );
    const store = await import("@/lib/stores/taskRun");
    const ui = await import("@/lib/stores/ui");
    const reg = await import("@/features/terminal/sessions");
    await reg.closeLeftoverTerminals();
    act(() => {
      ui.useUiStore.setState({
        view: "repo",
        repoPath: A,
        repoName: A,
        repoTab: "tasks",
      });
    });
    await act(() => store.useTaskRunStore.getState().request(task("build")));
    const run = store.runForFolder(store.useTaskRunStore.getState(), A);
    if (!run) throw new Error("no run");
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();

    const { container } = render(
      <ErrorBoundary>
        <p>The rest of the app</p>
        <FreshView />
      </ErrorBoundary>,
    );
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByRole("status")).toHaveTextContent(
      "The terminal display didn't load. What's running here is still running.",
    );
    expect(screen.getByText("The rest of the app")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    expect(document.activeElement).toBe(outside);

    // A second failure keeps the same Retry, enabled again and focused.
    retry.focus();
    fireEvent.click(retry);
    expect(screen.getByRole("button", { name: "Retrying…" })).toBe(retry);
    expect(retry).toHaveAttribute("aria-disabled", "true");
    expect(retry).toHaveAccessibleDescription("Loading the terminal display");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Retry" })).toBe(retry),
    );
    expect(retry).not.toHaveAttribute("aria-disabled");
    expect(document.activeElement).toBe(retry);

    // An exit while the block shows drops the second sentence.
    exitEvent(run, 0);
    expect(screen.getByRole("status")).toHaveTextContent(
      /^The terminal display didn't load\.$/,
    );

    // Success mounts the terminal, which takes the Retry's focus.
    fireEvent.click(retry);
    const el = await shownTerminal(container);
    expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement?.closest(".xterm")).toBe(el),
    );
    expect(screen.getByText("The rest of the app")).toBeTruthy();
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    expect(h.pty.ptyClose).not.toHaveBeenCalled();

    cleanup();
    await act(async () => {
      await store.forgetTaskRuns(
        Object.values(store.useTaskRunStore.getState().runs),
      );
      await reg.disposeTerminalSessionsUnder(ROOT);
    });
  });

  /** Fresh copies of both panes and their stores, over a view chunk
   *  whose first `failures` imports fail and whose next waits on `hold`. */
  async function freshHosts(failures: number, hold?: Promise<void>) {
    let left = failures;
    vi.doMock("@/features/terminal/Terminal", async (importOriginal) => {
      if (left > 0) {
        left--;
        throw new Error("chunk failed to load");
      }
      await hold;
      return importOriginal();
    });
    vi.resetModules();
    const { TaskRunView: FreshView } = await import(
      "@/features/scripts/TaskRunView"
    );
    const { TerminalPane, openTerminal } = await import(
      "@/features/agent/panel/TerminalPane"
    );
    const agent = await import("@/features/agent/store");
    // The pane's folder check brings its own copy of react-query.
    const { QueryClient, QueryClientProvider } = await import(
      "./fixtures/fresh-query-client"
    );
    const client = new QueryClient();
    const store = await import("@/lib/stores/taskRun");
    const ui = await import("@/lib/stores/ui");
    const shells = await import("@/features/terminal/session-shells");
    const reg = await import("@/features/terminal/sessions");
    await reg.closeLeftoverTerminals();
    act(() => {
      ui.useUiStore.setState({
        view: "repo",
        repoPath: A,
        repoName: A,
        repoTab: "tasks",
      });
    });
    const startTask = async () => {
      await act(() => store.useTaskRunStore.getState().request(task("build")));
      const run = store.runForFolder(store.useTaskRunStore.getState(), A);
      if (!run) throw new Error("no run");
      return store.taskPtyId(run);
    };
    const s = summary("shared", {
      workspace: { ...CHECKOUT, path: `${ROOT}/shared` },
    });
    act(() => agent.useAgentStore.setState({ summaries: { [s.id]: s } }));
    function Session() {
      return (
        <QueryClientProvider client={client}>
          <div data-testid="session">
            <button type="button" onClick={() => openTerminal(s.id)}>
              Open terminal
            </button>
            <TerminalPane sessionId={s.id} />
          </div>
        </QueryClientProvider>
      );
    }
    const teardown = async () => {
      cleanup();
      await act(async () => {
        await store.forgetTaskRuns(
          Object.values(store.useTaskRunStore.getState().runs),
        );
        await shells.endSessionShell(s.id);
        await reg.disposeTerminalSessionsUnder(ROOT);
      });
    };
    /** Drops every armed focus request, so only a Retry's handoff can move
     *  focus after it. */
    const cancelAllFocus = () => {
      for (const id of reg.terminalSessionsUnder(ROOT))
        reg.cancelTerminalFocus(id);
    };
    return { FreshView, Session, ui, startTask, cancelAllFocus, teardown };
  }

  it("a focused Retry in the pane hands its focus to the terminal", async () => {
    const { FreshView, startTask, cancelAllFocus, teardown } =
      await freshHosts(1);
    await startTask();
    const { container } = render(<FreshView />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    cancelAllFocus();

    retry.focus();
    fireEvent.click(retry);
    const el = await shownTerminal(container);
    await waitFor(() =>
      expect(document.activeElement?.closest(".xterm")).toBe(el),
    );
    await teardown();
  });

  it("a focused Retry in an agent session's pane hands its focus to the terminal", async () => {
    const { Session, cancelAllFocus, teardown } = await freshHosts(1);
    render(<Session />);
    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    const retry = await screen.findByRole("button", { name: "Retry" });
    cancelAllFocus();

    retry.focus();
    fireEvent.click(retry);
    const host = screen.getByTestId("session");
    await waitFor(() => expect(host.querySelector(".xterm")).not.toBeNull());
    await waitFor(() =>
      expect(document.activeElement?.closest(".xterm")).toBe(
        host.querySelector(".xterm"),
      ),
    );
    await teardown();
  });

  it("a Retry that recovers while its pane is away never takes focus when the pane returns", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { FreshView, ui, startTask, teardown } = await freshHosts(1, hold);
    await startTask();
    const { container } = render(<FreshView />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    retry.focus();
    fireEvent.click(retry);

    // Switch away while the import is pending, then let it succeed.
    act(() => {
      ui.useUiStore.setState({ repoPath: B, repoName: B });
    });
    expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
    await act(async () => {
      release();
      await hold;
      await new Promise((r) => setTimeout(r, 0));
    });
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();

    act(() => {
      ui.useUiStore.setState({ repoPath: A, repoName: A });
    });
    const el = await shownTerminal(container);
    expect(termOf(el).focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(outside);
    await teardown();
  });

  it("a successful Retry leaves focus where the user moved it, the run's own focus request retired", async () => {
    const { FreshView, startTask, teardown } = await freshHosts(1);
    await startTask();
    const { container } = render(<FreshView />);
    const retry = await screen.findByRole("button", { name: "Retry" });

    retry.focus();
    fireEvent.click(retry);
    const elsewhere = document.createElement("button");
    document.body.appendChild(elsewhere);
    elsewhere.focus();
    const el = await shownTerminal(container);
    expect(termOf(el).focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(elsewhere);
    await teardown();
  });

  it("a Retry in one host mounts the terminal in every host showing the failure", async () => {
    const { FreshView, Session, startTask, teardown } = await freshHosts(1);
    await startTask();
    const { container } = render(
      <>
        <FreshView />
        <Session />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(2),
    );
    const host = screen.getByTestId("session");
    const [paneRetry] = screen
      .getAllByRole("button", { name: "Retry" })
      .filter((b) => !host.contains(b));
    if (!paneRetry) throw new Error("no Retry in the pane");

    fireEvent.click(paneRetry);
    await waitFor(() =>
      expect(container.querySelectorAll(".xterm")).toHaveLength(2),
    );
    expect(host.querySelector(".xterm")).not.toBeNull();
    expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
    await teardown();
  });
});

describe("TaskRunConfirm", () => {
  it("names the open folder's running task when asking to replace it", async () => {
    await startIn(A, task("Alpha"));
    await startIn(B, task("Beta"));
    render(<TaskRunConfirm />);
    await act(() => useTaskRunStore.getState().request(task("Gamma")));
    expect(screen.getByText(/Stops “Beta”/)).toBeTruthy();
    expect(screen.queryByText(/Stops “Alpha”/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Stop & run" }));
    expect(screen.queryByText(/Stops “Gamma”/)).toBeNull();
    // The new run starts once the replaced run's close has resolved.
    await act(() => new Promise((r) => setTimeout(r, 0)));
    const state = useTaskRunStore.getState();
    expect(runForFolder(state, B)?.task.name).toBe("Gamma");
    expect(runForFolder(state, A)?.task.name).toBe("Alpha");
    expect(runForFolder(state, A)?.status).toBe("running");
  });

  it("keeps the entered arguments when a run started meanwhile turns Run into Stop & run, which alone stops it", async () => {
    const old = await startIn(A);
    exitEvent(old, 0);
    let release!: () => void;
    h.pty.ptyClose.mockImplementationOnce(
      () => new Promise<void>((r) => (release = r)),
    );
    act(() => useTaskRunStore.getState().rerun(A, old.token));
    render(<TaskRunConfirm />);
    const t: TaskDef = { ...task("Gamma"), confirmBeforeRun: true };
    await act(() => useTaskRunStore.getState().request(t));
    const field = screen.getByLabelText("Arguments") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "--fast" } });
    await act(async () => {
      release();
      await new Promise((r) => setTimeout(r, 0));
    });
    const live = runForFolder(useTaskRunStore.getState(), A) as ActiveRun;
    expect(live.token).not.toBe(old.token);
    const closes = h.pty.ptyClose.mock.calls.length;

    fireEvent.keyDown(field, { key: "Enter" });
    const stopAndRun = await screen.findByRole("button", {
      name: "Stop & run",
    });
    expect(field.value).toBe("--fast");
    // A held Enter never presses the button it turned into.
    expect(fireEvent.keyDown(stopAndRun, { key: "Enter", repeat: true })).toBe(
      false,
    );
    fireEvent.keyDown(field, { key: "Enter" });
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(runForFolder(useTaskRunStore.getState(), A)).toBe(live);
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(closes);

    fireEvent.click(stopAndRun);
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(h.pty.ptyClose.mock.calls.map((c) => c[0])).toContain(
      taskPtyId(live),
    );
    expect(runForFolder(useTaskRunStore.getState(), A)).toMatchObject({
      task: t,
      args: "--fast",
    });
  });
});
