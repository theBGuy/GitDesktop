import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PlanComposer, PlanView } from "@/features/plan/PlanView";
import { type PlanRun, usePlanStore } from "@/features/plan/store";
import {
  ResearchComposer,
  ResearchView,
} from "@/features/research/ResearchView";
import {
  clearResearchFollowUpDraft,
  type ResearchRun,
  setResearchFollowUpDraft,
  useResearchStore,
} from "@/features/research/store";
import { DOCKED_CONTENT_MIN_PX } from "@/features/sessions/AgentPickers";
import { SessionActivation } from "@/features/sessions/SessionActivation";
import { SessionComposer } from "@/features/sessions/SessionComposer";
import { type AgentSession, useSessionsStore } from "@/features/sessions/store";
import { gitListTracked } from "@/lib/git/api";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { useUiStore } from "@/lib/stores/ui";
import { useToastClearance } from "@/lib/use-toast-clearance";
import { RecordingResizeObserver } from "./narrow-layout";
import { unmockedCommands } from "./setup";

// The composers' toolbars fold by container queries jsdom never applies, so
// these tests pin the class tokens and group memberships the fold rests on;
// the layout itself is a live check.

vi.mock("@/lib/toast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toastError: vi.fn(),
}));
vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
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
// The plan canvas reads the forge status for its issue handoff only.
vi.mock("@/lib/git/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/queries")>()),
  useForgeStatus: () => ({ data: undefined }),
}));
// Recorded, so a test can tell which element a view lifts toasts above.
vi.mock("@/lib/use-toast-clearance", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/use-toast-clearance")>();
  return { useToastClearance: vi.fn(actual.useToastClearance) };
});
vi.mock("@/features/plan/persistence", () => ({
  loadPersistedPlans: vi.fn(async () => []),
  savePersistedPlans: vi.fn(async () => undefined),
}));
vi.mock("@/features/sessions/persistence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/sessions/persistence")>()),
  loadPersistedSessions: vi.fn(async () => []),
}));

// jsdom implements no scrollIntoView; the list tests spy on it to prove the
// composer's lists never call it.
Element.prototype.scrollIntoView ??= () => undefined;

const REPO = "C:/repos/alpha";
const start = vi.fn<ReturnType<typeof useSessionsStore.getState>["start"]>(
  async () => "s1",
);
const startEnsemble = vi.fn(async (): Promise<string[]> => []);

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

const RUN: ResearchRun = {
  id: "a",
  repoPath: REPO,
  agent: "opencode",
  model: "",
  effort: "",
  depth: "deep",
  sessionId: "sid-a",
  nativeSessionId: "native-a",
  origin: { topic: "Topic", depth: "deep" },
  seed: null,
  generating: false,
  stopped: false,
  text: "# Findings",
  status: "",
  segments: [],
  report: { title: "T", report: "# Findings\n\nThe cache is per repo." },
  costUsd: null,
  reportPath: null,
  error: null,
};

function mount(node: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{node}</QueryClientProvider>,
  );
}

/** Types past the caret: the text up to it, which the open list reads as its
 *  query, stays as it was while the composer renders the edit. */
function editAfterCaret(field: HTMLElement) {
  const area = field as HTMLTextAreaElement;
  const caret = area.selectionStart;
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  act(() => {
    setValue?.call(area, `${area.value} tail`);
    area.setSelectionRange(caret, caret);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const textbox = (name: string) => screen.getByRole("textbox", { name });
const agentModel = (root: HTMLElement = document.body) =>
  within(root).getByRole("combobox", { name: "Agent model" });
const agentPicker = (root: HTMLElement = document.body) =>
  within(root).getByRole("combobox", { name: "Agent" });

/** The composer box around a textarea, and its toolbar (the box's last row). */
function parts(field: HTMLElement) {
  const box = field.parentElement;
  const toolbar = box?.lastElementChild;
  if (!(box instanceof HTMLElement) || !(toolbar instanceof HTMLElement))
    throw new Error("no composer box");
  return { box, toolbar };
}

function inputGroup(model: HTMLElement) {
  const group = model.closest<HTMLElement>('[data-slot="input-group"]');
  if (!group) throw new Error("no input group");
  return group;
}

const precedes = (a: Element, b: Element) =>
  (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

function expectBoxAndToolbar(field: HTMLElement) {
  const { box, toolbar } = parts(field);
  expect(box).toHaveClass("@container/composer");
  expect(toolbar).toHaveClass(
    "flex",
    "flex-wrap",
    "items-center",
    "gap-x-2",
    "gap-y-1.5",
    "border-t",
    "pt-2",
  );
  return toolbar;
}

/** The session composer's fold: one pickers group first, Options and the
 *  submit outside it. */
function expectSessionFold(fold: "task" | "reply", submit: string) {
  const field = textbox(
    fold === "task" ? "Describe a task for the agent" : "Reply to the agent",
  );
  const toolbar = expectBoxAndToolbar(field);
  const w = fold === "task" ? "35rem" : "25rem";
  const group = toolbar.firstElementChild as HTMLElement;
  expect(group).toHaveClass(
    `@max-[${w}]/composer:basis-full`,
    `@max-[${w}]/composer:flex-wrap`,
    `@max-[${w}]/composer:gap-y-1.5`,
  );
  const model = agentModel(group);
  expect(inputGroup(model)).toHaveClass(
    `@max-[${w}]/composer:grow`,
    `@max-[${w}]/composer:basis-28`,
  );
  if (fold === "task") expect(precedes(agentPicker(group), model)).toBe(true);
  else
    expect(
      within(group).queryByRole("combobox", { name: "Agent" }),
    ).not.toBeInTheDocument();
  const options = screen.getByRole("button", { name: "Run options" });
  const send = screen.getByRole("button", { name: submit });
  for (const control of [options, send]) {
    expect(toolbar).toContainElement(control);
    expect(group).not.toContainElement(control);
  }
  expect(precedes(field, group) && precedes(model, options)).toBe(true);
  expect(precedes(options, send)).toBe(true);
  return toolbar;
}

/** The vendored input addon carries its own `order-first`/`order-last`; every
 *  other toolbar element, the model's input group included, gains none. */
function expectNoOrder(toolbar: HTMLElement) {
  const own = [toolbar, ...toolbar.querySelectorAll("*")].filter(
    (el) => el.getAttribute("data-slot") !== "input-group-addon",
  );
  for (const el of own)
    expect(el.getAttribute("class") ?? "").not.toMatch(/(^|[\s:])order-/);
}

beforeEach(() => {
  vi.mocked(loadSettings).mockImplementation(async () =>
    structuredClone(DEFAULT_SETTINGS),
  );
  start.mockClear();
  startEnsemble.mockClear();
  useUiStore.setState(useUiStore.getInitialState(), true);
  useUiStore.setState({ view: "repo", repoPath: REPO, repoTab: "agent" });
  useSessionsStore.setState(useSessionsStore.getInitialState(), true);
  useSessionsStore.setState({ start, startEnsemble });
  useResearchStore.setState({ runs: [], activeResearchId: null });
  clearResearchFollowUpDraft(RUN.id);
});

afterAll(() => {
  expect(unmockedCommands).toEqual([]);
});

describe("session composer fold", () => {
  it("the new-task toolbar groups Agent then Agent model under the 35rem fold, with Run options and Send outside", async () => {
    mount(
      <SessionComposer
        repoPath={REPO}
        session={null}
        examples={["Write unit tests"]}
      />,
    );
    await screen.findByRole("button", { name: "Send" });
    expectSessionFold("task", "Send");
  });

  it("keeps the fold with a typed draft, a twelve-line draft and an open / list", async () => {
    const user = userEvent.setup();
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    await user.type(field, "Fix");
    expectSessionFold("task", "Send");
    await user.clear(field);
    await user.paste(`${"line\n".repeat(11)}line`);
    expect(field).toHaveValue(`${"line\n".repeat(11)}line`);
    expectSessionFold("task", "Send");
    await user.clear(field);
    await user.type(field, "/");
    await screen.findByRole("listbox", { name: "Slash commands" });
    expectSessionFold("task", "Send");
  });

  it("the reply toolbar groups the model alone under the 25rem fold, with Send or Stop outside", async () => {
    const view = mount(<SessionComposer repoPath={REPO} session={SESSION} />);
    await screen.findByRole("button", { name: "Send" });
    expectSessionFold("reply", "Send");
    view.unmount();
    mount(
      <SessionComposer
        repoPath={REPO}
        session={{ ...SESSION, running: true }}
      />,
    );
    await screen.findByRole("button", { name: "Stop" });
    expectSessionFold("reply", "Stop");
  });

  it("Best-of-N mode renders no pickers group", async () => {
    const user = userEvent.setup();
    mount(<SessionComposer repoPath={REPO} session={null} />);
    await user.click(screen.getByRole("button", { name: "Run options" }));
    await user.click(await screen.findByRole("radio", { name: "Best-of-N" }));
    const { toolbar } = parts(textbox("Describe a task for the agent"));
    expect(
      screen.queryByRole("combobox", { name: "Agent model" }),
    ).not.toBeInTheDocument();
    expect(toolbar.querySelector('[class*="composer:basis-full"]')).toBeNull();
    expect(toolbar).toContainElement(
      screen.getByRole("button", { name: "Best-of-N…" }),
    );
  });

  it("a Run mode flip keeps the Options popover open and the pressed radio focused", async () => {
    const user = userEvent.setup();
    mount(<SessionComposer repoPath={REPO} session={null} />);
    await user.click(screen.getByRole("button", { name: "Run options" }));
    const ensemble = await screen.findByRole("radio", { name: "Best-of-N" });
    await user.click(ensemble);
    await waitFor(() =>
      expect(
        screen.queryByRole("combobox", { name: "Agent" }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("radio", { name: "Best-of-N" })).toHaveFocus();

    await user.click(screen.getByRole("radio", { name: "Single" }));
    await screen.findByRole("combobox", { name: "Agent" });
    expect(screen.getByRole("radio", { name: "Single" })).toHaveFocus();
    expect(
      screen.getByRole("radio", { name: "Best-of-N" }),
    ).toBeInTheDocument();
  });

  it("keeps the document order and adds no order- class under the toolbar", async () => {
    mount(<SessionComposer repoPath={REPO} session={null} />);
    await screen.findByRole("button", { name: "Send" });
    const field = textbox("Describe a task for the agent");
    const chain = [
      field,
      agentPicker(),
      agentModel(),
      screen.getByRole("button", { name: "Run options" }),
      screen.getByRole("button", { name: "Send" }),
    ];
    for (let i = 1; i < chain.length; i++)
      expect(precedes(chain[i - 1], chain[i])).toBe(true);
    expectNoOrder(parts(field).toolbar);
  });

  it("Enter starts once with the typed text, and Shift+Enter starts nothing", async () => {
    const user = userEvent.setup();
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    await user.type(field, "Fix the parser");
    await user.type(field, "{Shift>}{Enter}{/Shift}");
    expect(start).not.toHaveBeenCalled();
    await user.type(field, "{Enter}");
    await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(start.mock.calls[0][1]).toBe("Fix the parser");
  });
});

const TRACKED = Array.from({ length: 10 }, (_, i) => `src/file${i}.ts`);

/** The wrapper the `@` and `/` lists open above or below, its top
 *  `place.top` px down the window, `place.height` px tall, `place.left` px in
 *  and `place.width` px wide. */
function listAnchor(field: HTMLElement) {
  const anchor = parts(field).box.parentElement;
  if (!anchor) throw new Error("no list anchor");
  const place = { top: 0, height: 120, left: 0, width: 600 };
  anchor.getBoundingClientRect = () =>
    ({
      top: place.top,
      bottom: place.top + place.height,
      y: place.top,
      left: place.left,
      right: place.left + place.width,
      x: place.left,
      width: place.width,
      height: place.height,
      toJSON: () => ({}),
    }) as DOMRect;
  return { anchor, place };
}

/** Gives `span` an 80 px box holding `scrollWidth` px of content. */
function clipTo(span: Element, scrollWidth: number) {
  Object.defineProperty(span, "scrollWidth", {
    configurable: true,
    value: scrollWidth,
  });
  Object.defineProperty(span, "clientWidth", { configurable: true, value: 80 });
}

/** A clipped label titles itself with its text, and only while clipped. */
function expectClipTitle(span: Element) {
  for (const [width, titled] of [
    [80, false],
    [200, true],
    [80, false],
  ] as const) {
    clipTo(span, width);
    fireEvent.mouseEnter(span);
    if (titled) expect(span).toHaveAttribute("title", span.textContent?.trim());
    else expect(span).not.toHaveAttribute("title");
  }
}

/** A PathText titles its outer span with the full path while a shown part
 *  clips, read from the parts, never from its own box. */
function expectPathClipTitle(path: HTMLElement, full: string) {
  const shownParts = Array.from(path.children).filter(
    (c) => !c.classList.contains("sr-only"),
  );
  for (const [width, titled] of [
    [80, false],
    [200, true],
    [80, false],
  ] as const) {
    for (const part of shownParts) clipTo(part, width);
    fireEvent.mouseEnter(path);
    if (titled) expect(path).toHaveAttribute("title", full);
    else expect(path).not.toHaveAttribute("title");
  }
}

/** A browser's view of a scroller around an auto-growing field: while the
 *  field is collapsed to `height: auto` to measure it, the content shortens to
 *  `collapsedHeight`, and the next layout clamps the scroll for good (jsdom
 *  lays nothing out). Reading the field's scrollHeight lays out, as a
 *  browser's does, and answers `fieldHeight`. */
function clampOnCollapse(
  box: HTMLElement,
  field: HTMLElement,
  geometry: {
    clientHeight: number;
    scrollHeight: number;
    collapsedHeight: number;
    fieldHeight: number;
  },
) {
  const { clientHeight, fieldHeight } = geometry;
  const scrollHeight = () =>
    field.style.height === "auto"
      ? geometry.collapsedHeight
      : geometry.scrollHeight;
  let top = 0;
  const layout = () => {
    top = Math.min(top, scrollHeight() - clientHeight);
  };
  Object.defineProperty(box, "scrollTop", {
    configurable: true,
    get: () => {
      layout();
      return top;
    },
    set: (v: number) => {
      top = Math.min(v, scrollHeight() - clientHeight);
    },
  });
  Object.defineProperty(field, "scrollHeight", {
    configurable: true,
    get: () => {
      layout();
      return fieldHeight;
    },
  });
}

/** An open list's painted box, read from its inline style: an above list is
 *  set by `bottom`, a below one by `top`, each `maxHeight` tall. */
function listBox(list: HTMLElement) {
  const max = Number.parseFloat(list.style.maxHeight);
  const top = list.style.top
    ? Number.parseFloat(list.style.top)
    : window.innerHeight - Number.parseFloat(list.style.bottom) - max;
  return { top, bottom: top + max };
}

const ROW_PX = 28;

/** The rows a list of border-box height `cap` shows: the cap less its top
 *  and bottom border. */
const shown = (cap: number) => cap - 2;

/** Lays an open list's rows out ROW_PX apart under its own scroll, inside a
 *  1 px border, showing as much as its inline cap less both borders, since
 *  jsdom lays nothing out. */
function layOutRows(list: HTMLElement) {
  Object.defineProperty(list, "clientTop", { configurable: true, value: 1 });
  Object.defineProperty(list, "clientHeight", {
    configurable: true,
    get: () => shown(Number.parseFloat(list.style.maxHeight)),
  });
  list.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
  const original = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
    function (this: Element) {
      const i = Array.from(list.querySelectorAll('[role="option"]')).indexOf(
        this,
      );
      if (i < 0) return original.call(this);
      const top = list.clientTop + i * ROW_PX - list.scrollTop;
      return { top, bottom: top + ROW_PX } as DOMRect;
    },
  );
}

/** A counter of the window `resize` listeners added since the call and not
 *  yet removed. */
function trackResizeListeners() {
  const add = vi.spyOn(window, "addEventListener");
  const remove = vi.spyOn(window, "removeEventListener");
  return () => {
    const live = new Set<unknown>();
    const calls = [
      ...add.mock.calls.map((c, i) => ({
        on: true,
        c,
        at: add.mock.invocationCallOrder[i],
      })),
      ...remove.mock.calls.map((c, i) => ({
        on: false,
        c,
        at: remove.mock.invocationCallOrder[i],
      })),
    ].sort((a, b) => a.at - b.at);
    for (const { on, c } of calls) {
      if (c[0] !== "resize") continue;
      if (on) live.add(c[1]);
      else live.delete(c[1]);
    }
    return live.size;
  };
}

/** A counter of the `scroll` listeners live on `target`, matched the way the
 *  DOM matches a removal: same handler and same capture flag. */
function trackScrollListeners(target: EventTarget) {
  const live = new Set<string>();
  const ids = new Map<unknown, number>();
  const key = (handler: unknown, options: unknown) => {
    if (!ids.has(handler)) ids.set(handler, ids.size);
    const capture =
      typeof options === "boolean"
        ? options
        : Boolean((options as { capture?: boolean } | undefined)?.capture);
    return `${ids.get(handler)}:${capture}`;
  };
  const add = target.addEventListener.bind(target);
  const remove = target.removeEventListener.bind(target);
  vi.spyOn(target, "addEventListener").mockImplementation((type, h, o) => {
    if (type === "scroll") live.add(key(h, o));
    add(type, h, o);
  });
  vi.spyOn(target, "removeEventListener").mockImplementation((type, h, o) => {
    if (type === "scroll") live.delete(key(h, o));
    remove(type, h, o);
  });
  return () => live.size;
}

async function openMentions(field: HTMLElement) {
  const user = userEvent.setup();
  await user.click(field);
  await user.paste(`${"line\n".repeat(11)}@`);
  const list = await screen.findByRole("listbox", { name: "Repository files" });
  await waitFor(() =>
    expect(within(list).getAllByRole("option")).toHaveLength(8),
  );
  return { user, list };
}

describe("composer lists beside a tall composer", () => {
  beforeEach(() => {
    RecordingResizeObserver.made = [];
    vi.mocked(gitListTracked).mockImplementation(async () =>
      TRACKED.map((path) => ({ path, undecodable: false })),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("caps the @ list at the room above the composer, opens it below the composer with no room above, and keeps the ceiling with room to spare", async () => {
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    const { place } = listAnchor(field);
    place.top = 150;
    const { user, list } = await openMentions(field);
    expect(list.style.maxHeight).toBe("146px");
    // The inline cap is the one source of the ceiling.
    expect(list.getAttribute("class") ?? "").not.toMatch(/(^|\s)max-h-/);

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    place.top = 30;
    await user.type(field, " @");
    const below = await screen.findByRole("listbox", {
      name: "Repository files",
    });
    expect(below.style.bottom).toBe("");
    expect(below.style.top).toBe(`${30 + 120 + 4}px`);
    expect(below.style.maxHeight).toBe("226px");
    expect(listBox(below).top).toBeGreaterThanOrEqual(0);
    expect(listBox(below).bottom).toBeLessThanOrEqual(window.innerHeight);

    await user.keyboard("{Escape}");
    place.top = 600;
    await user.type(field, " @");
    const ample = await screen.findByRole("listbox", {
      name: "Repository files",
    });
    expect(ample.style.maxHeight).toBe("226px");
  });

  it("measures the room up to the window top, past an ancestor that clips", async () => {
    mount(
      <div
        style={{ overflowY: "auto" }}
        ref={(el) => {
          if (el) el.getBoundingClientRect = () => ({ top: 100 }) as DOMRect;
        }}
      >
        <SessionComposer repoPath={REPO} session={null} />
      </div>,
    );
    const field = textbox("Describe a task for the agent");
    listAnchor(field).place.top = 150;
    const { list } = await openMentions(field);
    // Fixed, the list paints past the scroller, so its room is the window's.
    expect(list.style.maxHeight).toBe("146px");
  });

  it("floats fixed on the composer and follows it when an ancestor scrolls, letting go on close", async () => {
    const view: { el: HTMLElement | null } = { el: null };
    const user = userEvent.setup();
    mount(
      <div
        style={{ overflowY: "auto" }}
        ref={(el) => {
          view.el = el;
        }}
      >
        <SessionComposer repoPath={REPO} session={null} />
      </div>,
    );
    const box = view.el as HTMLElement;
    const liveScrollListeners = trackScrollListeners(window);
    const field = textbox("Describe a task for the agent");
    const { place } = listAnchor(field);
    Object.assign(place, { top: 600, left: 40, width: 500 });
    await user.type(field, "/");
    const list = await screen.findByRole("listbox", { name: "Slash commands" });
    expect(list).toHaveClass("fixed");
    for (const anchored of ["absolute", "bottom-full", "mb-1", "w-full"])
      expect(list).not.toHaveClass(anchored);
    expect(list.style.left).toBe("40px");
    expect(list.style.width).toBe("500px");
    // 4 px above the composer's top edge, counted up from the window bottom.
    expect(list.style.bottom).toBe(`${window.innerHeight - 600 + 4}px`);
    expect(list.style.maxHeight).toBe("226px");
    expect(liveScrollListeners()).toBe(1);

    place.top = 150;
    act(() => {
      box.dispatchEvent(new Event("scroll"));
    });
    await waitFor(() =>
      expect(list.style.bottom).toBe(`${window.innerHeight - 150 + 4}px`),
    );
    expect(list.style.maxHeight).toBe("146px");

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(liveScrollListeners()).toBe(0);
  });

  it("opening a list and arrowing through it leave the scrolling view where it is", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    const view: { el: HTMLElement | null } = { el: null };
    mount(
      <div
        style={{ overflowY: "auto" }}
        ref={(el) => {
          view.el = el;
        }}
      >
        <SessionComposer repoPath={REPO} session={null} />
      </div>,
    );
    const box = view.el as HTMLElement;
    box.scrollTop = 120;
    const field = textbox("Describe a task for the agent");
    listAnchor(field).place.top = 150;
    const { user, list } = await openMentions(field);
    layOutRows(list);
    await user.keyboard("{ArrowDown>5/}");
    expect(document.getElementById("session-mention-5")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    // The list scrolled its sixth row in; nothing around it moved.
    expect(list.scrollTop).toBe(6 * ROW_PX - shown(146));
    expect(box.scrollTop).toBe(120);
    expect(scroll).not.toHaveBeenCalled();
  });

  it("typing keeps a scrolled view where it is while the field re-measures its height", async () => {
    const view: { el: HTMLElement | null } = { el: null };
    const user = userEvent.setup();
    mount(
      <div
        style={{ overflowY: "auto" }}
        ref={(el) => {
          view.el = el;
        }}
      >
        <SessionComposer repoPath={REPO} session={null} />
      </div>,
    );
    const box = view.el as HTMLElement;
    const field = textbox("Describe a task for the agent");
    clampOnCollapse(box, field, {
      clientHeight: 294,
      scrollHeight: 316,
      collapsedHeight: 294,
      fieldHeight: 36,
    });
    box.scrollTop = 22;
    await user.click(field);
    await user.keyboard("a");
    expect(field).toHaveValue("a");
    expect(field.style.height).toBe("36px");
    expect(box.scrollTop).toBe(22);
    await user.keyboard(" @");
    await screen.findByRole("listbox", { name: "Repository files" });
    expect(box.scrollTop).toBe(22);
  });

  it("the / list follows a window resize and a composer resize, and lets go of both on close", async () => {
    vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
    const liveResizeListeners = trackResizeListeners();
    const user = userEvent.setup();
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    const { anchor, place } = listAnchor(field);
    place.top = 600;
    await user.type(field, "/");
    const list = await screen.findByRole("listbox", { name: "Slash commands" });
    expect(list.style.maxHeight).toBe("226px");
    const observers = RecordingResizeObserver.made.filter((o) =>
      o.observed.includes(anchor),
    );
    expect(observers).toHaveLength(1);
    expect(liveResizeListeners()).toBe(1);

    place.top = 150;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(list.style.maxHeight).toBe("146px");

    place.top = 100;
    act(() => {
      observers[0].callback([], observers[0] as unknown as ResizeObserver);
    });
    expect(list.style.maxHeight).toBe("96px");

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(observers[0].disconnected).toBe(true);
    expect(liveResizeListeners()).toBe(0);
  });

  it("follows a box around the composer resizing, up to the document root, as a docked panel opening below does", async () => {
    vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
    const clip: { el: HTMLElement | null } = { el: null };
    mount(
      <div>
        <div
          style={{ overflowY: "auto" }}
          ref={(el) => {
            clip.el = el;
            if (el) el.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
          }}
        >
          <SessionComposer repoPath={REPO} session={null} />
        </div>
      </div>,
    );
    const field = textbox("Describe a task for the agent");
    const { anchor, place } = listAnchor(field);
    place.top = 600;
    const { list } = await openMentions(field);
    const [observer] = RecordingResizeObserver.made.filter((o) =>
      o.observed.includes(anchor),
    );
    const chain: Element[] = [];
    for (let box: Element | null = anchor; box; box = box.parentElement)
      chain.push(box);
    // A scroller between is no edge: every box up to the root can move it.
    expect(chain).toContain(clip.el);
    expect(chain.at(-1)).toBe(document.documentElement);
    expect(observer.observed).toEqual(chain);

    // The composer's own box keeps its size; only a column around it shrinks.
    place.top = 200;
    act(() => {
      observer.callback(
        [{ target: chain[1] } as unknown as ResizeObserverEntry],
        observer as unknown as ResizeObserver,
      );
    });
    expect(list.style.maxHeight).toBe("196px");
    place.top = 150;
    act(() => {
      observer.callback(
        [{ target: chain.at(-1) } as unknown as ResizeObserverEntry],
        observer as unknown as ResizeObserver,
      );
    });
    expect(list.style.maxHeight).toBe("146px");
  });

  it("re-scrolls the highlighted file into view when the cap shrinks under it", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    const { place } = listAnchor(field);
    place.top = 600;
    const { user, list } = await openMentions(field);
    layOutRows(list);
    await user.keyboard("{ArrowUp}");
    const last = document.getElementById("session-mention-7");
    expect(last).toHaveAttribute("aria-selected", "true");
    // Eight rows fit the ceiling: nothing to scroll yet.
    expect(list.scrollTop).toBe(0);
    place.top = 150;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(list.style.maxHeight).toBe("146px");
    expect(list.scrollTop).toBe(8 * ROW_PX - shown(146));
    expect(scroll).not.toHaveBeenCalled();
  });

  it("re-scrolls the highlighted command into view when the cap shrinks under it", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    const user = userEvent.setup();
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    const { place } = listAnchor(field);
    place.top = 600;
    await user.type(field, "/");
    const list = await screen.findByRole("listbox", { name: "Slash commands" });
    const options = await within(list).findAllByRole("option");
    expect(options.length * ROW_PX).toBeGreaterThan(shown(146));
    layOutRows(list);
    await user.keyboard("{ArrowUp}");
    const last = document.getElementById(`session-slash-${options.length - 1}`);
    expect(last).toHaveAttribute("aria-selected", "true");
    place.top = 150;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(list.style.maxHeight).toBe("146px");
    expect(list.scrollTop).toBe(options.length * ROW_PX - shown(146));
    expect(scroll).not.toHaveBeenCalled();
  });

  it("re-scrolls the highlighted file into view when typing filters a scrolled list", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    listAnchor(field).place.top = 150;
    const { user, list } = await openMentions(field);
    layOutRows(list);
    expect(document.getElementById("session-mention-0")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    list.scrollTop = 100;
    await user.type(field, "f");
    expect(document.getElementById("session-mention-0")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(list.scrollTop).toBe(0);
    // A render with the same query, highlight and cap leaves the scroll alone.
    list.scrollTop = 40;
    editAfterCaret(field);
    expect(list.scrollTop).toBe(40);
    expect(scroll).not.toHaveBeenCalled();
  });

  it("re-scrolls the highlighted command into view when typing filters a scrolled list", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    const user = userEvent.setup();
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    listAnchor(field).place.top = 150;
    await user.type(field, "/");
    const list = await screen.findByRole("listbox", { name: "Slash commands" });
    const [top] = await within(list).findAllByRole("option");
    layOutRows(list);
    expect(top).toHaveAttribute("aria-selected", "true");
    const lead = top.textContent?.match(/^\/(\S)/)?.[1];
    if (!lead) throw new Error("no command name");
    list.scrollTop = 100;
    // The top command starts with the typed character, so it stays first.
    await user.type(field, lead);
    expect(document.getElementById("session-slash-0")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(list.scrollTop).toBe(0);
    // A render with the same query, highlight and cap leaves the scroll alone.
    list.scrollTop = 40;
    editAfterCaret(field);
    expect(list.scrollTop).toBe(40);
    expect(scroll).not.toHaveBeenCalled();
  });

  it("never scrolls either list sideways, a command's argument hint truncating", async () => {
    const user = userEvent.setup();
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    listAnchor(field).place.top = 600;
    await user.type(field, "/");
    const commands = await screen.findByRole("listbox", {
      name: "Slash commands",
    });
    expect(commands).toHaveClass("overflow-x-hidden");
    const [hint] = within(commands).getAllByText(/^\[.+\]$/);
    expect(hint).toHaveClass("min-w-0", "truncate");
    expect(hint).not.toHaveClass("shrink-0");
    // The name keeps its width up to a cap; the hint and the description
    // shrink first, and the badge never does.
    const row = hint.closest('[role="option"]');
    if (!row) throw new Error("no option row");
    const [name, , description] = Array.from(row.children);
    expect(name.textContent).toMatch(/^\/\S+$/);
    expect(name).toHaveClass("shrink-0", "max-w-[60%]", "truncate");
    expect(name).not.toHaveClass("min-w-0");
    expect(description).toHaveClass("min-w-0", "truncate");
    expect(description).not.toHaveClass("shrink-0");
    for (const badge of within(commands).getAllByText(/^(built-in|skill)$/)) {
      expect(badge).toHaveClass("shrink-0");
    }
    // The full name rides a hover title only while it is clipped.
    expectClipTitle(name);
    await user.clear(field);
    await user.type(field, "@");
    const files = await screen.findByRole("listbox", {
      name: "Repository files",
    });
    expect(files).toHaveClass("overflow-x-hidden");
  });

  it("lets go of the observer and the resize listener when it unmounts open", async () => {
    vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
    const liveResizeListeners = trackResizeListeners();
    const view = mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    const { anchor, place } = listAnchor(field);
    place.top = 600;
    await openMentions(field);
    const observers = RecordingResizeObserver.made.filter((o) =>
      o.observed.includes(anchor),
    );
    expect(observers).toHaveLength(1);
    expect(liveResizeListeners()).toBe(1);
    view.unmount();
    expect(observers[0].disconnected).toBe(true);
    expect(liveResizeListeners()).toBe(0);
  });

  it("scrolls the arrowed-to file into view", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    listAnchor(field).place.top = 150;
    const { user, list } = await openMentions(field);
    layOutRows(list);
    await user.keyboard("{ArrowDown}");
    // Row 1 already shows whole.
    expect(list.scrollTop).toBe(0);
    await user.keyboard("{ArrowDown>4/}");
    expect(document.getElementById("session-mention-5")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(list.scrollTop).toBe(6 * ROW_PX - shown(146));
    await user.keyboard("{ArrowUp>5/}");
    expect(list.scrollTop).toBe(0);
    // Wrapping to the last row scrolls down to it.
    await user.keyboard("{ArrowUp}");
    expect(document.getElementById("session-mention-7")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(list.scrollTop).toBe(8 * ROW_PX - shown(146));
    expect(scroll).not.toHaveBeenCalled();
  });

  it("carries the hover title on each clipped span of a / row and an @ row, and only while clipped", async () => {
    const user = userEvent.setup();
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    listAnchor(field).place.top = 600;
    await user.type(field, "/");
    const commands = await screen.findByRole("listbox", {
      name: "Slash commands",
    });
    const [hint] = within(commands).getAllByText(/^\[.+\]$/);
    const command = hint.closest('[role="option"]');
    if (!command) throw new Error("no option row");
    const [, hintSpan, description] = Array.from(command.children);
    expect(hintSpan).toBe(hint);
    expect(description.textContent).not.toBe("");
    expectClipTitle(hint);
    expectClipTitle(description);

    await user.clear(field);
    await user.type(field, "@");
    const files = await screen.findByRole("listbox", {
      name: "Repository files",
    });
    const file = await within(files).findByText("file0.ts");
    const row = file.closest('[role="option"]');
    if (!row) throw new Error("no option row");
    const [name, dir] = Array.from(row.children);
    expect(name).toBe(file);
    expect(dir.textContent).toBe("src/");
    expectClipTitle(name);
    expectPathClipTitle(dir as HTMLElement, "src/");
  });

  it("renders an @ match's directory as a middle-truncated path, the file name and full directory in its name", async () => {
    const LONG = "src/features/sessions/composer/deep/";
    vi.mocked(gitListTracked).mockImplementation(async () =>
      ["README.md", "src/a.ts", `${LONG}LongName.tsx`].map((path) => ({
        path,
        undecodable: false,
      })),
    );
    const user = userEvent.setup();
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    listAnchor(field).place.top = 600;
    await user.type(field, "@");
    const files = await screen.findByRole("listbox", {
      name: "Repository files",
    });
    const rowOf = async (text: string) => {
      const row = (await within(files).findByText(text)).closest(
        '[role="option"]',
      );
      if (!(row instanceof HTMLElement)) throw new Error("no option row");
      return row;
    };

    // A top-level file has no directory beside its name.
    expect((await rowOf("README.md")).children).toHaveLength(1);

    const long = await rowOf("LongName.tsx");
    const [name, path] = Array.from(long.children) as HTMLElement[];
    expect(name).toHaveTextContent("LongName.tsx");
    expect(name).toHaveClass("truncate");
    expectClipTitle(name);
    expect(path).toHaveClass("flex", "min-w-0", "text-[11px]");
    expect(path).toHaveClass("text-muted-foreground");
    const [head, tail, copy] = Array.from(path.children);
    expect(head).toHaveAttribute("aria-hidden", "true");
    expect(head).toHaveClass("truncate");
    expect(head.textContent).toBe("src/features/sessions/composer");
    expect(tail).toHaveAttribute("aria-hidden", "true");
    expect(tail.textContent).toBe("/deep/");
    expect(copy).toHaveClass("sr-only");
    expect(copy.textContent).toBe(LONG);
    // jsdom joins the row's parts with no space, so either spelling passes;
    // both whole strings must be in the name.
    expect(long).toHaveAccessibleName(
      expect.stringMatching(
        /^LongName\.tsx ?src\/features\/sessions\/composer\/deep\/$/,
      ),
    );
    expectPathClipTitle(path, LONG);

    // A short directory is one span with no hidden copy.
    const [, short] = Array.from((await rowOf("a.ts")).children);
    expect(short.textContent).toBe("src/");
    expect(short.querySelector(".sr-only")).toBeNull();
  });

  it("opens above while the room there holds two rows, the room below being larger", async () => {
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    listAnchor(field).place.top = 150;
    const { list } = await openMentions(field);
    expect(list.style.top).toBe("");
    expect(list.style.bottom).toBe(`${window.innerHeight - 150 + 4}px`);
    expect(list.style.maxHeight).toBe("146px");
  });

  it("caps a list opened below at the room under the composer", async () => {
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    Object.assign(listAnchor(field).place, { top: 30, height: 600 });
    const { list } = await openMentions(field);
    const room = window.innerHeight - 630 - 4;
    expect(list.style.bottom).toBe("");
    expect(list.style.top).toBe(`${630 + 4}px`);
    expect(list.style.maxHeight).toBe(`${room}px`);
    expect(listBox(list).bottom).toBeLessThanOrEqual(window.innerHeight);
  });

  it("opens on the larger side, capped to it, when neither holds two rows", async () => {
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    const { place } = listAnchor(field);
    // Room above 36 px, below 34 px: above, up to the window top.
    Object.assign(place, { top: 40, height: window.innerHeight - 78 });
    const { user, list } = await openMentions(field);
    expect(list.style.top).toBe("");
    expect(list.style.maxHeight).toBe("36px");
    expect(listBox(list).top).toBe(0);

    // Room above 26 px, below 34 px: below, down to the window bottom.
    await user.keyboard("{Escape}");
    Object.assign(place, { top: 30, height: window.innerHeight - 68 });
    await user.type(field, " @");
    const below = await screen.findByRole("listbox", {
      name: "Repository files",
    });
    expect(below.style.bottom).toBe("");
    expect(below.style.maxHeight).toBe("34px");
    expect(listBox(below).bottom).toBe(window.innerHeight);
  });

  it("keeps the tie above when neither side holds two rows", async () => {
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    // Room above and below both 26 px.
    Object.assign(listAnchor(field).place, {
      top: 30,
      height: window.innerHeight - 60,
    });
    const { list } = await openMentions(field);
    expect(list.style.top).toBe("");
    expect(list.style.maxHeight).toBe("26px");
    expect(listBox(list).top).toBe(0);
  });

  it("keeps an above list inside the window at a fractional top", async () => {
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    listAnchor(field).place.top = 100.6;
    const { list } = await openMentions(field);
    expect(list.style.top).toBe("");
    expect(list.style.maxHeight).toBe("96px");
    expect(listBox(list).top).toBeGreaterThanOrEqual(0);
  });

  it("a list opened below follows the composer's bottom edge and re-decides its side as the composer moves", async () => {
    vi.stubGlobal("ResizeObserver", RecordingResizeObserver);
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    const { anchor, place } = listAnchor(field);
    place.top = 30;
    const { list } = await openMentions(field);
    expect(list.style.top).toBe(`${30 + 120 + 4}px`);
    const [observer] = RecordingResizeObserver.made.filter((o) =>
      o.observed.includes(anchor),
    );

    // The composer grows downward: only its bottom edge moves.
    place.height = 200;
    act(() => observer.fire(anchor));
    expect(list.style.top).toBe(`${30 + 200 + 4}px`);
    expect(list.style.maxHeight).toBe("226px");

    place.top = 150;
    place.height = 120;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(list.style.top).toBe("");
    expect(list.style.bottom).toBe(`${window.innerHeight - 150 + 4}px`);
    expect(list.style.maxHeight).toBe("146px");
  });

  it("a list opened below keeps the ARIA and arrow order", async () => {
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    // Room below 84 px, above 26 px.
    Object.assign(listAnchor(field).place, { top: 30, height: 650 });
    const { user, list } = await openMentions(field);
    expect(list.style.bottom).toBe("");
    expect(list.style.maxHeight).toBe("84px");
    expect(list.id).toBe("session-mention-list");
    expect(field).toHaveAttribute("aria-controls", "session-mention-list");
    const options = within(list).getAllByRole("option");
    expect(options.map((o) => o.id)).toEqual(
      options.map((_, i) => `session-mention-${i}`),
    );
    expect(field).toHaveAttribute("aria-activedescendant", "session-mention-0");
    layOutRows(list);
    await user.keyboard("{ArrowDown}");
    expect(field).toHaveAttribute("aria-activedescendant", "session-mention-1");
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    expect(options[0]).toHaveAttribute("aria-selected", "false");
    await user.keyboard("{ArrowDown>4/}");
    expect(options[5]).toHaveAttribute("aria-selected", "true");
    expect(list.scrollTop).toBe(6 * ROW_PX - shown(84));
    expect(scroll).not.toHaveBeenCalled();
  });

  it("picking from a list opened below keeps the field focused", async () => {
    mount(<SessionComposer repoPath={REPO} session={null} />);
    const field = textbox("Describe a task for the agent");
    listAnchor(field).place.top = 30;
    const { list } = await openMentions(field);
    expect(list.style.bottom).toBe("");
    const [first] = within(list).getAllByRole("option");
    const [name, dir] = Array.from(first.children);
    const path = `${dir?.textContent ?? ""}${name.textContent}`;
    expect(fireEvent.mouseDown(first)).toBe(false);
    expect(field).toHaveFocus();
    await waitFor(() =>
      expect((field as HTMLTextAreaElement).value).toContain(`@${path} `),
    );
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

/** Utilities that give a box height of its own: padding, margin, border, gap,
 *  spacing and a non-zero min-height. */
const BOX_HEIGHT =
  /^(?:p|py|pt|pb|m|my|mt|mb|border|border-y|border-t|border-b|gap|gap-y|space-y)(?:-|$)|^min-h-(?!0$)/;

/** The intro's scroll region centers safely, so a taller folded toolbar can't
 *  push its heading above the scroll origin, and it can shrink to 0 px beside
 *  the composer bar, which can't shrink, inside a view that scrolls once the
 *  intro is gone. jsdom lays nothing out, so the pin is the classes that
 *  decide it. */
function expectSafeIntro() {
  const regions = screen
    .getAllByRole("heading", { level: 2 })
    .map((h) => h.closest(".overflow-y-auto"))
    .filter((r) => r !== null);
  expect(regions).toHaveLength(1);
  const region = regions[0] as HTMLElement;
  expect(region).toHaveClass("justify-center-safe");
  expect(region).not.toHaveClass("justify-center");
  expect(region).toHaveClass("min-h-0", "flex-1");
  expect([...region.classList].filter((c) => BOX_HEIGHT.test(c))).toEqual([]);
  const content = region.firstElementChild as HTMLElement;
  expect(region.children).toHaveLength(1);
  expect(content).toHaveClass("py-6");
  const bar = region.nextElementSibling as HTMLElement;
  expect(bar).toHaveClass("shrink-0");
  expect(bar).toContainElement(screen.getAllByRole("textbox")[0]);
  // Past the intro's 0 px the column scrolls as one, never clipping the bar.
  const view = region.parentElement as HTMLElement;
  expect(view).toHaveClass("flex", "flex-col", "min-h-0", "flex-1");
  expect(view).toHaveClass("overflow-y-auto");
  // Positioned, so an sr-only description inside overflows this column, never
  // the document.
  expect(view).toHaveClass("relative");
  expect(view.children).toHaveLength(2);
}

describe("plan and research composer folds", () => {
  it("the plan toolbar groups Agent then Agent model under the 35rem fold, its hint on the composer's width", async () => {
    mount(
      <PlanComposer
        repoPath={REPO}
        seed={{ repoPath: REPO, issueTitle: "Rate limit the client" }}
      />,
    );
    expectSafeIntro();
    const field = textbox("Describe a task to plan");
    const toolbar = expectBoxAndToolbar(field);
    const group = toolbar.firstElementChild as HTMLElement;
    expect(group).toHaveClass(
      "@max-[35rem]/composer:basis-full",
      "@max-[35rem]/composer:flex-wrap",
      "@max-[35rem]/composer:gap-y-1.5",
    );
    const model = agentModel(group);
    expect(precedes(agentPicker(group), model)).toBe(true);
    expect(inputGroup(model)).toHaveClass(
      "@max-[35rem]/composer:grow",
      "@max-[35rem]/composer:basis-28",
    );
    for (const name of ["Run options", "Plan"]) {
      const control = within(toolbar).getByRole("button", { name });
      expect(group).not.toContainElement(control);
    }
    const hint = within(toolbar).getByText(/to plan$/);
    expect(hint).toHaveClass("@min-[42rem]/composer:inline");
    expect(hint).not.toHaveClass("sm:inline");
    expectNoOrder(toolbar);
  });

  it.each(["brainstorm", "deep"] as const)(
    "the research toolbar groups intent then the agent-and-model pair (%s)",
    async (depth) => {
      mount(
        <ResearchComposer
          repoPath={REPO}
          seed={{ repoPath: REPO, topic: "Caching", depth }}
        />,
      );
      expectSafeIntro();
      const field = textbox("Describe a topic to research");
      const toolbar = expectBoxAndToolbar(field);
      const group = toolbar.firstElementChild as HTMLElement;
      expect(group).toHaveClass(
        "@max-[44rem]/composer:basis-full",
        "@max-[44rem]/composer:flex-wrap",
        "@max-[44rem]/composer:gap-y-1.5",
      );
      const intent = within(group).getByRole("combobox", {
        name: "Research intent",
      });
      const pair = group.lastElementChild as HTMLElement;
      expect(pair).toHaveClass(
        "@max-[44rem]/composer:grow",
        "@max-[31rem]/composer:basis-full",
        "@max-[31rem]/composer:flex-wrap",
        "@max-[31rem]/composer:gap-y-1.5",
      );
      expect(pair).not.toContainElement(intent);
      const model = agentModel(pair);
      expect(precedes(agentPicker(pair), model)).toBe(true);
      expect(inputGroup(model)).toHaveClass(
        "@max-[44rem]/composer:grow",
        "@max-[44rem]/composer:basis-28",
      );
      for (const name of ["Run options", "Research"]) {
        const control = within(toolbar).getByRole("button", { name });
        expect(group).not.toContainElement(control);
      }
      const hint = within(toolbar).getByText(/to research$/);
      expect(hint).toHaveClass("@min-[54rem]/composer:inline");
      expect(hint).not.toHaveClass("sm:inline");
      expectNoOrder(toolbar);
    },
  );

  it.each([
    ["idle with Send held", false],
    ["generating", true],
  ] as const)(
    "the research follow-up groups intent and the agent label, the model box outside (%s)",
    async (_state, generating) => {
      // While generating, the draft has text, so only the generation can
      // hold Send.
      if (generating) setResearchFollowUpDraft(RUN.id, { text: "Dig deeper" });
      useResearchStore.setState({
        runs: [{ ...RUN, generating }],
        activeResearchId: "a",
      });
      mount(<ResearchView />);
      const field = textbox("Continue the research");
      expect(field).toHaveValue(generating ? "Dig deeper" : "");
      const toolbar = expectBoxAndToolbar(field);
      const group = toolbar.firstElementChild as HTMLElement;
      expect(group).toHaveClass("@max-[30rem]/composer:basis-full");
      within(group).getByRole("combobox", { name: "Research intent" });
      expect(
        group.querySelector(
          '[title="The agent can\'t change mid-conversation"]',
        ),
      ).not.toBeNull();
      const model = within(toolbar).getByRole("combobox", {
        name: "Agent model",
      });
      const box = inputGroup(model);
      expect(box.parentElement).toBe(toolbar);
      expect(box).toHaveClass(
        "@max-[30rem]/composer:grow",
        "@max-[30rem]/composer:basis-28",
      );
      const send = within(toolbar).getByRole("button", { name: "Send" });
      expect(send.matches(":disabled, [aria-disabled='true']")).toBe(true);
      expect(group).not.toContainElement(send);
      const hint = within(toolbar).getByText(/send · /);
      expect(hint).toHaveClass("@min-[39rem]/composer:inline");
      expect(hint).not.toHaveClass("sm:inline");
      expectNoOrder(toolbar);
    },
  );
});

/** A follow-up draft taller than the composer's 120 px growth cap. */
const LONG_DRAFT = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`).join(
  "\n",
);

/** The docked stack around a follow-up composer and the scroller above it.
 *  jsdom lays nothing out, so the pin is the classes and style that make the
 *  stack, not the content, give way at a short pane: the content keeps its
 *  minimum, the stack shrinks below its natural height and scrolls. */
function expectDockedStack(field: HTMLElement) {
  const stack = parts(field).box.parentElement?.parentElement;
  if (!(stack instanceof HTMLElement)) throw new Error("no docked stack");
  // Both scrollers are positioned, so an sr-only copy or reason inside either
  // overflows that scroller, never the document.
  expect(stack).toHaveClass(
    "relative",
    "min-h-0",
    "overflow-x-hidden",
    "overflow-y-auto",
  );
  expect(stack).not.toHaveClass("shrink-0");
  const scroller = stack.previousElementSibling;
  if (!(scroller instanceof HTMLElement)) throw new Error("no scroller");
  expect(scroller).toHaveClass("relative", "flex-1", "overflow-y-auto");
  expect(scroller).not.toHaveClass("min-h-0");
  expect(scroller.style.minHeight).toBe(`${DOCKED_CONTENT_MIN_PX}px`);
  expect(DOCKED_CONTENT_MIN_PX).toBe(64);
  const send = within(stack).getByRole("button", { name: "Send" });
  expect(stack).toContainElement(send);
  // Toasts clear the stack's box, whose top is its visible top while it scrolls.
  const lifted = vi
    .mocked(useToastClearance)
    .mock.calls.filter(([, active]) => active)
    .map(([ref]) => ref.current);
  expect(lifted).toContain(stack);
  return { stack, scroller };
}

/** An action row that wraps at a narrow pane instead of squeezing: the row
 *  and its right-hand button group both wrap, the group stays right-aligned
 *  and may shrink to its own line. jsdom lays nothing out, so the pin is the
 *  classes; the layout at 626 px is a render check. Returns the row. */
function expectWrappingRow(button: HTMLElement) {
  const group = button.parentElement;
  const row = group?.parentElement;
  if (!(group instanceof HTMLElement) || !(row instanceof HTMLElement))
    throw new Error("no action row");
  expect(row).toHaveClass("flex", "flex-wrap", "items-center", "gap-2");
  expect(group).toHaveClass(
    "ml-auto",
    "flex",
    "flex-wrap",
    "items-center",
    "justify-end",
    "gap-2",
  );
  expect(group).not.toHaveClass("shrink-0");
  return row;
}

const PLAN_BODY = "## Plan\n\nMove the cache into the store.";
const PLAN: PlanRun = {
  id: "p1",
  repoPath: REPO,
  agent: "claude",
  model: "",
  effort: "",
  sessionId: "sid-p1",
  nativeSessionId: null,
  origin: { goal: "Cache the client", issueTitle: null },
  seed: null,
  generating: false,
  stopped: false,
  text: PLAN_BODY,
  status: "",
  segments: [{ type: "text", text: PLAN_BODY }],
  draft: {
    title: "Plan",
    body: PLAN_BODY,
    unverified: ["src/a.ts", "src/b.ts", "src/c.ts"],
  },
  costUsd: null,
  implementedSessionId: null,
  error: null,
};

describe("docked follow-up stacks", () => {
  beforeEach(() => {
    vi.mocked(useToastClearance).mockClear();
    usePlanStore.setState({ runs: [], activePlanId: null });
  });

  it.each([
    ["idle, saved to a file", false, "C:/repos/alpha/research/report.md"],
    ["running, not saved", true, null],
  ] as const)(
    "the research report's stack scrolls under a long draft while the report keeps its minimum (%s)",
    async (_state, generating, reportPath) => {
      setResearchFollowUpDraft(RUN.id, { text: LONG_DRAFT });
      useResearchStore.setState({
        runs: [{ ...RUN, generating, reportPath, costUsd: 0.42 }],
        activeResearchId: "a",
      });
      mount(<ResearchView />);
      const field = textbox("Continue the research");
      expect(field).toHaveValue(LONG_DRAFT);
      const { stack, scroller } = expectDockedStack(field);
      const row = expectWrappingRow(
        within(stack).getByRole("button", { name: "Copy" }),
      );
      if (reportPath) {
        // The saved path is a row item of its own, free to take a line and
        // middle-truncate there, never held at zero beside the buttons.
        const saved = within(stack).getByText("Saved to").parentElement;
        expect(saved?.parentElement).toBe(row);
        expect(saved).toHaveClass("flex", "min-w-0");
        expect(saved).not.toHaveClass("shrink-0");
        expect(saved?.lastElementChild).toHaveClass("flex", "min-w-0");
        expect(saved?.lastElementChild).toHaveTextContent(
          "C:/repos/alpha/research/report.md",
        );
      } else expect(within(stack).queryByText("Saved to")).toBeNull();
      // The folded follow-up toolbar rides in the stack.
      const toolbar = parts(field).toolbar;
      expect(stack).toContainElement(toolbar);
      expect(toolbar.firstElementChild).toHaveClass(
        "@max-[30rem]/composer:basis-full",
      );
      // The status row above the report keeps its own height.
      const status = scroller.previousElementSibling;
      if (generating) {
        expect(status).toHaveClass("shrink-0");
        expect(status).toContainElement(
          within(status as HTMLElement).getByRole("button", { name: "Stop" }),
        );
      } else expect(status).toBeNull();
    },
  );

  it.each([
    ["one-line draft", "Split the step"],
    ["long draft", LONG_DRAFT],
  ] as const)(
    "the plan draft's stack scrolls with its warnings and composer while the plan keeps its minimum (%s)",
    async (_draft, draft) => {
      usePlanStore.setState({ runs: [PLAN], activePlanId: PLAN.id });
      mount(<PlanView repoPath={REPO} />);
      const field = textbox("Refine the plan");
      fireEvent.change(field, { target: { value: draft } });
      expect(field).toHaveValue(draft);
      const { stack } = expectDockedStack(field);
      expect(stack).toHaveTextContent(/3 cited paths couldn't be matched/);
      const row = expectWrappingRow(
        within(stack).getByRole("button", { name: "Implement" }),
      );
      expect(row).toContainElement(
        within(stack).getByRole("button", { name: "Re-plan" }),
      );
    },
  );

  /** The stack scrolled down to Send, and a draft taller than the cap: the
   *  collapse to measure the field would clamp the stack's scroll. */
  const STACK_GEOMETRY = {
    clientHeight: 200,
    scrollHeight: 401,
    collapsedHeight: 317,
    fieldHeight: 300,
  };

  it("typing in the research follow-up keeps a scrolled stack where it is", async () => {
    const user = userEvent.setup();
    setResearchFollowUpDraft(RUN.id, { text: LONG_DRAFT });
    useResearchStore.setState({ runs: [RUN], activeResearchId: "a" });
    mount(<ResearchView />);
    const field = textbox("Continue the research");
    const { stack } = expectDockedStack(field);
    clampOnCollapse(stack, field, STACK_GEOMETRY);
    stack.scrollTop = 201;
    await user.click(field);
    await user.keyboard("a");
    expect((field as HTMLTextAreaElement).value).toHaveLength(
      LONG_DRAFT.length + 1,
    );
    expect(field.style.height).toBe("120px");
    expect(stack.scrollTop).toBe(201);
  });

  it("typing in the plan follow-up keeps a scrolled stack where it is", async () => {
    const user = userEvent.setup();
    usePlanStore.setState({ runs: [PLAN], activePlanId: PLAN.id });
    mount(<PlanView repoPath={REPO} />);
    const field = textbox("Refine the plan");
    fireEvent.change(field, { target: { value: LONG_DRAFT } });
    const { stack } = expectDockedStack(field);
    clampOnCollapse(stack, field, STACK_GEOMETRY);
    stack.scrollTop = 201;
    await user.click(field);
    await user.keyboard("a");
    expect((field as HTMLTextAreaElement).value).toHaveLength(
      LONG_DRAFT.length + 1,
    );
    expect(field.style.height).toBe("120px");
    expect(stack.scrollTop).toBe(201);
  });

  it("the read-only plan's View session row wraps its buttons", async () => {
    useSessionsStore.setState({ sessions: [SESSION] });
    usePlanStore.setState({
      runs: [{ ...PLAN, implementedSessionId: SESSION.id }],
      activePlanId: PLAN.id,
    });
    mount(<PlanView repoPath={REPO} />);
    const view = screen.getByRole("button", { name: "View session" });
    const row = expectWrappingRow(view);
    expect(row).toHaveTextContent(/Being implemented by a session/);
    expect(view.parentElement).toContainElement(
      screen.getByRole("button", { name: "Create local issue" }),
    );
  });
});

describe("mode strip", () => {
  it("shortens two tab labels under its own container query while every name stays the full label", async () => {
    mount(<SessionActivation repoPath={REPO} />);
    expectSafeIntro();
    const list = screen.getByRole("tablist");
    expect(list.closest(".\\@container\\/agent-modes")).not.toBeNull();
    expect(list.getAttribute("class") ?? "").not.toContain("agent-modes");
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.getAttribute("class") ?? "")).not.toEqual(
      expect.arrayContaining([expect.stringContaining("agent-modes")]),
    );
    const named = [
      screen.getByRole("tab", { name: "Delegate a task" }),
      screen.getByRole("tab", { name: "Plan a task" }),
      screen.getByRole("tab", { name: "Research" }),
    ];
    expect(named).toEqual(tabs);
    for (const [tab, label, short] of [
      [named[0], "Delegate a task", "Delegate"],
      [named[1], "Plan a task", "Plan"],
    ] as const) {
      expect(tab).toHaveAttribute("title", label);
      const spans = [...tab.children];
      expect(spans).toHaveLength(2);
      expect(spans[0].tagName).toBe("SPAN");
      expect(spans[0]).toHaveTextContent(label);
      expect(spans[0].getAttribute("class")).toBe(
        "@max-[20rem]/agent-modes:sr-only",
      );
      expect(spans[1].tagName).toBe("SPAN");
      expect(spans[1]).toHaveAttribute("aria-hidden", "true");
      expect(spans[1]).toHaveTextContent(short);
      expect(spans[1].getAttribute("class")).toBe(
        "hidden @max-[20rem]/agent-modes:inline",
      );
    }
    expect(named[2]).not.toHaveAttribute("title");
    expect(named[2].querySelector("[aria-hidden]")).toBeNull();
    expect(named[2]).toHaveTextContent(/^Research$/);
  });

  it("switches mode by tab as before", async () => {
    const user = userEvent.setup();
    mount(<SessionActivation repoPath={REPO} />);
    await user.click(screen.getByRole("tab", { name: "Plan a task" }));
    await waitFor(() => textbox("Describe a task to plan"));
    await act(async () => undefined);
  });
});
