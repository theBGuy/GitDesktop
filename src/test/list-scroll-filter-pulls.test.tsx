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
import { PullRequestsPanel } from "@/features/pulls/PullRequestsPanel";
import {
  type ConversationFilterPrefs,
  DEFAULT_CONVERSATION_FILTER_PREFS,
  loadConversationFilterPrefs,
  saveConversationFilterPrefs,
} from "@/lib/conversation-filters/store";
import {
  forgeMyTeams,
  forgePrListCi,
  forgePrListMergeability,
  forgePrListPage,
  forgePrReviewState,
  forgePrView,
  forgeStatus,
  gitRemotes,
} from "@/lib/git/api";
import type {
  ForgeImplemented,
  ForgeStatus,
  PrDetails,
  PrListPage,
  RemoteLens,
} from "@/lib/git/types";
import { dispatchAction } from "@/lib/hotkeys/hotkeys";
import { type LocalPr, listLocalPrs } from "@/lib/pulls/local";
import { applyRepoLens, lensKey } from "@/lib/repo-lens/queries";
import { loadRepoLens } from "@/lib/repo-lens/store";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import { loadSettings, saveSettingsMerged } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { __resetListScrollForTests } from "@/lib/stores/list-scroll";
import { __resetRepoPlacesForTests } from "@/lib/stores/repo-place";
import { useUiStore } from "@/lib/stores/ui";

// What a filter change does to the scroll of the Pull requests list. The Open tab of A
// draws 200 remote rows, `keep-<n>` for an even n and `drop-<n>` for an odd one, so
// "keep" leaves 100 of them from first to last; the Merged tab draws 180.

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
  saveSettingsMerged: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  gitRemotes: vi.fn(),
  forgeMyTeams: vi.fn(),
  forgePrListPage: vi.fn(),
  forgePrListCi: vi.fn(),
  forgePrListMergeability: vi.fn(),
  forgePrReviewState: vi.fn(),
  forgePrView: vi.fn(),
}));
vi.mock("@/lib/pulls/local", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pulls/local")>()),
  listLocalPrs: vi.fn(),
}));
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentity: async (path: string) => path,
  repoIdentityStrict: async (path: string) => path,
}));
vi.mock("@/lib/repo-lens/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-lens/store")>()),
  loadRepoLens: vi.fn(),
  saveRepoLens: vi.fn(async () => undefined),
}));
vi.mock("@/lib/conversation-filters/store", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/conversation-filters/store")
  >()),
  loadConversationFilterPrefs: vi.fn(),
  saveConversationFilterPrefs: vi.fn(),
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
const OPEN_ROWS: Record<string, number> = { [A]: 200, [B]: 60 };
const MERGED_ROWS = 180;

const ROW_PX = 32;
const BOX_TOP = 100;
const BOX_PX = 600;
/** The furthest A's 200 rows scroll. */
const DEEPEST = 200 * ROW_PX - BOX_PX;

const st = () => useUiStore.getState();
const titleOf = (n: number) => `${n % 2 === 0 ? "keep" : "drop"}-${n}`;

/** A read whose answer the test supplies later. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
/** A read that fails when the test says so. */
function failing<T>() {
  let fail!: (error: unknown) => void;
  const promise = new Promise<T>((_, rej) => {
    fail = rej;
  });
  return { promise, fail };
}
/** Holds every remote list read while set. */
let gate: ReturnType<typeof deferred<void>> | null = null;
/** A refresh puts this many rows ahead of the first ones. */
let added = 0;
/** Whether a page stops at the depth the list asked for. */
let paged = false;
/** The row every remote list read leaves out. */
let without: number | null = null;
let prefs: ConversationFilterPrefs = DEFAULT_CONVERSATION_FILTER_PREFS;
let settings = DEFAULT_SETTINGS;

const STATUS: ForgeStatus = {
  provider: "github",
  installed: true,
  authenticated: true,
  repo: "owner/repo",
  host: "github.com",
  login: "me",
  capabilities: {
    pullRequests: true,
    draftPrs: true,
    issues: true,
    labels: true,
    milestones: true,
    reactions: true,
    discussions: true,
    stars: true,
    ci: true,
    webhooks: true,
    approvals: true,
    securityFindings: true,
  },
  implemented: {
    pullRequests: true,
    listFilterMine: true,
    listFilterAuthor: true,
    mrLabels: true,
    reviewGrouping: true,
  } as ForgeImplemented,
};

const remotePr = (n: number, state: string) =>
  ({
    number: n,
    url: `https://github.com/owner/repo/pull/${n}`,
    title: titleOf(n),
    baseRefName: "main",
    headRefName: `feat-${n}`,
    isDraft: false,
    state,
    author: null,
    labels: [],
    createdAt: "2026-01-01T00:00:00Z",
    headSha: "",
    stack: null,
    stackUnknown: false,
    crossRepository: false,
  }) as PrListPage["rows"][number];

const localPr = (id: string, over: Partial<LocalPr> = {}): LocalPr => ({
  id,
  title: `keep ${id}`,
  body: "",
  base: "main",
  head: id,
  status: "open",
  approved: false,
  labels: [],
  comments: [],
  createdAt: "2026-01-01T00:00:00Z",
  ...over,
});

// ── Layout ───────────────────────────────────────────────────────────────────
// jsdom lays nothing out. The scroller is a 600 px box over its rows, 32 px each, and
// its offset clamps to them as a browser's does. `writes` holds every offset written.

const SCROLLER = '[data-slot="scroll-area-viewport"]';
const offsets = new WeakMap<Element, number>();
let writes: number[] = [];

const rowsIn = (el: Element) => [...el.querySelectorAll("[data-row]")];
const rangeOf = (el: Element) =>
  Math.max(0, rowsIn(el).length * ROW_PX - BOX_PX);
/** A row's place in its list, or null for any other element. */
function rowTop(el: Element): number | null {
  const box = el.hasAttribute("data-row") && el.closest(SCROLLER);
  return box ? rowsIn(box).indexOf(el) * ROW_PX : null;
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
      const box = this.closest(SCROLLER);
      if (top === null || !box) return new DOMRect();
      return new DOMRect(0, BOX_TOP + top - box.scrollTop, 300, ROW_PX);
    },
  });
  // An open from outside scrolls to its row with this: the nearest edge, as asked.
  define(Element.prototype, "scrollIntoView", {
    writable: true,
    value(this: Element) {
      const top = rowTop(this);
      const box = this.closest(SCROLLER);
      if (top === null || !box) return;
      if (top < box.scrollTop) box.scrollTop = top;
      else if (top + ROW_PX > box.scrollTop + BOX_PX)
        box.scrollTop = top + ROW_PX - BOX_PX;
      else return;
      fireEvent.scroll(box);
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
const drawn = (count: number) =>
  waitFor(() => expect(rowsIn(scroller())).toHaveLength(count));
/** The first review group's header, or null in the flat list. Not asked for by role: over 200
 *  drawn rows one such query can take most of the second that a wait has. */
const firstGroup = () =>
  [...scroller().querySelectorAll<HTMLElement>("button:not([data-row])")].find(
    (button) => button.textContent.startsWith("Not reviewed"),
  ) ?? null;
const grouped = () =>
  waitFor(() => {
    const header = firstGroup();
    if (!header) throw new Error("the review groups aren't drawn");
    return header;
  });
const flat = () => waitFor(() => expect(firstGroup()).toBeNull());

/** Scrolls as the user does, and starts a new list of writes. */
function userScroll(top: number) {
  scroller().scrollTop = top;
  fireEvent.scroll(scroller());
  writes = [];
}
const type = (text: string) =>
  fireEvent.change(screen.getByPlaceholderText(/^Search by title/), {
    target: { value: text },
  });
const select = (n: number) =>
  act(() =>
    useUiStore.setState({ selectedPr: { kind: "remote", id: `${n}` } }),
  );
const selectLocal = (id: string) =>
  act(() => useUiStore.setState({ selectedPr: { kind: "local", id } }));
const run = (action: Parameters<typeof dispatchAction>[0]) =>
  act(async () => {
    expect(dispatchAction(action)).toBe(true);
  });

/** Lets what is already answered land, and the reads behind it. */
async function ticks(n = 6) {
  for (let i = 0; i < n; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
}

function expectTop() {
  expect(scroller().scrollTop).toBe(0);
  expect(st().listScroll.pulls).toBe(0);
}
/** The row is whole inside the list's box, and the store holds that offset. */
function expectInView(id: string) {
  const row = scroller().querySelector(`[data-row="${CSS.escape(id)}"]`);
  if (!row) throw new Error(`row ${id} isn't drawn`);
  const { top, bottom } = row.getBoundingClientRect();
  expect(top).toBeGreaterThanOrEqual(BOX_TOP);
  expect(bottom).toBeLessThanOrEqual(BOX_TOP + BOX_PX);
  expect(st().listScroll.pulls).toBe(scroller().scrollTop);
}

/** Renders the list as RepositoryView does: under the store's live path, and only while
 *  the repository view shows. */
function renderList() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  function Live() {
    const repo = useUiStore((s) => s.repoPath) ?? "";
    const shown = useUiStore((s) => s.view === "repo");
    return shown ? (
      <div data-repo-sidebar="">
        <PullRequestsPanel repoPath={repo} />
      </div>
    ) : null;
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

/** The list with its rows drawn, scrolled as far down as it goes. */
async function scrolledDown(highlighted?: number, rows = 200) {
  if (highlighted !== undefined) select(highlighted);
  const r = renderList();
  await drawn(rows);
  await ticks();
  userScroll(DEEPEST);
  expect(st().listScroll.pulls).toBe(DEEPEST);
  return r;
}

/** The Merged tab's page is cached, and the list stands on Open again. */
async function withMergedCached() {
  const r = renderList();
  await drawn(200);
  await run("pr-state-merged");
  await drawn(MERGED_ROWS);
  await run("pr-state-open");
  await drawn(200);
  await ticks();
  userScroll(DEEPEST);
  return r;
}

let restoreShims: () => void = () => undefined;
beforeEach(() => {
  vi.clearAllMocks();
  __resetListScrollForTests();
  gate = null;
  added = 0;
  paged = false;
  without = null;
  writes = [];
  prefs = DEFAULT_CONVERSATION_FILTER_PREFS;
  settings = DEFAULT_SETTINGS;
  useUiStore.setState({ view: "repo", repoPath: A, repoTab: "pulls" });
  vi.mocked(loadSettings).mockImplementation(async () => settings);
  vi.mocked(saveSettingsMerged).mockImplementation(async (next) => {
    settings = next;
    return next;
  });
  vi.mocked(loadConversationFilterPrefs).mockImplementation(async () => prefs);
  vi.mocked(saveConversationFilterPrefs).mockImplementation(
    async (_r, next) => {
      prefs = next;
    },
  );
  vi.mocked(loadRepoLens).mockResolvedValue("origin");
  vi.mocked(forgeStatus).mockResolvedValue(STATUS);
  vi.mocked(gitRemotes).mockResolvedValue(["origin", "upstream"]);
  vi.mocked(listLocalPrs).mockResolvedValue([]);
  vi.mocked(forgePrListCi).mockResolvedValue([]);
  vi.mocked(forgePrListMergeability).mockResolvedValue({});
  vi.mocked(forgePrReviewState).mockResolvedValue({
    entries: {},
    truncated: false,
  });
  vi.mocked(forgePrView).mockImplementation(
    async (_r, n) => ({ number: n, state: "MERGED" }) as PrDetails,
  );
  vi.mocked(forgePrListPage).mockImplementation(async (repo, state, limit) => {
    await gate?.promise;
    const open = state === "open";
    const count = open ? (OPEN_ROWS[repo] ?? 0) : MERGED_ROWS;
    const numbers = [
      ...Array.from({ length: added }, (_, i) => 1002 + 2 * i),
      ...Array.from({ length: count }, (_, i) => i + 1),
    ].filter((n) => n !== without);
    if (paged) numbers.length = Math.min(numbers.length, limit ?? count);
    return {
      rows: numbers.map((n) => remotePr(n, open ? "OPEN" : "MERGED")),
      capped: false,
    };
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
  __resetListScrollForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
});

describe("a text filter in the Pull requests list", () => {
  it("goes to the top with no highlighted row", async () => {
    await scrolledDown();
    type("keep");
    await drawn(100);
    expectTop();
  });

  it("keeps a highlighted row that still matches in view", async () => {
    await scrolledDown(50);
    type("keep");
    await drawn(100);
    expectInView("remote:50");
    expect(writes).toHaveLength(1);
    expect(writes).not.toContain(0);
  });

  it("goes to the top when it hides the highlighted row", async () => {
    await scrolledDown(151);
    type("keep");
    await drawn(100);
    expectTop();
  });

  it("moves nothing when a refresh changes the rows", async () => {
    const { client } = await scrolledDown(2);
    type("keep");
    userScroll(1500);
    added = 5;
    await act(() => client.invalidateQueries({ queryKey: ["repo", A] }));
    await drawn(105);
    await ticks();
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
    type("keep");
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
    expect(st().listScroll.pulls).toBe(1500);
  });

  it("restores the offset after a switch away and back in one batch", async () => {
    await scrolledDown(2);
    type("keep");
    await drawn(100);
    userScroll(1500);
    act(() => {
      st().openRepo({ root: B, name: B });
      st().openRepo({ root: A, name: A });
    });
    await drawn(100);
    await ticks();
    expect(writes).toEqual([1500]);
    expect(st().listScroll.pulls).toBe(1500);
  });

  it("moves nothing for a space at the end or another letter case", async () => {
    await scrolledDown(2);
    type("keep");
    userScroll(1500);
    type("keep ");
    type("KEEP");
    expect(writes).toEqual([]);
  });

  it("moves at once while a forge status refresh is in flight", async () => {
    const { client } = await scrolledDown();
    vi.mocked(forgeStatus).mockClear();
    vi.mocked(forgeStatus).mockImplementation(
      () => new Promise(() => undefined),
    );
    void act(
      () =>
        void client.invalidateQueries({
          queryKey: ["repo", A, "forge-status"],
        }),
    );
    await waitFor(() => expect(forgeStatus).toHaveBeenCalled());
    await ticks();
    type("keep");
    expect(writes).toEqual([0]);
    expectTop();
  });

  it("moves while an open from outside waits on a details read that failed", async () => {
    vi.mocked(forgePrView).mockRejectedValue({
      kind: "network",
      message: "offline",
    });
    await scrolledDown();
    act(() => st().selectPrWithAlign({ kind: "remote", id: "151" }));
    await ticks();
    expect(st().pendingPrAlign).toBe(true);
    userScroll(DEEPEST);
    type("keep");
    await drawn(100);
    expect(writes).toEqual([0]);
    expectTop();
  });
});

describe("a state tab picked in the Pull requests list", () => {
  it.each([
    ["the top", undefined],
    ["the highlighted row", 50],
  ])("waits for its own rows, then goes once to %s", async (_, highlighted) => {
    await scrolledDown(highlighted);
    gate = deferred<void>();
    await run("pr-state-merged");
    await ticks();
    // The Open tab's rows, which hold the place.
    await drawn(200);
    expect(writes).toEqual([]);
    expect(scroller().scrollTop).toBe(DEEPEST);

    await act(async () => gate?.resolve());
    await drawn(MERGED_ROWS);
    await ticks();
    expect(writes).toHaveLength(1);
    if (highlighted === undefined) expectTop();
    else expectInView(`remote:${highlighted}`);
  });

  it.each([
    [
      "the repository view",
      async () => act(() => useUiStore.setState({ view: "settings" })),
      () => act(() => useUiStore.setState({ view: "repo" })),
    ],
    [
      "the repository",
      async () => act(() => st().openRepo({ root: B, name: B })),
      () => act(() => st().openRepo({ root: A, name: A })),
    ],
  ])(
    "opens at the top after leaving %s before its rows land",
    async (_, leave, comeBack) => {
      await scrolledDown(50);
      gate = deferred<void>();
      await run("pr-state-merged");
      await leave();
      await act(async () => gate?.resolve());
      await ticks();
      comeBack();
      await drawn(MERGED_ROWS);
      await ticks();
      expectTop();
    },
  );

  it("goes to the top over loading rows, then shows a highlighted row that lands", async () => {
    gate = deferred<void>();
    select(150);
    renderList();
    await ticks();
    fireEvent.keyDown(scroller(), { key: "ArrowDown" });
    await run("pr-state-merged");
    expect(rowsIn(scroller())).toEqual([]);
    expect(writes).toEqual([0]);
    await act(async () => gate?.resolve());
    await drawn(MERGED_ROWS);
    expectInView("remote:150");
  });

  it("moves at once when its read is parked offline", async () => {
    await scrolledDown();
    onlineManager.setOnline(false);
    await run("pr-state-merged");
    await drawn(200);
    expectTop();
  });

  it("goes to the top offline, not to the highlighted row among the old rows", async () => {
    await scrolledDown(150);
    act(() => onlineManager.setOnline(false));
    await run("pr-state-merged");
    await ticks();
    await drawn(200);
    expectTop();
    await act(async () => onlineManager.setOnline(true));
    await drawn(MERGED_ROWS);
    await ticks();
    expectInView("remote:150");
  });

  it("stays at the top once back online when the new rows lack the highlighted one", async () => {
    await scrolledDown(150);
    act(() => onlineManager.setOnline(false));
    await run("pr-state-merged");
    await ticks();
    expectTop();
    without = 150;
    await act(async () => onlineManager.setOnline(true));
    await drawn(MERGED_ROWS - 1);
    await ticks();
    expectTop();
  });

  it("shows a highlighted local pull request offline, over the old remote rows", async () => {
    vi.mocked(listLocalPrs).mockResolvedValue(
      Array.from({ length: 40 }, (_, i) =>
        localPr(`l${i}`, { status: "merged" }),
      ),
    );
    selectLocal("l39");
    await scrolledDown();
    act(() => onlineManager.setOnline(false));
    await run("pr-state-merged");
    await drawn(240);
    await ticks();
    expect(scroller().scrollTop).toBeGreaterThan(0);
    expectInView("local:l39");
  });
});

describe("the other filters of the Pull requests list", () => {
  const picks: [string, (client: QueryClient) => Promise<void> | void][] = [
    ["the Mine preset", () => run("pr-preset-mine")],
    [
      "an author",
      () => act(() => st().toggleListFilterValue(A, "prAuthors", "ann", true)),
    ],
    [
      "a label",
      () => act(() => st().toggleListFilterValue(A, "prLabels", "bug", true)),
    ],
  ];
  it.each(picks)("%s moves the list once its rows land", async (_, pick) => {
    const { client } = await scrolledDown(50);
    gate = deferred<void>();
    await pick(client);
    await ticks();
    expect(writes).toEqual([]);
    added = 2;
    await act(async () => gate?.resolve());
    await drawn(202);
    await ticks();
    expect(writes).toHaveLength(1);
    expectInView("remote:50");
  });

  it.each([
    [
      "Review requested",
      ["Review requested: me"],
      { reviewRequestedMe: true, assignedToMe: false, teams: [] },
    ],
    [
      "a team",
      ["Choose…", "Reviewers"],
      { reviewRequestedMe: false, assignedToMe: false, teams: ["org/rev"] },
    ],
  ])(
    "%s picked in the filter popover goes to the top once its rows land",
    async (_, presses, saved) => {
      vi.mocked(forgeStatus).mockResolvedValue({
        ...STATUS,
        implemented: { ...STATUS.implemented, listFilterTeam: true },
      });
      vi.mocked(forgeMyTeams).mockResolvedValue({
        teams: [{ slug: "org/rev", name: "Reviewers" }],
        missingScope: false,
      });
      await scrolledDown();
      gate = deferred<void>();
      const user = userEvent.setup();
      await user.click(screen.getByRole("combobox", { name: /^Filters/ }));
      for (const name of presses)
        await user.click(await screen.findByText(name));
      await ticks();
      // The one pick under test is all that was saved.
      expect(prefs.pulls).toMatchObject(saved);
      expect(writes).toEqual([]);
      added = 2;
      await act(async () => gate?.resolve());
      await drawn(202);
      await ticks();
      expect(writes).toEqual([0]);
      expectTop();
    },
  );

  it("a switch to the upstream repository goes to the top", async () => {
    const { client } = await scrolledDown(50);
    act(() =>
      applyRepoLens(client, A, "upstream", {
        clearSelections: true,
        persist: false,
      }),
    );
    await waitFor(() => expect(writes).toEqual([0]));
    await drawn(200);
    await ticks();
    expect(writes).toEqual([0]);
    expectTop();
  });

  it("Show archived moves nothing", async () => {
    vi.mocked(listLocalPrs).mockResolvedValue([
      localPr("l1"),
      localPr("l2", { archived: true }),
    ]);
    await scrolledDown(undefined, 201);
    fireEvent.click(screen.getByRole("button", { name: "Show archived (1)" }));
    await drawn(202);
    await ticks();
    expect(writes).toEqual([]);
  });

  it("Load more moves nothing", async () => {
    paged = true;
    select(2);
    renderList();
    await drawn(100);
    userScroll(1500);
    fireEvent.click(screen.getByRole("button", { name: /Load 100 more/ }));
    await drawn(200);
    await ticks();
    expect(writes).toEqual([]);
  });

  it("a text filter typed while Load more runs moves the list at once", async () => {
    paged = true;
    renderList();
    await drawn(100);
    await ticks();
    userScroll(1500);
    gate = deferred<void>();
    fireEvent.click(screen.getByRole("button", { name: /Load 100 more/ }));
    await ticks();
    type("keep");
    await drawn(50);
    expect(writes).toEqual([0]);
    expectTop();
  });

  it("text typed while Load more runs shows a highlighted row that is listed at once", async () => {
    paged = true;
    select(80);
    renderList();
    await drawn(100);
    await ticks();
    userScroll(0);
    gate = deferred<void>();
    fireEvent.click(screen.getByRole("button", { name: /Load 100 more/ }));
    await ticks();
    type("keep");
    await drawn(50);
    expect(writes).toEqual([40 * ROW_PX - BOX_PX]);
    expectInView("remote:80");
  });

  it("an author picked while Load more runs still waits for its own rows", async () => {
    paged = true;
    renderList();
    await drawn(100);
    await ticks();
    userScroll(1500);
    gate = deferred<void>();
    fireEvent.click(screen.getByRole("button", { name: /Load 100 more/ }));
    await ticks();
    act(() => st().toggleListFilterValue(A, "prAuthors", "ann", true));
    await ticks();
    expect(writes).toEqual([]);
    await act(async () => gate?.resolve());
    await drawn(200);
    await ticks();
    expect(writes).toEqual([0]);
  });

  it("a section folded and unfolded moves nothing", async () => {
    vi.mocked(listLocalPrs).mockResolvedValue([localPr("l1")]);
    await scrolledDown(2, 201);
    const local = screen.getByRole("button", { name: /^Local/ });
    fireEvent.click(local);
    await drawn(200);
    fireEvent.click(local);
    await drawn(201);
    await ticks();
    expect(writes).toEqual([]);
  });

  it("Group by review moves nothing", async () => {
    await scrolledDown(2);
    await run("pr-group-review");
    await grouped();
    await ticks();
    expect(writes).toEqual([]);
  });
});

describe("a highlighted pull request in a folded part of the list", () => {
  it("shows a local one only while Local is unfolded", async () => {
    vi.mocked(listLocalPrs).mockResolvedValue([localPr("l1")]);
    selectLocal("l1");
    await scrolledDown(undefined, 201);
    fireEvent.click(screen.getByRole("button", { name: /^Local/ }));
    await drawn(200);
    type("keep");
    await drawn(100);
    expectTop();
    fireEvent.click(screen.getByRole("button", { name: /^Local/ }));
    await drawn(101);
    userScroll(1500);
    type("");
    await drawn(201);
    expectInView("local:l1");
  });

  it("goes to the top while the remote section is folded", async () => {
    vi.mocked(listLocalPrs).mockResolvedValue(
      Array.from({ length: 40 }, (_, i) => localPr(`l${i}`)),
    );
    select(50);
    renderList();
    await drawn(240);
    fireEvent.click(screen.getByRole("button", { name: /^GitHub/ }));
    await drawn(40);
    userScroll(500);
    type("keep");
    expect(writes).toEqual([0]);
    expectTop();
    fireEvent.click(screen.getByRole("button", { name: /^GitHub/ }));
    await drawn(140);
    userScroll(0);
    type("");
    await drawn(240);
    expectInView("remote:50");
  });

  it("shows one in a review group only while the group is unfolded", async () => {
    prefs = {
      ...prefs,
      pulls: { ...prefs.pulls, groupByReview: true },
    };
    vi.mocked(forgePrReviewState).mockResolvedValue({
      entries: Object.fromEntries(
        Array.from({ length: 100 }, (_, i) => [
          101 + i,
          {
            lastReviewedAt: "2026-01-02T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ]),
      ),
      truncated: false,
    });
    select(50);
    renderList();
    await drawn(200);
    const group = await grouped();
    fireEvent.click(group);
    await drawn(100);
    userScroll(1500);
    type("keep");
    await drawn(50);
    expectTop();
    fireEvent.click(group);
    await drawn(100);
    userScroll(DEEPEST);
    type("");
    await drawn(200);
    expectInView("remote:50");
  });
});

it("a press that unfolds the group holding the highlighted row moves nothing", async () => {
  prefs = { ...prefs, pulls: { ...prefs.pulls, groupByReview: true } };
  select(150);
  renderList();
  await drawn(200);
  const group = await grouped();
  fireEvent.click(group);
  await drawn(0);
  // The headers by role, while there is no row to make that slow: this one is folded, an empty
  // group's is not.
  expect(
    screen.getByRole("button", { name: /^Not reviewed/, expanded: false }),
  ).toBe(group);
  expect(
    screen.getByRole("button", { name: /^Updated since/, expanded: true }),
  ).toBeInTheDocument();
  type("keep");
  await ticks();
  expectTop();
  writes = [];
  await userEvent.setup().click(group);
  await drawn(100);
  await ticks();
  expect(writes).toEqual([]);
  expectTop();
});

describe("a filter change under Group by review", () => {
  type ReviewState = Awaited<ReturnType<typeof forgePrReviewState>>;
  // Rows 1 to 100 are reviewed and draw last, so row 10 moves from the top of the flat
  // list to far down the grouped one.
  const answer: ReviewState = {
    entries: Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [
        1 + i,
        {
          lastReviewedAt: "2026-01-02T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ]),
    ),
    truncated: false,
  };
  const pickAuthor = () =>
    act(() => st().toggleListFilterValue(A, "prAuthors", "ann", true));
  /** Row n highlighted in the grouped list, and the next map in hand. */
  async function groupedDown(n: number) {
    prefs = { ...prefs, pulls: { ...prefs.pulls, groupByReview: true } };
    vi.mocked(forgePrReviewState).mockResolvedValue(answer);
    const r = await scrolledDown(n);
    await grouped();
    const map = deferred<ReviewState>();
    vi.mocked(forgePrReviewState).mockReturnValue(map.promise);
    return { ...r, map };
  }

  it("goes to the top with its page, then shows the row once the groups are drawn", async () => {
    const { map } = await groupedDown(10);
    userScroll(1000);
    added = 2;
    await pickAuthor();
    await drawn(202);
    await flat();
    await ticks();
    expect(writes).toEqual([0]);
    expectTop();
    await act(async () => map.resolve(answer));
    await grouped();
    expect(scroller().scrollTop).toBeGreaterThan(1000);
    expectInView("remote:10");
  });

  it("does the same after a wait offline", async () => {
    const { map } = await groupedDown(10);
    userScroll(DEEPEST);
    act(() => onlineManager.setOnline(false));
    await pickAuthor();
    await ticks();
    expectTop();
    added = 2;
    await act(async () => onlineManager.setOnline(true));
    await drawn(202);
    await ticks();
    expectTop();
    await act(async () => map.resolve(answer));
    await grouped();
    expectInView("remote:10");
    expect(scroller().scrollTop).toBeGreaterThan(1000);
  });

  it("shows the row in the flat list when the map fails", async () => {
    await groupedDown(150);
    userScroll(0);
    const map = failing<ReviewState>();
    vi.mocked(forgePrReviewState).mockReturnValue(map.promise);
    added = 2;
    await pickAuthor();
    await drawn(202);
    await ticks();
    expectTop();
    await act(async () => map.fail({ kind: "network", message: "offline" }));
    await ticks();
    await flat();
    expectInView("remote:150");
  });

  it("shows the row in the flat list when the map is parked offline", async () => {
    await groupedDown(150);
    userScroll(0);
    // The page lands offline: only its map is parked.
    gate = deferred<void>();
    await pickAuthor();
    await ticks();
    act(() => onlineManager.setOnline(false));
    await act(async () => gate?.resolve());
    await screen.findByText(/offline/i);
    await ticks();
    await flat();
    expectInView("remote:150");
  });

  it("shows the row in the commit that filters a grouped list by text", async () => {
    await groupedDown(10);
    type("keep");
    await drawn(100);
    expectInView("remote:10");
    expect(writes).toHaveLength(1);
    expect(writes).not.toContain(0);
  });

  it("leaves a user who scrolled before the map landed, back at the top included", async () => {
    const { map } = await groupedDown(10);
    userScroll(1000);
    added = 2;
    await pickAuthor();
    await drawn(202);
    await ticks();
    userScroll(500);
    userScroll(0);
    await act(async () => map.resolve(answer));
    await grouped();
    await ticks();
    expect(writes).toEqual([]);
    expectTop();
  });

  it("shows the row in the flat list when Load more is parked offline", async () => {
    paged = true;
    prefs = { ...prefs, pulls: { ...prefs.pulls, groupByReview: true } };
    vi.mocked(forgePrReviewState).mockResolvedValue(answer);
    select(80);
    renderList();
    await drawn(100);
    await ticks();
    userScroll(0);
    act(() => onlineManager.setOnline(false));
    fireEvent.click(screen.getByRole("button", { name: /Load 100 more/ }));
    await ticks();
    type("keep");
    await drawn(50);
    await flat();
    expect(writes).toEqual([40 * ROW_PX - BOX_PX]);
    expectInView("remote:80");
  });

  it("shows the row once the groups of a page Load more was growing are drawn", async () => {
    paged = true;
    prefs = { ...prefs, pulls: { ...prefs.pulls, groupByReview: true } };
    vi.mocked(forgePrReviewState).mockResolvedValue(answer);
    select(10);
    renderList();
    await drawn(100);
    await ticks();
    userScroll(1000);
    gate = deferred<void>();
    fireEvent.click(screen.getByRole("button", { name: /Load 100 more/ }));
    await ticks();
    type("keep");
    await drawn(50);
    expectTop();
    await act(async () => gate?.resolve());
    await drawn(100);
    await grouped();
    expect(scroller().scrollTop).toBeGreaterThan(1000);
    expectInView("remote:10");
  });
});

describe("a return to the Pull requests list before its filter is known", () => {
  it("restores the offset, and a stored upstream choice that lands moves nothing", async () => {
    const lens = deferred<RemoteLens>();
    vi.mocked(loadRepoLens).mockReturnValue(lens.promise);
    useUiStore.setState({ listScroll: { pulls: 1500 } });
    renderList();
    await drawn(200);
    await ticks();
    expect(writes).toEqual([1500]);
    await act(async () => lens.resolve("upstream"));
    await waitFor(() =>
      expect(
        vi.mocked(forgePrListPage).mock.calls.some((c) => c[3] === "upstream"),
      ).toBe(true),
    );
    await drawn(200);
    await ticks();
    expect(writes).toEqual([1500]);
  });

  it("restores the offset under a stored Assigned to me that lands late", async () => {
    const read = deferred<ConversationFilterPrefs>();
    vi.mocked(loadConversationFilterPrefs).mockReturnValue(read.promise);
    useUiStore.setState({ listScroll: { pulls: 1500 } });
    renderList();
    await ticks();
    expect(writes).toEqual([]);
    await act(async () =>
      read.resolve({ ...prefs, pulls: { ...prefs.pulls, assignedToMe: true } }),
    );
    await drawn(200);
    await ticks();
    expect(writes).toEqual([1500]);
    expect(st().listScroll.pulls).toBe(1500);
  });
});

describe("a filter in the Pull requests list while a saved choice is being read", () => {
  /** 200 local rows, half of them `keep`. */
  const locals = () =>
    vi
      .mocked(listLocalPrs)
      .mockResolvedValue(
        Array.from({ length: 200 }, (_, i) =>
          localPr(`l${i}`, { title: `${titleOf(i)} local` }),
        ),
      );
  /** Types as the user does: the key press settles the visit. */
  const typeByKey = (text: string) => {
    fireEvent.keyDown(scroller(), { key: "k" });
    type(text);
  };
  const lensOut = () => {
    const read = deferred<RemoteLens>();
    vi.mocked(loadRepoLens).mockReturnValue(read.promise);
    return (lens: RemoteLens) => act(async () => read.resolve(lens));
  };
  const prefsOut = () => {
    const read = deferred<ConversationFilterPrefs>();
    vi.mocked(loadConversationFilterPrefs).mockReturnValue(read.promise);
    return () => act(async () => read.resolve(prefs));
  };
  const lensFails = () =>
    vi.mocked(loadRepoLens).mockRejectedValue(new Error("unreadable"));

  it.each([
    ["the stored lens", undefined, lensOut],
    ["the stored lens", 50, lensOut],
    ["the saved picks", undefined, prefsOut],
    ["the saved picks", 50, prefsOut],
  ])(
    "%s: text typed moves the list at once, local row %s highlighted",
    async (_, local, out) => {
      out();
      locals();
      gate = deferred<void>();
      if (local !== undefined) selectLocal(`l${local}`);
      renderList();
      await drawn(200);
      await ticks();
      userScroll(DEEPEST);
      typeByKey("keep");
      await drawn(100);
      expect(writes).toHaveLength(1);
      if (local === undefined) expectTop();
      else expectInView(`local:l${local}`);
    },
  );

  it.each(["origin", "upstream"] as const)(
    "shows a highlighted remote row once the stored lens lands as %s",
    async (lens) => {
      const land = lensOut();
      await scrolledDown(150);
      type("keep");
      await drawn(100);
      // Its row is there, among rows the lens may be about to replace.
      expectTop();
      gate = deferred<void>();
      await land(lens);
      await ticks();
      await act(async () => gate?.resolve());
      await drawn(100);
      await ticks();
      expect(scroller().scrollTop).toBeGreaterThan(0);
      expectInView("remote:150");
    },
  );

  it("shows a highlighted remote row once the saved picks bring its page", async () => {
    const land = prefsOut();
    locals();
    select(150);
    renderList();
    await drawn(200);
    await ticks();
    userScroll(DEEPEST);
    typeByKey("keep");
    await drawn(100);
    expectTop();
    await land();
    await drawn(200);
    await ticks();
    expect(scroller().scrollTop).toBeGreaterThan(0);
    expectInView("remote:150");
  });

  it("shows a highlighted remote row at once when the lens read failed", async () => {
    lensFails();
    await scrolledDown(50);
    type("keep");
    await drawn(100);
    expectInView("remote:50");
    expect(writes).toHaveLength(1);
  });

  it("moves nothing when a lens read that failed answers upstream", async () => {
    lensFails();
    const { client } = await scrolledDown();
    userScroll(1500);
    vi.mocked(loadRepoLens).mockResolvedValue("upstream");
    await act(() => client.refetchQueries({ queryKey: lensKey(A) }));
    await waitFor(() =>
      expect(
        vi.mocked(forgePrListPage).mock.calls.some((c) => c[3] === "upstream"),
      ).toBe(true),
    );
    await drawn(200);
    await ticks();
    expect(writes).toEqual([]);
    expect(st().listScroll.pulls).toBe(1500);
  });

  it.each([
    ["pending", () => void lensOut()],
    ["failed", () => void lensFails()],
  ])("a lens picked while its read is %s goes to the top", async (_, set) => {
    set();
    await scrolledDown();
    fireEvent.click(await screen.findByRole("button", { name: "Upstream" }));
    await ticks();
    await drawn(200);
    expectTop();
    expect(writes).toEqual([0]);
  });

  it("the lens shown picked again moves nothing", async () => {
    lensFails();
    await scrolledDown();
    fireEvent.click(await screen.findByRole("button", { name: "Fork" }));
    await ticks();
    expect(writes).toEqual([]);
    expect(st().listScroll.pulls).toBe(DEEPEST);
  });
});

describe("a return to the Pull requests list while the forge status settles late", () => {
  const unresolved: ForgeStatus = { ...STATUS, provider: null, repo: null };
  const choices: [string, () => void][] = [
    [
      "Assigned to me saved",
      () => {
        prefs = { ...prefs, pulls: { ...prefs.pulls, assignedToMe: true } };
      },
    ],
    [
      "the upstream choice stored",
      () => vi.mocked(loadRepoLens).mockResolvedValue("upstream"),
    ],
  ];
  const firsts: [string, () => void][] = [
    [
      "didn't resolve",
      () => vi.mocked(forgeStatus).mockResolvedValue(unresolved),
    ],
    [
      "failed",
      () =>
        vi
          .mocked(forgeStatus)
          .mockRejectedValue({ kind: "network", message: "offline" }),
    ],
  ];
  it.each(
    choices.flatMap(([choice, save]) =>
      firsts.map(([first, answer]) => ({ choice, save, first, answer })),
    ),
  )(
    "restores the offset with $choice when the first read $first",
    async ({ save, answer }) => {
      const resize = stubResizeObserver();
      save();
      answer();
      useUiStore.setState({ listScroll: { pulls: 1500 } });
      const { client } = renderList();
      await waitFor(() => expect(forgeStatus).toHaveBeenCalled());
      await ticks();
      expect(rowsIn(scroller())).toEqual([]);

      vi.mocked(forgeStatus).mockResolvedValue(STATUS);
      await act(() =>
        client.refetchQueries({ queryKey: ["repo", A, "forge-status"] }),
      );
      await drawn(200);
      await ticks();
      // The rows' arrival, as a browser reports it to a restore still pending.
      resize(scroller());
      for (const child of scroller().children) resize(child);
      expect(scroller().scrollTop).toBe(1500);
      expect(writes.filter((top) => top !== 1500)).toEqual([]);
      expect(st().listScroll.pulls).toBe(1500);
    },
  );
});

describe("a filter in the Pull requests list while the forge status has no answer", () => {
  /** 200 local rows, half of them `keep`, which show before the forge answers. */
  const locals = () =>
    vi
      .mocked(listLocalPrs)
      .mockResolvedValue(
        Array.from({ length: 200 }, (_, i) =>
          localPr(`l${i}`, { title: `${titleOf(i)} local` }),
        ),
      );
  /** Types as the user does: the key press settles the visit. */
  const typeByKey = (text: string) => {
    fireEvent.keyDown(scroller(), { key: "k" });
    type(text);
  };

  it("goes to the top while the first probe is out", async () => {
    locals();
    vi.mocked(forgeStatus).mockReturnValue(new Promise(() => undefined));
    renderList();
    await drawn(200);
    await ticks();
    userScroll(DEEPEST);
    typeByKey("keep");
    await drawn(100);
    expectTop();
  });

  it("stays where the user scrolled when a second probe fails", async () => {
    locals();
    vi.mocked(forgeStatus).mockRejectedValue({
      kind: "network",
      message: "offline",
    });
    const { client } = renderList();
    await drawn(200);
    await ticks();
    const probe = failing<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(probe.promise);
    void act(
      () =>
        void client.refetchQueries({ queryKey: ["repo", A, "forge-status"] }),
    );
    await ticks();
    typeByKey("keep");
    await drawn(100);
    userScroll(1200);
    await act(async () => probe.fail({ kind: "network", message: "offline" }));
    await ticks();
    expect(writes).toEqual([]);
    expect(scroller().scrollTop).toBe(1200);
    expect(st().listScroll.pulls).toBe(1200);
  });

  it("shows a highlighted remote row that lands once the probe answers", async () => {
    locals();
    const probe = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(probe.promise);
    gate = deferred<void>();
    select(150);
    renderList();
    await drawn(200);
    await ticks();
    userScroll(DEEPEST);
    typeByKey("keep");
    await drawn(100);
    expect(writes).toEqual([0]);
    await act(async () => probe.resolve(STATUS));
    await ticks();
    expectTop();
    await act(async () => gate?.resolve());
    await drawn(200);
    expectInView("remote:150");
  });

  it("shows a highlighted remote row that a later probe brings after one failed", async () => {
    locals();
    vi.mocked(forgeStatus).mockRejectedValue({
      kind: "network",
      message: "offline",
    });
    select(150);
    const { client } = renderList();
    await drawn(200);
    await ticks();
    userScroll(DEEPEST);
    typeByKey("keep");
    await drawn(100);
    expectTop();
    vi.mocked(forgeStatus).mockResolvedValue(STATUS);
    await act(() =>
      client.refetchQueries({ queryKey: ["repo", A, "forge-status"] }),
    );
    await drawn(200);
    await ticks();
    expectInView("remote:150");
    expect(scroller().scrollTop).toBeGreaterThan(0);
  });

  it("stays on the row Tab went to when a highlighted one lands later", async () => {
    locals();
    const probe = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(probe.promise);
    select(150);
    renderList();
    await drawn(200);
    await ticks();
    const user = userEvent.setup();
    await user.type(screen.getByPlaceholderText(/^Search by title/), "keep");
    await drawn(100);
    expectTop();
    writes = [];
    for (let i = 0; i < 20; i++) {
      if (document.activeElement?.matches("[data-row]")) break;
      await user.tab();
    }
    expect(document.activeElement).toBe(rowsIn(scroller())[0]);
    await act(async () => probe.resolve(STATUS));
    await drawn(200);
    await ticks();
    expect(writes).toEqual([]);
    expectTop();
  });

  /** The state tab picked with its first page failed, and the list at the top. */
  async function pageFailed(rows = MERGED_ROWS) {
    const r = await scrolledDown(150);
    const real = vi.mocked(forgePrListPage).getMockImplementation();
    vi.mocked(forgePrListPage).mockRejectedValue({
      kind: "network",
      message: "offline",
    });
    await run("pr-state-merged");
    await ticks();
    expect(rowsIn(scroller())).toEqual([]);
    expectTop();
    writes = [];
    if (real) vi.mocked(forgePrListPage).mockImplementation(real);
    return {
      /** The read the app makes by itself. */
      reread: async () => {
        await act(() =>
          r.client.refetchQueries({ queryKey: ["repo", A], type: "active" }),
        );
        await drawn(rows);
        await ticks();
      },
    };
  }

  it("shows the highlighted row once a page that failed is read again", async () => {
    const { reread } = await pageFailed();
    await reread();
    expectInView("remote:150");
    expect(writes).toHaveLength(1);
  });

  it("stays at the top when the user pressed in the list meanwhile", async () => {
    const { reread } = await pageFailed();
    await userEvent.setup().click(scroller());
    await reread();
    expect(writes).toEqual([]);
    expectTop();
  });

  it("follows the late row of text typed key by key", async () => {
    const { reread } = await pageFailed(MERGED_ROWS / 2);
    await userEvent
      .setup()
      .type(screen.getByPlaceholderText(/^Search by title/), "keep");
    await reread();
    expectInView("remote:150");
    expect(scroller().scrollTop).toBeGreaterThan(0);
  });

  it("follows the late row of a state tab pressed", async () => {
    const probe = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(probe.promise);
    select(150);
    renderList();
    await ticks();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "Merged" }));
    await ticks();
    expectTop();
    await act(async () => probe.resolve(STATUS));
    await drawn(MERGED_ROWS);
    await ticks();
    expectInView("remote:150");
    expect(scroller().scrollTop).toBeGreaterThan(0);
  });

  it("shows the highlighted row of a state tab picked before the probe answered", async () => {
    const probe = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(probe.promise);
    select(150);
    renderList();
    await ticks();
    fireEvent.keyDown(scroller(), { key: "ArrowDown" });
    await run("pr-state-merged");
    await act(async () => probe.resolve(STATUS));
    await drawn(MERGED_ROWS);
    await ticks();
    expectInView("remote:150");
  });

  it.each(["answers late", "fails, then answers"])(
    "restores a return's offset when the probe %s",
    async (how) => {
      locals();
      const probe = failing<ForgeStatus>();
      const answer = deferred<ForgeStatus>();
      const fails = how !== "answers late";
      vi.mocked(forgeStatus).mockReturnValue(
        fails ? probe.promise : answer.promise,
      );
      useUiStore.setState({ listScroll: { pulls: 1500 } });
      const { client } = renderList();
      await drawn(200);
      await ticks();
      expect(st().listScroll.pulls).toBe(1500);
      if (fails) {
        await act(async () =>
          probe.fail({ kind: "network", message: "offline" }),
        );
        await ticks();
        expect(st().listScroll.pulls).toBe(1500);
        vi.mocked(forgeStatus).mockResolvedValue(STATUS);
        await act(() =>
          client.refetchQueries({ queryKey: ["repo", A, "forge-status"] }),
        );
      } else await act(async () => answer.resolve(STATUS));
      await drawn(400);
      await ticks();
      expect(writes).toEqual([1500]);
      expect(st().listScroll.pulls).toBe(1500);
    },
  );
});

describe("a lens applied by a navigation", () => {
  const apply = (client: QueryClient, lens: RemoteLens) =>
    applyRepoLens(client, A, lens, { clearSelections: true, persist: false });

  it("opens the list at the top when it flips under Settings", async () => {
    const { client } = await scrolledDown();
    act(() => useUiStore.setState({ view: "settings" }));
    act(() => apply(client, "upstream"));
    act(() => useUiStore.setState({ view: "repo" }));
    await drawn(200);
    await ticks();
    expectTop();
  });

  it("moves nothing when it is the lens shown", async () => {
    const { client } = await scrolledDown(50);
    act(() => apply(client, "origin"));
    await ticks();
    expect(writes).toEqual([]);
    expect(st().listScroll.pulls).toBe(DEEPEST);
  });

  it.each([
    ["read", async () => "origin" as const],
    ["still being read", () => new Promise<RemoteLens>(() => undefined)],
    ["unreadable", () => Promise.reject(new Error("unreadable"))],
  ])("ends on the pull request it opens, the old lens %s", async (_, load) => {
    vi.mocked(loadRepoLens).mockImplementation(load);
    const { client } = await scrolledDown();
    userScroll(0);
    act(() =>
      st().openPr({
        repoPath: A,
        repoName: A,
        kind: "remote",
        ref: "150",
        section: null,
        beforeSelect: () => apply(client, "upstream"),
      }),
    );
    await waitFor(() => expect(st().listFilters.prState).toBe("merged"));
    await drawn(MERGED_ROWS);
    await ticks(12);
    expect(scroller().scrollTop).toBeGreaterThan(0);
    expectInView("remote:150");
  });
});

describe("a pull request opened from outside that lands on another tab", () => {
  const open = () =>
    act(() => st().selectPrWithAlign({ kind: "remote", id: "50" }));
  async function endsOnItsRow(client: QueryClient) {
    await waitFor(() => expect(st().listFilters.prState).toBe("merged"));
    await drawn(MERGED_ROWS);
    await ticks();
    expectInView("remote:50");
    writes = [];
    await act(() => client.invalidateQueries({ queryKey: ["repo", A] }));
    await ticks();
    expect(writes).toEqual([]);
  }

  it("ends on its row when the tab's page is cached", async () => {
    const { client } = await withMergedCached();
    open();
    await endsOnItsRow(client);
  });

  it("ends on its row when the tab's page still has to load", async () => {
    const { client } = await scrolledDown();
    gate = deferred<void>();
    open();
    await waitFor(() => expect(st().listFilters.prState).toBe("merged"));
    await ticks();
    await act(async () => gate?.resolve());
    await endsOnItsRow(client);
  });
});
