import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Activity, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionsPanel } from "@/features/actions/ActionsPanel";
import { forgeRepoWriteAccess, forgeStatus, gitStatus } from "@/lib/git/api";
import type { ForgeStatus, RepoStatus } from "@/lib/git/types";
import type { RunFilters, Workflow, WorkflowRun } from "@/lib/github/actions";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { __resetListScrollForTests } from "@/lib/stores/list-scroll";
import { __resetRepoPlacesForTests } from "@/lib/stores/repo-place";
import { type RunFacets, useUiStore } from "@/lib/stores/ui";
import { invoke } from "@/lib/tauri/invoke";
import { unmockedCommands } from "./setup";

// What a filter change does to the scroll of the Actions list. A facet-free read answers
// 200 runs, `keep-<n>` for an even n and `drop-<n>` for an odd one; an event facet
// answers the odd ones and every other facet the even ones, as the text "keep" does.

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  gitStatus: vi.fn(),
  forgeRepoWriteAccess: vi.fn(),
}));
vi.mock("@/lib/tauri/invoke", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tauri/invoke")>()),
  invoke: vi.fn(),
}));
// Both repositories have tabs, so the store's own landings keep their places.
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-tabs/store")>()),
  tabForPath: (path: string | null) =>
    path === null
      ? null
      : ({ identity: path, path, name: path } as RepoTabEntry),
}));

const A = "C:/repo-a";
const B = "C:/repo-b";
const RUNS: Record<string, number> = { [A]: 200, [B]: 60 };

const ROW_PX = 32;
const BOX_TOP = 100;
const BOX_PX = 600;
/** All workflows, CI and Lint, which share the scroller with the runs. */
const WORKFLOW_ROWS = 3;
/** The furthest A's runs scroll. */
const DEEPEST = (200 + WORKFLOW_ROWS) * ROW_PX - BOX_PX;

const st = () => useUiStore.getState();

/** A refresh puts this many new even runs ahead of the first ones. */
let added = 0;
/** A refresh finds this run renamed to `keep`. */
let renamed: number | null = null;
/** Whether another page follows the first. */
let hasMore = false;

/** A read whose answer the test supplies later. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
/** Holds every run read while set. */
let gate: ReturnType<typeof deferred<void>> | null = null;

const STATUS = {
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "owner/repo",
  host: "github.com",
  login: "me",
  capabilities: { ci: true },
  implemented: { ci: true },
} as unknown as ForgeStatus;
const onBranch = (name: string | null) =>
  ({ branch: { name }, entries: [] }) as unknown as RepoStatus;
const ON_MAIN = onBranch("main");

const run = (n: number) =>
  ({
    id: n,
    number: n,
    displayTitle: `${n % 2 === 0 || n === renamed ? "keep" : "drop"}-${n}`,
    status: "completed",
    conclusion: "success",
    workflowName: "CI",
    headBranch: "main",
    event: "push",
    createdAt: "2026-01-01T00:00:00Z",
    startedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    url: "",
    headSha: "a".repeat(40),
    workflowDatabaseId: 7,
    actor: null,
  }) as unknown as WorkflowRun;
const workflow = (id: number, name: string): Workflow => ({
  id,
  name,
  path: `.github/workflows/${name}.yml`,
  state: "active",
});

function pageOf(repo: string, page: number, f: RunFilters) {
  const numbers = [
    ...Array.from({ length: added }, (_, i) => 1002 + 2 * i),
    ...Array.from({ length: RUNS[repo] ?? 0 }, (_, i) => i + 1),
  ].filter((n) => {
    if (Object.keys(f).length === 0) return true;
    return n % 2 === (f.event === undefined ? 0 : 1);
  });
  return {
    runs: (page === 1 ? numbers : numbers.map((n) => n + 2000)).map(run),
    totalCount: null,
    hasMore: hasMore && page === 1,
  };
}

// ── Layout ───────────────────────────────────────────────────────────────────
// jsdom lays nothing out. The scroller is a 600 px box over its rows, 32 px each, and its
// offset clamps to them as a browser's does. `writes` holds every offset written.

const SCROLLER = '[data-slot="scroll-area-viewport"]';
const offsets = new WeakMap<Element, number>();
let writes: number[] = [];

const rowsIn = (el: Element) => [...el.querySelectorAll("[data-row]")];
const rangeOf = (el: Element) =>
  Math.max(0, rowsIn(el).length * ROW_PX - BOX_PX);
/** A row's place in the scroller, or null for any other element. */
function rowTop(el: Element): number | null {
  const scroller = el.hasAttribute("data-row") && el.closest(SCROLLER);
  return scroller ? rowsIn(scroller).indexOf(el) * ROW_PX : null;
}

function layoutShims() {
  const undo: (() => void)[] = [];
  const define = (proto: object, key: string, desc: PropertyDescriptor) => {
    const original = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, { configurable: true, ...desc });
    undo.push(() => {
      if (original) Object.defineProperty(proto, key, original);
      else Reflect.deleteProperty(proto, key);
    });
  };
  define(Element.prototype, "scrollTop", {
    get(this: Element) {
      const top = Math.min(offsets.get(this) ?? 0, rangeOf(this));
      offsets.set(this, top);
      return top;
    },
    set(this: Element, top: number) {
      if (!this.matches(SCROLLER)) return;
      writes.push(top);
      offsets.set(this, Math.min(Math.max(top, 0), rangeOf(this)));
    },
  });
  define(HTMLElement.prototype, "clientHeight", { get: () => BOX_PX });
  define(HTMLElement.prototype, "scrollHeight", {
    get(this: HTMLElement) {
      return BOX_PX + rangeOf(this);
    },
  });
  define(Element.prototype, "getBoundingClientRect", {
    writable: true,
    value(this: Element) {
      if (this.matches(SCROLLER)) return new DOMRect(0, BOX_TOP, 300, BOX_PX);
      const top = rowTop(this);
      const scroller = this.closest(SCROLLER);
      if (top === null || !scroller) return new DOMRect();
      return new DOMRect(0, BOX_TOP + top - scroller.scrollTop, 300, ROW_PX);
    },
  });
  return () => {
    for (const u of undo.reverse()) u();
  };
}

/** Delivers a resize of an element to every observer watching it. */
function stubResizeObserver() {
  const live = new Map<object, { cb: () => void; targets: Set<Element> }>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: () => void) {
        live.set(this, { cb, targets: new Set() });
      }
      observe(target: Element) {
        live.get(this)?.targets.add(target);
      }
      unobserve(target: Element) {
        live.get(this)?.targets.delete(target);
      }
      disconnect() {
        live.get(this)?.targets.clear();
      }
    },
  );
  return (target: Element) =>
    act(() => {
      for (const { cb, targets } of [...live.values()])
        if (targets.has(target)) cb();
    });
}

const scroller = () => {
  const el = document.querySelector<HTMLElement>(SCROLLER);
  if (!el) throw new Error("no scroller");
  return el;
};
/** The runs alone: a workflow's row key is not a number. */
const runRows = () =>
  rowsIn(scroller()).filter((el) =>
    /^\d+$/.test(el.getAttribute("data-row") ?? ""),
  );
const drawn = (count: number) =>
  waitFor(() => expect(runRows()).toHaveLength(count));

/** Scrolls as the user does, and starts a new list of writes. */
function userScroll(top: number) {
  scroller().scrollTop = top;
  fireEvent.scroll(scroller());
  writes = [];
}
const type = (text: string) =>
  fireEvent.change(screen.getByPlaceholderText("Filter loaded runs"), {
    target: { value: text },
  });
const setFacets = (facets: RunFacets) =>
  act(() => st().setListFilter(A, "actionsFacets", facets));
const select = (n: number) =>
  act(() => useUiStore.setState({ selectedRunId: n }));
/** Picks a row of the Workflows section, which sits above the runs. */
function pickInSection(key: string) {
  const row = scroller().querySelector(`[data-row="${key}"]`);
  if (!row) throw new Error(`no workflow row ${key}`);
  fireEvent.click(row);
}
async function pickInPopover(name: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("combobox", { name: /^Filter runs/ }));
  await user.click(await screen.findByRole("option", { name }));
  await user.keyboard("{Escape}");
}

/** Checks out `name`, or detaches HEAD, and reads the status again. */
async function checkout(client: QueryClient, name: string | null) {
  vi.mocked(gitStatus).mockImplementation(async () => onBranch(name));
  await act(() =>
    client.invalidateQueries({ queryKey: ["repo", A, "status"] }),
  );
  await ticks();
}

/** Lets what is already answered land, and the reads behind it. */
async function ticks(n = 6) {
  for (let i = 0; i < n; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
}
function hold() {
  gate = deferred<void>();
}
const release = () => act(async () => gate?.resolve());

function expectTop() {
  expect(scroller().scrollTop).toBe(0);
  expect(st().listScroll.actions).toBe(0);
}
/** Run n is whole inside the list's box, and the store holds that offset. */
function expectInView(n: number) {
  const row = runRows().find((el) => el.getAttribute("data-row") === String(n));
  if (!row) throw new Error(`run ${n} isn't drawn`);
  const { top, bottom } = row.getBoundingClientRect();
  expect(top).toBeGreaterThanOrEqual(BOX_TOP);
  expect(bottom).toBeLessThanOrEqual(BOX_TOP + BOX_PX);
  expect(st().listScroll.actions).toBe(scroller().scrollTop);
}

/** Renders the list under the store's live path, as RepositoryView passes it. */
function renderList() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  function Live() {
    const repo = useUiStore((s) => s.repoPath) ?? "";
    return (
      <div data-repo-sidebar="">
        <ActionsPanel repoPath={repo} active />
      </div>
    );
  }
  // createElement, since the lone-activity-boundary guard targets JSX tab panels.
  const tree = (mode: "visible" | "hidden") => (
    <QueryClientProvider client={client}>
      {createElement(Activity, { mode, children: <Live /> })}
    </QueryClientProvider>
  );
  const { rerender } = render(tree("visible"));
  return {
    client,
    hide: () => rerender(tree("hidden")),
    show: () => rerender(tree("visible")),
  };
}

const allDrawn = (runs: number) =>
  waitFor(() => expect(rowsIn(scroller())).toHaveLength(runs + WORKFLOW_ROWS));

/** The list with A's runs drawn, scrolled as far down as it goes. */
async function scrolledDown(highlighted?: number) {
  if (highlighted !== undefined) select(highlighted);
  const r = renderList();
  await allDrawn(200);
  userScroll(DEEPEST);
  expect(st().listScroll.actions).toBe(DEEPEST);
  return r;
}

let restoreShims: () => void = () => undefined;
beforeEach(() => {
  vi.clearAllMocks();
  __resetListScrollForTests();
  added = 0;
  renamed = null;
  hasMore = false;
  gate = null;
  writes = [];
  useUiStore.setState({ view: "repo", repoPath: A });
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue(STATUS);
  vi.mocked(gitStatus).mockResolvedValue(ON_MAIN);
  vi.mocked(forgeRepoWriteAccess).mockResolvedValue({ canPush: true } as never);
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    const a = args as {
      repoPath: string;
      page: number;
      filters: RunFilters | null;
    };
    switch (cmd) {
      case "forge_ci_run_page":
        await gate?.promise;
        return pageOf(a.repoPath, a.page, a.filters ?? {});
      case "gh_workflow_list":
        return [workflow(7, "CI"), workflow(8, "Lint")];
      // What the arm of a failed forge probe asks.
      case "path_is_dir":
        return true;
      case "git_remotes":
        return ["origin"];
      case "forge_session_health":
        return null;
      default:
        unmockedCommands.push(cmd);
        throw new Error(`unmocked command: ${cmd}`);
    }
  });
  restoreShims = layoutShims();
});
afterEach(() => {
  // Unmounted first, so no mounted panel renders the store's reset.
  cleanup();
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
  restoreShims();
  __resetRepoPlacesForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
  expect(unmockedCommands).toEqual([]);
});

describe("a text change in the Actions list", () => {
  it("goes to the top with no highlighted run, and announces nothing", async () => {
    await scrolledDown();
    type("keep");
    await drawn(100);
    expectTop();
    expect(screen.getByTestId("run-facet-announcement")).toBeEmptyDOMElement();
  });

  it("keeps a highlighted run that still matches in view", async () => {
    await scrolledDown(50);
    type("keep");
    await drawn(100);
    expectInView(50);
    expect(writes).toHaveLength(1);
    expect(writes).not.toContain(0);
  });

  it("goes to the top when it hides the highlighted run", async () => {
    await scrolledDown(151);
    type("keep");
    await drawn(100);
    expectTop();
  });

  it("moves nothing for a space at the end or another letter case", async () => {
    await scrolledDown(2);
    type("keep");
    userScroll(1500);
    type("keep ");
    type("KEEP");
    expect(writes).toEqual([]);
  });

  it("moves at once while Load more is in flight", async () => {
    hasMore = true;
    await scrolledDown();
    hold();
    fireEvent.click(screen.getByRole("button", { name: /^Load more/ }));
    await screen.findByRole("button", { name: "Loading…" });
    type("keep");
    expectTop();
    await release();
    await drawn(200);
    expect(writes).toEqual([0]);
  });
});

describe("the Actions list at the top of a filter that hides the highlighted run", () => {
  it("moves nothing for a right-click on a run its end cuts off", async () => {
    await scrolledDown(151);
    type("keep");
    await drawn(100);
    expectTop();
    writes = [];
    const cut = rowsIn(scroller()).find((el) => {
      const { top, bottom } = el.getBoundingClientRect();
      return top < BOX_TOP + BOX_PX && bottom > BOX_TOP + BOX_PX;
    });
    if (!cut) throw new Error("no run is cut off");
    await userEvent.setup().pointer({ keys: "[MouseRight]", target: cut });
    await ticks();
    expect(String(st().selectedRunId)).toBe(cut.getAttribute("data-row"));
    expect(writes).toEqual([]);
    expectTop();
  });

  it.each([
    [9_000, "shows it", true],
    [11_000, "moves nothing", false],
  ])("%i ms later, when a refresh makes it match, %s", async (ms, _, shown) => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const { client } = await scrolledDown(151);
      type("keep");
      await drawn(100);
      expectTop();
      writes = [];
      renamed = 151;
      vi.advanceTimersByTime(ms);
      await act(() => client.invalidateQueries({ queryKey: ["repo", A] }));
      await drawn(101);
      await ticks();
      if (shown) expectInView(151);
      else expectTop();
      expect(writes).toHaveLength(shown ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the Actions list with its filters unchanged", () => {
  it("moves nothing when a refresh changes the runs", async () => {
    const { client } = await scrolledDown(2);
    type("keep");
    userScroll(1500);
    added = 5;
    await act(() => client.invalidateQueries({ queryKey: ["repo", A] }));
    await drawn(105);
    expect(writes).toEqual([]);
    expect(scroller().scrollTop).toBe(1500);
  });

  it("moves nothing on a hide and a show", async () => {
    const { hide, show } = await scrolledDown(2);
    type("keep");
    userScroll(1500);
    hide();
    show();
    await ticks();
    expect(writes).toEqual([]);
    expect(scroller().scrollTop).toBe(1500);
  });

  it("leaves each repository its own offset", async () => {
    await scrolledDown(2);
    setFacets({ status: "failure" });
    await drawn(100);
    userScroll(1500);
    act(() => st().openRepo({ root: B, name: B }));
    await drawn(60);
    type("drop");
    await drawn(30);
    userScroll(20);
    act(() => st().openRepo({ root: A, name: A }));
    await drawn(100);
    await waitFor(() => expect(writes).toEqual([1500]));
    await ticks();
    expect(writes).toEqual([1500]);
    expect(st().listScroll.actions).toBe(1500);
  });
});

describe("a facet change in the Actions list", () => {
  it.each([
    ["the top", undefined],
    ["the highlighted run", 50],
  ])("waits for its own runs, then goes once to %s", async (_, highlighted) => {
    await scrolledDown(highlighted);
    hold();
    setFacets({ status: "failure" });
    await ticks();
    // The previous facets' runs, which hold the place.
    await drawn(200);
    expect(writes).toEqual([]);
    expect(scroller().scrollTop).toBe(DEEPEST);

    await release();
    await drawn(100);
    await ticks();
    expect(writes).toHaveLength(1);
    if (highlighted === undefined) expectTop();
    else {
      expectInView(highlighted);
      expect(writes).not.toContain(0);
    }
  });

  it("waits over loading rows too, then shows the highlighted run", async () => {
    hold();
    select(150);
    renderList();
    await ticks();
    expect(runRows()).toEqual([]);
    // A gesture settles the visit ahead of the runs.
    fireEvent.keyDown(scroller(), { key: "k" });
    setFacets({ status: "failure" });
    await ticks();
    expect(writes).toEqual([]);
    await release();
    await drawn(100);
    await ticks();
    expect(writes).toHaveLength(1);
    expectInView(150);
  });

  it("moves at once when its read is parked offline", async () => {
    await scrolledDown();
    onlineManager.setOnline(false);
    setFacets({ status: "failure" });
    await drawn(200);
    expectTop();
  });

  // `failure` keeps the even runs: 150 lands with them, 151 doesn't.
  it.each([
    ["shows the highlighted run", 150],
    ["stays at the top without the highlighted run", 151],
  ])("goes to the top offline, then once back online %s", async (_, n) => {
    await scrolledDown(n);
    act(() => onlineManager.setOnline(false));
    setFacets({ status: "failure" });
    await ticks();
    await drawn(200);
    expectTop();
    await act(async () => onlineManager.setOnline(true));
    await drawn(100);
    await ticks();
    if (n === 150) expectInView(n);
    else expectTop();
  });

  it("ends a restore still pending when the filters are cleared", async () => {
    const resize = stubResizeObserver();
    useUiStore.setState({
      listFilters: {
        ...st().listFilters,
        actionsFacets: { status: "failure" },
      },
      listScroll: { actions: DEEPEST },
    });
    renderList();
    await allDrawn(100);
    // Half the runs: the browser stops short, and the store keeps the target.
    expect(scroller().scrollTop).toBeLessThan(DEEPEST);
    expect(st().listScroll.actions).toBe(DEEPEST);
    act(() => {
      expect(dispatchAction("clear-run-filters")).toBe(true);
    });
    await drawn(200);
    writes = [];
    resize(scroller());
    for (const child of scroller().children) resize(child);
    expect(writes).toEqual([]);
    expectTop();
  });
});

describe("text typed in the Actions list before the forge answered", () => {
  const typeByKey = (text: string) => {
    fireEvent.keyDown(scroller(), { key: "k" });
    type(text);
  };

  it("shows the highlighted run once the first probe answers", async () => {
    const probe = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(probe.promise);
    select(150);
    renderList();
    await ticks();
    typeByKey("keep");
    await ticks();
    expectTop();
    await act(async () => probe.resolve(STATUS));
    await drawn(100);
    await ticks();
    expect(scroller().scrollTop).toBeGreaterThan(0);
    expectInView(150);
  });

  it("shows the highlighted run once a later probe answers after one failed", async () => {
    vi.mocked(forgeStatus).mockRejectedValue({
      kind: "network",
      message: "offline",
    });
    select(150);
    const { client } = renderList();
    await ticks();
    typeByKey("keep");
    await ticks();
    expectTop();
    vi.mocked(forgeStatus).mockResolvedValue(STATUS);
    await act(() =>
      client.refetchQueries({ queryKey: ["repo", A, "forge-status"] }),
    );
    await drawn(100);
    await ticks();
    expect(scroller().scrollTop).toBeGreaterThan(0);
    expectInView(150);
  });
});

describe("a workflow picked for the Actions list", () => {
  it("in the section stays at the top however often its runs change", async () => {
    const { client } = await scrolledDown(150);
    const row = scroller().querySelector('[data-row="wf-7"]');
    if (!row) throw new Error("no workflow row");
    await userEvent.setup().click(row);
    await drawn(100);
    expectTop();
    for (const n of [5, 10, 15]) {
      added = n;
      await act(() => client.invalidateQueries({ queryKey: ["repo", A] }));
      await drawn(100 + n);
    }
    expect(writes).toEqual([0]);
    expectTop();
  });

  // The panel is hidden over the other repository, and the return restores this one's own
  // facets and text, so only the visit tells that the press is long past.
  it("in the section is over after a visit to another repository", async () => {
    setFacets({ branch: { current: true } });
    select(150);
    const { client, hide, show } = renderList();
    await allDrawn(100);
    pickInSection("wf-7");
    await ticks();
    expectTop();
    hide();
    act(() => st().openRepo({ root: B, name: B }));
    act(() => st().openRepo({ root: A, name: A }));
    show();
    await drawn(100);
    await ticks();
    expectTop();
    // A checkout changes what This branch filters by, with the same facets stored.
    await checkout(client, "dev");
    await drawn(100);
    expect(scroller().scrollTop).toBeGreaterThan(0);
    expectInView(150);
  });

  it.each([
    ["another branch", "main", "dev"],
    ["a detached HEAD", "main", null],
    ["a branch again after a detached HEAD", null, "dev"],
  ])("in the section is over once This branch is %s", async (_, from, name) => {
    vi.mocked(gitStatus).mockResolvedValue(onBranch(from));
    setFacets({ branch: { current: true } });
    select(150);
    const { client } = renderList();
    await allDrawn(from === null ? 200 : 100);
    pickInSection("wf-7");
    await ticks();
    expectTop();
    await checkout(client, name);
    await drawn(100);
    expect(scroller().scrollTop).toBeGreaterThan(0);
    expectInView(150);
  });

  it("in the section outlives a checkout that changes no filter", async () => {
    const { client } = await scrolledDown(150);
    hold();
    pickInSection("wf-7");
    await checkout(client, "dev");
    await release();
    await drawn(100);
    await ticks();
    expectTop();
    expect(writes).toEqual([0]);
  });

  it("in the section is over once text was typed, even if it is deleted again", async () => {
    await scrolledDown(150);
    hold();
    pickInSection("wf-7");
    type("x");
    type("");
    await release();
    await drawn(100);
    await ticks();
    expectInView(150);
  });

  it("in the Workflows section goes to the top once its runs land", async () => {
    await scrolledDown(150);
    hold();
    pickInSection("wf-7");
    await ticks();
    expect(writes).toEqual([]);
    await release();
    await drawn(100);
    expectTop();
    expect(writes).toEqual([0]);

    // The pick is over: the next filter follows the rule for every other one.
    type("kee");
    expectInView(150);
  });

  it("in the section offline stays at the top once its runs land", async () => {
    await scrolledDown(150);
    act(() => onlineManager.setOnline(false));
    pickInSection("wf-7");
    await ticks();
    await drawn(200);
    expectTop();
    writes = [];
    await act(async () => onlineManager.setOnline(true));
    await drawn(100);
    await ticks();
    expect(writes).toEqual([]);
    expectTop();

    // The pick is over: the next filter follows the rule for every other one.
    type("kee");
    expectInView(150);
  });

  it("in the section, then text typed before its runs land, shows the highlighted run", async () => {
    await scrolledDown(150);
    hold();
    pickInSection("wf-7");
    type("keep");
    await release();
    await drawn(100);
    await ticks();
    expectInView(150);
    expect(writes).not.toContain(0);
  });

  it("in the section, then a status picked before its runs land, shows the highlighted run", async () => {
    await scrolledDown(150);
    hold();
    pickInSection("wf-7");
    await pickInPopover("Failed");
    await release();
    await drawn(100);
    await ticks();
    expect(st().listFilters.actionsFacets).toMatchObject({
      status: "failure",
      workflow: { id: 7 },
    });
    expectInView(150);
    expect(writes).not.toContain(0);
  });

  it("in the filter popover shows the highlighted run", async () => {
    await scrolledDown(50);
    await pickInPopover("CI");
    await drawn(100);
    expectInView(50);
    expect(writes).not.toContain(0);

    userScroll(0);
    type("kee");
    expectInView(50);
  });

  it("in the popover right after one in the section shows the highlighted run", async () => {
    await scrolledDown(50);
    hold();
    pickInSection("wf-7");
    await pickInPopover("Lint");
    await release();
    await drawn(100);
    await ticks();
    expectInView(50);
    expect(writes).not.toContain(0);
  });

  it("in the section where it is picked already leaves the next filter alone", async () => {
    await scrolledDown(150);
    pickInSection("all");
    type("keep");
    await drawn(100);
    expectInView(150);
    expect(writes).not.toContain(0);
  });
});

describe("This branch before the current branch is read", () => {
  let branch = deferred<RepoStatus>();
  beforeEach(() => {
    branch = deferred<RepoStatus>();
    vi.mocked(gitStatus).mockImplementation(() => branch.promise);
  });

  it("text typed meanwhile moves the list at once", async () => {
    useUiStore.setState({
      listFilters: {
        ...st().listFilters,
        actionsFacets: { branch: { current: true } },
      },
    });
    await scrolledDown(150);
    type("keep");
    await drawn(100);
    // Every run on screen is about to be replaced, so none is a target yet.
    expectTop();
    expect(writes).toEqual([0]);
    await act(async () => branch.resolve(ON_MAIN));
    await ticks();
    await drawn(100);
    expect(scroller().scrollTop).toBeGreaterThan(0);
    expectInView(150);
  });

  it("pressed then left, opens at the top on return", async () => {
    await scrolledDown();
    setFacets({ branch: { current: true } });
    await ticks();
    userScroll(1500);
    act(() => st().openRepo({ root: B, name: B }));
    await drawn(60);
    await act(async () => branch.resolve(ON_MAIN));
    act(() => st().openRepo({ root: A, name: A }));
    await drawn(100);
    await ticks();
    expectTop();
  });

  it("pressed and lifted again, keeps the list where it is", async () => {
    await scrolledDown();
    setFacets({ branch: { current: true } });
    await ticks();
    setFacets({});
    await ticks();
    expect(writes).toEqual([]);
    expect(st().listScroll.actions).toBe(DEEPEST);
  });

  it("moves the list once, when its runs land", async () => {
    await scrolledDown();
    setFacets({ branch: { current: true } });
    await ticks();
    expect(writes).toEqual([]);
    hold();
    await act(async () => branch.resolve(ON_MAIN));
    await ticks();
    expect(writes).toEqual([]);
    await release();
    await drawn(100);
    await ticks();
    expectTop();
    expect(writes).toEqual([0]);
  });

  it("keeps a workflow picked meanwhile at the top, until a checkout", async () => {
    const { client } = await scrolledDown(150);
    setFacets({ branch: { current: true } });
    await ticks();
    pickInSection("wf-7");
    await ticks();
    await act(async () => branch.resolve(ON_MAIN));
    await drawn(100);
    await ticks();
    expectTop();
    await checkout(client, "dev");
    await drawn(100);
    expect(scroller().scrollTop).toBeGreaterThan(0);
    expectInView(150);
  });

  describe("whose read failed", () => {
    beforeEach(() => {
      vi.mocked(gitStatus).mockRejectedValue({ kind: "git", message: "no" });
    });

    it("moves nothing when a later read answers", async () => {
      useUiStore.setState({
        listFilters: {
          ...st().listFilters,
          actionsFacets: { branch: { current: true } },
        },
      });
      const { client } = await scrolledDown();
      await checkout(client, "main");
      await drawn(100);
      await ticks();
      expect(writes).toEqual([]);
    });

    it("filters by no branch, so text typed shows the highlighted run", async () => {
      useUiStore.setState({
        listFilters: {
          ...st().listFilters,
          actionsFacets: { branch: { current: true } },
        },
      });
      await scrolledDown(50);
      type("keep");
      await drawn(100);
      expectInView(50);
      expect(writes).toHaveLength(1);
    });

    it("pressed then, moves the list once a later read brings its runs", async () => {
      const { client } = await scrolledDown(150);
      setFacets({ branch: { current: true } });
      await ticks();
      expect(writes).toEqual([]);
      expect(st().listScroll.actions).toBe(0);
      await checkout(client, "main");
      await drawn(100);
      await ticks();
      expect(writes).toHaveLength(1);
      expectInView(150);
    });
  });

  // The branch read lands while the forge probe is out, so the first rows the return
  // draws are the facet-free ones, as the branch's placeholder.
  it("holds a return's restore over placeholder rows until its own land", async () => {
    branch.resolve(ON_MAIN);
    const { client } = await scrolledDown();
    setFacets({ branch: { current: true } });
    await drawn(100);
    userScroll(1500);
    act(() => st().openRepo({ root: B, name: B }));
    await drawn(60);
    userScroll(20);

    const probe = deferred<ForgeStatus>();
    branch = deferred<RepoStatus>();
    vi.mocked(forgeStatus).mockImplementation(() => probe.promise);
    client.removeQueries({ queryKey: ["repo", A, "forge-status"] });
    client.removeQueries({ queryKey: ["repo", A, "status"] });
    client.removeQueries({
      queryKey: ["repo", A, "actions", "runs-paged", { branch: "main" }],
    });
    hold();
    act(() => st().openRepo({ root: A, name: A }));
    await ticks();
    await act(async () => branch.resolve(ON_MAIN));
    await ticks();
    await act(async () => probe.resolve(STATUS));
    await drawn(200);
    await ticks();
    expect(writes).toEqual([]);
    expect(st().listScroll.actions).toBe(1500);

    await release();
    await drawn(100);
    await ticks();
    expect(writes).toEqual([1500]);
    expect(st().listScroll.actions).toBe(1500);
  });

  it("restores the offset of a return and never moves", async () => {
    useUiStore.setState({
      listFilters: {
        ...st().listFilters,
        actionsFacets: { branch: { current: true } },
      },
      listScroll: { actions: 1500 },
    });
    renderList();
    await drawn(200);
    await waitFor(() => expect(writes).toEqual([1500]));
    await act(async () => branch.resolve(ON_MAIN));
    await drawn(100);
    await ticks();
    expect(writes).toEqual([1500]);
    expect(st().listScroll.actions).toBe(1500);
  });
});
