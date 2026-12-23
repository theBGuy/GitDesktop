import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { DOCKED_CONTENT_MIN_PX } from "@/features/sessions/AgentPickers";
import {
  SessionConversation,
  TRANSCRIPT_MIN_PX,
} from "@/features/sessions/SessionConversation";
import { SessionView } from "@/features/sessions/SessionView";
import { type AgentSession, useSessionsStore } from "@/features/sessions/store";
import {
  endSessionShell,
  launchSessionShell,
  restartSessionShell,
  setSessionShellOpen,
  useSessionShellsStore,
} from "@/features/terminal/session-shells";
import {
  closeLeftoverTerminals,
  requestTerminalFocus,
  terminalSessionsUnder,
} from "@/features/terminal/sessions";
import { dockHeight } from "@/features/terminal/TerminalDock";
import { gitListTracked } from "@/lib/git/api";
import { ptyOpen } from "@/lib/pty";
import { loadSettings, saveSettingsMerged } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import {
  TOAST_BAR_GAP,
  TOAST_MAX_HEIGHT,
  toastClearance,
} from "@/lib/toast-clearance";
import { RecordingResizeObserver } from "./narrow-layout";
import { unmockedCommands } from "./setup";

// jsdom lays nothing out, so these tests give the measured boxes their heights
// and deliver the observers' notifications by hand; the painted geometry is a
// live check.

/** `cellPx`: the height xterm's DOM renderer gives each drawn row, or null
 *  for a view that has drawn none. */
const term = vi.hoisted(() => ({ mounts: 0, cellPx: 15 as number | null }));
/** The registry's focus requests: one for an attached view focuses it unless
 *  it sits in an inert subtree, one for a view not attached yet stays armed
 *  until a cancel drops it. */
const focusReqs = vi.hoisted(() => ({
  attached: true,
  armed: new Set<string>(),
}));

vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsMerged: vi.fn(),
}));
vi.mock("@/lib/ai/sandbox-queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/sandbox-queries")>()),
  useContainerStatus: () => ({ data: undefined, isError: false }),
}));
vi.mock("@/lib/ai/sandbox", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/sandbox")>()),
  stopTestContainer: vi.fn(async () => undefined),
}));
vi.mock("@/lib/ai/agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ai/agent")>()),
  runAgentSession: vi.fn(() => new Promise(() => undefined)),
  cancelAgentSession: vi.fn(async () => undefined),
  listAgentEffortLevels: vi.fn(async () => ({
    perModel: false,
    levels: ["low", "medium", "high", "xhigh"].map((level) => ({
      level,
      variant: level,
      reason: null,
    })),
    reason: null,
  })),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (path: string) => path,
  repoIdentityStrict: async (path: string) => path,
  repoIdentityUnmemoized: async (path: string) => path,
}));
vi.mock("@/lib/git/api/repo-files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api/repo-files")>()),
  readAgentCommands: async () => [],
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  gitListTracked: vi.fn(),
  gitStatus: vi.fn(async () => ({ branch: { oid: "abc" }, entries: [] })),
}));
vi.mock("@/features/research/persistence", () => ({
  loadPersistedResearch: vi.fn(async () => []),
  savePersistedResearch: vi.fn(async () => undefined),
}));
vi.mock("@/features/plan/persistence", () => ({
  loadPersistedPlans: vi.fn(async () => []),
  savePersistedPlans: vi.fn(async () => undefined),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
}));
vi.mock("@/lib/pulls/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/audit")>()),
  usePrAuditByBranch: () => new Map(),
}));
vi.mock("@/features/sessions/WorktreeChangesView", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/sessions/WorktreeChangesView")
  >()),
  WorktreeChangesView: () => <button type="button">Worktree view</button>,
}));
vi.mock("@/features/compare/BranchDiffView", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/features/compare/BranchDiffView")
  >()),
  BranchDiffView: () => <button type="button">Branch diff view</button>,
}));
vi.mock("@/lib/use-container-width", () => ({
  useContainerWidth: () => [() => undefined, 900],
}));
vi.mock("@/features/diff/DiffSurfaceLazy", async () => {
  const { useReportPaneSettled } = await import(
    "@/features/diff/diff-pane-hold"
  );
  function DiffSurface({ filePath }: { filePath: string }) {
    useReportPaneSettled(true);
    return <div data-open-file={filePath} />;
  }
  return { DiffSurface, DiffContent: DiffSurface };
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
/** `real`: a start calls through to the real registry, over a PTY seam whose
 *  open rejects as the backend refuses a port spec. */
const registry = vi.hoisted(() => ({ real: false }));
vi.mock("@/lib/pty", async () => ({
  ...(await import("./pty-boundary")).pty,
  ptyOpen: vi.fn(() =>
    Promise.reject({
      kind: "invalid_argument",
      message: 'invalid port "99999"',
    }),
  ),
}));
vi.mock("@xterm/xterm", async () => ({
  Terminal: (await import("./pty-boundary")).FakeTerminal,
}));
vi.mock("@xterm/addon-fit", async () => ({
  FitAddon: (await import("./pty-boundary")).FakeFit,
}));
vi.mock("@/features/terminal/sessions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/features/terminal/sessions")>();
  return {
    ...actual,
    startTerminalSession: vi.fn(
      (...a: Parameters<typeof actual.startTerminalSession>) =>
        registry.real ? actual.startTerminalSession(...a) : true,
    ),
    attachTerminalSession: vi.fn(() => () => undefined),
    stopTerminalSession: vi.fn((id: string) =>
      registry.real
        ? actual.stopTerminalSession(id)
        : Promise.resolve({ ok: true as const }),
    ),
    disposeTerminalSession: vi.fn((id: string) =>
      registry.real ? actual.disposeTerminalSession(id) : Promise.resolve(),
    ),
    // A request for an attached view is spent at once, and a browser refuses
    // focus inside an inert subtree, which jsdom ignores.
    requestTerminalFocus: vi.fn((id: string) => {
      const view = document.querySelector<HTMLElement>("[data-terminal-stub]");
      if (!focusReqs.attached || !view) focusReqs.armed.add(id);
      else if (!view.closest("[inert]")) view.focus();
    }),
    cancelTerminalFocus: vi.fn((id: string) => {
      focusReqs.armed.delete(id);
    }),
  };
});
// The terminal view, one counted instance per mount, tabbable as xterm's
// input is, with the row markup xterm's DOM renderer draws.
vi.mock("@/features/terminal/LazyTerminal", async () => {
  const { useState } = await import("react");
  function LazyTerminal() {
    const [n] = useState(() => ++term.mounts);
    return (
      <div data-terminal-stub={n} tabIndex={0}>
        {term.cellPx !== null && (
          <div className="xterm-rows">
            <div style={{ height: `${term.cellPx}px` }} />
          </div>
        )}
      </div>
    );
  }
  return { LazyTerminal };
});

Element.prototype.scrollIntoView ??= () => undefined;

const REPO = "C:/repos/alpha";
const SESSION = {
  id: "s1",
  repoPath: REPO,
  worktreePath: "C:/wt/s1",
  branch: "gd/session/s1",
  base: "abc",
  headHash: "abc",
  claudeSessionId: "c1",
  model: "",
  effort: "",
  isolation: "worktree",
  agent: "claude",
  running: false,
  kept: false,
  turns: [],
} as unknown as AgentSession;

/** The measured heights, read live by the getters `measure` installs. */
interface Geometry {
  /** The box the column and the dock share. */
  area: number;
  /** What the pane holds besides the transcript box and the bar (a find bar). */
  rest: number;
  box: number;
  barBox: number;
  /** The bar's content plus its border. */
  natural: number;
  /** The pane reads 0, as under an `<Activity>` hide. */
  hidden: boolean;
}
const LONG_REPLY: Geometry = {
  area: 900,
  rest: 0,
  box: TRANSCRIPT_MIN_PX,
  barBox: 282,
  natural: 282,
  hidden: false,
};
let geo: Geometry = { ...LONG_REPLY };

function mount(node: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{node}</QueryClientProvider>,
  );
}

function define(el: Element, prop: string, read: () => number) {
  Object.defineProperty(el, prop, { configurable: true, get: read });
}

/** The conversation's boxes, from the reply textbox's pane down. */
function conversationBoxes(pane: HTMLElement) {
  const bar = pane.lastElementChild as HTMLElement;
  return {
    pane,
    bar,
    body: bar.firstElementChild as HTMLElement,
    box: bar.previousElementSibling as HTMLElement,
  };
}

function measureConversation(pane: HTMLElement) {
  const c = conversationBoxes(pane);
  define(c.pane, "offsetHeight", () =>
    geo.hidden ? 0 : geo.rest + geo.box + geo.barBox,
  );
  define(c.box, "offsetHeight", () => (geo.hidden ? 0 : geo.box));
  define(c.bar, "offsetHeight", () => (geo.hidden ? 0 : geo.barBox));
  define(c.bar, "clientHeight", () => (geo.hidden ? 0 : geo.barBox - 1));
  define(c.bar, "scrollHeight", () => (geo.hidden ? 0 : geo.natural - 1));
  return c;
}

const reply = () => screen.getByRole("textbox", { name: "Reply to the agent" });

/** The dock's header strip: its top border, the drag handle and the title
 *  row. */
const BORDER_PX = 1;
const HANDLE_PX = 4;
const TITLE_ROW_PX = 26;
const STRIP = BORDER_PX + HANDLE_PX + TITLE_ROW_PX;
/** The title row's measured height, read live. */
let titleRowPx = TITLE_ROW_PX;
/** One drawn terminal row plus the terminal area's bottom padding (`pb-1`). */
const ROW_PX = 15 + 4;

/** The canvas's boxes, located from the dock's Hide button and the reply box,
 *  with their heights installed. */
function layout() {
  const row = screen.getByRole("button", { name: "Hide terminal" })
    .parentElement as HTMLElement;
  let dock = row;
  while (dock.parentElement && !dock.parentElement.contains(reply())) {
    dock = dock.parentElement;
  }
  const area = dock.parentElement as HTMLElement;
  const column = area.firstElementChild;
  let pane = reply().parentElement as HTMLElement;
  while (!(pane.tabIndex === -1 && pane.parentElement === column)) {
    pane = pane.parentElement as HTMLElement;
  }
  define(area, "clientHeight", () => geo.area);
  const handle = dock.firstElementChild as HTMLElement;
  // The border never compresses, so a collapsed dock still reads it.
  const dockBox = () =>
    Math.max(BORDER_PX, Number.parseFloat(dock.style.height) || 0);
  define(dock, "offsetHeight", dockBox);
  define(dock, "clientHeight", () => dockBox() - BORDER_PX);
  define(handle, "offsetHeight", () => HANDLE_PX);
  define(row, "offsetHeight", () => titleRowPx);
  return {
    area,
    dock,
    handle,
    row,
    landing: row.firstElementChild as HTMLElement,
    ...measureConversation(pane),
  };
}

function observerOf(el: Element) {
  const live = RecordingResizeObserver.made.filter(
    (o) => !o.disconnected && o.observed.includes(el),
  );
  expect(live).toHaveLength(1);
  return live[0];
}
/** Delivers `el`'s resize to every observer watching it (the reply bar has
 *  two: the floor report's and the toast clearance's). */
const fire = (el: Element) =>
  act(() => {
    const live = RecordingResizeObserver.made.filter(
      (o) => !o.disconnected && o.observed.includes(el),
    );
    expect(live.length).toBeGreaterThan(0);
    for (const o of live) o.fire(el);
  });

type Canvas = ReturnType<typeof layout>;
const shown = (l: Canvas) => l.dock.style.height;
/** What the Changes segment keeps above the dock: SessionView's measured
 *  fixed part (103) plus the docked content's minimum. */
const CHANGES_RESERVE_PX = 103 + DOCKED_CONTENT_MIN_PX;

/** Reports the conversation's floor, then the area. */
function settle(l: Canvas) {
  fire(l.body);
  fire(l.area);
}

/** A real drag on the handle from `from` (the client Y) by `by` pixels up. */
function drag(l: Canvas, by: number, from = 1000) {
  fireEvent.mouseDown(l.handle, { clientY: from });
  fireEvent.mouseMove(window, { clientY: from - by });
  fireEvent.mouseUp(window);
}

/** Sets the dock's preference with a drag on the current area. */
function prefer(l: Canvas, px: number) {
  drag(l, px - Number.parseFloat(shown(l)));
  expect(shown(l)).toBe(`${px}px`);
}

/** The real SessionView with the session's host shell launched and open. */
function openCanvas() {
  const view = mount(<SessionView repoPath={REPO} />);
  fireEvent.click(screen.getByTitle("Toggle the terminal"));
  const l = layout();
  settle(l);
  return { view, l };
}

const terminalStub = () =>
  document.querySelector("[data-terminal-stub]") as HTMLElement;

beforeAll(() => closeLeftoverTerminals());

beforeEach(() => {
  vi.clearAllMocks();
  unmockedCommands.length = 0;
  geo = { ...LONG_REPLY };
  titleRowPx = TITLE_ROW_PX;
  term.mounts = 0;
  term.cellPx = 15;
  registry.real = false;
  focusReqs.attached = true;
  focusReqs.armed.clear();
  RecordingResizeObserver.made = [];
  vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(saveSettingsMerged).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  vi.mocked(gitListTracked).mockImplementation(async () => []);
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ view: "repo", repoPath: REPO, repoTab: "agent" });
  useSessionsStore.setState(useSessionsStore.getInitialState(), true);
  useSessionsStore.setState({ sessions: [SESSION], activeId: SESSION.id });
});

afterEach(async () => {
  cleanup();
  for (const id of Object.keys(useSessionShellsStore.getState().shells)) {
    await endSessionShell(id);
  }
  vi.unstubAllGlobals();
  expect(unmockedCommands).toEqual([]);
});

describe("dockHeight", () => {
  it.each([
    ["unmeasured", 400, null, 400],
    ["room above the preference", 400, 900, 400],
    ["room equal to the preference", 400, 400, 400],
    ["room below the preference", 400, 154, 154],
    ["room at the minimum", 400, 120, 120],
    ["room just below the minimum", 400, 119, 119],
    ["room at the header strip", 400, STRIP, STRIP],
    ["room just below the header strip", 400, STRIP - 1, STRIP],
    ["negative room", 400, -200, STRIP],
    ["a preference above the cap", 900, 2000, 640],
    ["a preference below the minimum", 20, 2000, 120],
    ["a preference below the minimum, unmeasured", 20, null, 120],
    ["fractional room", 400, 300.9, 300],
    ["fractional room below the minimum", 400, 80.9, 80],
  ])("%s", (_case, preferred, room, expected) => {
    expect(dockHeight(preferred, room, STRIP)).toBe(expected);
  });
});

describe("the reply bar keeps its room above the terminal dock", () => {
  it("shows the preference with no area measured", () => {
    mount(<SessionView repoPath={REPO} />);
    fireEvent.click(screen.getByTitle("Toggle the terminal"));
    const l = layout();
    fire(l.body);
    // No area notification: the drag is held only by the dock's own range.
    drag(l, 2000);
    expect(shown(l)).toBe(`${dockHeight(2000, null, STRIP)}px`);
  });

  it("shrinks with the window and restores the preference, keeping the draft and the terminal", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    fireEvent.change(reply(), { target: { value: "keep this draft" } });
    const stub = terminalStub();
    expect(term.mounts).toBe(1);

    geo.area = 500;
    fire(l.area);
    expect(shown(l)).toBe("154px");

    geo.area = 900;
    fire(l.area);
    expect(shown(l)).toBe("400px");

    // A hidden area reads 0, which is no size: the dock stays as it was.
    geo.area = 0;
    fire(l.area);
    expect(shown(l)).toBe("400px");

    expect(reply()).toHaveValue("keep this draft");
    expect(terminalStub()).toBe(stub);
    expect(term.mounts).toBe(1);
  });

  it("keeps Send, then Stop, in the bar above a dock clamped to the long reply's floor", async () => {
    const { l } = openCanvas();
    prefer(l, 400);
    geo.area = 500;
    fire(l.area);
    expect(shown(l)).toBe(`${500 - (282 + TRANSCRIPT_MIN_PX)}px`);
    expect(l.bar).toContainElement(
      screen.getByRole("button", { name: "Send" }),
    );

    act(() =>
      useSessionsStore.setState({ sessions: [{ ...SESSION, running: true }] }),
    );
    const stop = await screen.findByRole("button", { name: "Stop" });
    expect(l.bar).toContainElement(stop);
    fire(l.body);
    expect(shown(l)).toBe("154px");
  });

  it("reads a capped bar's natural height, not its box", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    geo.barBox = 141;
    geo.area = 500;
    fire(l.body);
    fire(l.area);
    expect(shown(l)).toBe("154px");
  });

  it("gives the bar the last resort when even the header strip leaves too little", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    geo.area = 300;
    fire(l.area);
    expect(shown(l)).toBe(`${STRIP}px`);

    // Positioned too, so the composer's sr-only reason line overflows the bar,
    // never the document (jsdom lays nothing out: the pin is the class).
    expect(l.bar).toHaveClass(
      "relative",
      "min-h-0",
      "overflow-y-auto",
      "overflow-x-hidden",
    );
    expect(l.bar).not.toHaveClass("shrink-0");
    expect(l.box.style.minHeight).toBe(`${TRANSCRIPT_MIN_PX}px`);
    expect(l.box).not.toHaveClass("min-h-0");
    const scroller = l.box.firstElementChild as HTMLElement;
    expect(scroller).toHaveClass("overflow-y-auto");
  });

  it("stops a drag at the ceiling and starts each drag from the shown height", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    // Ceiling 900 - 346: the overshoot is recorded as the ceiling.
    drag(l, 2000);
    expect(shown(l)).toBe("554px");
    geo.area = 1400;
    fire(l.area);
    expect(shown(l)).toBe("554px");

    prefer(l, 400);
    geo.area = 500;
    fire(l.area);
    expect(shown(l)).toBe("154px");
    drag(l, -20);
    expect(shown(l)).toBe("134px");
  });

  it("clamps a drag in progress to a ceiling that shrank under it", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    fireEvent.mouseDown(l.handle, { clientY: 1000 });
    fireEvent.mouseMove(window, { clientY: -1000 });
    expect(shown(l)).toBe("554px");

    geo.natural = 316;
    geo.barBox = 316;
    fire(l.body);
    expect(shown(l)).toBe("520px");
    fireEvent.mouseMove(window, { clientY: -1100 });
    fireEvent.mouseUp(window);
    expect(shown(l)).toBe("520px");

    // The recorded preference is the live ceiling, never the one at mousedown.
    geo.area = 1400;
    fire(l.area);
    expect(shown(l)).toBe("520px");
  });

  it("lets a kept session's Resume row keep a smaller floor", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    geo.area = 500;
    fire(l.area);
    expect(shown(l)).toBe("154px");

    act(() =>
      useSessionsStore.setState({ sessions: [{ ...SESSION, kept: true }] }),
    );
    const resume = screen
      .getAllByRole("button", { name: "Resume" })
      .filter((b) => l.bar.contains(b));
    expect(resume).toHaveLength(1);
    geo.natural = 49;
    geo.barBox = 49;
    fire(l.body);
    expect(shown(l)).toBe(`${500 - (49 + TRANSCRIPT_MIN_PX)}px`);
  });

  it("reserves only the Changes view's minimum under Changes, clipping it there, and the conversation's floor again on return", async () => {
    const user = userEvent.setup();
    const { l } = openCanvas();
    prefer(l, 400);
    geo.area = 500;
    fire(l.area);
    expect(shown(l)).toBe("154px");
    const column = l.area.firstElementChild as HTMLElement;
    expect(column).not.toHaveClass("overflow-hidden");

    await user.click(screen.getByRole("tab", { name: /Changes/ }));
    expect(screen.queryByRole("textbox", { name: "Reply to the agent" })).toBe(
      null,
    );
    const changesPx = `${Math.min(400, 500 - CHANGES_RESERVE_PX)}px`;
    expect(shown(l)).toBe(changesPx);
    fire(l.area);
    expect(shown(l)).toBe(changesPx);
    expect(l.area.firstElementChild).toBe(column);
    expect(column).toHaveClass("overflow-hidden");

    await user.click(screen.getByRole("tab", { name: "Conversation" }));
    const back = layout();
    expect(back.dock).toBe(l.dock);
    fire(back.body);
    expect(shown(back)).toBe("154px");
    expect(column).not.toHaveClass("overflow-hidden");

    // The preference survived both flips.
    geo.area = 900;
    fire(back.area);
    expect(shown(back)).toBe("400px");
  });

  it("measures while collapsed, so a reopen lands at the clamped height", () => {
    const { view, l } = openCanvas();
    prefer(l, 400);
    fireEvent.click(screen.getByRole("button", { name: "Hide terminal" }));
    expect(shown(l)).toBe("0px");

    geo.area = 500;
    fire(l.area);
    expect(shown(l)).toBe("0px");
    fireEvent.click(screen.getByTitle("Toggle the terminal"));
    expect(shown(l)).toBe("154px");

    fireEvent.click(screen.getByRole("button", { name: "Hide terminal" }));
    geo.area = 900;
    fire(l.area);
    fireEvent.click(screen.getByTitle("Toggle the terminal"));
    expect(shown(l)).toBe("400px");

    const dockObserver = observerOf(l.area);
    view.unmount();
    expect(dockObserver.disconnected).toBe(true);
  });
});

/** The modeled height of the composer's last toolbar row (Send or Stop). */
const LAST_ROW_PX = 32;

describe("the terminal dock yields down to its header strip", () => {
  /** The long reply's floor: its bar above the transcript's minimum. */
  const FLOOR = 282 + TRANSCRIPT_MIN_PX;

  it("shows the room below the minimum, the strip below that, and the preference when room returns", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    const stub = terminalStub();
    for (const [room, expected] of [
      [120, 120],
      [119, 119],
      [STRIP, STRIP],
      [STRIP - 1, STRIP],
      [-40, STRIP],
    ]) {
      geo.area = FLOOR + room;
      fire(l.area);
      expect(shown(l)).toBe(`${expected}px`);
    }
    // At the strip the terminal stays mounted, clipped out of view.
    expect(terminalStub()).toBe(stub);
    expect(term.mounts).toBe(1);

    geo.area = 900;
    fire(l.area);
    expect(shown(l)).toBe("400px");
  });

  it("never records a cramped drag below the minimum", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    geo.area = FLOOR + 94;
    fire(l.area);
    expect(shown(l)).toBe("94px");

    drag(l, 10);
    expect(shown(l)).toBe("94px");
    drag(l, -30);
    expect(shown(l)).toBe("94px");

    geo.area = 900;
    fire(l.area);
    expect(shown(l)).toBe("120px");
  });

  it("keeps Send, then Stop, reachable with Find open in an area too short for the minimum dock", async () => {
    const { l } = openCanvas();
    prefer(l, 400);
    // Find open above the transcript at its minimum, and an area that a
    // 120 px dock would leave the bar nothing of.
    geo.rest = 36;
    geo.area = 120 + geo.rest + TRANSCRIPT_MIN_PX;
    settle(l);
    expect(shown(l)).toBe(`${STRIP}px`);
    // What the column leaves the bar's box once the dock has yielded.
    const barRoom = () =>
      geo.area - Number.parseFloat(shown(l)) - geo.rest - TRANSCRIPT_MIN_PX;
    expect(barRoom()).toBeGreaterThanOrEqual(LAST_ROW_PX);
    expect(l.bar).toHaveClass("min-h-0", "overflow-y-auto");
    expect(l.bar).toContainElement(
      screen.getByRole("button", { name: "Send" }),
    );

    act(() =>
      useSessionsStore.setState({ sessions: [{ ...SESSION, running: true }] }),
    );
    const stop = await screen.findByRole("button", { name: "Stop" });
    expect(l.bar).toContainElement(stop);
    fire(l.body);
    expect(shown(l)).toBe(`${STRIP}px`);
    expect(barRoom()).toBeGreaterThanOrEqual(LAST_ROW_PX);
  });

  it("lands focus from the hidden terminal on the title row, and moves nothing else", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    expect(l.landing).toHaveAttribute("tabindex", "-1");
    expect(l.landing).toHaveTextContent("Terminal");
    const squeeze = () => {
      geo.area = FLOOR + STRIP - 5;
      fire(l.area);
      expect(shown(l)).toBe(`${STRIP}px`);
    };
    const grow = () => {
      geo.area = 900;
      fire(l.area);
      expect(shown(l)).toBe("400px");
    };

    const stub = terminalStub();
    act(() => stub.focus());
    expect(stub).toHaveFocus();
    squeeze();
    expect(l.landing).toHaveFocus();
    // Growing back leaves focus where it landed.
    grow();
    expect(l.landing).toHaveFocus();

    act(() => reply().focus());
    squeeze();
    expect(reply()).toHaveFocus();
    grow();

    act(() => reply().blur());
    expect(document.body).toHaveFocus();
    squeeze();
    expect(document.body).toHaveFocus();
  });

  it("gives a reopen's focus to the title row while squeezed", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    fireEvent.click(screen.getByRole("button", { name: "Hide terminal" }));
    geo.area = FLOOR + STRIP - 5;
    fire(l.area);
    act(() => (document.activeElement as HTMLElement).blur());
    vi.mocked(requestTerminalFocus).mockClear();

    // The view is mounted, so a request would focus the hidden terminal.
    fireEvent.click(screen.getByTitle("Toggle the terminal"));
    expect(shown(l)).toBe(`${STRIP}px`);
    expect(l.landing).toHaveFocus();
    expect(requestTerminalFocus).not.toHaveBeenCalled();
    expect(focusReqs.armed.size).toBe(0);

    geo.area = 900;
    fire(l.area);
    expect(shown(l)).toBe("400px");
    expect(l.landing).toHaveFocus();
  });

  it("gives a first launch's focus to the title row while squeezed", () => {
    mount(<SessionView repoPath={REPO} />);
    let pane = reply().parentElement as HTMLElement;
    while (
      !(
        pane.tabIndex === -1 &&
        pane.lastElementChild?.classList.contains("overflow-y-auto")
      )
    ) {
      pane = pane.parentElement as HTMLElement;
    }
    // The column's parent is the box the dock will share with it.
    const area = pane.parentElement?.parentElement as HTMLElement;
    define(area, "clientHeight", () => geo.area);
    fire(measureConversation(pane).body);
    // Room far below any strip, so the squeeze holds whatever the strip
    // measures before the dock's own boxes are given heights.
    geo.area = FLOOR - 100;
    focusReqs.attached = false;

    fireEvent.click(screen.getByTitle("Toggle the terminal"));
    const l = layout();
    expect(l.area).toBe(area);
    expect(l.landing).toHaveFocus();
    expect(requestTerminalFocus).not.toHaveBeenCalled();
    expect(focusReqs.armed.size).toBe(0);
    fire(l.area);
    expect(shown(l)).toBe(`${STRIP}px`);

    geo.area = 900;
    fire(l.area);
    expect(shown(l)).not.toBe(`${STRIP}px`);
    expect(l.landing).toHaveFocus();
    expect(focusReqs.armed.size).toBe(0);
  });

  it("drops an armed request when the dock squeezes, and gives a Restart's focus to the title row", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    focusReqs.attached = false;
    const restart = () =>
      fireEvent.click(
        screen.getByRole("button", { name: "Restart the shell" }),
      );

    // With room, a Restart asks for the new view, which hasn't attached yet.
    restart();
    expect(focusReqs.armed.size).toBe(1);
    act(() => (document.activeElement as HTMLElement).blur());
    geo.area = FLOOR + STRIP - 5;
    fire(l.area);
    expect(shown(l)).toBe(`${STRIP}px`);
    expect(focusReqs.armed.size).toBe(0);
    expect(document.body).toHaveFocus();

    vi.mocked(requestTerminalFocus).mockClear();
    restart();
    expect(l.landing).toHaveFocus();
    expect(requestTerminalFocus).not.toHaveBeenCalled();
    expect(focusReqs.armed.size).toBe(0);

    geo.area = 900;
    fire(l.area);
    expect(shown(l)).toBe("400px");
    expect(l.landing).toHaveFocus();
    expect(focusReqs.armed.size).toBe(0);
  });

  it("re-reports the floor when Find toggles over a transcript at its minimum", () => {
    const errors = vi.fn();
    window.addEventListener("error", errors);
    try {
      const { l } = openCanvas();
      prefer(l, 400);
      geo.area = 700;
      fire(l.area);
      expect(shown(l)).toBe(`${700 - FLOOR}px`);

      // The pane and the transcript box keep their size: only the bar's own
      // box gives up the find bar's height.
      geo.rest = 36;
      geo.barBox -= 36;
      fire(l.bar);
      expect(shown(l)).toBe(`${700 - (FLOOR + 36)}px`);

      geo.rest = 0;
      geo.barBox += 36;
      fire(l.bar);
      expect(shown(l)).toBe(`${700 - FLOOR}px`);
    } finally {
      window.removeEventListener("error", errors);
    }
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("the hidden terminal stays out of reach", () => {
  /** The long reply's floor: its bar above the transcript's minimum. */
  const FLOOR = 282 + TRANSCRIPT_MIN_PX;
  const terminalBox = () => terminalStub().parentElement as HTMLElement;
  /** A hidden terminal is both out of reach (inert) and unpainted (a full
   *  clip, never `invisible`, which a Button's transition paints through). */
  const CLIP = "[clip-path:inset(50%)]";
  const expectTerminalHidden = (hidden: boolean) => {
    const box = terminalBox();
    if (hidden) {
      expect(box).toHaveAttribute("inert");
      expect(box).toHaveClass(CLIP);
      expect(box).not.toHaveClass("invisible");
    } else {
      expect(box).not.toHaveAttribute("inert");
      expect(box).not.toHaveClass(CLIP);
    }
  };
  const isInert = (el: Element) => el.closest("[inert]") !== null;
  const header = () => [
    screen.getByRole("button", { name: "Hide terminal" }),
    screen.getByRole("button", { name: "Restart the shell" }),
  ];
  /** Leaves `room` past the conversation's floor for the dock. */
  const roomOf = (l: Canvas, room: number) => {
    geo.area = FLOOR + room;
    fire(l.area);
  };
  const toggle = () =>
    fireEvent.click(screen.getByTitle("Toggle the terminal"));
  const blur = () => act(() => (document.activeElement as HTMLElement).blur());

  it.each([
    ["at the strip", STRIP],
    ["one pixel past the strip", STRIP + 1],
    ["a pixel short of a row past the strip", STRIP + ROW_PX - 1],
  ])(
    "keeps the terminal inert and gives each gesture's focus to the title row %s",
    (_case, room) => {
      const { l } = openCanvas();
      prefer(l, 400);
      roomOf(l, room);
      expect(shown(l)).toBe(`${room}px`);
      expectTerminalHidden(true);
      for (const button of header()) expect(isInert(button)).toBe(false);
      expect(l.landing.closest("[inert]")).toBeNull();

      // A reopen.
      blur();
      toggle();
      toggle();
      expect(shown(l)).toBe(`${room}px`);
      expect(l.landing).toHaveFocus();

      // A Restart, which mounts a new view.
      blur();
      vi.mocked(requestTerminalFocus).mockClear();
      fireEvent.click(
        screen.getByRole("button", { name: "Restart the shell" }),
      );
      expect(term.mounts).toBe(2);
      expect(l.landing).toHaveFocus();
      expectTerminalHidden(true);
      expect(requestTerminalFocus).not.toHaveBeenCalled();
      expect(terminalStub()).not.toHaveFocus();
    },
  );

  it.each([
    ["one row past the strip", STRIP + ROW_PX],
    ["the minimum", 120],
    ["a tall dock", 400],
  ])(
    "leaves the terminal operable and focuses it on a reopen with %s",
    (_case, room) => {
      const { l } = openCanvas();
      prefer(l, 400);
      roomOf(l, room);
      expect(shown(l)).toBe(`${room}px`);
      expectTerminalHidden(false);
      expect(isInert(terminalStub())).toBe(false);

      toggle();
      blur();
      vi.mocked(requestTerminalFocus).mockClear();
      toggle();
      expect(requestTerminalFocus).toHaveBeenCalledTimes(1);
      expect(terminalStub()).toHaveFocus();
    },
  );

  it("falls back to the font's row height before the view draws a row", () => {
    term.cellPx = null;
    const { l } = openCanvas();
    prefer(l, 400);
    roomOf(l, STRIP + ROW_PX);
    expectTerminalHidden(true);
    roomOf(l, STRIP + 40);
    expectTerminalHidden(false);
  });

  it("brings a terminal squeezed by the conversation back under Changes, and squeezes it again on return", async () => {
    const user = userEvent.setup();
    const { l } = openCanvas();
    prefer(l, 400);
    roomOf(l, STRIP - 5);
    expect(shown(l)).toBe(`${STRIP}px`);
    expectTerminalHidden(true);

    await user.click(screen.getByRole("tab", { name: /Changes/ }));
    const changesPx = `${Math.min(400, geo.area - CHANGES_RESERVE_PX)}px`;
    expect(shown(l)).toBe(changesPx);
    expectTerminalHidden(false);

    fireEvent.click(screen.getByRole("button", { name: "Hide terminal" }));
    expect(shown(l)).toBe("0px");
    toggle();
    expect(shown(l)).toBe(changesPx);
    expectTerminalHidden(false);

    // A drag here clamps to the Changes room and records its preference.
    drag(l, -50);
    const dragged = Number.parseFloat(changesPx) - 50;
    expect(shown(l)).toBe(`${dragged}px`);

    await user.click(screen.getByRole("tab", { name: "Conversation" }));
    expect(reply()).toBeInTheDocument();
    const back = layout();
    expect(back.dock).toBe(l.dock);
    fire(back.body);
    expect(shown(back)).toBe(`${STRIP}px`);
    expectTerminalHidden(true);

    roomOf(back, 900 - FLOOR);
    expect(shown(back)).toBe(`${dragged}px`);
  });

  /** Switches to Changes with the terminal focused in a room the long
   *  reply's floor would squeeze, then back with no focus move. */
  async function flipBackFocused() {
    const user = userEvent.setup();
    const { l } = openCanvas();
    prefer(l, 400);
    await user.click(screen.getByRole("tab", { name: /Changes/ }));
    roomOf(l, STRIP - 5);
    expectTerminalHidden(false);
    const stub = terminalStub();
    act(() => stub.focus());
    expect(stub).toHaveFocus();

    fireEvent.click(screen.getByRole("tab", { name: "Conversation" }));
    expect(reply()).toBeInTheDocument();
    return { l, stub };
  }

  it("lands focus from the terminal on the title row when the returning conversation's report squeezes it", async () => {
    const { l } = await flipBackFocused();
    const back = layout();
    expect(back.dock).toBe(l.dock);
    fire(back.body);
    expect(shown(back)).toBe(`${STRIP}px`);
    expectTerminalHidden(true);
    expect(back.landing).toHaveFocus();
  });

  it("keeps the terminal and its focus on a return whose conversation reports a short bar", async () => {
    const { l, stub } = await flipBackFocused();
    // The departed conversation's floor is gone: nothing is squeezed before
    // the remount reports.
    expectTerminalHidden(false);
    expect(stub).toHaveFocus();

    geo.natural = 49;
    geo.barBox = 49;
    const back = layout();
    expect(back.dock).toBe(l.dock);
    fire(back.body);
    expect(shown(back)).toBe(
      `${Math.min(400, geo.area - (49 + TRANSCRIPT_MIN_PX))}px`,
    );
    expectTerminalHidden(false);
    expect(stub).toHaveFocus();
  });

  it("makes the whole dock inert while closed, and operable when reopened with room", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    expect(l.dock).not.toHaveAttribute("inert");
    fireEvent.click(screen.getByRole("button", { name: "Hide terminal" }));
    expect(shown(l)).toBe("0px");
    expect(l.dock).toHaveAttribute("inert");
    for (const button of header()) expect(isInert(button)).toBe(true);
    expect(isInert(terminalStub())).toBe(true);

    toggle();
    expect(shown(l)).toBe("400px");
    expect(l.dock).not.toHaveAttribute("inert");
    expect(isInert(terminalStub())).toBe(false);

    // Reopened at the strip, only the terminal stays inert.
    fireEvent.click(screen.getByRole("button", { name: "Hide terminal" }));
    roomOf(l, STRIP);
    toggle();
    expect(l.dock).not.toHaveAttribute("inert");
    expectTerminalHidden(true);
    for (const button of header()) expect(isInert(button)).toBe(false);
  });

  it.each([
    ["landed from the terminal", "terminal"],
    ["in the reply box", "reply"],
    ["on the page", "page"],
  ] as const)(
    "growing back from the strip restores the terminal and moves no focus (%s)",
    (_case, where) => {
      const { l } = openCanvas();
      prefer(l, 400);
      blur();
      if (where === "terminal") act(() => terminalStub().focus());
      if (where === "reply") act(() => reply().focus());
      roomOf(l, STRIP);
      expectTerminalHidden(true);
      const focused = document.activeElement;
      const expected = {
        terminal: l.landing,
        reply: reply(),
        page: document.body,
      };
      expect(focused).toBe(expected[where]);

      vi.mocked(requestTerminalFocus).mockClear();
      roomOf(l, 900);
      expect(shown(l)).toBe("400px");
      expectTerminalHidden(false);
      expect(document.activeElement).toBe(focused);
      expect(requestTerminalFocus).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["Hide, focused and pressed", "hide"],
    ["the terminal", "terminal"],
    ["the title row's landing spot", "landing"],
  ] as const)(
    "closing with focus on %s gives it to the Terminal toggle",
    (_case, where) => {
      const { l } = openCanvas();
      prefer(l, 400);
      const hide = screen.getByRole("button", { name: "Hide terminal" });
      const target = { hide, terminal: terminalStub(), landing: l.landing };
      act(() => target[where].focus());
      expect(target[where]).toHaveFocus();
      // The hotkey's route closes the dock without moving focus first.
      if (where === "hide") fireEvent.click(hide);
      else toggle();
      expect(shown(l)).toBe("0px");
      expect(screen.getByTitle("Toggle the terminal")).toHaveFocus();
    },
  );

  it("closing leaves focus outside the dock where it is", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    act(() => reply().focus());
    toggle();
    expect(shown(l)).toBe("0px");
    expect(reply()).toHaveFocus();

    // Reopening moves nothing beyond the gesture's own focus.
    act(() => reply().focus());
    focusReqs.attached = false;
    toggle();
    expect(reply()).toHaveFocus();
  });

  /** Draws the view's first row after the dock's last measure. The dock's
   *  mutation observers deliver it once the running task ends, so a gesture
   *  in the same test step comes first. */
  const drawRow = (cellPx: number) => {
    const rows = document.createElement("div");
    rows.className = "xterm-rows";
    const row = document.createElement("div");
    row.style.height = `${cellPx}px`;
    rows.append(row);
    terminalStub().append(rows);
  };

  it.each([
    [
      "a row taller than the fallback, with room for the fallback",
      25,
      22,
      "landing",
    ],
    ["a row of 19 px, with 18 px of room", 15, ROW_PX - 1, "landing"],
    [
      "a row shorter than the fallback, with room for it",
      15,
      ROW_PX + 1,
      "terminal",
    ],
  ] as const)(
    "a reopen reads %s drawn since the last measure",
    (_case, cellPx, past, lands) => {
      term.cellPx = null;
      const { l } = openCanvas();
      prefer(l, 400);
      fireEvent.click(screen.getByRole("button", { name: "Hide terminal" }));
      roomOf(l, STRIP + past);
      drawRow(cellPx);
      blur();
      vi.mocked(requestTerminalFocus).mockClear();

      toggle();
      expect(shown(l)).toBe(`${STRIP + past}px`);
      if (lands === "landing") {
        expect(l.landing).toHaveFocus();
        expect(requestTerminalFocus).not.toHaveBeenCalled();
        expectTerminalHidden(true);
      } else {
        expect(terminalStub()).toHaveFocus();
        expectTerminalHidden(false);
      }
    },
  );

  it("keeps focus in a terminal whose late row still fits when the dock shrinks", () => {
    term.cellPx = null;
    const { l } = openCanvas();
    prefer(l, 400);
    roomOf(l, 400);
    drawRow(15);
    act(() => terminalStub().focus());
    // The reply bar grows: the dock shrinks with no measure of its own, to
    // room for the drawn row though not for the fallback the last one held.
    const room = STRIP + ROW_PX + 1;
    geo.natural = 282 + 400 - room;
    geo.barBox = geo.natural;
    fire(l.body);
    expect(shown(l)).toBe(`${room}px`);
    expect(terminalStub()).toHaveFocus();
    expectTerminalHidden(false);
  });

  it("sends no focus request on a resize after a reopen carried its request", () => {
    term.cellPx = null;
    const { l } = openCanvas();
    prefer(l, 400);
    fireEvent.click(screen.getByRole("button", { name: "Hide terminal" }));
    roomOf(l, STRIP + ROW_PX + 1);
    drawRow(15);
    blur();
    vi.mocked(requestTerminalFocus).mockClear();
    toggle();
    expect(requestTerminalFocus).toHaveBeenCalledTimes(1);
    expect(terminalStub()).toHaveFocus();

    blur();
    vi.mocked(requestTerminalFocus).mockClear();
    roomOf(l, 400);
    roomOf(l, STRIP + ROW_PX + 1);
    expect(requestTerminalFocus).not.toHaveBeenCalled();
    expect(document.body).toHaveFocus();
  });

  /** The row the view drew, xterm's DOM renderer markup. */
  const drawnRow = () =>
    terminalStub().querySelector(".xterm-rows > div") as HTMLElement;

  it("re-reads a row the view draws late, with no resize and no gesture", async () => {
    term.cellPx = null;
    const { l } = openCanvas();
    prefer(l, 400);
    // Room for the drawn row but not for the fallback.
    roomOf(l, STRIP + ROW_PX + 1);
    expectTerminalHidden(true);
    blur();
    vi.mocked(requestTerminalFocus).mockClear();

    await act(async () => drawRow(15));
    expectTerminalHidden(false);
    expect(document.body).toHaveFocus();
    expect(requestTerminalFocus).not.toHaveBeenCalled();
  });

  it.each([
    ["in the terminal", "terminal"],
    ["in the reply box", "reply"],
    ["on the page", "page"],
  ] as const)(
    "turns the terminal inert when its row grows past the room, with focus %s",
    async (_case, where) => {
      const { l } = openCanvas();
      prefer(l, 400);
      roomOf(l, STRIP + ROW_PX);
      expectTerminalHidden(false);
      blur();
      if (where === "terminal") act(() => terminalStub().focus());
      if (where === "reply") act(() => reply().focus());

      await act(async () => {
        drawnRow().style.height = "25px";
      });
      expectTerminalHidden(true);
      const expected = {
        terminal: l.landing,
        reply: reply(),
        page: document.body,
      };
      expect(document.activeElement).toBe(expected[where]);
    },
  );

  it("re-measures the strip when the title row's height changes", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    roomOf(l, 10);
    expect(shown(l)).toBe(`${STRIP}px`);

    titleRowPx = 40;
    fire(l.row);
    expect(shown(l)).toBe(`${BORDER_PX + HANDLE_PX + 40}px`);

    titleRowPx = TITLE_ROW_PX;
    fire(l.row);
    expect(shown(l)).toBe(`${STRIP}px`);
  });
});

describe("a container's requested ports", () => {
  const CONTAINER = {
    ...SESSION,
    isolation: "container",
  } as unknown as AgentSession;
  const SEVEN = [
    "3000:3000",
    "5173:5173",
    "8080:80",
    "8443:443",
    "5432:5432",
    "6379:6379",
    "9229:9229",
  ];

  /** SessionView over the container session with its shell launched. */
  function openContainer(ports: string[]) {
    useSessionsStore.setState({ sessions: [CONTAINER] });
    mount(<SessionView repoPath={REPO} />);
    act(() => launchSessionShell(CONTAINER, ports));
    const l = layout();
    settle(l);
    return l;
  }

  const LABEL = "Terminal · container";
  const trigger = () => screen.getByRole("button", { name: LABEL });
  const portsPopup = () =>
    screen.queryByRole("dialog", { name: "Requested ports" });
  const portsList = () => within(portsPopup() as HTMLElement).getByRole("list");

  it.each([
    ["a host session", () => openCanvas().l, "Terminal· worktree"],
    [
      "a container with no ports",
      () => openContainer([]),
      "Terminal· container",
    ],
  ])(
    "keeps the silent label and names no ports for %s",
    (_case, open, name) => {
      const l = open();
      expect(l.landing.tagName).toBe("SPAN");
      expect(l.landing).toHaveAttribute("tabindex", "-1");
      expect(l.landing).toHaveTextContent(name, { normalizeWhitespace: false });
      expect(l.landing).not.toHaveAttribute("title");
      expect(
        within(l.row).queryByRole("button", { name: /^Terminal/ }),
      ).not.toBeInTheDocument();
      expect(l.row.querySelector("[title^='Requested ports']")).toBeNull();
      expect(l.row).not.toHaveTextContent("Requested ports");
    },
  );

  it("makes the label the ports button, and lists one port inline", () => {
    const l = openContainer(["3000:3000"]);
    expect(trigger()).toBe(l.landing);
    expect(trigger()).toHaveAttribute("type", "button");
    expect(trigger().tabIndex).toBe(0);
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    // The list's home is the popover: no title repeats it as a description.
    expect(trigger()).not.toHaveAttribute("title");
    expect(trigger()).toHaveClass(
      "-mx-1",
      "px-1",
      "shrink-0",
      "whitespace-nowrap",
    );
    const span = screen.getByText("3000:3000");
    expect(l.row).toContainElement(span);
    expect(span).toHaveAttribute("title", "Requested ports: 3000:3000");
  });

  it("opens every mapping from the keyboard onto the list, and Escape from it returns focus to the label", async () => {
    const user = userEvent.setup();
    const ports = [...SEVEN, "15432:5432"];
    openContainer(ports);
    act(() => trigger().focus());
    await user.keyboard("{Enter}");
    const popup = portsPopup();
    expect(popup).not.toBeNull();
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    expect(
      within(popup as HTMLElement)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(ports);
    // The scroller is the popup's one tab stop, so a keyboard open lands on
    // it; its focus line shows only on a keyboard focus.
    await waitFor(() => expect(portsList()).toHaveFocus());
    expect(portsList()).toHaveAttribute("tabindex", "0");
    expect(portsList()).toHaveClass("max-h-60", "overflow-y-auto");
    expect(portsList()).toHaveClass(
      "outline-none",
      "focus-visible:outline-1",
      "focus-visible:outline-solid",
      "focus-visible:outline-ring",
      "focus-visible:outline-offset-2",
    );
    expect(
      [...portsList().classList].filter((c) => /^outline-(?!none$)/.test(c)),
    ).toEqual([]);

    await user.keyboard("{Escape}");
    await waitFor(() => expect(portsPopup()).toBeNull());
    expect(trigger()).toHaveFocus();
  });

  it("keeps naming the requested port after its container's start is refused", async () => {
    registry.real = true;
    const user = userEvent.setup();
    const l = openContainer(["99999"]);
    await waitFor(() => expect(ptyOpen).toHaveBeenCalledTimes(1));
    expect(ptyOpen).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ kind: "container", ports: ["99999"] }),
      expect.any(Function),
    );
    await expect(vi.mocked(ptyOpen).mock.results[0].value).rejects.toEqual(
      expect.objectContaining({ kind: "invalid_argument" }),
    );
    await act(async () => undefined);

    const span = screen.getByText("99999");
    expect(l.row).toContainElement(span);
    expect(span).toHaveAttribute("title", "Requested ports: 99999");
    await user.click(trigger());
    expect(
      within(portsPopup() as HTMLElement)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["99999"]);

    // Ending the shell leaves nothing in the real registry.
    await act(() => endSessionShell(CONTAINER.id));
    expect(terminalSessionsUnder(CONTAINER.worktreePath)).toEqual([]);
  });

  it("lists every typed port in order, a repeat included, with no duplicate keys", async () => {
    const errors = vi.spyOn(console, "error");
    onTestFinished(() => errors.mockRestore());
    const user = userEvent.setup();
    // The first entry is what a "#"-joined occurrence key makes of the last.
    const ports = ["5173#2", "5173", "5173"];
    openContainer(ports);
    await user.click(trigger());
    expect(
      within(portsPopup() as HTMLElement)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(ports);
    expect(
      errors.mock.calls.filter((c) => c.join(" ").includes("same key")),
    ).toEqual([]);
  });

  // The hotkey's route presses nothing outside the popup, so Base UI's own
  // outside-press dismissal never runs for it.
  it.each([
    ["Hide pressed", "press"],
    ["the hotkey's route", "store"],
  ] as const)(
    "closes the list when the dock closes (%s), and a reopen starts closed",
    async (_case, route) => {
      const user = userEvent.setup();
      openContainer(SEVEN);
      await user.click(trigger());
      expect(portsPopup()).not.toBeNull();

      if (route === "press")
        fireEvent.click(screen.getByRole("button", { name: "Hide terminal" }));
      else {
        // A press that never focused the label (WebKit's buttons), so the
        // dock's close moves no focus out of the popover either.
        act(() => (document.activeElement as HTMLElement).blur());
        expect(portsPopup()).not.toBeNull();
        act(() => setSessionShellOpen(CONTAINER.id, false));
      }
      await waitFor(() => expect(portsPopup()).toBeNull());
      act(() => setSessionShellOpen(CONTAINER.id, true));
      expect(trigger()).toHaveAttribute("aria-expanded", "false");
      expect(portsPopup()).toBeNull();
    },
  );

  it.each([
    ["Restart pressed", "press"],
    ["a restart from elsewhere", "store"],
  ] as const)(
    "closes the list when the shell is replaced (%s)",
    async (_case, route) => {
      const user = userEvent.setup();
      openContainer(SEVEN);
      await user.click(trigger());
      expect(portsPopup()).not.toBeNull();

      if (route === "press")
        fireEvent.click(
          screen.getByRole("button", {
            name: "Restart or reconnect the shell",
          }),
        );
      else act(() => restartSessionShell(CONTAINER));
      expect(term.mounts).toBe(2);
      await waitFor(() => expect(portsPopup()).toBeNull());
      expect(trigger()).toHaveAttribute("aria-expanded", "false");
    },
  );

  it("gives focus in the list to the Terminal toggle when the dock closes", async () => {
    const user = userEvent.setup();
    openContainer(SEVEN);
    act(() => trigger().focus());
    await user.keyboard("{Enter}");
    // Base UI moves focus into the popup it opened from the keyboard.
    await waitFor(() =>
      expect(
        portsPopup()?.parentElement?.contains(document.activeElement),
      ).toBe(true),
    );

    fireEvent.click(screen.getByTitle("Toggle the terminal"));
    expect(screen.getByTitle("Toggle the terminal")).toHaveFocus();
  });

  it("lands focus from the hidden terminal on the ports button", () => {
    const l = openContainer(SEVEN);
    prefer(l, 400);
    act(() => terminalStub().focus());
    geo.area = 282 + TRANSCRIPT_MIN_PX + STRIP;
    fire(l.area);
    expect(shown(l)).toBe(`${STRIP}px`);
    expect(trigger()).toHaveFocus();
  });

  it("folds seven ports into the label's list below the inline list's width, and keeps the reply bar's room with Find open", () => {
    const l = openContainer(SEVEN);
    const list = SEVEN.join(" ");
    // At every width the label opens the list; the inline list shows only once
    // the row has room for it.
    expect(trigger()).toBe(l.landing);
    expect(trigger()).not.toHaveAttribute("title");
    expect(l.row).toHaveClass("@container/dock-title");
    const span = screen.getByText(list);
    expect(span).toHaveTextContent(list);
    expect(span).toHaveAttribute("title", `Requested ports: ${list}`);
    expect(span).toHaveAttribute("aria-hidden", "true");
    expect(span).toHaveClass(
      "hidden",
      "@min-[22rem]/dock-title:block",
      "min-w-0",
      "truncate",
    );
    // The label beside it never wraps, and the controls never shrink.
    expect(l.landing).toHaveClass("shrink-0", "whitespace-nowrap");
    for (const name of [
      "Restart or reconnect the shell",
      "Stop",
      "Hide terminal",
    ])
      expect(screen.getByRole("button", { name })).toHaveClass("shrink-0");

    // jsdom wraps nothing: the row's one-line height is modeled, and the strip
    // measured from it is the one-line strip.
    prefer(l, 400);
    geo.rest = 36;
    geo.area = 120 + geo.rest + TRANSCRIPT_MIN_PX;
    settle(l);
    expect(shown(l)).toBe(`${STRIP}px`);
    const barRoom =
      geo.area - Number.parseFloat(shown(l)) - geo.rest - TRANSCRIPT_MIN_PX;
    expect(barRoom).toBeGreaterThanOrEqual(LAST_ROW_PX);
    expect(l.bar).toContainElement(
      screen.getByRole("button", { name: "Send" }),
    );
  });

  it.each([
    ["Stop itself", "stop"],
    ["the terminal", "terminal"],
  ] as const)(
    "a Stop with focus on %s gives it to the header's Terminal trigger",
    (_case, where) => {
      openContainer(SEVEN);
      const stop = screen.getByRole("button", { name: "Stop" });
      act(() => (where === "stop" ? stop : terminalStub()).focus());
      fireEvent.click(stop);
      expect(
        screen.queryByRole("button", { name: "Hide terminal" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByTitle("Open a terminal in the session's container"),
      ).toHaveFocus();
    },
  );

  it("a Stop leaves focus outside the dock where it is", () => {
    openContainer(SEVEN);
    act(() => reply().focus());
    // The press runs with focus elsewhere, as a click that doesn't take it.
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(
      screen.queryByRole("button", { name: "Hide terminal" }),
    ).not.toBeInTheDocument();
    expect(reply()).toHaveFocus();
  });
});

describe("toasts over the reply bar", () => {
  const FLOOR = 282 + TRANSCRIPT_MIN_PX;
  /** The bar's top edge with the canvas at the window's bottom: the dock's
   *  shown height and the bar's box above it. */
  const barTop = (l: Canvas) =>
    window.innerHeight - Number.parseFloat(shown(l)) - geo.barBox;
  /** Gives the bar a live box at `barTop`. Zero width: jsdom has no
   *  IntersectionObserver, and a widthless box arms no move watch. */
  function placeBar(l: Canvas) {
    const rect = () =>
      ({
        x: 0,
        y: barTop(l),
        top: barTop(l),
        bottom: barTop(l) + geo.barBox,
        left: 0,
        right: 0,
        width: 0,
        height: geo.barBox,
      }) as DOMRect;
    l.bar.getBoundingClientRect = rect;
    l.bar.getClientRects = () => [rect()] as unknown as DOMRectList;
  }
  const remeasure = () => act(() => window.dispatchEvent(new Event("resize")));
  /** The highest clearance that still leaves the tallest toast the gap inside
   *  the window top. */
  const cap = () =>
    Math.round(window.innerHeight) - TOAST_MAX_HEIGHT - TOAST_BAR_GAP;
  /** The clearance that puts toasts the gap above the bar, held under the cap. */
  const clearsBar = (l: Canvas) =>
    Math.max(
      0,
      Math.min(
        Math.round(window.innerHeight - barTop(l)) + TOAST_BAR_GAP,
        cap(),
      ),
    );

  it("clear the bar with the terminal open tall, open at the strip, and closed", () => {
    const { l } = openCanvas();
    prefer(l, 400);
    placeBar(l);
    remeasure();
    expect(shown(l)).toBe("400px");
    expect(toastClearance()).toBe(clearsBar(l));
    // A bar this tall would push the tallest toast past the window top: capped.
    expect(toastClearance()).toBe(cap());

    geo.area = FLOOR + STRIP;
    fire(l.area);
    remeasure();
    expect(shown(l)).toBe(`${STRIP}px`);
    expect(toastClearance()).toBe(clearsBar(l));
    // The strip sits low enough that toasts track the bar itself.
    expect(toastClearance()).toBeLessThan(cap());

    fireEvent.click(screen.getByRole("button", { name: "Hide terminal" }));
    remeasure();
    expect(shown(l)).toBe("0px");
    expect(toastClearance()).toBe(clearsBar(l));
    expect(toastClearance()).toBe(geo.barBox + TOAST_BAR_GAP);
  });

  it("drops the bar's clearance when the conversation unmounts", () => {
    const { view, l } = openCanvas();
    placeBar(l);
    remeasure();
    expect(toastClearance()).toBe(clearsBar(l));
    view.unmount();
    expect(toastClearance()).toBe(0);
  });
});

describe("the conversation's floor report", () => {
  it("reports each new value once, from a laid-out pane only", async () => {
    const user = userEvent.setup();
    const onFloorChange = vi.fn();
    const view = mount(
      <SessionConversation
        session={SESSION}
        repoPath={REPO}
        onFloorChange={onFloorChange}
      />,
    );
    // Unlaid-out at mount: nothing to report.
    expect(onFloorChange).not.toHaveBeenCalled();
    const c = measureConversation(
      view.container.firstElementChild as HTMLElement,
    );

    fire(c.body);
    fire(c.body);
    expect(onFloorChange).toHaveBeenCalledTimes(1);
    expect(onFloorChange).toHaveBeenLastCalledWith(282 + TRANSCRIPT_MIN_PX);

    // A keystroke that leaves the bar as tall as it was.
    await user.type(reply(), "x");
    fire(c.body);
    expect(onFloorChange).toHaveBeenCalledTimes(1);

    geo.natural = 316;
    geo.barBox = 316;
    fire(c.body);
    expect(onFloorChange).toHaveBeenCalledTimes(2);
    expect(onFloorChange).toHaveBeenLastCalledWith(316 + TRANSCRIPT_MIN_PX);

    // A find bar above the transcript box.
    geo.rest = 36;
    fire(c.box);
    expect(onFloorChange).toHaveBeenLastCalledWith(
      36 + 316 + TRANSCRIPT_MIN_PX,
    );
    expect(onFloorChange).toHaveBeenCalledTimes(3);

    // A hidden pane reports nothing.
    geo.hidden = true;
    fire(c.body);
    fire(c.box);
    expect(onFloorChange).toHaveBeenCalledTimes(3);

    const observer = observerOf(c.body);
    view.unmount();
    expect(observer.disconnected).toBe(true);
  });

  it("reports a floor skipped while the pane read 0 once the pane lays out", () => {
    const onFloorChange = vi.fn();
    const view = mount(
      <SessionConversation
        session={SESSION}
        repoPath={REPO}
        onFloorChange={onFloorChange}
      />,
    );
    geo.hidden = true;
    const c = measureConversation(
      view.container.firstElementChild as HTMLElement,
    );
    // Mid-resize the pane reads 0: the bar body's notification is skipped.
    fire(c.body);
    expect(onFloorChange).not.toHaveBeenCalled();

    // Only the pane resizes once it lays out; the bar and transcript box don't.
    geo.hidden = false;
    fire(c.pane);
    expect(onFloorChange).toHaveBeenCalledTimes(1);
    expect(onFloorChange).toHaveBeenLastCalledWith(282 + TRANSCRIPT_MIN_PX);

    // The dock moving grows the pane and the transcript box with it: the
    // floor is unchanged, so nothing is reported again.
    geo.box += 34;
    fire(c.pane);
    fire(c.box);
    expect(onFloorChange).toHaveBeenCalledTimes(1);
  });
});
