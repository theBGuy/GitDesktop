import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteLens } from "@/lib/git/types";
import type { RepoTabEntry, RetargetPlan } from "@/lib/repo-tabs/store";
import {
  __resetNavHistoryForTests,
  type BoardAnchor,
  currentEntry,
  currentSegment,
  NAV_HISTORY_CAP,
  NAV_SELECTION_FIELDS,
  NAV_SELECTION_KEYS,
  type NavHistory,
  type NavSelectionKey,
  registerNavAnchorProvider,
  registerNavLensHooks,
  registerNavLensReader,
  seedHistory,
} from "@/lib/stores/nav-history";
import {
  __resetRepoPlacesForTests,
  type RepointedPlaces,
  takeRepoPlace,
} from "@/lib/stores/repo-place";
import {
  DEFAULT_LIST_FILTERS,
  type FindingsLimits,
  type ListFilters,
  type UiState,
  useUiStore,
} from "@/lib/stores/ui";

// The tab-memory wiring in the ui store's eight repository writers: what a leave saves,
// what a plain return or a targeted landing restores, and what stays exactly as it is
// for a repository without a tab. jsdom has no View Transitions API, so every
// navigator applies synchronously; the deferred cases live in repo-place-transition.

const tabMock = vi.hoisted(() => ({
  listeners: new Set<(tabs: readonly RepoTabEntry[]) => void>(),
  lookup: (_path: string): RepoTabEntry | null | undefined => null,
}));
vi.mock("@/lib/repo-tabs/store", () => ({
  tabForPath: (path: string | null) =>
    path === null ? null : tabMock.lookup(path),
  onRepoTabsChange: (listener: (tabs: readonly RepoTabEntry[]) => void) => {
    tabMock.listeners.add(listener);
    return () => {
      tabMock.listeners.delete(listener);
    };
  },
}));
// Paths compare case-insensitively only where `isWindows || isMac`; jsdom reports
// neither, so the letter-case rows turn it on through this switch.
const platform = vi.hoisted(() => ({ foldCase: false }));
vi.mock("@/lib/hotkeys/binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hotkeys/binding")>()),
  get isWindows() {
    return platform.foldCase;
  },
}));

const A = "C:/repos/alpha";
const A_SLASHED = "C:\\repos\\alpha";
const A_CASED = "C:/Repos/Alpha";
const A2 = "C:/worktrees/alpha-2";
const B = "C:/repos/beta";
const U = "C:/repos/untabbed";

const IDENTITY: Record<string, string> = {
  "c:/repos/alpha": "alpha",
  "c:/worktrees/alpha-2": "alpha",
  "c:/repos/beta": "beta",
};
/** Two tabbed repositories (alpha with a second checkout), the rest untabbed. */
function tabbed(path: string): RepoTabEntry | null {
  const identity = IDENTITY[path.replaceAll("\\", "/").toLowerCase()];
  return identity ? ({ identity, path, name: identity } as RepoTabEntry) : null;
}
function deliver(identities: readonly string[]) {
  const tabs = identities.map(
    (identity) =>
      ({ identity, path: identity, name: identity }) as RepoTabEntry,
  );
  for (const listener of [...tabMock.listeners]) listener(tabs);
}

const st = () => useUiStore.getState();
const pr = (n: number) => ({ kind: "remote" as const, id: String(n) });
const issue = (n: number) => ({ kind: "remote" as const, id: String(n) });
const card = (itemId: string): BoardAnchor => ({
  projectId: "p1",
  viewId: "v1",
  itemId,
  showArchived: false,
});

const SELECTIONS: Pick<UiState, NavSelectionKey> = {
  compareBranch: "feature",
  selectedPr: pr(7),
  selectedIssue: issue(5),
  selectedDiscussion: { number: 9 },
  selectedRunId: 42,
  selectedFinding: { type: "alert", number: 5 },
  selectedTag: { tag: "v1.0" },
  selectedTodo: { path: "src/a.ts", line: 3, marker: "TODO", text: "fix" },
  selectedFile: { path: "a.ts", staged: false, untracked: false },
  selectedCommitHash: "abc123",
  compareCommitHash: "def456",
};
const LIMITS = Object.fromEntries(
  Object.entries(useUiStore.getInitialState().findingsLimits).map(([k, v]) => [
    k,
    v * 2,
  ]),
) as unknown as FindingsLimits;
/** Every list filter off its default, the values named by `tag`. Built over the default's
 *  keys, so a key it has no value for fails the build instead of going uncovered. */
function listFiltersFor(tag: string): ListFilters {
  const picks: Partial<Record<keyof ListFilters, unknown>> = {
    prState: "merged",
    issueState: "closed",
    discussionsCategory: `${tag}-category`,
    actionsFacets: { status: `${tag}-status`, branch: { current: true } },
    changesKinds: ["new", "deleted"],
    todoMarkersOff: ["HACK", "XXX"],
    prLimit: 200,
    issueLimit: 300,
    discussionsLimit: 200,
  };
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(
    DEFAULT_LIST_FILTERS,
  ) as (keyof ListFilters)[]) {
    const fallback = DEFAULT_LIST_FILTERS[key];
    let value = picks[key];
    if (value === undefined && typeof fallback === "string")
      value = `${tag} ${key}`;
    if (value === undefined && typeof fallback === "boolean") value = !fallback;
    if (value === undefined && Array.isArray(fallback))
      value = [`${tag}-${key}-1`, `${tag}-${key}-2`];
    if (
      value === undefined ||
      JSON.stringify(value) === JSON.stringify(fallback)
    )
      throw new Error(`listFiltersFor has no non-default value for ${key}`);
    out[key] = value;
  }
  return out as unknown as ListFilters;
}
const LISTS = listFiltersFor("alpha");
/** The list state alpha's tab kept for a repository it was re-pointed off. */
const REPOINTED: RepointedPlaces = {
  "c:/repos/gamma": {
    path: "C:/repos/gamma",
    findingsLimits: LIMITS,
    listFilters: listFiltersFor("gamma"),
    listScroll: { pulls: 9 },
  },
};
/** Alpha's tab's sidebar list offsets. */
const SCROLL_A = Object.freeze({ pulls: 300, history: 40 });

let lensOf: Record<string, RemoteLens | null> = {};

function enter(root: string) {
  st().openRepo({ root, name: root.split(/[\\/]/).pop() ?? root });
}
/** Alpha (or `root`) on three stops, the last on Issues, every place field set. */
function buildPlace(root = A) {
  enter(root);
  st().setRepoTab("history");
  st().setRepoTab("issues");
  useUiStore.setState({
    ...SELECTIONS,
    findingsLimits: LIMITS,
    listFilters: LISTS,
    listScroll: SCROLL_A,
    repointedPlaces: REPOINTED,
  });
}
function placeOf(s: UiState = st()): Record<string, unknown> {
  const selection: Record<string, unknown> = {};
  for (const key of NAV_SELECTION_KEYS) selection[key] = s[key];
  return {
    repoTab: s.repoTab,
    findingsLimits: s.findingsLimits,
    listFilters: s.listFilters,
    listScroll: s.listScroll,
    repointedPlaces: s.repointedPlaces,
    navHistory: s.navHistory,
    ...selection,
  };
}
/** `trail` with its current entry's selection read from `state`. */
function showing(
  trail: NavHistory,
  state: Record<string, unknown>,
): NavHistory {
  const segments = trail.segments.map((seg, n) =>
    n !== trail.segment
      ? seg
      : {
          ...seg,
          entries: seg.entries.map((e, i) =>
            i !== trail.index
              ? e
              : {
                  ...e,
                  selection: Object.fromEntries(
                    Object.keys(e.selection).map((k) => [k, state[k]]),
                  ),
                },
          ),
        },
  );
  return { ...trail, segments };
}
/** Every non-function state key, for "exactly today's state" comparisons. */
function stateOf(): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(st()).filter(([, v]) => typeof v !== "function"),
  );
}
function resetAll() {
  useUiStore.setState(useUiStore.getInitialState(), true);
  __resetNavHistoryForTests();
  __resetRepoPlacesForTests();
  lensOf = {};
  registerNavLensReader((repoPath) => lensOf[repoPath] ?? null);
}
/** The script with the tabs as mocked, then again with no repository tabbed. */
function againstToday(script: () => void) {
  script();
  const withTabs = stateOf();
  resetAll();
  tabMock.lookup = () => null;
  script();
  const today = stateOf();
  tabMock.lookup = tabbed;
  return { withTabs, today };
}

beforeEach(() => {
  resetAll();
  tabMock.lookup = tabbed;
  platform.foldCase = false;
});
afterEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  __resetNavHistoryForTests();
  __resetRepoPlacesForTests();
});

const PLACE_KEYS = [
  "compareBranch",
  "selectedPr",
  "selectedIssue",
  "selectedDiscussion",
  "selectedRunId",
  "selectedFinding",
  "findingsLimits",
  "listFilters",
  "repointedPlaces",
  "selectedTag",
  "selectedTodo",
  "selectedFile",
  "selectedCommitHash",
  "compareCommitHash",
  "navHistory",
] as const;
const TRANSIENT_KEYS = [
  "commitPicks",
  "localPrCreate",
  "forgePrCreate",
  "commitDialogOpen",
  "pendingPrSection",
  "pendingReviewId",
  "pendingPrAlign",
  "pendingIssueAlign",
  "pendingIssueDraft",
  "pendingCreate",
  "repoSettingsRequest",
  "commitTitle",
  "commitBody",
  "commitCoAuthors",
  "commitAiGenerated",
  "amendingHash",
  "amendingBranch",
  "commitSkipHooks",
  "draftOnDetachedHead",
  "activeDraftKey",
  "draftKeyRemaps",
  "boardReturn",
] as const;

describe("AC2: the reset is closed and classed", () => {
  it("an untabbed open resets exactly the 37 fields beside the landing's own", () => {
    expect(PLACE_KEYS.length + TRANSIENT_KEYS.length).toBe(37);
    expect(
      PLACE_KEYS.filter((k) =>
        (TRANSIENT_KEYS as readonly string[]).includes(k),
      ),
    ).toEqual([]);
    tabMock.lookup = () => null;
    enter(B);
    const init = useUiStore.getInitialState() as unknown as Record<
      string,
      unknown
    >;
    const differing: Record<string, unknown> = {};
    for (const key of [...PLACE_KEYS, ...TRANSIENT_KEYS]) {
      if (key === "navHistory") continue;
      const v = init[key];
      if (v === null) differing[key] = { marker: key };
      else if (typeof v === "string") differing[key] = `${v}x`;
      else if (typeof v === "boolean") differing[key] = !v;
      else if (Array.isArray(v)) differing[key] = ["x"];
      else differing[key] = { ...(v as object), marker: 1 };
    }
    differing.boardReturn = { anchor: card("c"), epoch: 1 };
    useUiStore.setState({
      ...(differing as Partial<UiState>),
      repoTab: "history",
      view: "settings",
      previousView: "welcome",
    });
    const before = stateOf();
    enter(U);
    const after = stateOf();
    for (const key of [...PLACE_KEYS, ...TRANSIENT_KEYS]) {
      if (key === "navHistory") continue;
      expect(after[key], key).toEqual(init[key]);
    }
    expect(st().navHistory).toEqual(seedHistory(st()));
    const changed = Object.keys(after).filter(
      (k) => !Object.is(after[k], before[k]),
    );
    expect(changed.sort()).toEqual(
      [
        ...PLACE_KEYS,
        ...TRANSIENT_KEYS,
        "view",
        "previousView",
        "repoPath",
        "repoName",
        "repoTab",
        "interactionEpoch",
        "repoVisit",
      ].sort(),
    );
  });
});

describe("AC1: untabbed landings read the board provider as today", () => {
  it("a plain open and an uncarried landing read it 0 times, a carried one once", () => {
    tabMock.lookup = () => null;
    const provider = vi.fn(() => card("c"));
    registerNavAnchorProvider("projects", provider);
    enter(A);
    st().setRepoTab("projects");
    provider.mockClear();
    enter(B);
    expect(provider).toHaveBeenCalledTimes(0);
    st().setRepoTab("projects");
    provider.mockClear();
    st().openRun({ repoPath: U, repoName: "u", runId: 1 });
    expect(provider).toHaveBeenCalledTimes(0);
    st().setRepoTab("projects");
    provider.mockClear();
    st().openRun({ repoPath: A, repoName: "a", runId: 1, carryHistory: true });
    expect(provider).toHaveBeenCalledTimes(1);
  });
});

/** Each leave route, from alpha with its place built; every row returns by openRepo. */
const LEAVES: Record<string, { arrive: () => void; leave: () => void }> = {
  openRepo: { arrive: () => buildPlace(), leave: () => enter(U) },
  closeRepo: { arrive: () => buildPlace(), leave: () => st().closeRepo() },
  openPr: {
    arrive: () => buildPlace(),
    leave: () =>
      st().openPr({
        kind: "remote",
        repoPath: U,
        repoName: "u",
        ref: "1",
        section: null,
      }),
  },
  openIssue: {
    arrive: () => buildPlace(),
    leave: () => st().openIssue({ repoPath: U, repoName: "u", number: 1 }),
  },
  openRun: {
    arrive: () => buildPlace(),
    leave: () => st().openRun({ repoPath: U, repoName: "u", runId: 1 }),
  },
  openAgentTab: {
    arrive: () => buildPlace(),
    leave: () => st().openAgentTab({ repoPath: U, repoName: "u" }),
  },
  openRepoView: {
    arrive: () => buildPlace(),
    leave: () => st().openRepoView({ repoPath: U, repoName: "u" }),
  },
  goBack: {
    arrive: () => {
      enter(U);
      st().openRepoView({
        repoPath: A,
        repoName: "alpha",
        tab: "issues",
        carryHistory: true,
      });
      useUiStore.setState({
        ...SELECTIONS,
        findingsLimits: LIMITS,
        listFilters: LISTS,
        listScroll: SCROLL_A,
        repointedPlaces: REPOINTED,
      });
    },
    leave: () => st().goBack(),
  },
  goForward: {
    arrive: () => {
      buildPlace();
      st().openRepoView({ repoPath: U, repoName: "u", carryHistory: true });
      st().goBack();
    },
    leave: () => st().goForward(),
  },
};

describe("AC3: a plain return restores the place it was left in", () => {
  it.each(Object.keys(LEAVES))("left by %s", (route) => {
    const { arrive, leave } = LEAVES[route];
    arrive();
    expect(st().repoPath).toBe(A);
    const left = placeOf();
    leave();
    expect(st().repoPath).not.toBe(A);
    enter(A);
    expect(placeOf()).toEqual(left);
    expect(st().pendingPrAlign).toBe(false);
    expect(st().boardReturn).toBeNull();
    expect(takeRepoPlace("alpha")).toBeNull();
  });

  it.each(Object.keys(LEAVES))(
    "left by %s, untabbed: today's reset",
    (route) => {
      tabMock.lookup = () => null;
      const { arrive, leave } = LEAVES[route];
      arrive();
      leave();
      enter(A);
      expect(st().repoTab).toBe("changes");
      expect(st().selectedIssue).toBeNull();
      expect(st().selectedTag).toBeNull();
      expect(st().navHistory).toEqual(seedHistory(st()));
    },
  );

  it("Back from the restored stop lands the stop before it", () => {
    buildPlace();
    enter(U);
    enter(A);
    st().goBack();
    expect(st().repoPath).toBe(A);
    expect(st().repoTab).toBe("history");
  });

  it("a return under the other slash direction restores and re-spells the trail", () => {
    buildPlace();
    const left = placeOf();
    enter(U);
    enter(A_SLASHED);
    expect(st().repoPath).toBe(A_SLASHED);
    expect(st().selectedIssue).toEqual(left.selectedIssue);
    expect(st().repoTab).toBe("issues");
    const paths = st().navHistory.segments.map((s) => s.repoPath);
    expect(paths).toEqual([A_SLASHED]);
    expect(currentSegment(st().navHistory)?.entries).toHaveLength(3);
    st().goBack();
    expect(st().repoPath).toBe(A_SLASHED);
    expect(st().repoTab).toBe("history");
  });

  it("a return under another letter case restores where paths fold case", () => {
    platform.foldCase = true;
    buildPlace();
    enter(U);
    enter(A_CASED);
    expect(st().selectedIssue).toEqual(issue(5));
    expect(st().navHistory.segments.map((s) => s.repoPath)).toEqual([A_CASED]);
    st().goBack();
    expect(st().repoTab).toBe("history");
  });

  it("a letter-case variant is another folder where paths are case-sensitive", () => {
    buildPlace();
    enter(U);
    enter(A_CASED);
    expect(st().repoTab).toBe("changes");
    expect(st().selectedIssue).toBeNull();
    expect(st().navHistory).toEqual(seedHistory(st()));
  });

  it("a trail at the cap comes back whole and Back steps inside it", () => {
    enter(A);
    for (let i = 0; i < NAV_HISTORY_CAP + 10; i++) {
      st().setRepoTab(i % 2 === 0 ? "history" : "issues");
    }
    useUiStore.setState({ ...SELECTIONS, findingsLimits: LIMITS });
    const stops = (s: UiState) =>
      s.navHistory.segments.reduce((n, seg) => n + seg.entries.length, 0);
    expect(stops(st())).toBe(NAV_HISTORY_CAP);
    const left = placeOf();
    enter(U);
    enter(A);
    expect(placeOf()).toEqual(left);
    expect(stops(st())).toBe(NAV_HISTORY_CAP);
    st().goBack();
    expect(st().repoPath).toBe(A);
    expect(st().repoTab).toBe("history");
    expect(st().navHistory.index).toBe(NAV_HISTORY_CAP - 2);
  });

  it("neighbour segments of the folder under two spellings merge on the return", () => {
    enter(A);
    st().setRepoTab("history");
    st().openRepoView({
      repoPath: A_SLASHED,
      repoName: "alpha",
      tab: "issues",
      carryHistory: true,
    });
    st().setRepoTab("pulls");
    expect(st().navHistory.segments.map((s) => s.repoPath)).toEqual([
      A,
      A_SLASHED,
    ]);
    const tabs = st().navHistory.segments.flatMap((s) =>
      s.entries.map((e) => e.tab),
    );
    enter(U);
    enter(A);
    expect(st().navHistory.segments.map((s) => s.repoPath)).toEqual([A]);
    expect(currentSegment(st().navHistory)?.entries.map((e) => e.tab)).toEqual(
      tabs,
    );
    st().goBack();
    expect(st().repoPath).toBe(A);
    expect(st().repoTab).toBe("issues");
  });

  it("a return to a hidden sidebar tab lands on a Changes stop in its place", () => {
    buildPlace();
    st().setRepoTab("agent");
    enter(U);
    // Hidden after leaving, so the saved place is still on Agent.
    st().setNavHiddenTabs(["agent"]);
    enter(A);
    expect(st().repoTab).toBe("changes");
    expect(st().listFilters).toEqual(LISTS);
    expect(currentEntry(st().navHistory)).toEqual({
      tab: "changes",
      selection: { selectedFile: SELECTIONS.selectedFile },
      anchor: null,
    });
    const tabs = currentSegment(st().navHistory)?.entries.map((e) => e.tab);
    expect(tabs).toEqual(["changes", "history", "issues", "changes"]);
    // The store's location and the trail's current stop agree (no hidden stop is left).
    expect(st().navHistory.index).toBe(3);
    expect(tabs).not.toContain("agent");
    st().goBack();
    expect(st().repoPath).toBe(A);
    expect(st().repoTab).toBe("issues");
    expect(currentEntry(st().navHistory)?.tab).toBe("issues");
  });

  it("a gone lens re-seeds a return to a hidden sidebar tab on Changes", () => {
    registerNavLensHooks({ apply: vi.fn(), gone: () => true });
    lensOf = { [A]: "upstream" };
    buildPlace();
    st().setRepoTab("agent");
    enter(U);
    // Hidden after leaving, so the saved place is still on Agent.
    st().setNavHiddenTabs(["agent"]);
    enter(A);
    expect(st().repoTab).toBe("changes");
    expect(currentSegment(st().navHistory)?.lens).toBe("origin");
    expect(currentSegment(st().navHistory)?.entries.map((e) => e.tab)).toEqual([
      "changes",
    ]);
  });

  it("a return to a hidden sidebar tab lands on the row's first shown tab", () => {
    buildPlace();
    st().setRepoTab("agent");
    enter(U);
    st().setSidebarTabs(["agent", "changes", "history"]);
    st().setNavHiddenTabs(["agent"]);
    enter(A);
    // The Agent slot shows its stand-in, Pull Requests, so that is the first slot.
    expect(st().repoTab).toBe("pulls");
    expect(st().listFilters).toEqual(LISTS);
    expect(currentEntry(st().navHistory)?.tab).toBe("pulls");
    expect(currentSegment(st().navHistory)?.entries.map((e) => e.tab)).toEqual([
      "changes",
      "history",
      "issues",
      "pulls",
    ]);
  });

  it("a return to a place whose tab is shown keeps that tab whatever the slots", () => {
    buildPlace();
    enter(U);
    st().setSidebarTabs(["history", "changes", "pulls"]);
    enter(A);
    expect(st().repoTab).toBe("issues");
  });
});

describe("landings with no place go to the row's first shown tab", () => {
  const REPOINT: RetargetPlan = {
    settled: Promise.resolve(),
    entry: () => null,
    land: () => true,
  };

  it("an untabbed open lands on the first slot, read at the landing", () => {
    st().setSidebarTabs(["history", "changes", "pulls"]);
    enter(U);
    expect(st().repoTab).toBe("history");
    expect(currentEntry(st().navHistory)?.tab).toBe("history");
  });

  it("a first slot saved as a hidden Agent lands on its stand-in", () => {
    st().setSidebarTabs(["agent", "changes", "history"]);
    st().setNavHiddenTabs(["agent"]);
    enter(U);
    expect(st().repoTab).toBe("pulls");
  });

  it("the open untabbed folder re-opened lands on the first slot again", () => {
    st().setSidebarTabs(["history", "changes", "pulls"]);
    enter(U);
    st().setRepoTab("issues");
    enter(U);
    expect(st().repoTab).toBe("history");
  });

  it("the open tabbed repository re-opened keeps the live tab", () => {
    enter(A);
    st().setSidebarTabs(["history", "changes", "pulls"]);
    st().setRepoTab("issues");
    enter(A);
    expect(st().repoTab).toBe("issues");
  });

  it("the open tabbed folder re-opened under another spelling lands on the first slot", () => {
    enter(A);
    st().setSidebarTabs(["history", "changes", "pulls"]);
    st().setRepoTab("issues");
    enter(A_SLASHED);
    expect(st().repoPath).toBe(A_SLASHED);
    expect(st().repoTab).toBe("history");
  });

  it("a re-pointed tab lands on the first slot", () => {
    buildPlace(B);
    enter(A);
    st().setSidebarTabs(["history", "changes", "pulls"]);
    st().setRepoTab("issues");
    // B has a saved place, but a re-point takes none.
    st().openRepo({ root: B, name: "beta" }, { retarget: REPOINT });
    expect(st().repoPath).toBe(B);
    expect(st().repoTab).toBe("history");
  });
});

describe("list offsets are kept per tab", () => {
  it("start empty in a first-opened and an untabbed repository, and come back on a return", () => {
    buildPlace();
    enter(B);
    expect(st().listScroll).toEqual({});
    st().setListScroll(B, "pulls", 20);
    enter(U);
    expect(st().listScroll).toEqual({});
    enter(A);
    expect(st().listScroll).toEqual(SCROLL_A);
    enter(B);
    expect(st().listScroll).toEqual({ pulls: 20 });
  });
});

describe("list filters are kept per tab", () => {
  /** One write of each kind, stamped for `repoPath`. */
  function typeIn(repoPath: string) {
    st().setListFilter(repoPath, "prSearch", "typed");
    st().patchListFilters(repoPath, {
      historySearch: "h",
      historySearchAll: true,
    });
    st().flipListFilter(repoPath, "depsDirectOnly");
    st().toggleListFilterValue(repoPath, "prAuthors", "b1", true);
    st().setPrListState(repoPath, "unmerged");
  }

  it("B starts at defaults on its first arrival", () => {
    buildPlace();
    enter(B);
    expect(st().listFilters).toEqual(DEFAULT_LIST_FILTERS);
    expect(st().repointedPlaces).toEqual({});
  });

  it.each(Object.keys(LEAVES))(
    "left by %s: A's come back, and what is typed in B stays B's",
    (route) => {
      const { arrive, leave } = LEAVES[route];
      arrive();
      expect(st().listFilters).toEqual(LISTS);
      leave();
      expect(st().listFilters).toEqual(DEFAULT_LIST_FILTERS);
      enter(B);
      expect(st().listFilters).toEqual(DEFAULT_LIST_FILTERS);
      typeIn(B);
      const typed = st().listFilters;
      expect(typed).toMatchObject({
        prSearch: "typed",
        historySearchAll: true,
        depsDirectOnly: true,
        prAuthors: ["b1"],
        prState: "unmerged",
      });
      enter(A);
      expect(st().listFilters).toEqual(LISTS);
      enter(B);
      expect(st().listFilters).toEqual(typed);
    },
  );

  it("a write stamped for the tab just left lands on neither tab", () => {
    buildPlace();
    enter(B);
    const arrived = st().listFilters;
    typeIn(A);
    expect(st().listFilters).toBe(arrived);
    enter(A);
    expect(st().listFilters).toEqual(LISTS);
  });

  it("a return to a pull request leaves the align down and the state tab as left", () => {
    buildPlace();
    useUiStore.setState({ pendingPrAlign: true });
    enter(U);
    enter(A);
    expect(st().selectedPr).toEqual(pr(7));
    expect(st().pendingPrAlign).toBe(false);
    expect(st().listFilters.prState).toBe("merged");
  });

  it("an open from outside the list arms over the tab's own filters", () => {
    buildPlace();
    enter(B);
    st().openPr({
      kind: "remote",
      repoPath: A,
      repoName: "alpha",
      ref: "99",
      section: null,
    });
    expect(st().listFilters).toEqual(LISTS);
    expect(st().pendingPrAlign).toBe(true);
    const live = st().listFilters;
    st().selectPr(pr(1));
    expect(st().pendingPrAlign).toBe(false);
    st().openPr({
      kind: "remote",
      repoPath: A,
      repoName: "alpha",
      ref: "100",
      section: null,
    });
    expect(st().pendingPrAlign).toBe(true);
    st().selectPr(pr(1));
    st().selectPrWithAlign(pr(2));
    expect(st().pendingPrAlign).toBe(true);
    expect(st().listFilters).toBe(live);
  });

  it("a return to an issue leaves the align down and the state tab as left", () => {
    buildPlace();
    useUiStore.setState({ pendingIssueAlign: true });
    enter(U);
    enter(A);
    expect(st().selectedIssue).toEqual(issue(5));
    expect(st().pendingIssueAlign).toBe(false);
    expect(st().listFilters.issueState).toBe("closed");
  });

  it("an issue open from outside the list arms over the tab's own filters", () => {
    buildPlace();
    enter(B);
    st().openIssue({ repoPath: A, repoName: "alpha", number: 99 });
    expect(st().selectedIssue).toEqual(issue(99));
    expect(st().listFilters).toEqual(LISTS);
    expect(st().pendingIssueAlign).toBe(true);
    const live = st().listFilters;
    st().selectIssue(issue(1));
    expect(st().pendingIssueAlign).toBe(false);
    st().openIssue({ repoPath: A, repoName: "alpha", number: 100 });
    expect(st().pendingIssueAlign).toBe(true);
    st().selectIssue(issue(1));
    st().selectIssueWithAlign(issue(2));
    expect(st().pendingIssueAlign).toBe(true);
    expect(st().listFilters).toBe(live);
  });

  it("a same-repository lens crossing keeps the live list filters", () => {
    lensOf = { [A]: "origin" };
    buildPlace();
    st().openPr({
      kind: "remote",
      repoPath: A,
      repoName: "alpha",
      ref: "2",
      section: null,
      carryHistory: true,
      beforeSelect: () => {
        lensOf[A] = "upstream";
      },
    });
    expect(st().navHistory.segments.map((s) => s.lens)).toEqual([
      "origin",
      "upstream",
    ]);
    st().setListFilter(A, "prSearch", "after the crossing");
    const live = st().listFilters;
    st().goBack();
    expect(st().repoPath).toBe(A);
    expect(st().navHistory.segment).toBe(0);
    expect(st().listFilters).toBe(live);
  });
});

describe("AC3b: openRepo on the open tabbed repository", () => {
  const typed = {
    commitTitle: "title",
    commitBody: "body",
    commitCoAuthors: [{ name: "n", email: "e@x" }],
    commitAiGenerated: true,
    amendingHash: "h1",
    amendingBranch: "main",
    commitSkipHooks: true,
    draftOnDetachedHead: true,
    activeDraftKey: "k1",
    draftKeyRemaps: { a: "b" },
    pendingPrSection: "files",
    pendingReviewId: "r1",
    pendingPrAlign: true,
    pendingIssueAlign: true,
    localPrCreate: { head: "x" },
    forgePrCreate: { head: "x" },
    commitDialogOpen: true,
    pendingIssueDraft: { title: "t" },
    pendingCreate: "issue",
    repoSettingsRequest: { repoPath: A },
    boardReturn: { anchor: card("c"), epoch: 1 },
  } as unknown as Partial<UiState>;
  const KEPT = [
    "repoTab",
    ...PLACE_KEYS,
    "pendingPrSection",
    "pendingReviewId",
    "pendingPrAlign",
    "pendingIssueAlign",
    "commitTitle",
    "commitBody",
    "commitCoAuthors",
    "commitAiGenerated",
    "amendingHash",
    "amendingBranch",
    "commitSkipHooks",
    "draftOnDetachedHead",
    "activeDraftKey",
    "draftKeyRemaps",
  ] as const;

  it.each([
    ["the repository view", false],
    ["an overlay", true],
  ])(
    "from %s keeps the place and closes dialogs and one-shots",
    (_, overlay) => {
      const hooks = { apply: vi.fn(), gone: vi.fn(() => false) };
      registerNavLensHooks(hooks);
      buildPlace();
      useUiStore.setState(typed);
      lensOf[A] = "upstream";
      if (overlay)
        useUiStore.setState({ view: "settings", previousView: "repo" });
      const before = st();
      const onApplied = vi.fn();
      st().openRepo({ root: A, name: "alpha" }, { onApplied });
      expect(st().view).toBe("repo");
      expect(st().previousView).toBe("repo");
      for (const key of KEPT) expect(st()[key], key).toEqual(before[key]);
      expect(st().localPrCreate).toBeNull();
      expect(st().forgePrCreate).toBeNull();
      expect(st().commitDialogOpen).toBe(false);
      expect(st().pendingIssueDraft).toBeNull();
      expect(st().pendingCreate).toBeNull();
      expect(st().repoSettingsRequest).toBeNull();
      expect(st().boardReturn).toBeNull();
      expect(hooks.apply).not.toHaveBeenCalled();
      expect(hooks.gone).not.toHaveBeenCalled();
      expect(st().interactionEpoch).toBe(before.interactionEpoch + 1);
      expect(onApplied).toHaveBeenCalledTimes(1);
      expect(takeRepoPlace("alpha")).toBeNull();
    },
  );

  it("untabbed, the same call resets the issue selection, the list filters and the commit box", () => {
    tabMock.lookup = () => null;
    buildPlace();
    useUiStore.setState(typed);
    enter(A);
    expect(st().commitTitle).toBe("");
    expect(st().selectedIssue).toBeNull();
    expect(st().repoTab).toBe("changes");
    expect(st().pendingPrAlign).toBe(false);
    expect(st().listFilters).toEqual(DEFAULT_LIST_FILTERS);
  });
});

describe("AC3c: the open folder under another spelling resets as today", () => {
  const hop = {
    openRepo: (path: string) => enter(path),
    openRun: (path: string) =>
      st().openRun({ repoPath: path, repoName: "alpha", runId: 3 }),
  };
  it.each(Object.keys(hop) as (keyof typeof hop)[])(
    "%s there and back",
    (writer) => {
      const { withTabs, today } = againstToday(() => {
        buildPlace();
        hop[writer](A_SLASHED);
        useUiStore.setState({ selectedTag: { tag: "v2" } });
        hop[writer](A);
      });
      expect(withTabs).toEqual(today);
      expect(withTabs.selectedTag).toBeNull();
      expect(withTabs.listFilters).toEqual(DEFAULT_LIST_FILTERS);
      expect(withTabs.repointedPlaces).toEqual({});
    },
  );

  it("openPr there resets the list filters and arms the align", () => {
    buildPlace();
    st().openPr({
      kind: "remote",
      repoPath: A_SLASHED,
      repoName: "alpha",
      ref: "3",
      section: null,
    });
    expect(st().repoPath).toBe(A_SLASHED);
    expect(st().listFilters).toEqual(DEFAULT_LIST_FILTERS);
    expect(st().pendingPrAlign).toBe(true);
  });

  it("leaves the saved-place map as it was", () => {
    buildPlace();
    enter(A_SLASHED);
    useUiStore.setState({ selectedTag: { tag: "v2" } });
    enter(A);
    expect(takeRepoPlace("alpha")).toBeNull();
  });
});

describe("AC3d: a save records the lens live at the leave", () => {
  function leaveWith(recorded: RemoteLens | null, live: RemoteLens | null) {
    const provider = vi.fn(() => card("c"));
    registerNavAnchorProvider("projects", provider);
    buildPlace();
    st().setRepoTab("projects");
    if (recorded) st().syncNavLens(A, recorded);
    lensOf[A] = live;
    enter(U);
    const place = takeRepoPlace("alpha");
    if (!place) throw new Error("no place saved");
    return place.navHistory;
  }
  it("a null stamp against origin is stamped, every stop kept", () => {
    const trail = leaveWith(null, "origin");
    expect(currentSegment(trail)?.lens).toBe("origin");
    expect(currentSegment(trail)?.entries).toHaveLength(4);
  });
  it("a contradicted stamp keeps one current stop, anchor null", () => {
    const trail = leaveWith("origin", "upstream");
    expect(currentSegment(trail)?.lens).toBe("upstream");
    expect(currentSegment(trail)?.entries).toHaveLength(1);
    expect(currentEntry(trail)?.anchor).toBeNull();
  });
  it("a reader answering the stamp changes nothing", () => {
    const trail = leaveWith("origin", "origin");
    expect(currentSegment(trail)?.lens).toBe("origin");
    expect(currentSegment(trail)?.entries).toHaveLength(4);
    expect(currentEntry(trail)?.anchor).toEqual(card("c"));
  });
  it("a null reader saves the stamp as recorded", () => {
    const trail = leaveWith("origin", null);
    expect(currentSegment(trail)?.lens).toBe("origin");
    expect(currentSegment(trail)?.entries).toHaveLength(4);
  });
});

describe("AC4: no place, no restore", () => {
  it("a first visit arrives as an untabbed one", () => {
    const { withTabs, today } = againstToday(() => {
      enter(U);
      enter(A);
    });
    expect(withTabs).toEqual(today);
  });
  it("a place saved in another checkout of the tab is taken and discarded", () => {
    const script = () => {
      buildPlace(A2);
      enter(U);
      enter(A);
    };
    const { withTabs, today } = againstToday(script);
    expect(withTabs).toEqual(today);
    resetAll();
    script();
    expect(takeRepoPlace("alpha")).toBeNull();
  });
  it("a tab closed and re-added in between has no place", () => {
    const { withTabs, today } = againstToday(() => {
      buildPlace();
      enter(U);
      deliver(["beta"]);
      deliver(["alpha", "beta"]);
      enter(A);
    });
    expect(withTabs).toEqual(today);
  });
  it.each([
    ["null", null],
    ["undefined", undefined],
  ])("a tab answering %s at the landing arrives untabbed", (_, answer) => {
    buildPlace();
    enter(U);
    tabMock.lookup = (path) => (path === A ? answer : tabbed(path));
    enter(A);
    expect(st().repoTab).toBe("changes");
    expect(st().selectedIssue).toBeNull();
    expect(takeRepoPlace("alpha")).not.toBeNull();
  });
  it("a tab answering undefined at the leave saves nothing", () => {
    buildPlace();
    tabMock.lookup = (path) => (path === A ? undefined : tabbed(path));
    enter(U);
    tabMock.lookup = tabbed;
    expect(takeRepoPlace("alpha")).toBeNull();
  });
});

/** The five navigators into alpha, each with the selection keys it writes itself. */
const SITES: Record<
  string,
  { land: (carry: boolean) => void; writes: readonly NavSelectionKey[] }
> = {
  openPr: {
    land: (carry) =>
      st().openPr({
        kind: "remote",
        repoPath: A,
        repoName: "alpha",
        ref: "99",
        section: null,
        carryHistory: carry,
      }),
    writes: ["selectedPr"],
  },
  openIssue: {
    land: (carry) =>
      st().openIssue({
        repoPath: A,
        repoName: "alpha",
        number: 98,
        carryHistory: carry,
      }),
    writes: ["selectedIssue"],
  },
  openRun: {
    land: (carry) =>
      st().openRun({
        repoPath: A,
        repoName: "alpha",
        runId: 97,
        carryHistory: carry,
      }),
    writes: ["selectedRunId"],
  },
  openAgentTab: {
    land: (carry) =>
      st().openAgentTab({
        repoPath: A,
        repoName: "alpha",
        carryHistory: carry,
      }),
    writes: [],
  },
  openRepoView: {
    land: (carry) =>
      st().openRepoView({
        repoPath: A,
        repoName: "alpha",
        tab: "history",
        carryHistory: carry,
      }),
    writes: [],
  },
};

describe("AC5: a target wins and the place stays beneath it", () => {
  const cases = Object.keys(SITES).flatMap((site) => [
    [site, false] as const,
    [site, true] as const,
  ]);
  it.each(cases)("%s, carryHistory %s", (site, carry) => {
    const { land, writes } = SITES[site];
    const script = () => {
      lensOf = { [A]: "origin", [B]: "origin" };
      buildPlace();
      enter(B);
      land(carry);
    };
    const { withTabs, today } = againstToday(script);
    for (const key of NAV_SELECTION_KEYS) {
      const expected = writes.includes(key) ? today[key] : SELECTIONS[key];
      expect(withTabs[key], key).toEqual(expected);
    }
    expect(withTabs.findingsLimits).toEqual(LIMITS);
    expect(withTabs.listFilters).toEqual(LISTS);
    expect(withTabs.repoTab).toEqual(today.repoTab);
    // Today's segments and stops, the arrival stop recording what it shows.
    expect(withTabs.navHistory).toEqual(
      showing(today.navHistory as NavHistory, withTabs),
    );
    expect(withTabs.boardReturn).toEqual(today.boardReturn);
    // Only an open of a pull request arms; the place's own one comes back unarmed.
    expect(withTabs.pendingPrAlign).toBe(site === "openPr");
    expect(withTabs.pendingIssueAlign).toBe(site === "openIssue");
    resetAll();
    script();
    expect(takeRepoPlace("alpha")).toBeNull();
  });

  it("a cross-repository Back restores beneath the stop", () => {
    const script = () => {
      lensOf = { [A]: "origin", [B]: "origin" };
      buildPlace();
      st().openRepoView({ repoPath: B, repoName: "beta", carryHistory: true });
      st().goBack();
    };
    const { withTabs, today } = againstToday(script);
    const writes: readonly string[] = NAV_SELECTION_FIELDS.issues;
    for (const key of NAV_SELECTION_KEYS) {
      const expected = writes.includes(key) ? today[key] : SELECTIONS[key];
      expect(withTabs[key], key).toEqual(expected);
    }
    expect(withTabs.findingsLimits).toEqual(LIMITS);
    expect(withTabs.listFilters).toEqual(LISTS);
    expect(withTabs.repoTab).toEqual(today.repoTab);
    expect(withTabs.navHistory).toEqual(today.navHistory);
    expect(withTabs.pendingPrAlign).toBe(false);
    expect(withTabs.pendingIssueAlign).toBe(false);
  });

  it("an openRepoView naming no tab lands on the place's sidebar tab", () => {
    lensOf = { [A]: "origin", [B]: "origin" };
    buildPlace();
    enter(B);
    st().openRepoView({ repoPath: A, repoName: "alpha" });
    expect(st().repoTab).toBe("issues");
    expect(st().selectedIssue).toEqual(issue(5));
    expect(currentEntry(st().navHistory)?.tab).toBe("issues");
  });

  it("an openRepoView naming no tab lands on Changes when the place's tab is hidden", () => {
    lensOf = { [A]: "origin", [B]: "origin" };
    buildPlace();
    st().setRepoTab("agent");
    enter(B);
    // Hidden after leaving, so the saved place is still on Agent; left on
    // another tab, so only the landing itself can write Changes.
    st().setNavHiddenTabs(["agent"]);
    st().setRepoTab("history");
    st().openRepoView({ repoPath: A, repoName: "alpha" });
    expect(st().repoTab).toBe("changes");
    expect(currentEntry(st().navHistory)?.tab).toBe("changes");
    expect(st().selectedIssue).toEqual(issue(5));
  });

  it("an openRepoView naming no tab lands on the first shown slot when the place's tab is hidden", () => {
    lensOf = { [A]: "origin", [B]: "origin" };
    buildPlace();
    st().setRepoTab("agent");
    enter(B);
    st().setSidebarTabs(["agent", "changes", "history"]);
    st().setNavHiddenTabs(["agent"]);
    st().setRepoTab("history");
    st().openRepoView({ repoPath: A, repoName: "alpha" });
    expect(st().repoTab).toBe("pulls");
    expect(currentEntry(st().navHistory)?.tab).toBe("pulls");
  });

  describe("with slots [history, changes, pulls]", () => {
    beforeEach(() => {
      st().setSidebarTabs(["history", "changes", "pulls"]);
    });

    it("a move to a repository with no place and no tab named lands on the first slot", () => {
      enter(A);
      st().setRepoTab("issues");
      st().openRepoView({ repoPath: U, repoName: "u" });
      expect(st().repoPath).toBe(U);
      expect(st().repoTab).toBe("history");
    });

    it("a named tab wins", () => {
      enter(A);
      st().openRepoView({ repoPath: U, repoName: "u", tab: "tasks" });
      expect(st().repoTab).toBe("tasks");
    });

    it("a saved place wins", () => {
      lensOf = { [A]: "origin", [B]: "origin" };
      buildPlace();
      enter(B);
      st().openRepoView({ repoPath: A, repoName: "alpha" });
      expect(st().repoTab).toBe("issues");
    });

    it("the open repository, under any spelling, keeps the live tab", () => {
      enter(A);
      st().setRepoTab("issues");
      st().openRepoView({ repoPath: A, repoName: "alpha" });
      expect(st().repoTab).toBe("issues");
      st().openRepoView({ repoPath: A_SLASHED, repoName: "alpha" });
      expect(st().repoTab).toBe("issues");
    });
  });

  it("a place saved in another checkout leaves the landing as today", () => {
    const { withTabs, today } = againstToday(() => {
      buildPlace(A2);
      enter(B);
      SITES.openRun.land(false);
    });
    expect(withTabs).toEqual(today);
  });
});

describe("AC5b and AC6: the lens beneath a target and on a plain return", () => {
  function spies(
    gone: (path: string, lens: RemoteLens) => boolean = () => false,
  ) {
    const seen: (string | null)[] = [];
    const hooks = {
      apply: vi.fn((_path: string, _lens: RemoteLens) => {
        seen.push(st().repoPath);
      }),
      gone: vi.fn(gone),
    };
    registerNavLensHooks(hooks);
    return { hooks, seen };
  }

  it("openIssue whose beforeSelect turns the lens drops the remote pull request", () => {
    lensOf = { [A]: "origin", [B]: "origin" };
    buildPlace();
    enter(B);
    st().openIssue({
      repoPath: A,
      repoName: "alpha",
      number: 3,
      beforeSelect: () => {
        lensOf[A] = "upstream";
      },
    });
    expect(st().selectedPr).toBeNull();
    expect(st().pendingPrAlign).toBe(false);
    expect(st().selectedTag).toEqual(SELECTIONS.selectedTag);
  });

  it("openRun applies the place's lens before its set", () => {
    const { hooks, seen } = spies();
    lensOf = { [A]: "upstream" };
    buildPlace();
    enter(B);
    st().openRun({ repoPath: A, repoName: "alpha", runId: 3 });
    expect(hooks.apply).toHaveBeenCalledTimes(1);
    expect(hooks.apply).toHaveBeenCalledWith(A, "upstream");
    expect(seen).toEqual([B]);
    expect(st().selectedPr).toEqual(pr(7));
  });

  it("openPr never applies the place's lens", () => {
    const { hooks } = spies();
    lensOf = { [A]: "upstream" };
    buildPlace();
    enter(B);
    st().openPr({
      kind: "remote",
      repoPath: A,
      repoName: "alpha",
      ref: "99",
      section: null,
    });
    expect(hooks.apply).not.toHaveBeenCalled();
  });

  it("openIssue with a null stamp and reader keeps the item on the origin proof", () => {
    spies((_, lens) => lens === "upstream");
    buildPlace();
    enter(B);
    st().openIssue({ repoPath: A, repoName: "alpha", number: 3 });
    expect(st().selectedPr).toEqual(pr(7));
    expect(st().pendingPrAlign).toBe(false);
  });

  it("a plain return with a null stamp calls no hook", () => {
    const { hooks } = spies();
    buildPlace();
    enter(U);
    enter(A);
    expect(hooks.apply).not.toHaveBeenCalled();
    expect(hooks.gone).not.toHaveBeenCalled();
    expect(st().selectedPr).toEqual(pr(7));
  });

  it("a plain return applies the stamp before the set", () => {
    const { hooks, seen } = spies();
    lensOf = { [A]: "upstream" };
    buildPlace();
    enter(U);
    enter(A);
    expect(hooks.apply).toHaveBeenCalledWith(A, "upstream");
    expect(seen).toEqual([U]);
    expect(st().selectedPr).toEqual(pr(7));
    expect(currentSegment(st().navHistory)?.lens).toBe("upstream");
  });

  it("a plain return under a gone lens drops the remote items and re-seeds as origin", () => {
    const { hooks } = spies(() => true);
    lensOf = { [A]: "upstream" };
    registerNavAnchorProvider("projects", () => card("c"));
    buildPlace();
    st().setRepoTab("projects");
    enter(U);
    enter(A);
    expect(hooks.apply).not.toHaveBeenCalled();
    expect(st().selectedPr).toBeNull();
    expect(st().selectedIssue).toBeNull();
    expect(st().pendingPrAlign).toBe(false);
    expect(st().selectedTag).toEqual(SELECTIONS.selectedTag);
    expect(currentSegment(st().navHistory)?.lens).toBe("origin");
    expect(currentSegment(st().navHistory)?.entries).toHaveLength(1);
    expect(st().boardReturn).toBeNull();
  });

  it("with no hooks registered the place returns as recorded", () => {
    lensOf = { [A]: "upstream" };
    buildPlace();
    enter(U);
    enter(A);
    expect(st().selectedPr).toEqual(pr(7));
    expect(currentSegment(st().navHistory)?.lens).toBe("upstream");
  });
});

describe("AC5b: a place's local pull request and issue are never dropped", () => {
  const LOCAL = {
    selectedPr: { kind: "local", id: "l7" },
    selectedIssue: { kind: "local", id: "l5" },
  } as unknown as Pick<UiState, "selectedPr" | "selectedIssue">;
  function buildLocal() {
    buildPlace();
    useUiStore.setState(LOCAL);
  }
  function expectLocal() {
    expect(st().selectedPr).toEqual(LOCAL.selectedPr);
    expect(st().selectedIssue).toEqual(LOCAL.selectedIssue);
    expect(st().pendingPrAlign).toBe(false);
  }

  it("a plain return under a gone lens keeps both", () => {
    registerNavLensHooks({ apply: vi.fn(), gone: () => true });
    lensOf = { [A]: "upstream" };
    buildLocal();
    enter(U);
    enter(A);
    expectLocal();
    expect(currentSegment(st().navHistory)?.lens).toBe("origin");
  });

  it("openRun under a gone lens keeps both", () => {
    registerNavLensHooks({ apply: vi.fn(), gone: () => true });
    lensOf = { [A]: "upstream" };
    buildLocal();
    enter(B);
    st().openRun({ repoPath: A, repoName: "alpha", runId: 3 });
    expectLocal();
  });

  it("openPr and openIssue that turn the lens keep the one they do not write", () => {
    lensOf = { [A]: "origin", [B]: "origin" };
    buildLocal();
    enter(B);
    st().openPr({
      kind: "remote",
      repoPath: A,
      repoName: "alpha",
      ref: "99",
      section: null,
      beforeSelect: () => {
        lensOf[A] = "upstream";
      },
    });
    expect(st().selectedIssue).toEqual(LOCAL.selectedIssue);
    lensOf = { [A]: "origin", [B]: "origin" };
    buildLocal();
    enter(B);
    st().openIssue({
      repoPath: A,
      repoName: "alpha",
      number: 3,
      beforeSelect: () => {
        lensOf[A] = "upstream";
      },
    });
    expect(st().selectedPr).toEqual(LOCAL.selectedPr);
    expect(st().pendingPrAlign).toBe(false);
  });
});

describe("AC8 and AC9: the board anchor", () => {
  it("a place left on Projects arms its anchor with openRepo's own epoch", () => {
    registerNavAnchorProvider("projects", () => card("c1"));
    buildPlace();
    st().setRepoTab("projects");
    enter(U);
    enter(A);
    expect(st().boardReturn).toEqual({
      anchor: card("c1"),
      epoch: st().interactionEpoch,
    });
  });
  it("a null anchor or another sidebar tab arms none", () => {
    registerNavAnchorProvider("projects", () => null);
    buildPlace();
    st().setRepoTab("projects");
    enter(U);
    enter(A);
    expect(st().boardReturn).toBeNull();
    registerNavAnchorProvider("projects", () => card("c1"));
    buildPlace(B);
    enter(U);
    enter(B);
    expect(st().boardReturn).toBeNull();
  });
  it("a carried landing reads the provider once for the place and the trail", () => {
    const provider = vi
      .fn<() => BoardAnchor | null>()
      .mockReturnValueOnce(card("opener"))
      .mockReturnValue(card("cursor"));
    buildPlace();
    st().setRepoTab("projects");
    registerNavAnchorProvider("projects", provider);
    st().openRepoView({ repoPath: U, repoName: "u", carryHistory: true });
    expect(provider).toHaveBeenCalledTimes(1);
    const saved = takeRepoPlace("alpha");
    expect(currentEntry(saved?.navHistory ?? st().navHistory)?.anchor).toEqual(
      card("opener"),
    );
    const left = st().navHistory.segments[0];
    expect(left.repoPath).toBe(A);
    expect(left.entries.at(-1)?.anchor).toEqual(card("opener"));
  });
});

describe("AC13: the writer roster", () => {
  // Sees a store member whose own source spells a `repoPath:` key. Blind to a
  // creator-scope helper (as restoreNav is), a write through a spread variable and
  // a shorthand `set({ repoPath })`; a bare `repoPath,` would match parameter lists.
  it("names exactly the seven members that write repoPath", () => {
    const writers = Object.entries(st())
      .filter(
        ([, v]) => typeof v === "function" && String(v).includes("repoPath:"),
      )
      .map(([k]) => k)
      .sort();
    expect(writers).toEqual(
      [
        "openRepo",
        "closeRepoUnguarded",
        "openPr",
        "openIssue",
        "openRun",
        "openAgentTab",
        "openRepoView",
      ].sort(),
    );
    for (const writer of [...writers, "goBack", "goForward"]) {
      const leaves = Object.keys(LEAVES);
      const covered =
        leaves.includes(writer) ||
        (writer === "closeRepoUnguarded" && leaves.includes("closeRepo"));
      expect(covered, writer).toBe(true);
    }
  });
});

describe("hiding the sidebar tab you are on", () => {
  const trailTabs = () =>
    currentSegment(st().navHistory)?.entries.map((e) => e.tab);

  it("on Agent, hiding Agent lands on a Changes stop in its place", () => {
    enter(A);
    st().setRepoTab("issues");
    st().setRepoTab("agent");
    const epoch = st().interactionEpoch;
    st().setNavHiddenTabs(["agent"]);
    expect(st().repoTab).toBe("changes");
    expect(st().view).toBe("repo");
    expect(st().interactionEpoch).toBe(epoch);
    expect(trailTabs()).toEqual(["changes", "issues", "changes"]);
    expect(st().navHistory.index).toBe(2);
    expect(currentEntry(st().navHistory)?.tab).toBe("changes");
    st().goBack();
    expect(st().repoTab).toBe("issues");
    st().goForward();
    expect(st().repoTab).toBe("changes");
    expect(trailTabs()).toEqual(["changes", "issues", "changes"]);
  });

  it("the Changes stop merges with an equal neighbour on either side", () => {
    enter(A);
    st().setRepoTab("agent");
    st().setRepoTab("changes");
    st().goBack();
    expect(st().repoTab).toBe("agent");
    expect(trailTabs()).toEqual(["changes", "agent", "changes"]);
    st().setNavHiddenTabs(["agent"]);
    expect(st().repoTab).toBe("changes");
    expect(trailTabs()).toEqual(["changes"]);
    expect(st().navHistory.index).toBe(0);
  });

  it("un-hiding moves nothing back", () => {
    enter(A);
    st().setRepoTab("agent");
    st().setNavHiddenTabs(["agent"]);
    const before = st().navHistory;
    st().setNavHiddenTabs([]);
    expect(st().repoTab).toBe("changes");
    expect(st().navHistory).toBe(before);
  });

  it("on History, hiding Agent only prunes its stop", () => {
    enter(A);
    st().setRepoTab("agent");
    st().setRepoTab("history");
    st().setNavHiddenTabs(["agent"]);
    expect(st().repoTab).toBe("history");
    expect(trailTabs()).toEqual(["changes", "history"]);
    expect(currentEntry(st().navHistory)?.tab).toBe("history");
  });

  it("from Settings with Agent beneath, the move lands under the overlay", () => {
    enter(A);
    st().setRepoTab("issues");
    st().setRepoTab("agent");
    st().openSettings();
    expect(st().view).toBe("settings");
    st().setNavHiddenTabs(["agent"]);
    expect(st().view).toBe("settings");
    expect(st().repoTab).toBe("changes");
    expect(trailTabs()).toEqual(["changes", "issues", "changes"]);
    st().closeSettings();
    expect(st().view).toBe("repo");
    expect(st().repoTab).toBe("changes");
    expect(trailTabs()).toEqual(["changes", "issues", "changes"]);
    st().goBack();
    expect(st().repoTab).toBe("issues");
    expect(trailTabs()).not.toContain("agent");
  });
});

describe("repoVisit advances once per cross-repository landing", () => {
  it.each(Object.keys(LEAVES))("left by %s, then the tab's return", (route) => {
    const { arrive, leave } = LEAVES[route];
    arrive();
    const before = st().repoVisit;
    leave();
    expect(st().repoPath).not.toBe(A);
    expect(st().repoVisit).toBe(before + 1);
    enter(A);
    expect(st().listFilters).toEqual(LISTS);
    expect(st().repoVisit).toBe(before + 2);
  });

  it("a landing that stays in the repository leaves it as it was", () => {
    buildPlace();
    const before = st().repoVisit;
    enter(A);
    st().openPr({
      kind: "remote",
      repoPath: A,
      repoName: "alpha",
      ref: "1",
      section: null,
    });
    st().openIssue({ repoPath: A, repoName: "alpha", number: 1 });
    st().openRun({ repoPath: A, repoName: "alpha", runId: 1 });
    st().openAgentTab({ repoPath: A, repoName: "alpha" });
    st().openRepoView({ repoPath: A, repoName: "alpha", tab: "history" });
    st().setRepoTab("issues");
    expect(st().repoPath).toBe(A);
    expect(st().repoVisit).toBe(before);
  });
});
