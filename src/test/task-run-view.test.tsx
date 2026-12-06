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
  forgetTaskRunsUnder,
  runForFolder,
  taskFolderKey,
  taskPtyId,
  useTaskRunStore,
} from "@/lib/stores/taskRun";
import { useUiStore } from "@/lib/stores/ui";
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
    await forgetTaskRunsUnder(ROOT);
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
      expect(el && termOf(el)).not.toBe(term);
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
});
