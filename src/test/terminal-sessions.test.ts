import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { TerminalStartOpts } from "@/features/terminal/sessions";
import type { PtyEvent, PtyOpts } from "@/lib/pty";
import { unmockedCommands } from "./setup";

type Chunk = string | Uint8Array;

const h = vi.hoisted(() => {
  class FakeFit {
    term: { element?: HTMLElement; cols: number; rows: number } | null = null;
    activate(term: FakeFit["term"]) {
      this.term = term;
    }
    fit = vi.fn(() => {
      const parent = this.term?.element?.parentElement;
      if (!this.term || !parent) return;
      this.term.cols = Math.floor(parent.clientWidth / 10);
      this.term.rows = Math.floor(parent.clientHeight / 20);
    });
    dispose = () => undefined;
  }

  class FakeTerminal {
    element: HTMLElement | undefined = undefined;
    cols: number;
    rows: number;
    written: (string | Uint8Array)[] = [];
    dataHandler: ((d: string) => void) | null = null;
    disposed = false;
    options: { cols: number; rows: number };
    constructor(options: { cols: number; rows: number }) {
      this.options = options;
      this.cols = options.cols;
      this.rows = options.rows;
      state.terms.push(this);
    }
    open = vi.fn((host: HTMLElement) => {
      this.element = document.createElement("div");
      this.element.className = "xterm";
      host.appendChild(this.element);
    });
    write = vi.fn((chunk: string | Uint8Array) => {
      this.written.push(chunk);
    });
    onData = vi.fn((cb: (d: string) => void) => {
      this.dataHandler = cb;
      return { dispose: () => undefined };
    });
    loadAddon = vi.fn((addon: FakeFit) => addon.activate(this));
    focus = vi.fn();
    refresh = vi.fn();
    resize = vi.fn();
    dispose = vi.fn(() => {
      this.disposed = true;
      this.element?.remove();
    });
  }

  const state = {
    terms: [] as FakeTerminal[],
    /** Holds the xterm chunk load open until it settles. */
    gate: null as Promise<void> | null,
    /** Lets every held chunk load go at the end of a test. */
    drain: Promise.resolve() as Promise<void>,
    /** Chunk loads still to fail. */
    failLoads: 0,
    loadAttempts: 0,
    pty: {
      ptyOpen: vi.fn(),
      ptyClose: vi.fn(),
      ptyWrite: vi.fn(),
      ptyResize: vi.fn(),
    },
    /** The page-load close-all; resolves unless a test swaps it. */
    closeAll: vi.fn((): Promise<void> => Promise.resolve()),
    /** The platform `isWindows` answers; jsdom's empty platform reads as neither. */
    windows: true,
    FakeTerminal,
    FakeFit,
  };
  return state;
});

vi.mock("@/lib/pty", () => h.pty);
vi.mock("@/lib/tauri/invoke", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri/invoke")>();
  return {
    ...actual,
    invoke: vi.fn((cmd: string, args?: Record<string, unknown>) =>
      cmd === "pty_close_all" ? h.closeAll() : actual.invoke(cmd, args),
    ),
  };
});
vi.mock("@xterm/addon-fit", () => ({ FitAddon: h.FakeFit }));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return h.windows;
  },
}));

/** Re-registered per test: a factory's result outlives `vi.resetModules`, so
 *  only a fresh registration makes each test's first load wait on its gate. */
function mockXtermChunk() {
  vi.doMock("@xterm/xterm", async () => {
    h.loadAttempts++;
    await Promise.race([h.gate, h.drain]);
    if (h.failLoads > 0) {
      h.failLoads--;
      throw new Error("chunk failed to load");
    }
    return { Terminal: h.FakeTerminal };
  });
}

type FakeTerm = InstanceType<typeof h.FakeTerminal>;
type OnEvent = (e: PtyEvent) => void;

/** A registry whose page-load close-all already settled, so an open is sent
 *  in the step that starts it. */
const fresh = async () => {
  const reg = await unsettled();
  await reg.closeLeftoverTerminals();
  return reg;
};
/** Each test's starts, disposed in its cleanup so no session or chunk load of
 *  one test lands in the next. */
let disposals: (() => Promise<void>)[] = [];
const unsettled = async () => {
  vi.resetModules();
  const mod = await import("@/features/terminal/sessions");
  return {
    ...mod,
    startTerminalSession: (
      ...a: Parameters<typeof mod.startTerminalSession>
    ) => {
      disposals.push(() => mod.disposeTerminalSession(a[0]));
      return mod.startTerminalSession(...a);
    },
  };
};
type Registry = Awaited<ReturnType<typeof fresh>>;

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Resolves after a few macrotasks: long enough for a mocked dynamic import
 *  and its continuations to land. */
async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

function tracked<T>(p: Promise<T>) {
  const t: { done: boolean; value?: T } = { done: false };
  p.then((value) => {
    t.done = true;
    t.value = value;
  });
  return t;
}

const ROOT = "C:/Repos/A";
function opts(cwd = ROOT, kind: PtyOpts["kind"] = "task"): TerminalStartOpts {
  return { kind, cwd, ports: [], interpreter: "bash", body: "echo hi" };
}

function host(width = 0, height = 0): HTMLDivElement {
  const el = document.createElement("div");
  Object.defineProperty(el, "clientWidth", {
    configurable: true,
    get: () => width,
  });
  Object.defineProperty(el, "clientHeight", {
    configurable: true,
    get: () => height,
  });
  document.body.appendChild(el);
  return el;
}

function resizeHost(el: HTMLElement, width: number, height: number) {
  Object.defineProperty(el, "clientWidth", {
    configurable: true,
    get: () => width,
  });
  Object.defineProperty(el, "clientHeight", {
    configurable: true,
    get: () => height,
  });
}

function handlerOf(id: string): OnEvent {
  const call = h.pty.ptyOpen.mock.calls.find((c) => c[0] === id);
  if (!call) throw new Error(`no ptyOpen for ${id}`);
  return call[2] as OnEvent;
}

function output(text: string): PtyEvent {
  return { type: "output", data: btoa(text) };
}

function screen(term: FakeTerm): string {
  return term.written
    .map((c: Chunk) =>
      typeof c === "string" ? c : new TextDecoder().decode(c),
    )
    .join("");
}

async function loadedTerm(index = 0): Promise<FakeTerm> {
  await vi.waitFor(() => expect(h.terms.length).toBeGreaterThan(index));
  return h.terms[index];
}

class CapturingResizeObserver {
  static all: CapturingResizeObserver[] = [];
  targets: Element[] = [];
  disconnected = false;
  cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
    CapturingResizeObserver.all.push(this);
  }
  observe(t: Element) {
    this.targets.push(t);
  }
  unobserve = () => undefined;
  disconnect() {
    this.disconnected = true;
  }
  fire() {
    this.cb([], this as unknown as ResizeObserver);
  }
}

let reg: Registry;

let releaseDrain: () => void = () => undefined;

beforeEach(async () => {
  h.terms.length = 0;
  h.gate = null;
  const drain = deferred();
  h.drain = drain.promise;
  releaseDrain = drain.resolve;
  disposals = [];
  h.failLoads = 0;
  h.loadAttempts = 0;
  h.pty.ptyOpen.mockImplementation(async () => undefined);
  h.pty.ptyClose.mockImplementation(async () => undefined);
  h.pty.ptyWrite.mockImplementation(async () => undefined);
  h.pty.ptyResize.mockImplementation(async () => undefined);
  CapturingResizeObserver.all = [];
  vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
  mockXtermChunk();
  reg = await fresh();
});

afterEach(async () => {
  // A dispose tears its view down at once; a close it waits on may never
  // settle here, so the cleanup awaits only the held chunk loads it releases.
  h.pty.ptyClose.mockImplementation(async () => undefined);
  for (const dispose of disposals) void dispose();
  releaseDrain();
  await settle();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  expect(unmockedCommands).toEqual([]);
});

afterAll(() => expect(unmockedCommands).toEqual([]));

describe("startTerminalSession", () => {
  it("starting an id twice opens one process", () => {
    const first = reg.startTerminalSession("t1", opts());
    const second = reg.startTerminalSession("t1", opts("C:/Repos/B"));
    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    expect(h.pty.ptyOpen).toHaveBeenCalledWith(
      "t1",
      { ...opts(), cols: 80, rows: 24 },
      expect.any(Function),
    );
  });

  it("an exited id stays remembered, and a disposing one until its close succeeds", async () => {
    reg.startTerminalSession("t1", opts());
    handlerOf("t1")({ type: "exit", code: 0 });
    expect(reg.startTerminalSession("t1", opts())).toBe(false);

    reg.startTerminalSession("t2", opts());
    const close = deferred();
    h.pty.ptyClose.mockImplementationOnce(() => close.promise);
    const disposed = reg.disposeTerminalSession("t2");
    expect(reg.startTerminalSession("t2", opts())).toBe(false);
    close.resolve();
    await disposed;
    expect(reg.startTerminalSession("t2", opts())).toBe(true);
    expect(h.pty.ptyOpen.mock.calls.map((c) => c[0])).toEqual([
      "t1",
      "t2",
      "t2",
    ]);
  });

  it("starts at the last grid a view measured for its kind, 80x24 before any", async () => {
    reg.startTerminalSession("t1", opts());
    await loadedTerm();
    reg.attachTerminalSession("t1", host(1000, 600));
    reg.startTerminalSession("t2", opts());
    reg.startTerminalSession("s1", opts(ROOT, "host"));
    const grids = h.pty.ptyOpen.mock.calls.map((c) => {
      const o = c[1] as PtyOpts;
      return [c[0], o.cols, o.rows];
    });
    expect(grids).toEqual([
      ["t1", 80, 24],
      ["t2", 100, 30],
      ["s1", 80, 24],
    ]);
    const t2 = await loadedTerm(1);
    expect([t2.options.cols, t2.options.rows]).toEqual([100, 30]);
  });

  it("builds xterm with the view's options and default scrollback", async () => {
    reg.startTerminalSession("t1", opts());
    const term = await loadedTerm();
    expect(term.options).toEqual({
      fontFamily:
        'ui-monospace, "Cascadia Code", "JetBrains Mono", Menlo, Consolas, monospace',
      fontSize: 12,
      cursorBlink: true,
      theme: {
        background: "#0b0b0c",
        foreground: "#e4e4e7",
        cursor: "#a1a1aa",
        selectionBackground: "#3f3f46",
      },
      cols: 80,
      rows: 24,
    });
    expect(term.options).not.toHaveProperty("scrollback");
  });

  it("retries a failed chunk load at the next attach", async () => {
    h.failLoads = 1;
    reg.startTerminalSession("t1", opts());
    await vi.waitFor(() => expect(h.loadAttempts).toBe(1));
    await settle();
    expect(h.terms).toHaveLength(0);
    handlerOf("t1")(output("kept"));

    const el = host(800, 480);
    reg.attachTerminalSession("t1", el);
    const term = await loadedTerm();
    expect(h.loadAttempts).toBe(2);
    expect(screen(term)).toBe("kept");
    expect(el.firstChild).toBe(term.element);
  });

  it("keeps only the newest output while xterm isn't loaded, in order", async () => {
    const gate = deferred();
    h.gate = gate.promise;
    const cap = reg.QUEUED_OUTPUT_CAP;
    const half = cap / 2;
    reg.startTerminalSession("t1", opts());
    const send = handlerOf("t1");
    send(output("a".repeat(half)));
    send(output("b".repeat(half)));
    send(output("c".repeat(half)));
    send(output("xyz"));
    gate.resolve();
    const term = await loadedTerm();
    const shown = screen(term);
    expect(shown.length).toBe(cap);
    expect(shown).toBe(`${"b".repeat(half - 3)}${"c".repeat(half)}xyz`);
  });

  it("reports a failed display load, and a Retry reloads only the display", async () => {
    h.failLoads = 2;
    const seen: string[] = [];
    const unsubscribe = reg.subscribeTerminalDisplay(() =>
      seen.push(reg.terminalDisplay("t1")),
    );
    reg.startTerminalSession("t1", opts());
    const el = host(800, 480);
    reg.attachTerminalSession("t1", el);
    await vi.waitFor(() => expect(reg.terminalDisplay("t1")).toBe("failed"));
    handlerOf("t1")(output("kept"));
    expect(h.loadAttempts).toBe(1);

    reg.retryTerminalDisplay("t1");
    expect(reg.terminalDisplay("t1")).toBe("retrying");
    await vi.waitFor(() => expect(reg.terminalDisplay("t1")).toBe("failed"));
    expect(h.loadAttempts).toBe(2);
    expect(h.terms).toHaveLength(0);

    reg.retryTerminalDisplay("t1");
    const term = await loadedTerm();
    expect(reg.terminalDisplay("t1")).toBe("ok");
    expect(h.loadAttempts).toBe(3);
    expect(screen(term)).toBe("kept");
    expect(el.firstChild).toBe(term.element);
    expect(seen).toEqual(["failed", "retrying", "failed", "retrying", "ok"]);
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("a Retry does nothing for a loaded, unknown or disposed session", async () => {
    expect(reg.terminalDisplay("missing")).toBe("ok");
    reg.retryTerminalDisplay("missing");
    reg.startTerminalSession("t1", opts());
    await loadedTerm();
    reg.retryTerminalDisplay("t1");
    expect(reg.terminalDisplay("t1")).toBe("ok");
    expect(h.loadAttempts).toBe(1);

    h.failLoads = 1;
    mockXtermChunk();
    const next = await fresh();
    next.startTerminalSession("t2", opts());
    await vi.waitFor(() => expect(next.terminalDisplay("t2")).toBe("failed"));
    void next.disposeTerminalSession("t2");
    expect(next.terminalDisplay("t2")).toBe("ok");
    next.retryTerminalDisplay("t2");
    await settle();
    expect(h.loadAttempts).toBe(2);
  });

  it("retries a failed chunk load at the next start", async () => {
    h.failLoads = 1;
    reg.startTerminalSession("t1", opts());
    await vi.waitFor(() => expect(h.loadAttempts).toBe(1));
    await settle();
    expect(h.terms).toHaveLength(0);
    reg.startTerminalSession("t2", opts());
    await loadedTerm();
    expect(h.loadAttempts).toBe(2);
  });
});

describe("events", () => {
  it("writes output and the exit line queued before the chunk loads, in order", async () => {
    const gate = deferred();
    h.gate = gate.promise;
    const onExit = vi.fn();
    reg.startTerminalSession("t1", opts(), onExit);
    const send = handlerOf("t1");
    send(output("one "));
    send(output("two"));
    send({ type: "exit", code: 3 });
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith(3);
    await settle();
    expect(h.terms).toHaveLength(0);

    gate.resolve();
    const term = await loadedTerm();
    send(output("late"));
    expect(screen(term)).toBe(
      "one two\r\n\x1b[2m[process exited (code 3)]\x1b[0m\r\nlate",
    );
    send({ type: "exit", code: 0 });
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("names no code for a killed process", async () => {
    const onExit = vi.fn();
    reg.startTerminalSession("t1", opts(), onExit);
    const term = await loadedTerm();
    handlerOf("t1")({ type: "exit", code: null });
    expect(screen(term)).toBe("\r\n\x1b[2m[process exited]\x1b[0m\r\n");
    expect(onExit).toHaveBeenCalledWith(null);
  });

  it("a rejected open writes its message and exits once", async () => {
    h.pty.ptyOpen.mockImplementationOnce(() =>
      Promise.reject({ kind: "io", message: "no such interpreter" }),
    );
    const onExit = vi.fn();
    reg.startTerminalSession("t1", opts(), onExit);
    const term = await loadedTerm();
    await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(1));
    expect(onExit).toHaveBeenCalledWith(null);
    expect(screen(term)).toBe("\r\n\x1b[31mno such interpreter\x1b[0m\r\n");
    handlerOf("t1")({ type: "exit", code: null });
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(reg.startTerminalSession("t1", opts())).toBe(false);
  });

  it("drops every event after its dispose began", async () => {
    const onExit = vi.fn();
    reg.startTerminalSession("t1", opts(), onExit);
    const term = await loadedTerm();
    const send = handlerOf("t1");
    send(output("before"));
    void reg.disposeTerminalSession("t1");
    const writes = term.write.mock.calls.length;
    send(output("after"));
    send({ type: "exit", code: 0 });
    expect(term.write).toHaveBeenCalledTimes(writes);
    expect(onExit).not.toHaveBeenCalled();
  });

  it("drops an open rejection that lands after its dispose began", async () => {
    const open = deferred();
    h.pty.ptyOpen.mockImplementationOnce(() => open.promise);
    const onExit = vi.fn();
    reg.startTerminalSession("t1", opts(), onExit);
    await loadedTerm();
    const disposed = reg.disposeTerminalSession("t1");
    open.reject({ kind: "io", message: "spawn failed" });
    await disposed;
    expect(onExit).not.toHaveBeenCalled();
  });

  it("forwards keystrokes only while the session runs", async () => {
    reg.startTerminalSession("t1", opts());
    const term = await loadedTerm();
    term.dataHandler?.("ls\r");
    expect(h.pty.ptyWrite).toHaveBeenCalledWith("t1", "ls\r");
    handlerOf("t1")({ type: "exit", code: 0 });
    term.dataHandler?.("x");
    expect(h.pty.ptyWrite).toHaveBeenCalledTimes(1);

    reg.startTerminalSession("t2", opts());
    const term2 = await loadedTerm(1);
    void reg.disposeTerminalSession("t2");
    term2.dataHandler?.("y");
    expect(h.pty.ptyWrite).toHaveBeenCalledTimes(1);
  });
});

describe("attachTerminalSession", () => {
  it("opens the terminal in the first host and moves the same element after", async () => {
    reg.startTerminalSession("t1", opts());
    const term = await loadedTerm();
    const a = host(1000, 600);
    const detachA = reg.attachTerminalSession("t1", a);
    expect(term.open).toHaveBeenCalledTimes(1);
    expect(term.open).toHaveBeenCalledWith(a);
    expect(a.childNodes).toHaveLength(1);
    expect(a.firstChild).toBe(term.element);
    expect(h.pty.ptyResize).toHaveBeenCalledWith("t1", 100, 30);
    expect(term.refresh).toHaveBeenCalledWith(0, 29);

    detachA();
    expect(a.childNodes).toHaveLength(0);
    const b = host(500, 400);
    const el = term.element;
    reg.attachTerminalSession("t1", b);
    expect(term.open).toHaveBeenCalledTimes(1);
    expect(b.firstChild).toBe(el);
    expect(h.pty.ptyResize).toHaveBeenLastCalledWith("t1", 50, 20);
    expect(term.refresh).toHaveBeenLastCalledWith(0, 19);
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
  });

  it("re-parents between two hosts; the older detach leaves it alone", async () => {
    reg.startTerminalSession("t1", opts());
    const term = await loadedTerm();
    const a = host(800, 480);
    const b = host(800, 480);
    const detachA = reg.attachTerminalSession("t1", a);
    const detachB = reg.attachTerminalSession("t1", b);
    expect(a.childNodes).toHaveLength(0);
    expect(b.firstChild).toBe(term.element);
    detachA();
    expect(b.firstChild).toBe(term.element);
    detachB();
    expect(b.childNodes).toHaveLength(0);
    expect(term.dispose).not.toHaveBeenCalled();
  });

  it("leaves the host untouched for an unknown or disposing id", async () => {
    const el = host(800, 480);
    const detach = reg.attachTerminalSession("missing", el);
    expect(el.childNodes).toHaveLength(0);
    expect(() => detach()).not.toThrow();

    reg.startTerminalSession("t1", opts());
    await loadedTerm();
    void reg.disposeTerminalSession("t1");
    reg.attachTerminalSession("t1", el)();
    expect(el.childNodes).toHaveLength(0);
  });

  it("places into a zero-size host without fitting", async () => {
    reg.startTerminalSession("t1", opts());
    const term = await loadedTerm();
    const el = host();
    reg.attachTerminalSession("t1", el);
    expect(el.firstChild).toBe(term.element);
    expect(h.pty.ptyResize).not.toHaveBeenCalled();
    expect(term.refresh).not.toHaveBeenCalled();
  });

  it("places a waiting attach at chunk load", async () => {
    const gate = deferred();
    h.gate = gate.promise;
    reg.startTerminalSession("t1", opts());
    const el = host(1000, 600);
    reg.attachTerminalSession("t1", el);
    await settle();
    expect(h.loadAttempts).toBe(1);
    expect(h.terms).toHaveLength(0);
    expect(el.childNodes).toHaveLength(0);
    gate.resolve();
    const term = await loadedTerm();
    expect(term.open).toHaveBeenCalledWith(el);
    expect(el.firstChild).toBe(term.element);
    expect(h.pty.ptyResize).toHaveBeenCalledWith("t1", 100, 30);
    expect(term.refresh).toHaveBeenCalledWith(0, 29);
  });

  it("places only the latest live attach at chunk load", async () => {
    const gate = deferred();
    h.gate = gate.promise;
    reg.startTerminalSession("t1", opts());
    reg.startTerminalSession("t2", opts());
    const a = host(800, 480);
    const b = host(800, 480);
    reg.attachTerminalSession("t1", a);
    reg.attachTerminalSession("t1", b);
    const c = host(800, 480);
    reg.attachTerminalSession("t2", c)();
    gate.resolve();
    const t1 = await loadedTerm(0);
    const t2 = await loadedTerm(1);
    expect(a.childNodes).toHaveLength(0);
    expect(b.firstChild).toBe(t1.element);
    expect(t2.open).not.toHaveBeenCalled();
    expect(c.childNodes).toHaveLength(0);

    reg.attachTerminalSession("t2", c);
    expect(t2.open).toHaveBeenCalledWith(c);
  });

  it("creates nothing for a session disposed before the chunk loads", async () => {
    const gate = deferred();
    h.gate = gate.promise;
    reg.startTerminalSession("gone", opts());
    reg.startTerminalSession("kept", opts());
    const el = host(800, 480);
    reg.attachTerminalSession("gone", el);
    handlerOf("kept")(output("kept"));
    await reg.disposeTerminalSession("gone");
    gate.resolve();
    const term = await loadedTerm();
    await settle();
    expect(h.terms).toHaveLength(1);
    expect(screen(term)).toBe("kept");
    expect(el.childNodes).toHaveLength(0);
  });

  it("observes its host: a sized callback refits and resizes, a zero one does nothing", async () => {
    reg.startTerminalSession("t1", opts());
    const term = await loadedTerm();
    const el = host(800, 480);
    reg.attachTerminalSession("t1", el);
    const ro = CapturingResizeObserver.all[0];
    expect(ro.targets).toEqual([el]);
    h.pty.ptyResize.mockClear();

    resizeHost(el, 1200, 400);
    ro.fire();
    expect(h.pty.ptyResize).toHaveBeenCalledWith("t1", 120, 20);
    resizeHost(el, 0, 400);
    ro.fire();
    expect(h.pty.ptyResize).toHaveBeenCalledTimes(1);

    handlerOf("t1")({ type: "exit", code: 0 });
    resizeHost(el, 600, 400);
    ro.fire();
    expect([term.cols, term.rows]).toEqual([60, 20]);
    expect(h.pty.ptyResize).toHaveBeenCalledTimes(1);
  });

  it("catches the grid up once the open settles", async () => {
    const open = deferred();
    h.pty.ptyOpen.mockImplementationOnce(() => open.promise);
    reg.startTerminalSession("t1", opts());
    await loadedTerm();
    reg.attachTerminalSession("t1", host(1000, 600));
    h.pty.ptyResize.mockClear();
    open.resolve();
    await vi.waitFor(() =>
      expect(h.pty.ptyResize).toHaveBeenCalledWith("t1", 100, 30),
    );
    expect(h.pty.ptyResize).toHaveBeenCalledTimes(1);
  });

  it("sends no catch-up when the grid matches the open's", async () => {
    const open = deferred();
    h.pty.ptyOpen.mockImplementationOnce(() => open.promise);
    reg.startTerminalSession("t1", opts());
    await loadedTerm();
    reg.attachTerminalSession("t1", host(800, 480));
    h.pty.ptyResize.mockClear();
    open.resolve();
    await settle();
    expect(h.pty.ptyResize).not.toHaveBeenCalled();
  });

  it("detach disconnects, keeps the buffer, and is safe to repeat or run after dispose", async () => {
    reg.startTerminalSession("t1", opts());
    const term = await loadedTerm();
    handlerOf("t1")(output("buffered"));
    const el = host(800, 480);
    const detach = reg.attachTerminalSession("t1", el);
    const ro = CapturingResizeObserver.all[0];
    detach();
    expect(ro.disconnected).toBe(true);
    expect(el.childNodes).toHaveLength(0);
    expect(() => detach()).not.toThrow();
    expect(term.dispose).not.toHaveBeenCalled();
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
    expect(screen(term)).toBe("buffered");

    const again = reg.attachTerminalSession("t1", el);
    expect(el.firstChild).toBe(term.element);
    await reg.disposeTerminalSession("t1");
    expect(() => again()).not.toThrow();
    expect(el.childNodes).toHaveLength(0);
  });
});

describe("stopTerminalSession", () => {
  it("two stops share one close", async () => {
    const open = deferred();
    const close = deferred();
    h.pty.ptyOpen.mockImplementationOnce(() => open.promise);
    h.pty.ptyClose.mockImplementationOnce(() => close.promise);
    reg.startTerminalSession("t1", opts());
    const first = tracked(reg.stopTerminalSession("t1"));
    const second = tracked(reg.stopTerminalSession("t1"));
    await settle();
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
    open.resolve();
    await vi.waitFor(() => expect(h.pty.ptyClose).toHaveBeenCalled());
    await settle();
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(1);
    expect(first.done).toBe(false);
    expect(second.done).toBe(false);
    close.resolve();
    await vi.waitFor(() => expect(first.done && second.done).toBe(true));
    expect(h.pty.ptyClose).toHaveBeenCalledWith("t1");
    expect(first.value).toEqual({ ok: true });
    expect(second.value).toEqual({ ok: true });
  });

  it("stop then dispose, dispose then stop, and dispose twice each close once", async () => {
    for (const [id, calls] of [
      ["a", ["stop", "dispose"]],
      ["b", ["dispose", "stop"]],
      ["c", ["dispose", "dispose"]],
    ] as const) {
      h.pty.ptyClose.mockClear();
      const close = deferred();
      h.pty.ptyClose.mockImplementationOnce(() => close.promise);
      reg.startTerminalSession(id, opts());
      const done = calls.map((c) =>
        tracked<unknown>(
          c === "stop"
            ? reg.stopTerminalSession(id)
            : reg.disposeTerminalSession(id),
        ),
      );
      await vi.waitFor(() => expect(h.pty.ptyClose).toHaveBeenCalled());
      await settle();
      expect(h.pty.ptyClose).toHaveBeenCalledTimes(1);
      expect(done.map((d) => d.done)).toEqual([false, false]);
      close.resolve();
      await vi.waitFor(() =>
        expect(done.map((d) => d.done)).toEqual([true, true]),
      );
    }
  });

  it("a stop after the close resolved issues nothing", async () => {
    reg.startTerminalSession("t1", opts());
    expect(await reg.stopTerminalSession("t1")).toEqual({ ok: true });
    expect(await reg.stopTerminalSession("t1")).toEqual({ ok: true });
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(1);
  });

  it("does not mark the session exited or report its exit", async () => {
    const onExit = vi.fn();
    reg.startTerminalSession("t1", opts(), onExit);
    const term = await loadedTerm();
    await reg.stopTerminalSession("t1");
    expect(onExit).not.toHaveBeenCalled();
    term.dataHandler?.("still running");
    expect(h.pty.ptyWrite).toHaveBeenCalledWith("t1", "still running");
    handlerOf("t1")({ type: "exit", code: null });
    expect(onExit).toHaveBeenCalledWith(null);
  });

  it("resolves ok without a close for an unknown id", async () => {
    expect(await reg.stopTerminalSession("missing")).toEqual({ ok: true });
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
  });

  it("closes a session that exited by itself once; a later stop sends nothing", async () => {
    reg.startTerminalSession("t1", opts());
    handlerOf("t1")({ type: "exit", code: 0 });
    expect(await reg.stopTerminalSession("t1")).toEqual({ ok: true });
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(1);
    expect(h.pty.ptyClose).toHaveBeenCalledWith("t1");
    expect(await reg.stopTerminalSession("t1")).toEqual({ ok: true });
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(1);
  });

  it("a close that fails after the exit event reports it, and the next stop closes again", async () => {
    const error = { kind: "io", message: "close failed" };
    const close = deferred();
    h.pty.ptyClose.mockImplementationOnce(() => close.promise);
    const onExit = vi.fn();
    reg.startTerminalSession("t1", opts(), onExit);
    const first = tracked(reg.stopTerminalSession("t1"));
    await vi.waitFor(() => expect(h.pty.ptyClose).toHaveBeenCalledTimes(1));
    handlerOf("t1")({ type: "exit", code: null });
    expect(onExit).toHaveBeenCalledWith(null);
    close.reject(error);
    await vi.waitFor(() => expect(first.done).toBe(true));
    expect(first.value).toEqual({ ok: false, error });
    expect(await reg.stopTerminalSession("t1")).toEqual({ ok: true });
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(2);
    expect(h.pty.ptyClose.mock.calls.map((c) => c[0])).toEqual(["t1", "t1"]);
  });

  it("a session stopped while its open is held never opens and sends no close", async () => {
    const pageLoad = deferred();
    h.closeAll.mockImplementationOnce(() => pageLoad.promise);
    const reg = await unsettled();
    const onExit = vi.fn();
    reg.startTerminalSession("t1", opts(), onExit);
    const stopped = tracked(reg.stopTerminalSession("t1"));
    await settle();
    expect(stopped.done).toBe(false);
    pageLoad.resolve();
    await vi.waitFor(() => expect(stopped.done).toBe(true));
    expect(stopped.value).toEqual({ ok: true });
    expect(onExit).toHaveBeenCalledWith(null);
    expect(h.pty.ptyOpen).not.toHaveBeenCalled();
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
  });

  it("a rejected close reports its error, does not latch and never rejects", async () => {
    const error = { kind: "io", message: "close failed" };
    h.pty.ptyClose.mockImplementationOnce(() => Promise.reject(error));
    reg.startTerminalSession("t1", opts());
    await expect(reg.stopTerminalSession("t1")).resolves.toEqual({
      ok: false,
      error,
    });
    expect(await reg.stopTerminalSession("t1")).toEqual({ ok: true });
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(2);
  });

  it("every stop joined to a failing close gets its failure", async () => {
    const error = { kind: "io", message: "close failed" };
    const close = deferred();
    h.pty.ptyClose.mockImplementationOnce(() => close.promise);
    reg.startTerminalSession("t1", opts());
    const first = tracked(reg.stopTerminalSession("t1"));
    const second = tracked(reg.stopTerminalSession("t1"));
    await vi.waitFor(() => expect(h.pty.ptyClose).toHaveBeenCalled());
    close.reject(error);
    await vi.waitFor(() => expect(first.done && second.done).toBe(true));
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(1);
    expect(first.value).toEqual({ ok: false, error });
    expect(second.value).toEqual({ ok: false, error });
  });
});

describe("disposeTerminalSession", () => {
  it("tears the view down at once and forgets the id once its close succeeds", async () => {
    const open = deferred();
    const close = deferred();
    h.pty.ptyOpen.mockImplementationOnce(() => open.promise);
    h.pty.ptyClose.mockImplementationOnce(() => close.promise);
    reg.startTerminalSession("t1", opts());
    const term = await loadedTerm();
    const el = host(800, 480);
    reg.attachTerminalSession("t1", el);
    const ro = CapturingResizeObserver.all[0];
    const disposed = tracked(reg.disposeTerminalSession("t1"));
    expect(el.childNodes).toHaveLength(0);
    expect(term.dispose).toHaveBeenCalledTimes(1);
    expect(ro.disconnected).toBe(true);
    await settle();
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
    open.resolve();
    await vi.waitFor(() => expect(h.pty.ptyClose).toHaveBeenCalledTimes(1));
    expect(disposed.done).toBe(false);
    expect(reg.startTerminalSession("t1", opts())).toBe(false);
    close.resolve();
    await vi.waitFor(() => expect(disposed.done).toBe(true));
    expect(reg.startTerminalSession("t1", opts())).toBe(true);
  });

  it("resolves for an unknown id and never rejects", async () => {
    await expect(
      reg.disposeTerminalSession("missing"),
    ).resolves.toBeUndefined();
    h.pty.ptyClose.mockImplementationOnce(() =>
      Promise.reject({ kind: "io", message: "close failed" }),
    );
    reg.startTerminalSession("t1", opts());
    await expect(reg.disposeTerminalSession("t1")).resolves.toBeUndefined();
    // A failed close keeps the id remembered, so a later stop can retry it.
    expect(reg.startTerminalSession("t1", opts())).toBe(false);
  });

  it("disposes an exited session after one close", async () => {
    reg.startTerminalSession("t1", opts());
    handlerOf("t1")({ type: "exit", code: 1 });
    await reg.disposeTerminalSession("t1");
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(1);
    expect(h.pty.ptyClose).toHaveBeenCalledWith("t1");
    expect(reg.startTerminalSession("t1", opts())).toBe(true);
  });
});

describe("disposeTerminalSessionsUnder", () => {
  it("disposes sessions in the folder and nested in it, mid-dispose ones included", async () => {
    reg.startTerminalSession("root", opts("C:\\Repos\\A"));
    reg.startTerminalSession("wt", opts("c:/repos/a/.worktrees/wt1"));
    reg.startTerminalSession("mid", opts("C:/Repos/A/sub"));
    reg.startTerminalSession("sibling", opts("C:/Repos/A-2"));
    reg.startTerminalSession("other", opts("C:/Repos/B"));
    const close = deferred();
    h.pty.ptyClose.mockImplementationOnce(() => close.promise);
    void reg.disposeTerminalSession("mid");
    await vi.waitFor(() => expect(h.pty.ptyClose).toHaveBeenCalledTimes(1));

    const under = tracked(reg.disposeTerminalSessionsUnder("C:/Repos/A/"));
    await vi.waitFor(() => expect(h.pty.ptyClose).toHaveBeenCalledTimes(3));
    await settle();
    expect(under.done).toBe(false);
    expect(h.pty.ptyClose.mock.calls.map((c) => c[0]).sort()).toEqual([
      "mid",
      "root",
      "wt",
    ]);
    close.resolve();
    await vi.waitFor(() => expect(under.done).toBe(true));
    expect(
      ["root", "wt", "mid", "sibling", "other"].map((id) =>
        reg.startTerminalSession(id, opts()),
      ),
    ).toEqual([true, true, true, false, false]);
  });
});

describe("folderKey and isPathUnderFolder", () => {
  it("shares one key across spellings and trailing separators", () => {
    expect(reg.folderKey("C:\\Repos\\App")).toBe("c:/repos/app");
    expect(reg.folderKey("c:/repos/app")).toBe("c:/repos/app");
    expect(reg.folderKey("C:/Repos/App/")).toBe("c:/repos/app");
    expect(reg.folderKey("C:\\Repos\\App\\")).toBe("c:/repos/app");
  });

  it("is containment, not a string prefix", () => {
    const app = "C:\\Repos\\App";
    expect(reg.isPathUnderFolder("C:/Repos/App/.worktrees/wt1", app)).toBe(
      true,
    );
    expect(reg.isPathUnderFolder("c:/repos/app/", app)).toBe(true);
    expect(reg.isPathUnderFolder(app, app)).toBe(true);
    expect(reg.isPathUnderFolder("C:/Repos/App-2", app)).toBe(false);
    expect(reg.isPathUnderFolder("C:/Repos", app)).toBe(false);
    expect(reg.isPathUnderFolder(app, "C:/Repos/App/.worktrees/wt1")).toBe(
      false,
    );
  });

  it("splits on a backslash only on Windows, and folds case everywhere", () => {
    try {
      h.windows = false;
      expect(
        reg.isPathUnderFolder(String.raw`/home/u/app\wt`, "/home/u/app"),
      ).toBe(false);
      expect(reg.isPathUnderFolder("/home/u/app/wt", "/home/u/app\\")).toBe(
        false,
      );
      expect(reg.isPathUnderFolder("/home/u/App/wt", "/home/u/app/")).toBe(
        true,
      );
      h.windows = true;
      expect(
        reg.isPathUnderFolder(String.raw`/home/u/app\wt`, "/home/u/app"),
      ).toBe(true);
      expect(reg.isPathUnderFolder("/home/u/App/wt", "/home/u/app/")).toBe(
        true,
      );
    } finally {
      h.windows = true;
    }
  });
});

describe("requestTerminalFocus", () => {
  it("attaching never focuses: first attach, re-attach, swap and zero-size host", async () => {
    reg.startTerminalSession("t1", opts());
    reg.startTerminalSession("t2", opts());
    const t1 = await loadedTerm(0);
    const t2 = await loadedTerm(1);
    const el = host(800, 480);
    const d1 = reg.attachTerminalSession("t1", el);
    d1();
    reg.attachTerminalSession("t1", el)();
    reg.attachTerminalSession("t2", el);
    reg.attachTerminalSession("t1", host());
    expect(t1.focus).not.toHaveBeenCalled();
    expect(t2.focus).not.toHaveBeenCalled();
  });

  it("focuses a placed session at once, whatever the host's size", async () => {
    reg.startTerminalSession("t1", opts());
    const term = await loadedTerm();
    reg.attachTerminalSession("t1", host());
    reg.requestTerminalFocus("t1");
    expect(term.focus).toHaveBeenCalledTimes(1);
  });

  it("arms before any attach and fires once at the next placement", async () => {
    reg.startTerminalSession("t1", opts());
    const term = await loadedTerm();
    reg.requestTerminalFocus("t1");
    reg.requestTerminalFocus("t1");
    expect(term.focus).not.toHaveBeenCalled();
    const el = host(800, 480);
    const detach = reg.attachTerminalSession("t1", el);
    expect(term.focus).toHaveBeenCalledTimes(1);
    detach();
    reg.attachTerminalSession("t1", el);
    expect(term.focus).toHaveBeenCalledTimes(1);
  });

  it("arms after a detach", async () => {
    reg.startTerminalSession("t1", opts());
    const term = await loadedTerm();
    const el = host(800, 480);
    reg.attachTerminalSession("t1", el)();
    reg.requestTerminalFocus("t1");
    expect(term.focus).not.toHaveBeenCalled();
    reg.attachTerminalSession("t1", el);
    expect(term.focus).toHaveBeenCalledTimes(1);
  });

  it("fires at the placement a chunk load completes", async () => {
    const gate = deferred();
    h.gate = gate.promise;
    reg.startTerminalSession("t1", opts());
    reg.attachTerminalSession("t1", host(800, 480));
    reg.requestTerminalFocus("t1");
    gate.resolve();
    const term = await loadedTerm();
    expect(term.focus).toHaveBeenCalledTimes(1);
  });

  it("a cancel drops the armed request before the next placement", async () => {
    reg.startTerminalSession("t1", opts());
    const term = await loadedTerm();
    reg.requestTerminalFocus("t1");
    reg.cancelTerminalFocus("t1");
    reg.cancelTerminalFocus("missing");
    reg.attachTerminalSession("t1", host(800, 480));
    expect(term.focus).not.toHaveBeenCalled();
    reg.requestTerminalFocus("t1");
    expect(term.focus).toHaveBeenCalledTimes(1);
  });

  it("does nothing for an unknown or disposed id", async () => {
    expect(() => reg.requestTerminalFocus("missing")).not.toThrow();
    reg.startTerminalSession("t1", opts());
    const term = await loadedTerm();
    reg.requestTerminalFocus("t1");
    void reg.disposeTerminalSession("t1");
    reg.requestTerminalFocus("t1");
    reg.attachTerminalSession("t1", host(800, 480));
    expect(term.focus).not.toHaveBeenCalled();
  });
});

describe("page-load close, open hold and failed disposals", () => {
  it("holds every open until the page-load close-all succeeds, then never sends it again", async () => {
    const close = deferred();
    h.closeAll.mockImplementationOnce(() => close.promise);
    const before = h.closeAll.mock.calls.length;
    const reg = await unsettled();
    reg.startTerminalSession("p1", opts());
    reg.startTerminalSession("p2", opts());
    await settle();
    expect(h.pty.ptyOpen).not.toHaveBeenCalled();
    close.resolve();
    await settle();
    expect(h.pty.ptyOpen.mock.calls.map((c) => c[0])).toEqual(["p1", "p2"]);
    reg.startTerminalSession("p3", opts());
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(3);
    expect(h.closeAll.mock.calls.length - before).toBe(1);
  });

  it("a failed close-all logs, blocks the start with its error line, and the next start retries", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    h.closeAll.mockImplementationOnce(() =>
      Promise.reject({ kind: "io", message: "nope" }),
    );
    const before = h.closeAll.mock.calls.length;
    const reg = await unsettled();
    const onExit = vi.fn();
    reg.startTerminalSession("p1", opts(), onExit);
    const term = await loadedTerm();
    await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(1));
    await settle();
    expect(onExit).toHaveBeenCalledWith(null);
    expect(h.pty.ptyOpen).not.toHaveBeenCalled();
    expect(screen(term)).toBe(
      "\r\n\x1b[31mCouldn't start: terminals from before the app reloaded are still running and didn't stop. Start again to retry, or quit the app to stop them. nope\x1b[0m\r\n",
    );
    expect(warn).toHaveBeenCalledWith(
      "Couldn't close terminals left from before the app reloaded: nope",
    );
    expect(h.closeAll.mock.calls.length - before).toBe(1);

    const retry = deferred();
    h.closeAll.mockImplementationOnce(() => retry.promise);
    reg.startTerminalSession("p2", opts());
    reg.startTerminalSession("p3", opts());
    await settle();
    expect(h.closeAll.mock.calls.length - before).toBe(2);
    expect(h.pty.ptyOpen).not.toHaveBeenCalled();
    retry.resolve();
    await vi.waitFor(() =>
      expect(h.pty.ptyOpen.mock.calls.map((c) => c[0])).toEqual(["p2", "p3"]),
    );
    expect(h.closeAll.mock.calls.length - before).toBe(2);
    expect(await reg.stopTerminalSession("p1")).toEqual({ ok: true });
    expect(h.pty.ptyClose).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("closeLeftoverTerminals reports a failure without rejecting, and sends nothing after a success", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = { kind: "io", message: "nope" };
    h.closeAll.mockImplementationOnce(() => Promise.reject(error));
    const before = h.closeAll.mock.calls.length;
    const reg = await unsettled();
    await expect(reg.closeLeftoverTerminals()).resolves.toEqual({
      ok: false,
      error,
    });
    await expect(reg.closeLeftoverTerminals()).resolves.toEqual({ ok: true });
    await expect(reg.closeLeftoverTerminals()).resolves.toEqual({ ok: true });
    reg.startTerminalSession("p1", opts());
    await vi.waitFor(() => expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1));
    expect(h.closeAll.mock.calls.length - before).toBe(2);
    warn.mockRestore();
  });

  it("closeAllTerminals reports a sent running session only, and a failure", async () => {
    const reg = await fresh();
    const release = await reg.holdTerminalOpens();
    reg.startTerminalSession("held", opts());
    await expect(reg.closeAllTerminals()).resolves.toEqual({
      ok: true,
      wasRunning: false,
    });
    release();
    await vi.waitFor(() => expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1));
    await expect(reg.closeAllTerminals()).resolves.toEqual({
      ok: true,
      wasRunning: true,
    });
    handlerOf("held")({ type: "exit", code: 0 });
    await expect(reg.closeAllTerminals()).resolves.toEqual({
      ok: true,
      wasRunning: false,
    });
    const error = { kind: "io", message: "close-all failed" };
    h.closeAll.mockImplementationOnce(() => Promise.reject(error));
    await expect(reg.closeAllTerminals()).resolves.toEqual({
      ok: false,
      error,
    });
  });

  it("a hold waits for opens in flight and keeps new ones back until released", async () => {
    const reg = await fresh();
    const open = deferred();
    h.pty.ptyOpen.mockImplementationOnce(() => open.promise);
    reg.startTerminalSession("p1", opts());
    const holding = tracked(reg.holdTerminalOpens());
    await settle();
    expect(holding.done).toBe(false);
    open.resolve();
    await settle();
    expect(holding.done).toBe(true);

    reg.startTerminalSession("p2", opts());
    reg.startTerminalSession("p3", opts());
    const stopped = reg.stopTerminalSession("p3");
    await settle();
    expect(h.pty.ptyOpen).toHaveBeenCalledTimes(1);
    holding.value?.();
    await settle();
    // A session stopped while held never opens.
    expect(h.pty.ptyOpen.mock.calls.map((c) => c[0])).toEqual(["p1", "p2"]);
    await expect(stopped).resolves.toEqual({ ok: true });
  });

  it("a dispose whose close fails stays remembered until a retry closes it", async () => {
    const reg = await fresh();
    reg.startTerminalSession("p1", opts());
    h.pty.ptyClose.mockRejectedValueOnce({ kind: "io", message: "slow" });
    await reg.disposeTerminalSession("p1");
    expect(reg.terminalSessionsUnder(ROOT)).toEqual(["p1"]);
    h.pty.ptyClose.mockResolvedValueOnce(undefined);
    await expect(reg.stopTerminalSession("p1")).resolves.toEqual({ ok: true });
    expect(reg.terminalSessionsUnder(ROOT)).toEqual([]);
    expect(h.pty.ptyClose).toHaveBeenCalledTimes(2);
  });

  it("refuses a start under a held folder until the hold lifts", async () => {
    const reg = await fresh();
    const { toast } = await import("sonner");
    const error = vi.spyOn(toast, "error").mockImplementation(() => 0);
    const lift = reg.holdFolderStarts(ROOT);
    expect(reg.refuseHeldStart(`${ROOT}/sub`, "“build”")).toBe(true);
    expect(error).toHaveBeenCalledWith(
      "Can't run “build” while its folder is being removed or moved.",
    );
    expect(reg.refuseHeldStart(`${ROOT}/sub`, "the terminal", "open")).toBe(
      true,
    );
    expect(error).toHaveBeenLastCalledWith(
      "Can't open the terminal while its folder is being removed or moved.",
    );
    expect(reg.refuseHeldStart("C:/Repos/AB", "the terminal")).toBe(false);
    lift();
    lift();
    expect(reg.refuseHeldStart(ROOT, "the terminal")).toBe(false);
    error.mockRestore();
  });

  it("the registry's own start refuses a cwd under a held folder, silently, until the hold lifts", async () => {
    const reg = await fresh();
    const { toast } = await import("sonner");
    const error = vi.spyOn(toast, "error").mockImplementation(() => 0);
    const lift = reg.holdFolderStarts(ROOT);
    expect(reg.startTerminalSession("t1", opts(`${ROOT}/sub`))).toBe(false);
    expect(reg.startTerminalSession("t2", opts("C:/Repos/AB"))).toBe(true);
    await settle();
    expect(h.pty.ptyOpen.mock.calls.map((c) => c[0])).toEqual(["t2"]);
    expect(reg.terminalSessionsUnder(ROOT)).toEqual([]);
    expect(error).not.toHaveBeenCalled();
    lift();
    expect(reg.startTerminalSession("t1", opts(`${ROOT}/sub`))).toBe(true);
    expect(h.pty.ptyOpen.mock.calls.map((c) => c[0])).toEqual(["t2", "t1"]);
    error.mockRestore();
  });
});
