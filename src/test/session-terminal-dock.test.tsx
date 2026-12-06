import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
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
import { TabPanel } from "@/features/repository/TabPanel";
import type { AgentSession } from "@/features/sessions/store";
import { useSessionTerminal } from "@/features/sessions/useSessionTerminal";
import {
  endSessionShell,
  shellPtyId,
  useSessionShellsStore,
} from "@/features/terminal/session-shells";
import {
  attachTerminalSession,
  closeLeftoverTerminals as closeLeftoverTerminalsForTests,
  disposeTerminalSession,
  requestTerminalFocus,
  startTerminalSession,
  stopTerminalSession,
} from "@/features/terminal/sessions";
import { TerminalDock } from "@/features/terminal/TerminalDock";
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
      const el = document.createElement("div");
      el.className = "xterm";
      el.appendChild(document.createElement("textarea"));
      this.element = el;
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
    /** True: the registry mocks call through to F1's real registry. */
    real: false,
    FakeTerminal,
    FakeFit,
    pty: {
      ptyOpen: vi.fn(async () => undefined),
      ptyClose: vi.fn(async () => undefined),
      ptyWrite: vi.fn(async () => undefined),
      ptyResize: vi.fn(async () => undefined),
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
vi.mock("@/features/terminal/sessions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/terminal/sessions")>();
  return {
    ...actual,
    startTerminalSession: vi.fn(
      (...a: Parameters<typeof actual.startTerminalSession>) =>
        h.real ? actual.startTerminalSession(...a) : true,
    ),
    attachTerminalSession: vi.fn(
      (...a: Parameters<typeof actual.attachTerminalSession>) =>
        h.real ? actual.attachTerminalSession(...a) : () => undefined,
    ),
    stopTerminalSession: vi.fn((id: string) =>
      h.real
        ? actual.stopTerminalSession(id)
        : Promise.resolve({ ok: true as const }),
    ),
    disposeTerminalSession: vi.fn((id: string) =>
      h.real ? actual.disposeTerminalSession(id) : Promise.resolve(),
    ),
    requestTerminalFocus: vi.fn((id: string) => {
      if (h.real) actual.requestTerminalFocus(id);
    }),
  };
});

let seq = 0;
function session(): AgentSession {
  const id = `dock-${++seq}`;
  return {
    id,
    worktreePath: `C:/wt/${id}`,
    isolation: "worktree",
  } as AgentSession;
}

function Canvas({ session }: { session: AgentSession }) {
  const t = useSessionTerminal(session);
  return (
    <div>
      <button type="button" onClick={t.toggleTerminal}>
        Toggle terminal
      </button>
      <output data-testid="shell">
        {`${t.terminalOpen ? "open" : "closed"}:${t.launch?.token ?? "none"}`}
      </output>
      <TerminalDock
        session={session}
        open={t.terminalOpen}
        onOpenChange={t.setTerminalOpen}
        launch={t.launch}
        onRestart={t.restartTerminal}
        onStop={t.stopTerminal}
      />
    </div>
  );
}

/** SessionView keys its canvas by session id; RepositoryView hides the Agents
 *  tab through TabPanel's `<Activity>`. */
function Harness({
  session,
  mode = "visible",
}: {
  session: AgentSession;
  mode?: "visible" | "hidden";
}) {
  return (
    <TabPanel active={mode === "visible"}>
      <Canvas key={session.id} session={session} />
    </TabPanel>
  );
}

const shellText = () => screen.getByTestId("shell").textContent;
const tokenOf = (s: AgentSession) => {
  const shell = useSessionShellsStore.getState().shells[s.id];
  if (!shell) throw new Error(`no shell record for ${s.id}`);
  return shell.launch.token;
};

function outsideButton(): HTMLButtonElement {
  const button = document.createElement("button");
  button.textContent = "outside";
  document.body.appendChild(button);
  button.focus();
  return button;
}

/** The lazy view mounted and attached its session. */
async function attached(id: string) {
  await waitFor(() =>
    expect(attachTerminalSession).toHaveBeenCalledWith(id, expect.anything()),
  );
}

const stopsAndDisposes = () =>
  vi.mocked(stopTerminalSession).mock.calls.length +
  vi.mocked(disposeTerminalSession).mock.calls.length;

beforeEach(() => {
  vi.clearAllMocks();
  h.real = false;
});

afterEach(async () => {
  cleanup();
  for (const id of Object.keys(useSessionShellsStore.getState().shells)) {
    await endSessionShell(id);
  }
  document.body.replaceChildren();
  expect(unmockedCommands).toEqual([]);
});

// The registry's first open waits on the page-load close-all; settle it once
// so every open below is sent in the step that starts it.
beforeAll(() => closeLeftoverTerminalsForTests());

describe("agent session shell lifetime", () => {
  it("outlives its view, and asks for focus only after a gesture", async () => {
    const a = session();
    const b = session();

    // (s1) A mount starts nothing and asks for nothing.
    const view = render(<Harness session={a} />);
    expect(startTerminalSession).not.toHaveBeenCalled();
    expect(requestTerminalFocus).not.toHaveBeenCalled();
    expect(shellText()).toBe("closed:none");

    // (s2) Toggle launches the host shell once and focuses it once.
    fireEvent.click(screen.getByRole("button", { name: "Toggle terminal" }));
    const idA = shellPtyId(a.id, tokenOf(a));
    expect(startTerminalSession).toHaveBeenCalledTimes(1);
    expect(startTerminalSession).toHaveBeenCalledWith(idA, {
      kind: "host",
      cwd: a.worktreePath,
      ports: [],
    });
    expect(shellText()).toBe(`open:${tokenOf(a)}`);
    await attached(idA);
    expect(requestTerminalFocus).toHaveBeenCalledTimes(1);
    expect(requestTerminalFocus).toHaveBeenLastCalledWith(idA);

    // (s3) Re-keying to another session closes nothing.
    view.rerender(<Harness session={b} />);
    expect(shellText()).toBe("closed:none");
    expect(disposeTerminalSession).not.toHaveBeenCalled();
    expect(stopTerminalSession).not.toHaveBeenCalled();
    expect(requestTerminalFocus).toHaveBeenCalledTimes(1);

    // (s4) Back to A: the dock is open again, no new start, no focus.
    view.rerender(<Harness session={a} />);
    expect(shellText()).toBe(`open:${tokenOf(a)}`);
    expect(startTerminalSession).toHaveBeenCalledTimes(1);
    expect(requestTerminalFocus).toHaveBeenCalledTimes(1);

    // (s5) An `<Activity>` hide then show.
    view.rerender(<Harness session={a} mode="hidden" />);
    view.rerender(<Harness session={a} />);
    expect(shellText()).toBe(`open:${tokenOf(a)}`);
    expect(startTerminalSession).toHaveBeenCalledTimes(1);
    expect(stopsAndDisposes()).toBe(0);
    expect(requestTerminalFocus).toHaveBeenCalledTimes(1);

    // (s6) Unmount (repository switch, close, takeover) and mount again.
    view.unmount();
    const attachesBefore = vi.mocked(attachTerminalSession).mock.calls.length;
    const again = render(<Harness session={a} />);
    expect(shellText()).toBe(`open:${tokenOf(a)}`);
    await waitFor(() =>
      expect(
        vi
          .mocked(attachTerminalSession)
          .mock.calls.slice(attachesBefore)
          .map(([id]) => id),
      ).toContain(idA),
    );
    expect(startTerminalSession).toHaveBeenCalledTimes(1);
    expect(stopsAndDisposes()).toBe(0);
    expect(requestTerminalFocus).toHaveBeenCalledTimes(1);

    // (s7) A closed dock comes back closed, launched, and leaves focus alone.
    fireEvent.click(screen.getByRole("button", { name: "Hide terminal" }));
    expect(shellText()).toBe(`closed:${tokenOf(a)}`);
    const outside = outsideButton();
    again.rerender(<Harness session={b} />);
    again.rerender(<Harness session={a} />);
    expect(shellText()).toBe(`closed:${tokenOf(a)}`);
    expect(requestTerminalFocus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(outside);

    // (s8) Opening the dock is a gesture.
    fireEvent.click(screen.getByRole("button", { name: "Toggle terminal" }));
    expect(shellText()).toBe(`open:${tokenOf(a)}`);
    expect(requestTerminalFocus).toHaveBeenCalledTimes(2);
    expect(requestTerminalFocus).toHaveBeenLastCalledWith(idA);

    // (s9) Restart focuses the NEW shell once.
    fireEvent.click(screen.getByRole("button", { name: "Restart the shell" }));
    const restarted = shellPtyId(a.id, tokenOf(a));
    expect(restarted).not.toBe(idA);
    expect(disposeTerminalSession).toHaveBeenCalledTimes(1);
    expect(disposeTerminalSession).toHaveBeenCalledWith(idA);
    expect(startTerminalSession).toHaveBeenCalledTimes(2);
    expect(startTerminalSession).toHaveBeenLastCalledWith(restarted, {
      kind: "host",
      cwd: a.worktreePath,
      ports: [],
    });
    expect(shellText()).toBe(`open:${tokenOf(a)}`);
    expect(requestTerminalFocus).toHaveBeenCalledTimes(3);
    expect(requestTerminalFocus).toHaveBeenLastCalledWith(restarted);
  });

  it("a dock collapsed before its shell attaches never takes focus", async () => {
    h.real = true;
    const c = session();
    render(<Harness session={c} />);
    const outside = outsideButton();
    // Open and collapse in one step: the gesture's request is armed in the
    // registry, and the view attaches only once xterm's chunk has loaded.
    fireEvent.click(screen.getByRole("button", { name: "Toggle terminal" }));
    expect(requestTerminalFocus).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Hide terminal" }));
    outside.focus();
    expect(shellText()).toBe(`closed:${tokenOf(c)}`);
    await waitFor(() =>
      expect(document.querySelector(".xterm")).not.toBeNull(),
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).toBe(outside);

    // Opening it again is a gesture, and focuses the shell.
    fireEvent.click(screen.getByRole("button", { name: "Toggle terminal" }));
    await waitFor(() =>
      expect(document.activeElement?.closest(".xterm")).not.toBeNull(),
    );
  });

  it("runs the same sequence on the real registry: two opens, one close", async () => {
    h.real = true;
    const a = session();
    const b = session();

    const view = render(<Harness session={a} />);
    fireEvent.click(screen.getByRole("button", { name: "Toggle terminal" }));
    const idA = shellPtyId(a.id, tokenOf(a));
    // The gesture's focus lands in the shell once its view attached.
    await waitFor(() =>
      expect(document.activeElement?.closest(".xterm")).not.toBeNull(),
    );

    view.rerender(<Harness session={b} />);
    view.rerender(<Harness session={a} />);
    view.rerender(<Harness session={a} mode="hidden" />);
    view.rerender(<Harness session={a} />);
    view.unmount();
    const again = render(<Harness session={a} />);
    await waitFor(() =>
      expect(document.querySelector(".xterm")).not.toBeNull(),
    );
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    expect(h.pty.ptyClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Hide terminal" }));
    const outside = outsideButton();
    again.rerender(<Harness session={b} />);
    again.rerender(<Harness session={a} />);
    await waitFor(() =>
      expect(document.querySelector(".xterm")).not.toBeNull(),
    );
    expect(shellText()).toBe(`closed:${tokenOf(a)}`);
    expect(document.activeElement).toBe(outside);

    fireEvent.click(screen.getByRole("button", { name: "Toggle terminal" }));
    fireEvent.click(screen.getByRole("button", { name: "Restart the shell" }));
    await waitFor(() => expect(h.pty.ptyClose).toHaveBeenCalledTimes(1));
    expect(h.pty.ptyClose).toHaveBeenCalledWith(idA);
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(2);
    expect(h.pty.ptyOpen).toHaveBeenNthCalledWith(
      2,
      shellPtyId(a.id, tokenOf(a)),
      expect.anything(),
      expect.anything(),
    );
  });
});

// Last: the view's chunk stays mocked from here on, and this case runs on
// fresh copies of the dock, the shell store and the registry.
describe("the dock when the terminal view's chunk fails to load", () => {
  it("shows the failure in the dock, and Retry mounts the shell's terminal", async () => {
    h.real = true;
    let failures = 2;
    vi.doMock("@/features/terminal/Terminal", async (importOriginal) => {
      if (failures > 0) {
        failures--;
        throw new Error("chunk failed to load");
      }
      return importOriginal();
    });
    vi.resetModules();
    const { TerminalDock: FreshDock } = await import(
      "@/features/terminal/TerminalDock"
    );
    const { useSessionTerminal: useFreshTerminal } = await import(
      "@/features/sessions/useSessionTerminal"
    );
    const shells = await import("@/features/terminal/session-shells");
    const reg = await import("@/features/terminal/sessions");
    await reg.closeLeftoverTerminals();
    const s = session();

    function FreshCanvas() {
      const t = useFreshTerminal(s);
      return (
        <div>
          <button type="button" onClick={t.toggleTerminal}>
            Toggle terminal
          </button>
          <FreshDock
            session={s}
            open={t.terminalOpen}
            onOpenChange={t.setTerminalOpen}
            launch={t.launch}
            onRestart={t.restartTerminal}
            onStop={t.stopTerminal}
          />
        </div>
      );
    }

    render(
      <ErrorBoundary>
        <FreshCanvas />
      </ErrorBoundary>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Toggle terminal" }));

    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByRole("status")).toHaveTextContent(
      "The terminal display didn't load. What's running here is still running.",
    );
    // The dock's own chrome stays; the app's error screen never shows.
    expect(screen.getByRole("button", { name: "Hide terminal" })).toBeTruthy();
    expect(screen.queryByText("Something went wrong")).toBeNull();

    retry.focus();
    fireEvent.click(retry);
    expect(screen.getByRole("button", { name: "Retrying…" })).toBe(retry);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Retry" })).toBe(retry),
    );
    expect(retry).not.toHaveAttribute("aria-disabled");
    expect(document.activeElement).toBe(retry);

    // Success hands the Retry's focus to the revealed terminal.
    fireEvent.click(retry);
    await waitFor(() =>
      expect(document.activeElement?.closest(".xterm")).not.toBeNull(),
    );
    expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    expect(h.pty.ptyClose).not.toHaveBeenCalled();

    cleanup();
    await shells.endSessionShell(s.id);
  });
});
