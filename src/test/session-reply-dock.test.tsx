import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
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
  vi,
} from "vitest";
import {
  SessionConversation,
  TRANSCRIPT_MIN_PX,
} from "@/features/sessions/SessionConversation";
import { SessionView } from "@/features/sessions/SessionView";
import { type AgentSession, useSessionsStore } from "@/features/sessions/store";
import {
  endSessionShell,
  useSessionShellsStore,
} from "@/features/terminal/session-shells";
import {
  closeLeftoverTerminals,
  requestTerminalFocus,
} from "@/features/terminal/sessions";
import { dockHeight } from "@/features/terminal/TerminalDock";
import { gitListTracked } from "@/lib/git/api";
import { loadSettings, saveSettingsMerged } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { RecordingResizeObserver } from "./narrow-layout";
import { unmockedCommands } from "./setup";

// jsdom lays nothing out, so these tests give the measured boxes their heights
// and deliver the observers' notifications by hand; the painted geometry is a
// live check.

const term = vi.hoisted(() => ({ mounts: 0 }));
/** The registry's focus requests: one for an attached view focuses it, one
 *  for a view not attached yet stays armed until a cancel drops it. */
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
vi.mock("@/features/terminal/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/terminal/sessions")>()),
  startTerminalSession: vi.fn(() => true),
  attachTerminalSession: vi.fn(() => () => undefined),
  stopTerminalSession: vi.fn(() => Promise.resolve({ ok: true as const })),
  disposeTerminalSession: vi.fn(() => Promise.resolve()),
  requestTerminalFocus: vi.fn((id: string) => {
    const view = document.querySelector<HTMLElement>("[data-terminal-stub]");
    if (focusReqs.attached && view) view.focus();
    else focusReqs.armed.add(id);
  }),
  cancelTerminalFocus: vi.fn((id: string) => {
    focusReqs.armed.delete(id);
  }),
}));
// The terminal view, one counted instance per mount.
vi.mock("@/features/terminal/LazyTerminal", async () => {
  const { useState } = await import("react");
  function LazyTerminal() {
    const [n] = useState(() => ++term.mounts);
    return <div data-terminal-stub={n} tabIndex={-1} />;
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
  define(row, "offsetHeight", () => TITLE_ROW_PX);
  return {
    area,
    dock,
    handle,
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
const fire = (el: Element) => act(() => observerOf(el).fire(el));

type Canvas = ReturnType<typeof layout>;
const shown = (l: Canvas) => l.dock.style.height;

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
  term.mounts = 0;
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

  it("keeps the dock's height across the Changes segment", async () => {
    const user = userEvent.setup();
    const { l } = openCanvas();
    prefer(l, 400);
    geo.area = 500;
    fire(l.area);
    expect(shown(l)).toBe("154px");

    await user.click(screen.getByRole("tab", { name: /Changes/ }));
    expect(screen.queryByRole("textbox", { name: "Reply to the agent" })).toBe(
      null,
    );
    expect(shown(l)).toBe("154px");
    fire(l.area);
    expect(shown(l)).toBe("154px");

    await user.click(screen.getByRole("tab", { name: "Conversation" }));
    const back = layout();
    expect(back.dock).toBe(l.dock);
    fire(back.body);
    expect(shown(back)).toBe("154px");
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

describe("the conversation's floor report", () => {
  it("reports each new value once, from a laid-out pane only", async () => {
    const user = userEvent.setup();
    const onFloorChange = vi.fn();
    const view = mount(
      <SessionConversation
        session={SESSION}
        repoPath={REPO}
        terminalOpen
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
        terminalOpen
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
