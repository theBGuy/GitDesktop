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
import { Activity, createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSidebar } from "@/features/agent/list/AgentSidebar";
import { useAgentStore } from "@/features/agent/store";
import { DiscussionsPanel } from "@/features/discussions/DiscussionsPanel";
import { FindingsPanel } from "@/features/security-findings/FindingsPanel";
import { TagsPanel } from "@/features/tags/TagsPanel";
import {
  forgeReleaseList,
  forgeStatus,
  ghDiscussionCategories,
  ghDiscussionList,
  ghTokenScopes,
  gitListTags,
  gitRemotes,
  gitStatus,
} from "@/lib/git/api";
import type {
  DiscussionInfo,
  ForgeImplemented,
  ForgeStatus,
} from "@/lib/git/types";
import type { DependabotAlertOut } from "@/lib/github/security-findings";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import { loadSettings } from "@/lib/settings/api";
import { DEFAULT_SETTINGS } from "@/lib/settings/heal";
import { __resetListScrollForTests } from "@/lib/stores/list-scroll";
import { __resetRepoPlacesForTests } from "@/lib/stores/repo-place";
import { type ListScrollKey, useUiStore } from "@/lib/stores/ui";
import { invoke } from "@/lib/tauri/invoke";
import { callsOf, emit, fake } from "./fixtures/agent/store-harness";
import { NOW, summary } from "./fixtures/agent/summaries";
import { unmockedCommands } from "./setup";

// What a filter change does to the scroll of the Tags, Findings, Discussions and
// Sessions lists. Every list draws 200 rows, `keep-<n>` for an even n and `drop-<n>` for
// an odd one, so "keep" leaves 100 of them from first to last.

vi.mock("@/lib/settings/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settings/api")>()),
  loadSettings: vi.fn(),
}));
vi.mock("@/lib/git/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/api")>()),
  forgeStatus: vi.fn(),
  gitRemotes: vi.fn(),
  gitStatus: vi.fn(),
  gitListTags: vi.fn(),
  forgeReleaseList: vi.fn(),
  ghDiscussionCategories: vi.fn(),
  ghDiscussionList: vi.fn(),
  ghTokenScopes: vi.fn(),
}));
vi.mock(
  "@/features/agent/api",
  async () => (await import("./fixtures/agent/store-harness")).fakeApi,
);
// The findings reads call the backend directly.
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
const ROWS: Record<string, number> = { [A]: 200, [B]: 60 };

const ROW_PX = 32;
const BOX_TOP = 100;
const BOX_PX = 600;
/** The furthest A's 200 rows scroll. */
const DEEPEST = 200 * ROW_PX - BOX_PX;

const st = () => useUiStore.getState();
const titleOf = (n: number) => `${n % 2 === 0 ? "keep" : "drop"}-${n}`;

/** The numbers a read answers: a refresh puts `added` rows ahead of the first ones. */
let added = 0;
const numbersOf = (repo: string) => [
  ...Array.from({ length: added }, (_, i) => 1002 + 2 * i),
  ...Array.from({ length: ROWS[repo] ?? 0 }, (_, i) => i + 1),
];

/** A read whose answer the test supplies later. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
/** Holds every row read while set. */
let gate: ReturnType<typeof deferred<void>> | null = null;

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
  implemented: {} as ForgeImplemented,
};

const alert = (n: number): DependabotAlertOut => ({
  number: n,
  state: "open",
  packageName: "left-pad",
  ecosystem: "npm",
  manifestPath: "package.json",
  scope: null,
  severity: "high",
  summary: titleOf(n),
  description: "",
  ghsaId: `GHSA-${n}`,
  cveId: null,
  cvssScore: null,
  vulnerableVersionRange: null,
  firstPatchedVersion: null,
  htmlUrl: `https://github.com/owner/repo/security/dependabot/${n}`,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  relationship: null,
  cvss: [],
  references: [],
  cwes: [],
});

const discussion = (n: number): DiscussionInfo => ({
  number: n,
  title: titleOf(n),
  url: `https://github.com/owner/repo/discussions/${n}`,
  createdAt: "2026-01-01T00:00:00Z",
  isAnswered: false,
  closed: false,
  stateReason: null,
  categoryName: "General",
  categoryEmoji: "",
  author: "me",
  commentCount: 0,
  upvoteCount: 0,
  labels: [],
});

const sessionId = (repo: string, n: number) => `${repo}#${n}`;
/** Every session is over, so they all stand under Earlier. */
const session = (repo: string, n: number, title = titleOf(n)) =>
  summary(sessionId(repo, n), { repoPath: repo, title, settledAt: NOW });
const sendSessions = () =>
  emit({
    kind: "all",
    summaries: [A, B].flatMap((repo) =>
      numbersOf(repo).map((n) => session(repo, n)),
    ),
  });

interface ListCase {
  name: string;
  tab: ListScrollKey;
  placeholder: string | RegExp;
  panel: (repo: string) => ReactNode;
  /** `data-row` of A's row n. */
  rowId: (n: number) => string;
  /** Highlights A's row n. */
  select: (n: number) => void;
  /** Whether "KEEP" is another filter than "keep". */
  caseCounts?: boolean;
  /** Pushes the rows; every other list reads them through its queries. */
  push?: () => void;
}

const TAGS: ListCase = {
  name: "Tags",
  tab: "tags",
  placeholder: "Filter tags",
  panel: (repo) => <TagsPanel repoPath={repo} />,
  rowId: titleOf,
  select: (n) => useUiStore.setState({ selectedTag: { tag: titleOf(n) } }),
};
const FINDINGS: ListCase = {
  name: "Findings",
  tab: "findings",
  placeholder: /^Filter by package/,
  panel: (repo) => <FindingsPanel repoPath={repo} active />,
  rowId: (n) => `alert-${n}`,
  select: (n) =>
    useUiStore.setState({ selectedFinding: { type: "alert", number: n } }),
};
const DISCUSSIONS: ListCase = {
  name: "Discussions",
  tab: "discussions",
  placeholder: /^Search by title/,
  panel: (repo) => <DiscussionsPanel repoPath={repo} />,
  rowId: String,
  select: (n) => useUiStore.setState({ selectedDiscussion: { number: n } }),
};
const SESSIONS: ListCase = {
  name: "Sessions",
  tab: "agent",
  placeholder: "Search sessions",
  panel: (repo) => <AgentSidebar repoPath={repo} />,
  rowId: (n) => sessionId(A, n),
  select: (n) => useAgentStore.setState({ activeId: sessionId(A, n) }),
  caseCounts: true,
  push: sendSessions,
};

// ── Layout ───────────────────────────────────────────────────────────────────
// jsdom lays nothing out. A scroller is a 600 px box over its rows, 32 px each, and its
// offset clamps to them as a browser's does. `writes` holds every offset written.

const SCROLLER =
  '[data-slot="scroll-area-viewport"], [role="group"][aria-label="Sessions"]';
const offsets = new WeakMap<Element, number>();
let writes: number[] = [];

const rowsIn = (el: Element) => [...el.querySelectorAll("[data-row]")];
const rangeOf = (el: Element) =>
  Math.max(0, rowsIn(el).length * ROW_PX - BOX_PX);
/** A row's place in its list, or null for any other element. */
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
  define(HTMLElement.prototype, "offsetTop", {
    get(this: HTMLElement) {
      return rowTop(this) ?? 0;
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

const scroller = () => {
  const el = document.querySelector<HTMLElement>(SCROLLER);
  if (!el) throw new Error("no scroller");
  return el;
};
const drawn = (count: number) =>
  waitFor(() => expect(rowsIn(scroller())).toHaveLength(count));
const rowOf = (id: string) =>
  scroller().querySelector(`[data-row="${CSS.escape(id)}"]`);

/** Scrolls as the user does, and starts a new list of writes. */
function userScroll(top: number) {
  scroller().scrollTop = top;
  fireEvent.scroll(scroller());
  writes = [];
}
const type = (list: ListCase, text: string) =>
  fireEvent.change(screen.getByPlaceholderText(list.placeholder), {
    target: { value: text },
  });

/** Lets what is already answered land, and the reads behind it. */
async function ticks(n = 6) {
  for (let i = 0; i < n; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
}

function expectTop(list: ListCase) {
  expect(scroller().scrollTop).toBe(0);
  expect(st().listScroll[list.tab]).toBe(0);
}
/** A's row n is whole inside the list's box, and the store holds that offset. */
function expectInView(list: ListCase, n: number) {
  const row = rowOf(list.rowId(n));
  if (!row) throw new Error(`row ${n} isn't drawn`);
  const { top, bottom } = row.getBoundingClientRect();
  expect(top).toBeGreaterThanOrEqual(BOX_TOP);
  expect(bottom).toBeLessThanOrEqual(BOX_TOP + BOX_PX);
  expect(st().listScroll[list.tab]).toBe(scroller().scrollTop);
}

/** Renders the list under the store's live path, as RepositoryView passes it. */
function renderList(list: ListCase) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  function Live() {
    const repo = useUiStore((s) => s.repoPath) ?? "";
    return <>{list.panel(repo)}</>;
  }
  // createElement, since the lone-activity-boundary guard targets JSX tab panels.
  const tree = (mode: "visible" | "hidden") => (
    <QueryClientProvider client={client}>
      {createElement(Activity, { mode, children: <Live /> })}
    </QueryClientProvider>
  );
  const { rerender } = render(tree("visible"));
  if (gate === null) act(() => list.push?.());
  return {
    client,
    hide: () => rerender(tree("hidden")),
    show: () => rerender(tree("visible")),
  };
}

/** The list with A's rows drawn, scrolled as far down as it goes. */
async function scrolledDown(list: ListCase, highlighted?: number) {
  if (highlighted !== undefined) list.select(highlighted);
  const r = renderList(list);
  await drawn(200);
  userScroll(DEEPEST);
  expect(st().listScroll[list.tab]).toBe(DEEPEST);
  return r;
}

let restoreShims: () => void = () => undefined;
beforeEach(() => {
  vi.clearAllMocks();
  __resetListScrollForTests();
  added = 0;
  gate = null;
  writes = [];
  fake.calls.length = 0;
  useAgentStore.setState({ activeId: null, importState: null });
  useUiStore.setState({ view: "repo", repoPath: A });
  const read = async <T,>(rows: () => T) => {
    await gate?.promise;
    return rows();
  };
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS);
  vi.mocked(forgeStatus).mockResolvedValue(STATUS);
  vi.mocked(gitRemotes).mockResolvedValue(["origin"]);
  vi.mocked(gitStatus).mockResolvedValue({
    branch: null,
    entries: [],
  } as unknown as Awaited<ReturnType<typeof gitStatus>>);
  vi.mocked(ghTokenScopes).mockResolvedValue({
    scopes: ["repo"],
    classic: true,
  });
  vi.mocked(forgeReleaseList).mockResolvedValue([]);
  vi.mocked(gitListTags).mockImplementation((repo) =>
    read(() =>
      numbersOf(repo).map((n) => ({
        name: titleOf(n),
        target: "a".repeat(40),
        date: "2026-01-01T00:00:00Z",
        annotated: false,
        subject: "",
      })),
    ),
  );
  vi.mocked(ghDiscussionCategories).mockResolvedValue({
    repoId: "R_1",
    hasDiscussionsEnabled: true,
    categories: [
      { id: "ideas", name: "Ideas", emoji: "", isAnswerable: false },
    ],
  });
  vi.mocked(ghDiscussionList).mockImplementation((repo) =>
    read(() => numbersOf(repo).map(discussion)),
  );
  const off = { availability: "notEnabled", detail: null, truncated: false };
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    switch (cmd) {
      case "gh_dependabot_alerts":
        return read(() => ({
          availability: "available",
          detail: null,
          alerts: numbersOf((args as { repoPath: string }).repoPath).map(alert),
          truncated: false,
        }));
      case "gh_code_scanning_alerts":
      case "gh_secret_scanning_alerts":
        return { ...off, alerts: [] };
      case "gh_repo_advisories":
        return { ...off, advisories: [] };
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
  restoreShims();
  __resetRepoPlacesForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
});

describe.each([TAGS, FINDINGS, DISCUSSIONS, SESSIONS])(
  "a filter change in the $name list",
  (list) => {
    it("goes to the top with no highlighted row", async () => {
      await scrolledDown(list);
      type(list, "keep");
      await drawn(100);
      expectTop(list);
    });

    it("keeps a highlighted row that still matches in view", async () => {
      await scrolledDown(list, 50);
      type(list, "keep");
      await drawn(100);
      expectInView(list, 50);
      expect(writes).toHaveLength(1);
      expect(writes).not.toContain(0);
    });

    it("goes to the top when it hides the highlighted row", async () => {
      await scrolledDown(list, 151);
      type(list, "keep");
      await drawn(100);
      expectTop(list);
    });

    it("moves nothing when a refresh changes the rows", async () => {
      const { client } = await scrolledDown(list, 2);
      type(list, "keep");
      userScroll(1500);
      added = 5;
      await act(() => client.invalidateQueries({ queryKey: ["repo", A] }));
      act(() => list.push?.());
      await drawn(105);
      expect(writes).toEqual([]);
      expect(scroller().scrollTop).toBe(1500);
    });

    it("moves nothing on a hide and a show", async () => {
      const { hide, show } = await scrolledDown(list, 2);
      type(list, "keep");
      userScroll(1500);
      hide();
      show();
      await ticks();
      expect(writes).toEqual([]);
      expect(scroller().scrollTop).toBe(1500);
    });

    it("leaves each repository its own offset", async () => {
      await scrolledDown(list, 2);
      type(list, "keep");
      await drawn(100);
      userScroll(1500);
      act(() => st().openRepo({ root: B, name: B }));
      await drawn(60);
      type(list, "drop");
      await drawn(30);
      userScroll(20);
      act(() => st().openRepo({ root: A, name: A }));
      await drawn(100);
      await waitFor(() => expect(writes).toEqual([1500]));
      await ticks();
      expect(writes).toEqual([1500]);
      expect(st().listScroll[list.tab]).toBe(1500);
    });

    it("moves nothing for a space at the end", async () => {
      await scrolledDown(list, 2);
      type(list, "keep");
      userScroll(1500);
      type(list, "keep ");
      expect(writes).toEqual([]);
    });

    it(`moves ${list.caseCounts ? "" : "nothing "}for another letter case`, async () => {
      await scrolledDown(list);
      type(list, "keep");
      userScroll(1500);
      type(list, "KEEP");
      expect(writes).toEqual(list.caseCounts ? [0] : []);
    });

    it("typed before the rows are there shows the highlighted row once they are", async () => {
      gate = deferred<void>();
      // The session list says that it loads until its first event.
      useAgentStore.setState({ listState: "loading", summaries: {} });
      list.select(150);
      renderList(list);
      await ticks();
      expect(rowsIn(scroller())).toEqual([]);
      // Typing is the user's gesture, which settles the visit ahead of the rows.
      fireEvent.keyDown(scroller(), { key: "k" });
      type(list, "keep");
      expect(writes).toEqual([0]);
      await act(async () => gate?.resolve());
      act(() => list.push?.());
      await drawn(100);
      expectInView(list, 150);
    });
  },
);

describe("a category picked in the Discussions list", () => {
  const pickIdeas = () =>
    act(() => st().patchListFilters(A, { discussionsCategory: "ideas" }));

  it.each([
    ["the top", undefined],
    ["the highlighted row", 50],
  ])("waits for its own rows, then goes once to %s", async (_, highlighted) => {
    await scrolledDown(DISCUSSIONS, highlighted);
    gate = deferred<void>();
    pickIdeas();
    await ticks();
    // The previous category's rows, which hold the place.
    await drawn(200);
    expect(writes).toEqual([]);
    expect(scroller().scrollTop).toBe(DEEPEST);

    added = 5;
    await act(async () => gate?.resolve());
    await drawn(205);
    await ticks();
    expect(writes).toHaveLength(1);
    if (highlighted === undefined) expectTop(DISCUSSIONS);
    else expectInView(DISCUSSIONS, highlighted);
  });

  it("goes to the top over loading rows, then shows a highlighted row that lands", async () => {
    gate = deferred<void>();
    DISCUSSIONS.select(150);
    renderList(DISCUSSIONS);
    await ticks();
    fireEvent.keyDown(scroller(), { key: "ArrowDown" });
    pickIdeas();
    expect(rowsIn(scroller())).toEqual([]);
    expect(writes).toEqual([0]);
    await act(async () => gate?.resolve());
    await drawn(200);
    expectInView(DISCUSSIONS, 150);
  });
});

/** The first page fills its limit of 100, so Load more shows. */
const pageDiscussions = () =>
  vi
    .mocked(ghDiscussionList)
    .mockImplementation(async (_repo, _category, limit) => {
      await gate?.promise;
      return numbersOf(A).slice(0, limit).map(discussion);
    });

it("a text filter in the Discussions list shows a highlighted row that is listed while a bigger page loads", async () => {
  pageDiscussions();
  DISCUSSIONS.select(80);
  renderList(DISCUSSIONS);
  await drawn(100);
  userScroll(0);
  gate = deferred<void>();
  fireEvent.click(screen.getByText("Load 100 more"));
  await ticks();
  type(DISCUSSIONS, "keep");
  await drawn(50);
  expect(writes).toEqual([40 * ROW_PX - BOX_PX]);
  expectInView(DISCUSSIONS, 80);
});

it("a text filter in the Discussions list moves it while a bigger page loads", async () => {
  pageDiscussions();
  renderList(DISCUSSIONS);
  await drawn(100);
  userScroll(100 * ROW_PX - BOX_PX);
  gate = deferred<void>();
  fireEvent.click(screen.getByText("Load 100 more"));
  await ticks();
  screen.getByText("Loading…");
  expect(writes).toEqual([]);

  type(DISCUSSIONS, "keep");
  await drawn(50);
  expectTop(DISCUSSIONS);
  await act(async () => gate?.resolve());
  await drawn(100);
  await ticks();
  expect(writes).toEqual([0]);
});

it("a filter in the Tags list shows a highlighted draft release that lands after the tags", async () => {
  const releases = deferred<Awaited<ReturnType<typeof forgeReleaseList>>>();
  vi.mocked(forgeStatus).mockResolvedValue({
    ...STATUS,
    capabilities: { ...STATUS.capabilities, releases: true },
    implemented: { releases: true } as ForgeImplemented,
  } as ForgeStatus);
  vi.mocked(forgeReleaseList).mockReturnValue(releases.promise);
  useUiStore.setState({ selectedTag: { tag: "keep-draft" } });
  await scrolledDown(TAGS);
  await waitFor(() => expect(forgeReleaseList).toHaveBeenCalled());
  type(TAGS, "keep");
  await drawn(100);
  expectTop(TAGS);
  await act(async () =>
    releases.resolve([
      {
        tagName: "keep-draft",
        name: "",
        isDraft: true,
        isPrerelease: false,
        isLatest: false,
        publishedAt: "",
      },
    ]),
  );
  await drawn(101);
  const box = rowOf("keep-draft")?.getBoundingClientRect();
  expect(box?.top).toBeGreaterThanOrEqual(BOX_TOP);
  expect(box?.bottom).toBeLessThanOrEqual(BOX_TOP + BOX_PX);
  expect(st().listScroll.tags).toBe(scroller().scrollTop);
});

describe("a text filter typed while an earlier probe is still out", () => {
  it.each(["the forge status", "the categories"])(
    "shows the highlighted discussion that lands after %s",
    async (what) => {
      const answer = deferred<void>();
      const held = <T,>(value: T) => answer.promise.then(() => value);
      if (what === "the forge status")
        vi.mocked(forgeStatus).mockReturnValue(held(STATUS));
      else
        vi.mocked(ghDiscussionCategories).mockReturnValue(
          held({ repoId: "R_1", hasDiscussionsEnabled: true, categories: [] }),
        );
      DISCUSSIONS.select(150);
      renderList(DISCUSSIONS);
      await ticks();
      fireEvent.keyDown(scroller(), { key: "k" });
      type(DISCUSSIONS, "keep");
      expect(writes).toEqual([0]);
      await act(async () => answer.resolve());
      await drawn(100);
      await ticks();
      expectInView(DISCUSSIONS, 150);
    },
  );

  it("shows the highlighted draft release that lands after the forge status", async () => {
    const probe = deferred<ForgeStatus>();
    vi.mocked(forgeStatus).mockReturnValue(probe.promise);
    vi.mocked(forgeReleaseList).mockResolvedValue([
      {
        tagName: "keep-draft",
        name: "",
        isDraft: true,
        isPrerelease: false,
        isLatest: false,
        publishedAt: "",
      },
    ]);
    useUiStore.setState({ selectedTag: { tag: "keep-draft" } });
    await scrolledDown(TAGS);
    type(TAGS, "keep");
    await drawn(100);
    expectTop(TAGS);
    await act(async () =>
      probe.resolve({
        ...STATUS,
        capabilities: { ...STATUS.capabilities, releases: true },
        implemented: { releases: true } as ForgeImplemented,
      } as ForgeStatus),
    );
    await drawn(101);
    await ticks();
    expect(scroller().scrollTop).toBe(101 * ROW_PX - BOX_PX);
    expect(st().listScroll.tags).toBe(scroller().scrollTop);
  });
});

describe("the stored category of the Discussions list", () => {
  it("moves at once when the pick's read is parked offline", async () => {
    await scrolledDown(DISCUSSIONS);
    onlineManager.setOnline(false);
    act(() => st().patchListFilters(A, { discussionsCategory: "ideas" }));
    await drawn(200);
    expectTop(DISCUSSIONS);
  });

  it("goes to the top offline, then shows the highlighted row once its rows land", async () => {
    await scrolledDown(DISCUSSIONS, 150);
    act(() => onlineManager.setOnline(false));
    act(() => st().patchListFilters(A, { discussionsCategory: "ideas" }));
    await ticks();
    await drawn(200);
    expectTop(DISCUSSIONS);
    added = 5;
    await act(async () => onlineManager.setOnline(true));
    await drawn(205);
    await ticks();
    expectInView(DISCUSSIONS, 150);
  });

  it("stays at the top once back online when its rows lack the highlighted one", async () => {
    await scrolledDown(DISCUSSIONS, 150);
    act(() => onlineManager.setOnline(false));
    act(() => st().patchListFilters(A, { discussionsCategory: "ideas" }));
    await ticks();
    expectTop(DISCUSSIONS);
    vi.mocked(ghDiscussionList).mockResolvedValue(
      numbersOf(A)
        .filter((n) => n !== 150)
        .map(discussion),
    );
    await act(async () => onlineManager.setOnline(true));
    await drawn(199);
    await ticks();
    expectTop(DISCUSSIONS);
  });

  it("restores the offset when the repository no longer has it", async () => {
    useUiStore.setState({
      listFilters: { ...st().listFilters, discussionsCategory: "gone" },
      listScroll: { discussions: 1500 },
    });
    renderList(DISCUSSIONS);
    await drawn(200);
    await waitFor(() => expect(writes).toEqual([1500]));
    await ticks();
    expect(writes).toEqual([1500]);
  });
});

describe("the conversation search of the Sessions list", () => {
  const asked = () =>
    waitFor(() => expect(callsOf("searchSessions")).toHaveLength(1));
  const answer = (...found: number[]) =>
    act(() =>
      callsOf("searchSessions")[0].resolve(found.map((n) => sessionId(A, n))),
    );
  const searching = () => screen.getByText("Searching the conversations…");

  it.each([
    ["no rows", [], 100],
    ["other rows", [31, 33], 102],
  ])(
    "holds no move, and an answer with %s makes none",
    async (_, found, rows) => {
      await scrolledDown(SESSIONS, 151);
      type(SESSIONS, "keep");
      searching();
      expectTop(SESSIONS);
      expect(writes).toEqual([0]);
      await asked();
      await answer(...found);
      await drawn(rows);
      await ticks();
      expect(writes).toEqual([0]);
    },
  );

  it("shows the open session once the answer brings its row", async () => {
    await scrolledDown(SESSIONS, 151);
    type(SESSIONS, "keep");
    expectTop(SESSIONS);
    await asked();
    await answer(151);
    await drawn(101);
    expectInView(SESSIONS, 151);
    expect(scroller().scrollTop).toBeGreaterThan(0);

    writes = [];
    act(() => SESSIONS.select(2));
    act(() => useAgentStore.setState({ activeId: null }));
    act(() =>
      emit({
        kind: "upserted",
        summary: session(A, 2, "keep-2 renamed"),
      }),
    );
    await ticks();
    expect(writes).toEqual([]);
  });

  it("leaves a user who scrolled away before the answer where they are", async () => {
    await scrolledDown(SESSIONS, 151);
    type(SESSIONS, "keep");
    await asked();
    userScroll(40);
    await answer(151);
    await drawn(101);
    await ticks();
    expect(writes).toEqual([]);
    expect(scroller().scrollTop).toBe(40);
  });

  it("moves nothing after a return under a stored search", async () => {
    SESSIONS.select(151);
    useUiStore.setState({
      listFilters: { ...st().listFilters, sessionsSearch: "keep" },
      listScroll: { agent: 1500 },
    });
    renderList(SESSIONS);
    await drawn(100);
    await waitFor(() => expect(writes).toEqual([1500]));
    await asked();
    await answer(151);
    await drawn(101);
    await ticks();
    expect(writes).toEqual([1500]);
    expect(st().listScroll.agent).toBe(1500);
  });
});

describe("the Sessions list", () => {
  it("moves nothing when Earlier folds and unfolds", async () => {
    await scrolledDown(SESSIONS, 2);
    const earlier = screen.getByRole("button", { name: /^Earlier/ });
    fireEvent.click(earlier);
    await drawn(1);
    fireEvent.click(earlier);
    await drawn(200);
    expect(writes).toEqual([]);
  });

  it("goes to the top while an import holds the row under the pointer", async () => {
    await scrolledDown(SESSIONS);
    type(SESSIONS, "keep");
    act(() =>
      useAgentStore.setState({
        importState: {
          running: true,
          stopped: false,
          failed: 0,
          unreadable: [],
        },
      }),
    );
    userScroll(1500);
    const row = rowOf(sessionId(A, 100));
    if (!row) throw new Error("no row under the pointer");
    fireEvent.pointerOver(row, { pointerType: "mouse" });
    type(SESSIONS, "");
    await drawn(200);
    expectTop(SESSIONS);
  });
});
