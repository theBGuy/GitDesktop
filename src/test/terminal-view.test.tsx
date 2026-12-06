import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { Activity, createElement, StrictMode } from "react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  closeLeftoverTerminals as closeLeftoverTerminalsForTests,
  disposeTerminalSessionsUnder,
  startTerminalSession,
  type TerminalStartOpts,
} from "@/features/terminal/sessions";
import { Terminal } from "@/features/terminal/Terminal";
import type { PtyEvent } from "@/lib/pty";
import { unmockedCommands } from "./setup";

const h = vi.hoisted(() => {
  const byElement = new WeakMap<Element, FakeTerminal>();

  class FakeFit {
    term: FakeTerminal | null = null;
    activate(term: FakeTerminal) {
      this.term = term;
    }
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
    loadAddon = vi.fn((addon: FakeFit) => addon.activate(this));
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

const CWD = "C:/Repos/View";
let seq = 0;
const nextId = () => `view-${++seq}`;

function start(): TerminalStartOpts {
  return { kind: "task", cwd: CWD, ports: [], interpreter: "bash", body: "x" };
}

function view(
  id: string,
  mode: "visible" | "hidden" = "visible",
  key?: string,
) {
  return createElement(Activity, {
    mode,
    children: <Terminal key={key} sessionId={id} className="term-host" />,
  });
}

function hostOf(container: HTMLElement): HTMLElement {
  const el = container.querySelector(".term-host");
  if (!(el instanceof HTMLElement)) throw new Error("no terminal host");
  return el;
}

/** The session element once it sits directly in `host`. */
async function placed(host: HTMLElement): Promise<HTMLElement> {
  await vi.waitFor(() =>
    expect(host.querySelector(":scope > .xterm")).not.toBeNull(),
  );
  return host.querySelector(":scope > .xterm") as HTMLElement;
}

function termOf(el: Element) {
  const term = h.byElement.get(el);
  if (!term) throw new Error("no fake terminal for element");
  return term;
}

function outsideButton(): HTMLButtonElement {
  const button = document.createElement("button");
  document.body.appendChild(button);
  button.focus();
  return button;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.pty.ptyOpen.mockImplementation(async () => undefined);
  h.pty.ptyClose.mockImplementation(async () => undefined);
  h.pty.ptyWrite.mockImplementation(async () => undefined);
  h.pty.ptyResize.mockImplementation(async () => undefined);
});

afterEach(async () => {
  cleanup();
  await disposeTerminalSessionsUnder(CWD);
  document.body.replaceChildren();
  expect(unmockedCommands).toEqual([]);
});

// The registry's first open waits on the page-load close-all; settle it once
// so every open below is sent in the step that starts it.
beforeAll(() => closeLeftoverTerminalsForTests());

describe("Terminal view", () => {
  it("hiding or unmounting a view never closes its process", async () => {
    const id = nextId();
    startTerminalSession(id, start());
    const { container, rerender, unmount } = render(view(id));
    const host = hostOf(container);
    const el = await placed(host);

    rerender(view(id, "hidden"));
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
    expect(el.parentElement).toBeNull();

    rerender(view(id, "visible"));
    expect(await placed(host)).toBe(el);

    unmount();
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    expect(termOf(el).dispose).not.toHaveBeenCalled();
  });

  it("StrictMode double mount, hide then show, and a remount leave one pty_open for the id", async () => {
    const id = nextId();
    startTerminalSession(id, start());
    const strict = (mode: "visible" | "hidden") => (
      <StrictMode>{view(id, mode)}</StrictMode>
    );

    const first = render(strict("visible"));
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    const el = await placed(hostOf(first.container));
    expect(h.pty.ptyClose).not.toHaveBeenCalled();

    first.rerender(strict("hidden"));
    first.rerender(strict("visible"));
    expect(await placed(hostOf(first.container))).toBe(el);
    expect(hostOf(first.container).children).toHaveLength(1);

    first.unmount();
    const second = render(strict("visible"));
    expect(await placed(hostOf(second.container))).toBe(el);
    expect(hostOf(second.container).children).toHaveLength(1);
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
  });

  it("attaching never moves focus", async () => {
    const button = outsideButton();
    const id = nextId();
    startTerminalSession(id, start());
    const { container, rerender } = render(view(id));
    const host = hostOf(container);
    const term = termOf(await placed(host));
    expect(term.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);

    rerender(view(id, "hidden"));
    rerender(view(id, "visible"));
    await placed(host);
    expect(term.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);
  });

  it("a StrictMode mount, a remount and a session swap never move focus", async () => {
    const button = outsideButton();
    const a = nextId();
    const b = nextId();
    startTerminalSession(a, start());
    startTerminalSession(b, start());
    const first = render(<StrictMode>{view(a)}</StrictMode>);
    const termA = termOf(await placed(hostOf(first.container)));
    first.unmount();

    const second = render(view(a));
    await placed(hostOf(second.container));
    second.rerender(view(b));
    const termB = termOf(await placed(hostOf(second.container)));
    expect(termB).not.toBe(termA);
    expect(termA.focus).not.toHaveBeenCalled();
    expect(termB.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button);
  });

  it.each([
    ["without a key", false],
    ["with a key", true],
  ])(
    "changing sessionId %s swaps the host's element and keeps the old process",
    async (_label, keyed) => {
      const a = nextId();
      const b = nextId();
      startTerminalSession(a, start());
      startTerminalSession(b, start());
      const { container, rerender } = render(
        view(a, "visible", keyed ? a : undefined),
      );
      const elA = await placed(hostOf(container));

      rerender(view(b, "visible", keyed ? b : undefined));
      const host = hostOf(container);
      const elB = await placed(host);
      expect(elB).not.toBe(elA);
      expect([...host.children]).toEqual([elB]);
      expect(elA.parentElement).toBeNull();
      expect(termOf(elA).dispose).not.toHaveBeenCalled();
      expect(h.pty.ptyClose).not.toHaveBeenCalled();
      expect(h.pty.ptyOpen).toHaveBeenCalledTimes(2);
    },
  );

  it("an unknown id renders the empty host", async () => {
    const { container, unmount } = render(view("view-unknown"));
    await new Promise((r) => setTimeout(r, 0));
    expect(hostOf(container).children).toHaveLength(0);
    unmount();
    expect(h.pty.ptyOpen).not.toHaveBeenCalled();
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
  });
});

describe("display load failure", () => {
  // xterm loads once per registry, so this case loads a fresh registry and
  // view whose chunk fails twice before it loads.
  it("shows the failure with a Retry that reloads only the display", async () => {
    let failures = 2;
    vi.doMock("@xterm/xterm", async () => {
      if (failures > 0) {
        failures--;
        throw new Error("chunk failed to load");
      }
      return { Terminal: h.FakeTerminal };
    });
    vi.resetModules();
    const reg = await import("@/features/terminal/sessions");
    const { Terminal: FreshTerminal } = await import(
      "@/features/terminal/Terminal"
    );
    await reg.closeLeftoverTerminals();
    const id = nextId();
    reg.startTerminalSession(id, start());
    const outside = outsideButton();
    const { container } = render(
      <FreshTerminal sessionId={id} className="term-host" />,
    );
    const host = hostOf(container);

    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(host).toHaveTextContent(
      "The terminal display didn't load. What's running here is still running.",
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "The terminal display didn't load. What's running here is still running.",
    );
    expect(document.activeElement).toBe(outside);

    // A second failure shows the block again, focus still on its Retry.
    retry.focus();
    fireEvent.click(retry);
    const held = screen.getByRole("button", { name: "Retrying…" });
    expect(held).toBe(retry);
    expect(held).toHaveAttribute("aria-disabled", "true");
    expect(held).toHaveAccessibleDescription("Loading the terminal display");
    expect(await screen.findByRole("button", { name: "Retry" })).toBe(retry);
    expect(document.activeElement).toBe(retry);

    // Success shows the terminal, which takes the Retry's focus.
    fireEvent.click(retry);
    const el = await placed(host);
    expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
    expect([...host.children]).toEqual([el]);
    expect(document.activeElement?.closest(".xterm")).toBe(el);
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
    await reg.disposeTerminalSessionsUnder(CWD);
  });

  it("a successful Retry leaves focus where the user moved it, the start's focus request retired", async () => {
    let failures = 1;
    vi.doMock("@xterm/xterm", async () => {
      if (failures > 0) {
        failures--;
        throw new Error("chunk failed to load");
      }
      return { Terminal: h.FakeTerminal };
    });
    vi.resetModules();
    const reg = await import("@/features/terminal/sessions");
    const { Terminal: FreshTerminal } = await import(
      "@/features/terminal/Terminal"
    );
    await reg.closeLeftoverTerminals();
    const id = nextId();
    reg.startTerminalSession(id, start());
    // A launch's own focus request, armed before anything is attached.
    reg.requestTerminalFocus(id);
    const { container } = render(
      <FreshTerminal sessionId={id} className="term-host" />,
    );
    const host = hostOf(container);
    const retry = await screen.findByRole("button", { name: "Retry" });

    retry.focus();
    fireEvent.click(retry);
    const elsewhere = outsideButton();
    const el = await placed(host);
    expect(termOf(el).focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(elsewhere);
    await reg.disposeTerminalSessionsUnder(CWD);
  });

  it("a focused Retry of the view's chunk hands focus to the terminal when xterm failed too", async () => {
    let xtermFailures = 1;
    vi.doMock("@xterm/xterm", async () => {
      if (xtermFailures > 0) {
        xtermFailures--;
        throw new Error("chunk failed to load");
      }
      return { Terminal: h.FakeTerminal };
    });
    let viewFailures = 1;
    vi.doMock("@/features/terminal/Terminal", async (importOriginal) => {
      if (viewFailures > 0) {
        viewFailures--;
        throw new Error("chunk failed to load");
      }
      return importOriginal();
    });
    try {
      vi.resetModules();
      const reg = await import("@/features/terminal/sessions");
      const { LazyTerminal } = await import("@/features/terminal/LazyTerminal");
      await reg.closeLeftoverTerminals();
      const id = nextId();
      reg.startTerminalSession(id, start());
      const { container } = render(
        <LazyTerminal
          sessionId={id}
          className="term-host"
          loadingName="the terminal"
        />,
      );
      const retry = await screen.findByRole("button", { name: "Retry" });
      await vi.waitFor(() => expect(reg.terminalDisplay(id)).toBe("failed"));

      retry.focus();
      fireEvent.click(retry);
      // The chunk's failure block wears the host's class too: find the host
      // once the view replaced it.
      await vi.waitFor(() =>
        expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull(),
      );
      const el = await placed(hostOf(container));
      await vi.waitFor(() =>
        expect(document.activeElement?.closest(".xterm")).toBe(el),
      );
      await reg.disposeTerminalSessionsUnder(CWD);
    } finally {
      vi.doUnmock("@/features/terminal/Terminal");
    }
  });

  it("says the process still runs only while it does", async () => {
    vi.doMock("@xterm/xterm", async () => {
      throw new Error("chunk failed to load");
    });
    vi.resetModules();
    const reg = await import("@/features/terminal/sessions");
    const { Terminal: FreshTerminal } = await import(
      "@/features/terminal/Terminal"
    );
    await reg.closeLeftoverTerminals();
    const exited = nextId();
    const stopped = nextId();
    reg.startTerminalSession(exited, start());
    reg.startTerminalSession(stopped, start());
    const { rerender } = render(
      <FreshTerminal sessionId={exited} className="term-host" />,
    );
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(
      "The terminal display didn't load. What's running here is still running.",
    );

    // An exit while the block shows drops the second sentence.
    const call = h.pty.ptyOpen.mock.calls.find((c) => c[0] === exited);
    if (!call) throw new Error(`no ptyOpen for ${exited}`);
    act(() => (call[2] as (e: PtyEvent) => void)({ type: "exit", code: 0 }));
    expect(screen.getByRole("status")).toHaveTextContent(
      /^The terminal display didn't load\.$/,
    );
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();

    // So does a resolved close with no exit event yet.
    rerender(<FreshTerminal sessionId={stopped} className="term-host" />);
    await vi.waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "What's running here is still running.",
      ),
    );
    await act(() => reg.stopTerminalSession(stopped));
    expect(screen.getByRole("status")).toHaveTextContent(
      /^The terminal display didn't load\.$/,
    );
    await reg.disposeTerminalSessionsUnder(CWD);
  });
});
