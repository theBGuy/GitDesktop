import { cleanup, render } from "@testing-library/react";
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
