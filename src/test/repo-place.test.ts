import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import {
  __resetNavHistoryForTests,
  armAnchorReader,
  type BoardAnchor,
  currentEntry,
  currentSegment,
  departingTrail,
  EMPTY_NAV_HISTORY,
  NAV_HISTORY_CAP,
  NAV_SELECTION_FIELDS,
  NAV_SELECTION_KEYS,
  type NavEntry,
  type NavHistory,
  type NavSegment,
  type NavSelectionKey,
  navLensHooks,
  onceAnchorReader,
  pruneHiddenTabs,
  readNavAnchor,
  recordNavigation,
  registerNavAnchorProvider,
  registerNavLensHooks,
  replaceCurrentStop,
  respellTrail,
  sameFolder,
  seedHistory,
  takeAnchorReader,
} from "@/lib/stores/nav-history";
import {
  __resetRepoPlacesForTests,
  capturePlace,
  EMPTY_REPOINTED_PLACES,
  placeLandingTab,
  placePatch,
  placeSelectionPatch,
  type RepointedPlace,
  type RepointedPlaces,
  type RepoPlace,
  repointedPlaceFor,
  repointedPlacesAfter,
  saveRepoPlace,
  takeRepoPlace,
} from "@/lib/stores/repo-place";
import {
  type FindingsLimits,
  type RepoTab,
  type UiState,
  useUiStore,
} from "@/lib/stores/ui";

// The pure halves of a tab's memory: what a place captures from the state being left,
// the patches a landing spreads, the trail helpers in nav-history.ts, and the in-memory
// map with its tab-list listener. No landing runs here; the store wiring has its own files.

type Delivery = { rollback: boolean; change?: number };
type TabsListener = (
  tabs: readonly RepoTabEntry[],
  delivery?: Delivery,
) => void;
const tabListeners = vi.hoisted(() => new Set<TabsListener>());
// The store's answer to whether a parked removal is undone, and every question.
const undone = vi.hoisted(() => ({
  answer: false,
  asked: [] as [string, number | undefined][],
}));
vi.mock("@/lib/repo-tabs/store", () => ({
  tabForPath: () => null,
  onRepoTabsChange: (listener: TabsListener) => {
    tabListeners.add(listener);
    return () => {
      tabListeners.delete(listener);
    };
  },
  removalUndone: (identity: string, change: number | undefined) => {
    undone.asked.push([identity, change]);
    return undone.answer;
  },
}));

function deliver(
  identities: readonly string[],
  delivery: Delivery = { rollback: false },
) {
  const tabs = identities.map((identity) => ({
    identity,
    path: `C:/repos/${identity}`,
    name: identity,
  }));
  for (const listener of [...tabListeners]) listener(tabs, delivery);
}

const REPO = "C:/repos/alpha";
const OTHER = "C:/repos/beta";
const GAMMA = "C:/repos/gamma";

const anchor = (itemId: string): BoardAnchor => ({
  projectId: "P1",
  viewId: "V1",
  itemId,
  showArchived: false,
});

const SELECTIONS: Pick<UiState, NavSelectionKey> = {
  selectedFile: { path: "src/a.ts", staged: false, untracked: false },
  selectedCommitHash: "abc123",
  compareBranch: "main",
  compareCommitHash: "def456",
  selectedPr: { kind: "remote", id: "7" },
  selectedIssue: { kind: "remote", id: "9" },
  selectedDiscussion: { number: 3 },
  selectedRunId: 42,
  selectedFinding: { type: "alert", number: 5 },
  selectedTag: { tag: "v1.0.0" },
  selectedTodo: { path: "src/b.ts", line: 4, marker: "TODO", text: "fix" },
};
const LIMITS: FindingsLimits = {
  alerts: 200,
  codeScanning: 100,
  secretScanning: 300,
  advisories: 100,
  gitlab: 100,
  bitbucket: 100,
};
/** The list state a tab kept for gamma when it was re-pointed off it. */
const REPOINTED: RepointedPlaces = {
  "c:/repos/gamma": {
    path: GAMMA,
    findingsLimits: LIMITS,
    listFilters: {
      ...useUiStore.getInitialState().listFilters,
      prSearch: "gamma",
    },
    listScroll: { pulls: 40 },
  },
};
/** The sidebar list offsets the open tab holds. */
const SCROLL = Object.freeze({ pulls: 300, history: 12 });

const entry = (
  tab: RepoTab,
  selection: NavEntry["selection"] = {},
  a: BoardAnchor | null = null,
): NavEntry => ({ tab, selection, anchor: a });
const segOf = (
  repoPath: string,
  lens: NavSegment["lens"],
  entries: readonly NavEntry[],
): NavSegment => ({
  repoPath,
  repoName: repoPath.split("/").pop() ?? null,
  lens,
  entries,
});

/** A carried segment of another repository, then this one's: History, Projects (the
 *  stop being left, with its stored anchor), and a forward Pulls stop. */
function trail(lens: NavSegment["lens"] = "origin"): NavHistory {
  return {
    segments: [
      segOf(OTHER, "origin", [entry("changes", { selectedFile: null })]),
      segOf(REPO, lens, [
        entry("history", { selectedCommitHash: "c1" }),
        entry("projects", {}, anchor("stored")),
        entry("pulls", { selectedPr: { kind: "remote", id: "7" } }),
      ]),
    ],
    segment: 1,
    index: 1,
  };
}

function stateOf(over: Partial<UiState> = {}): UiState {
  return {
    ...useUiStore.getInitialState(),
    view: "repo",
    repoPath: REPO,
    repoName: "alpha",
    repoTab: "projects",
    ...SELECTIONS,
    findingsLimits: LIMITS,
    listScroll: SCROLL,
    repointedPlaces: REPOINTED,
    navHistory: trail(),
    ...over,
  };
}

/** A provider for `tab` answering each of `answers` in turn, counting its reads. */
function provider(tab: RepoTab, ...answers: (BoardAnchor | null)[]) {
  let reads = 0;
  registerNavAnchorProvider(
    tab,
    () => answers[Math.min(reads++, answers.length - 1)],
  );
  return {
    get reads() {
      return reads;
    },
  };
}

beforeEach(() => {
  __resetNavHistoryForTests();
  __resetRepoPlacesForTests();
});
afterEach(() => {
  __resetNavHistoryForTests();
  __resetRepoPlacesForTests();
});

describe("NAV_SELECTION_KEYS", () => {
  it("lists every selection field of every tab, each once", () => {
    const fromTabs = new Set(Object.values(NAV_SELECTION_FIELDS).flat());
    expect(NAV_SELECTION_KEYS).toHaveLength(11);
    expect(new Set(NAV_SELECTION_KEYS)).toEqual(fromTabs);
  });
});

describe("departingTrail", () => {
  it("is empty when no repository is open", () => {
    expect(departingTrail(stateOf({ repoPath: null }), () => undefined)).toBe(
      EMPTY_NAV_HISTORY,
    );
  });

  it("seeds when the trail is empty or its current segment names another path", () => {
    for (const navHistory of [
      EMPTY_NAV_HISTORY,
      { ...trail(), segment: 0, index: 0 },
    ]) {
      const s = stateOf({ navHistory });
      expect(departingTrail(s, () => undefined)).toEqual(seedHistory(s));
    }
  });

  it("rewrites only the current entry, its anchor from the reader, every other stop kept", () => {
    const s = stateOf();
    const reads: RepoTab[] = [];
    const out = departingTrail(s, (tab) => {
      reads.push(tab);
      return anchor("live");
    });
    expect(reads).toEqual(["projects"]);
    expect(out.segment).toBe(1);
    expect(out.index).toBe(1);
    expect(out.segments[0]).toBe(s.navHistory.segments[0]);
    expect(out.segments[1].entries).toEqual([
      entry("history", { selectedCommitHash: "c1" }),
      entry("projects", {}, anchor("live")),
      entry("pulls", { selectedPr: { kind: "remote", id: "7" } }),
    ]);
  });

  it("keeps the stored anchor when no provider answers, the selection still from live state", () => {
    const base = trail();
    const s = stateOf({
      view: "settings",
      repoTab: "pulls",
      selectedPr: { kind: "remote", id: "8" },
      navHistory: { ...base, index: 2 },
    });
    const out = departingTrail(s, readNavAnchor);
    expect(currentEntry(out)).toEqual(
      entry("pulls", { selectedPr: { kind: "remote", id: "8" } }),
    );
    const projects = departingTrail({ ...s, navHistory: base }, readNavAnchor);
    expect(currentEntry(projects)?.anchor).toEqual(anchor("stored"));
  });

  it("is normalized against the hidden tabs", () => {
    const s = stateOf({
      navHiddenTabs: ["history"],
    });
    const out = departingTrail(s, () => undefined);
    expect(currentSegment(out)?.entries.map((e) => e.tab)).toEqual([
      "projects",
      "pulls",
    ]);
    expect(out.index).toBe(0);
  });
});

describe("sameFolder and respellTrail", () => {
  it("compares separators always and letter case only when folding", () => {
    expect(sameFolder("C:\\repos\\alpha", "C:/repos/alpha", false)).toBe(true);
    expect(sameFolder("C:/repos/Alpha", "C:/repos/alpha", false)).toBe(false);
    expect(sameFolder("C:/repos/Alpha", "C:/repos/alpha", true)).toBe(true);
    expect(sameFolder("C:\\Repos\\Alpha", "c:/repos/alpha", false)).toBe(false);
    expect(sameFolder("C:\\Repos\\Alpha", "c:/repos/alpha", true)).toBe(true);
    expect(sameFolder("C:/repos/alpha", "C:/repos/beta", true)).toBe(false);
  });

  it("returns the trail itself when no segment changes", () => {
    const h = trail();
    expect(respellTrail(h, REPO, [], true)).toBe(h);
    expect(respellTrail(EMPTY_NAV_HISTORY, REPO, [], true)).toBe(
      EMPTY_NAV_HISTORY,
    );
  });

  it("renames a separator variant everywhere, and never another folder", () => {
    const h = trail();
    const out = respellTrail(h, "C:\\repos\\alpha", [], false);
    expect(out.segments.map((s) => s.repoPath)).toEqual([
      OTHER,
      "C:\\repos\\alpha",
    ]);
    expect(out.segments[0]).toBe(h.segments[0]);
    expect(out.segments[1].entries).toBe(h.segments[1].entries);
    expect(out.segments[1].lens).toBe("origin");
    expect([out.segment, out.index]).toEqual([1, 1]);
  });

  it("renames a letter-case variant only when folding case", () => {
    const h: NavHistory = {
      segments: [
        segOf("/home/u/Repo", null, [entry("changes", { selectedFile: null })]),
      ],
      segment: 0,
      index: 0,
    };
    expect(respellTrail(h, "/home/u/repo", [], false)).toBe(h);
    expect(respellTrail(h, "/home/u/repo", [], true).segments[0].repoPath).toBe(
      "/home/u/repo",
    );
  });

  it("merges neighbours the rename makes one place, every stop and stamp kept", () => {
    const h: NavHistory = {
      segments: [
        segOf("C:\\repos\\alpha", "origin", [
          entry("history", { selectedCommitHash: "c1" }),
        ]),
        segOf(REPO, "origin", [entry("changes", { selectedFile: null })]),
        segOf("c:/repos/alpha", "upstream", [
          entry("issues", { selectedIssue: null }),
        ]),
      ],
      segment: 1,
      index: 0,
    };
    const out = respellTrail(h, REPO, [], false);
    expect(out.segments.map((s) => [s.repoPath, s.lens])).toEqual([
      [REPO, "origin"],
      ["c:/repos/alpha", "upstream"],
    ]);
    expect(out.segments[0].entries.map((e) => e.tab)).toEqual([
      "history",
      "changes",
    ]);
    expect([out.segment, out.index]).toEqual([0, 1]);
    const folded = respellTrail(h, REPO, [], true);
    expect(folded.segments.map((s) => [s.repoPath, s.lens])).toEqual([
      [REPO, "origin"],
      [REPO, "upstream"],
    ]);
  });

  it("drops a non-current stop on a hidden tab when it renames", () => {
    const h: NavHistory = {
      segments: [
        segOf("C:\\repos\\alpha", null, [
          entry("agent"),
          entry("changes", { selectedFile: null }),
        ]),
      ],
      segment: 0,
      index: 1,
    };
    const out = respellTrail(h, REPO, ["agent"], false);
    expect(currentSegment(out)?.entries.map((e) => e.tab)).toEqual(["changes"]);
  });
});

describe("onceAnchorReader", () => {
  it("asks each tab's provider once and repeats its answer", () => {
    const projects = provider("projects", anchor("opener"), anchor("cursor"));
    const reader = onceAnchorReader();
    expect(reader("projects")).toEqual(anchor("opener"));
    expect(reader("projects")).toEqual(anchor("opener"));
    expect(projects.reads).toBe(1);
    expect(onceAnchorReader()("projects")).toEqual(anchor("cursor"));
    expect(projects.reads).toBe(2);
  });

  it("repeats an undefined answer too", () => {
    const reader = onceAnchorReader();
    expect(reader("projects")).toBeUndefined();
    const projects = provider("projects", anchor("late"));
    expect(reader("projects")).toBeUndefined();
    expect(projects.reads).toBe(0);
  });
});

describe("armAnchorReader and takeAnchorReader", () => {
  it("hands the armed reader once, then readNavAnchor", () => {
    const reader = () => anchor("armed");
    armAnchorReader(reader);
    expect(takeAnchorReader()).toBe(reader);
    expect(takeAnchorReader()).toBe(readNavAnchor);
  });

  it("retires an unused mark by microtask, the latest arm winning", async () => {
    const first = () => anchor("first");
    const second = () => anchor("second");
    armAnchorReader(first);
    armAnchorReader(second);
    expect(takeAnchorReader()).toBe(second);
    armAnchorReader(first);
    await Promise.resolve();
    expect(takeAnchorReader()).toBe(readNavAnchor);
  });

  it("is dropped by the test reset", () => {
    armAnchorReader(() => null);
    __resetNavHistoryForTests();
    expect(takeAnchorReader()).toBe(readNavAnchor);
  });
});

describe("registerNavLensHooks", () => {
  const hooks = () => ({ apply: vi.fn(), gone: vi.fn(() => false) });

  it("holds one registration and removes only its own", () => {
    expect(navLensHooks()).toBeNull();
    const first = hooks();
    const offFirst = registerNavLensHooks(first);
    expect(navLensHooks()).toBe(first);
    const second = hooks();
    const offSecond = registerNavLensHooks(second);
    offFirst();
    expect(navLensHooks()).toBe(second);
    offSecond();
    expect(navLensHooks()).toBeNull();
  });

  it("is dropped by the test reset", () => {
    registerNavLensHooks(hooks());
    __resetNavHistoryForTests();
    expect(navLensHooks()).toBeNull();
  });
});

describe("capturePlace", () => {
  it("holds the checkout, the sidebar tab, all eleven selections, the limits, the re-pointed list state and the trail", () => {
    const s = stateOf();
    const place = capturePlace(s, null, () => anchor("live"));
    expect(place.path).toBe(REPO);
    expect(place.repoTab).toBe("projects");
    expect(place.selection).toEqual(SELECTIONS);
    expect(Object.keys(place.selection).sort()).toEqual(
      [...NAV_SELECTION_KEYS].sort(),
    );
    expect(place.findingsLimits).toBe(LIMITS);
    expect(place.listScroll).toBe(s.listScroll);
    expect(place.repointedPlaces).toBe(REPOINTED);
    expect(place.navHistory).toEqual(departingTrail(s, () => anchor("live")));
  });

  it("writes every unset selection as null", () => {
    const init = useUiStore.getInitialState();
    const place = capturePlace(
      { ...init, repoPath: REPO, repoName: "alpha" },
      null,
      () => undefined,
    );
    for (const key of NAV_SELECTION_KEYS) {
      expect(place.selection[key]).toBeNull();
    }
  });

  it("keeps the trail current on the stop left, Back one stop behind it", () => {
    const place = capturePlace(stateOf(), null, () => undefined);
    const h = place.navHistory;
    expect(currentEntry(h)?.tab).toBe("projects");
    expect(h.segments[h.segment].entries[h.index - 1]).toEqual(
      entry("history", { selectedCommitHash: "c1" }),
    );
    expect(h.segments[0].repoPath).toBe(OTHER);
    expect(h.segments[1].entries[2].tab).toBe("pulls");
  });

  it("carries the Projects provider's answer in its current entry", () => {
    provider("projects", anchor("cursor"));
    const place = capturePlace(stateOf(), "origin", onceAnchorReader());
    expect(currentEntry(place.navHistory)?.anchor).toEqual(anchor("cursor"));
  });

  it("saves the stamp as recorded when the lens reader cannot tell", () => {
    for (const stamp of [null, "origin", "upstream"] as const) {
      const place = capturePlace(
        stateOf({ navHistory: trail(stamp) }),
        null,
        () => undefined,
      );
      expect(currentSegment(place.navHistory)?.lens).toBe(stamp);
      expect(currentSegment(place.navHistory)?.entries).toHaveLength(3);
    }
  });

  it("keeps every stop when the reader answers the stamp, or origin over a null stamp", () => {
    for (const [stamp, live] of [
      ["upstream", "upstream"],
      [null, "origin"],
    ] as const) {
      const place = capturePlace(
        stateOf({ navHistory: trail(stamp) }),
        live,
        () => undefined,
      );
      const seg = currentSegment(place.navHistory);
      expect(seg?.lens).toBe(live);
      expect(seg?.entries).toHaveLength(3);
      expect(place.navHistory.index).toBe(1);
    }
  });

  it("re-seeds the current segment alone, anchor null, when the reader contradicts the stamp", () => {
    provider("projects", anchor("cursor"));
    for (const [stamp, live] of [
      ["origin", "upstream"],
      ["upstream", "origin"],
      [null, "upstream"],
    ] as const) {
      const place = capturePlace(
        stateOf({ navHistory: trail(stamp) }),
        live,
        onceAnchorReader(),
      );
      const h = place.navHistory;
      expect(h.segments[0].repoPath).toBe(OTHER);
      expect(currentSegment(h)).toEqual({
        ...segOf(REPO, live, [entry("projects", {}, null)]),
      });
      expect(h.index).toBe(0);
    }
  });

  it("gives a carried landing's departing entry the same anchor, the provider read once", () => {
    const projects = provider("projects", anchor("opener"), anchor("cursor"));
    const reader = onceAnchorReader();
    const from = stateOf();
    const place = capturePlace(from, null, reader);
    const next = {
      ...from,
      repoPath: GAMMA,
      repoName: "gamma",
      repoTab: "changes" as const,
      selectedFile: null,
      navHistory: EMPTY_NAV_HISTORY,
    };
    const carried = recordNavigation(next, from, false, reader, {
      keepsHistory: true,
      lensFrom: null,
      lens: null,
      live: from,
    });
    const departing = carried.segments[1].entries[1];
    expect(departing.tab).toBe("projects");
    expect(departing.anchor).toEqual(anchor("opener"));
    expect(currentEntry(place.navHistory)?.anchor).toEqual(anchor("opener"));
    expect(projects.reads).toBe(1);
  });

  it("refuses a state with no repository open", () => {
    expect(() =>
      capturePlace(stateOf({ repoPath: null }), null, () => undefined),
    ).toThrow();
  });
});

describe("placeSelectionPatch and placePatch", () => {
  const LANDING_KEYS = [
    "view",
    "previousView",
    "repoPath",
    "repoName",
    "boardReturn",
    "interactionEpoch",
  ];
  const LIST_FILTERS = {
    ...useUiStore.getInitialState().listFilters,
    prState: "merged",
    prSearch: "kept",
  } as const;

  function placeOf(over: Partial<RepoPlace> = {}): RepoPlace {
    return {
      path: REPO,
      repoTab: "issues",
      selection: SELECTIONS,
      findingsLimits: LIMITS,
      listFilters: LIST_FILTERS,
      listScroll: SCROLL,
      repointedPlaces: REPOINTED,
      navHistory: trail(),
      ...over,
    };
  }

  it("restores the eleven selections, the limits, the list filters, the list offsets and the re-pointed list state, aligning nothing", () => {
    const patch = placeSelectionPatch(placeOf(), true);
    expect(patch).toEqual({
      ...SELECTIONS,
      findingsLimits: LIMITS,
      listFilters: LIST_FILTERS,
      listScroll: SCROLL,
      repointedPlaces: REPOINTED,
      pendingPrAlign: false,
      pendingIssueAlign: false,
      pendingCommitReveal: null,
    });
    expect(patch.listFilters).toBe(LIST_FILTERS);
    expect(patch.listScroll).toBe(SCROLL);
    expect(patch.repointedPlaces).toBe(REPOINTED);
    for (const key of [...LANDING_KEYS, "repoTab", "navHistory"]) {
      expect(patch).not.toHaveProperty(key);
    }
  });

  it("drops the remote pull request and issue without keepRemote, keeping the list filters", () => {
    const patch = placeSelectionPatch(placeOf(), false);
    expect(patch.selectedPr).toBeNull();
    expect(patch.selectedIssue).toBeNull();
    expect(patch.pendingPrAlign).toBe(false);
    expect(patch.pendingIssueAlign).toBe(false);
    expect(patch.selectedDiscussion).toEqual({ number: 3 });
    expect(patch.findingsLimits).toBe(LIMITS);
    expect(patch.listFilters).toBe(LIST_FILTERS);
  });

  it("keeps local and Jira items without keepRemote, aligning nothing", () => {
    const patch = placeSelectionPatch(
      placeOf({
        selection: {
          ...SELECTIONS,
          selectedPr: { kind: "local", id: "lp1" },
          selectedIssue: { kind: "jira", id: "PROJ-1" },
        },
      }),
      false,
    );
    expect(patch.selectedPr).toEqual({ kind: "local", id: "lp1" });
    expect(patch.selectedIssue).toEqual({ kind: "jira", id: "PROJ-1" });
    expect(patch.pendingPrAlign).toBe(false);
    expect(patch.pendingIssueAlign).toBe(false);
  });

  it("leaves the align down when no pull request was selected", () => {
    const patch = placeSelectionPatch(
      placeOf({ selection: { ...SELECTIONS, selectedPr: null } }),
      true,
    );
    expect(patch.pendingPrAlign).toBe(false);
    expect(patch.pendingIssueAlign).toBe(false);
  });

  it("lands a place whose sidebar tab is hidden on a Changes stop in its place", () => {
    const navHistory: NavHistory = {
      segments: [
        segOf(REPO, null, [
          entry("agent"),
          entry("history", { selectedCommitHash: "c1" }),
          entry("agent"),
          entry("pulls", { selectedPr: null }),
        ]),
      ],
      segment: 0,
      index: 2,
    };
    const patch = placePatch(
      placeOf({ repoTab: "agent", navHistory }),
      true,
      ["agent"],
      "changes",
    );
    expect(patch.repoTab).toBe("changes");
    const trail = patch.navHistory as NavHistory;
    expect(currentSegment(trail)?.entries).toEqual([
      entry("history", { selectedCommitHash: "c1" }),
      entry("changes", { selectedFile: SELECTIONS.selectedFile }),
      entry("pulls", { selectedPr: null }),
    ]);
    expect(trail.index).toBe(1);
    expect(currentEntry(trail)?.tab).toBe(patch.repoTab);
    expect(Object.keys(patch).sort()).toEqual(
      [
        ...NAV_SELECTION_KEYS,
        "findingsLimits",
        "listFilters",
        "listScroll",
        "repointedPlaces",
        "pendingPrAlign",
        "pendingIssueAlign",
        "pendingCommitReveal",
        "repoTab",
        "navHistory",
      ].sort(),
    );
    for (const key of LANDING_KEYS) expect(patch).not.toHaveProperty(key);
  });

  it("gives the Changes stop no anchor when the hidden tab's stop carried one", () => {
    const navHistory: NavHistory = {
      segments: [
        segOf(REPO, null, [
          entry("history", { selectedCommitHash: "c1" }),
          entry("projects", {}, anchor("stored")),
        ]),
      ],
      segment: 0,
      index: 1,
    };
    const patch = placePatch(
      placeOf({ repoTab: "projects", navHistory }),
      true,
      ["projects"],
      "changes",
    );
    expect(patch.repoTab).toBe("changes");
    const trail = patch.navHistory as NavHistory;
    expect(currentEntry(trail)).toEqual(
      entry("changes", { selectedFile: SELECTIONS.selectedFile }),
    );
  });

  it("merges the Changes stop with an equal neighbour", () => {
    const navHistory: NavHistory = {
      segments: [
        segOf(REPO, null, [
          entry("history", { selectedCommitHash: "c1" }),
          // An equal copy, not the same object.
          entry("changes", {
            selectedFile: { path: "src/a.ts", staged: false, untracked: false },
          }),
          entry("agent"),
        ]),
      ],
      segment: 0,
      index: 2,
    };
    const trail = placePatch(
      placeOf({ repoTab: "agent", navHistory }),
      true,
      ["agent"],
      "changes",
    ).navHistory as NavHistory;
    expect(currentSegment(trail)?.entries).toEqual([
      entry("history", { selectedCommitHash: "c1" }),
      entry("changes", { selectedFile: SELECTIONS.selectedFile }),
    ]);
    expect(trail.index).toBe(1);
  });

  it("keeps the sidebar tab and only prunes when the place's tab is not hidden", () => {
    const navHistory: NavHistory = {
      segments: [
        segOf(REPO, null, [
          entry("agent"),
          entry("changes", { selectedFile: null }),
          entry("issues", { selectedIssue: null }),
        ]),
      ],
      segment: 0,
      index: 2,
    };
    const patch = placePatch(placeOf({ navHistory }), true, ["agent"], "pulls");
    expect(patch.repoTab).toBe("issues");
    expect(patch.navHistory).toEqual(pruneHiddenTabs(navHistory, ["agent"]));
    expect(currentSegment(patch.navHistory as NavHistory)?.entries).toEqual([
      entry("changes", { selectedFile: null }),
      entry("issues", { selectedIssue: null }),
    ]);
  });

  it("replaces no stop in a trail that has none", () => {
    expect(
      replaceCurrentStop(EMPTY_NAV_HISTORY, ["agent"], "changes", SELECTIONS),
    ).toBe(EMPTY_NAV_HISTORY);
  });

  it("names the sidebar tab a place lands on", () => {
    expect(
      placeLandingTab(placeOf({ repoTab: "agent" }), ["agent"], "changes"),
    ).toBe("changes");
    expect(
      placeLandingTab(placeOf({ repoTab: "agent" }), ["agent"], "pulls"),
    ).toBe("pulls");
    expect(placeLandingTab(placeOf({ repoTab: "agent" }), [], "pulls")).toBe(
      "agent",
    );
    expect(placeLandingTab(placeOf(), ["agent"], "pulls")).toBe("issues");
  });

  it("lands a hidden tab's place on the given first-slot tab, trail stop included", () => {
    const navHistory: NavHistory = {
      segments: [
        segOf(REPO, null, [
          entry("history", { selectedCommitHash: "c1" }),
          entry("agent"),
        ]),
      ],
      segment: 0,
      index: 1,
    };
    const patch = placePatch(
      placeOf({ repoTab: "agent", navHistory }),
      true,
      ["agent"],
      "pulls",
    );
    expect(patch.repoTab).toBe("pulls");
    const trail = patch.navHistory as NavHistory;
    expect(currentEntry(trail)?.tab).toBe("pulls");
    expect(currentSegment(trail)?.entries.map((e) => e.tab)).toEqual([
      "history",
      "pulls",
    ]);
  });

  it("hands a full trail back as it was", () => {
    const entries = Array.from({ length: NAV_HISTORY_CAP }, (_, i) =>
      entry("history", { selectedCommitHash: `c${i}` }),
    );
    const navHistory: NavHistory = {
      segments: [segOf(REPO, "origin", entries)],
      segment: 0,
      index: NAV_HISTORY_CAP - 1,
    };
    expect(
      placePatch(placeOf({ navHistory }), true, [], "changes").navHistory,
    ).toBe(navHistory);
  });
});

describe("repointedPlacesAfter and repointedPlaceFor", () => {
  const kept = (path: string, prSearch: string): RepointedPlace => ({
    path,
    findingsLimits: LIMITS,
    listFilters: { ...useUiStore.getInitialState().listFilters, prSearch },
    listScroll: {},
  });

  it("adds the departing folder's list state under its key, in the store's spelling", () => {
    const s = stateOf({ repoPath: "C:/Repos/Alpha", repointedPlaces: {} });
    const map = repointedPlacesAfter(s, GAMMA);
    expect(Object.keys(map)).toEqual(["c:/repos/alpha"]);
    expect(map["c:/repos/alpha"].path).toBe("C:/Repos/Alpha");
    expect(map["c:/repos/alpha"].findingsLimits).toBe(LIMITS);
    expect(map["c:/repos/alpha"].listFilters).toBe(s.listFilters);
    expect(map["c:/repos/alpha"].listScroll).toBe(SCROLL);
  });

  it("drops the arriving folder's entry, under any spelling", () => {
    const s = stateOf({
      repointedPlaces: { "c:/repos/beta": kept(OTHER, "b") },
    });
    expect(repointedPlacesAfter(s, "C:\\Repos\\BETA")).toEqual({
      "c:/repos/alpha": {
        path: REPO,
        findingsLimits: LIMITS,
        listFilters: s.listFilters,
        listScroll: SCROLL,
      },
    });
  });

  it("keeps an entry whose repository has a stop in the trail and drops one that has none", () => {
    const s = stateOf({
      repointedPlaces: {
        "c:/repos/beta": kept(OTHER, "b"),
        "c:/repos/gamma": kept(GAMMA, "g"),
      },
    });
    const map = repointedPlacesAfter(s, "C:/repos/delta");
    expect(Object.keys(map).sort()).toEqual([
      "c:/repos/alpha",
      "c:/repos/beta",
    ]);
    expect(map["c:/repos/beta"]).toBe(s.repointedPlaces["c:/repos/beta"]);
  });

  it("keeps the departing entry when its repository has no stop in the trail", () => {
    const s = stateOf({
      navHistory: EMPTY_NAV_HISTORY,
      repointedPlaces: { "c:/repos/beta": kept(OTHER, "b") },
    });
    expect(Object.keys(repointedPlacesAfter(s, GAMMA))).toEqual([
      "c:/repos/alpha",
    ]);
  });

  it("refuses a state with no repository open", () => {
    expect(() =>
      repointedPlacesAfter(stateOf({ repoPath: null }), GAMMA),
    ).toThrow();
  });

  it("a letter-case variant is another folder where paths are case-sensitive", () => {
    const cased = kept("C:/repos/Alpha", "cased");
    expect(
      repointedPlaceFor({ "c:/repos/alpha": cased }, "C:/repos/alpha", false),
    ).toBeNull();
    expect(
      repointedPlaceFor({ "c:/repos/alpha": cased }, "C:/repos/alpha", true),
    ).toBe(cased);
  });

  it("finds an entry saved with backslashes on every platform", () => {
    const slashed = kept("C:\\repos\\alpha", "slashed");
    for (const foldCase of [false, true]) {
      expect(
        repointedPlaceFor({ "c:/repos/alpha": slashed }, REPO, foldCase),
      ).toBe(slashed);
    }
  });

  it("answers null for a folder with no entry", () => {
    expect(
      repointedPlaceFor({ "c:/repos/beta": kept(OTHER, "b") }, REPO, true),
    ).toBeNull();
    expect(
      repointedPlaceFor(EMPTY_REPOINTED_PLACES, "constructor", true),
    ).toBeNull();
  });
});

describe("the place map", () => {
  const place = (path = REPO): RepoPlace =>
    capturePlace(stateOf({ repoPath: path }), null, () => undefined);

  beforeEach(() => {
    undone.answer = false;
    undone.asked = [];
  });

  it("takes a saved place once", () => {
    expect(takeRepoPlace("alpha-id")).toBeNull();
    const p = place();
    saveRepoPlace("alpha-id", p);
    expect(takeRepoPlace("alpha-id")).toBe(p);
    expect(takeRepoPlace("alpha-id")).toBeNull();
  });

  it("takes a place saved under another spelling of the identity", () => {
    const p = place();
    saveRepoPlace("C:/Repos/Alpha/.git", p);
    expect(takeRepoPlace("c:\\repos\\alpha\\.git")).toBe(p);
    expect(takeRepoPlace("C:/Repos/Alpha/.git")).toBeNull();
  });

  it("a rollback that lists the identity under another spelling restores its place", () => {
    undone.answer = true;
    const p = place();
    saveRepoPlace("C:/Repos/Alpha/.git", p);
    deliver(["beta-id"], { rollback: false, change: 1 });
    deliver(["C:\\REPOS\\alpha\\.git", "beta-id"], {
      rollback: true,
      change: 1,
    });
    expect(takeRepoPlace("C:/Repos/Alpha/.git")).toBe(p);
  });

  it("keeps one place per identity, the latest save", () => {
    saveRepoPlace("alpha-id", place());
    const later = place("C:/repos/alpha-wt");
    saveRepoPlace("alpha-id", later);
    expect(takeRepoPlace("alpha-id")).toBe(later);
  });

  it("a rollback restores a left tab's place when the store says its removal is undone", () => {
    undone.answer = true;
    const alpha = place();
    saveRepoPlace("alpha-id", alpha);
    deliver(["beta-id"], { rollback: false, change: 1 });
    deliver(["alpha-id", "beta-id"], { rollback: true, change: 2 });
    expect(takeRepoPlace("alpha-id")).toBe(alpha);
    // Asked about the change that parked the place, not the one rolling back.
    expect(undone.asked).toEqual([["alpha-id", 1]]);
  });

  it("a rollback restores nothing when the store says the removal stands", () => {
    saveRepoPlace("alpha-id", place());
    deliver(["beta-id"], { rollback: false, change: 1 });
    deliver(["alpha-id", "beta-id"], { rollback: true, change: 1 });
    expect(takeRepoPlace("alpha-id")).toBeNull();
    expect(undone.asked).toEqual([["alpha-id", 1]]);
    // The refused park is gone: leaving again with no place, then another
    // rollback re-list, restores nothing and asks nothing more.
    deliver(["beta-id"], { rollback: false, change: 2 });
    deliver(["alpha-id", "beta-id"], { rollback: true, change: 2 });
    expect(takeRepoPlace("alpha-id")).toBeNull();
    expect(undone.asked).toEqual([["alpha-id", 1]]);
  });

  it("any other re-list discards a left tab's place", () => {
    undone.answer = true;
    saveRepoPlace("alpha-id", place());
    deliver(["beta-id"], { rollback: false, change: 1 });
    deliver(["alpha-id", "beta-id"], { rollback: false, change: 2 });
    expect(takeRepoPlace("alpha-id")).toBeNull();
    // The park is gone: leaving again with no place, then a rollback re-list,
    // restores nothing.
    deliver(["beta-id"], { rollback: false, change: 4 });
    deliver(["alpha-id", "beta-id"], { rollback: true, change: 4 });
    expect(takeRepoPlace("alpha-id")).toBeNull();
    saveRepoPlace("alpha-id", place());
    deliver(["beta-id"], { rollback: false, change: 3 });
    deliver(["alpha-id", "beta-id"]);
    expect(takeRepoPlace("alpha-id")).toBeNull();
    // A non-rollback re-list never asks the store.
    expect(undone.asked).toEqual([]);
    // The re-list with no change discarded the park as well.
    deliver(["beta-id"], { rollback: false, change: 5 });
    deliver(["alpha-id", "beta-id"], { rollback: true, change: 5 });
    expect(takeRepoPlace("alpha-id")).toBeNull();
  });

  it("a rollback asks with no id about a place a delivery with no change parked", () => {
    saveRepoPlace("alpha-id", place());
    deliver(["beta-id"]);
    deliver(["alpha-id", "beta-id"], { rollback: true, change: 5 });
    expect(takeRepoPlace("alpha-id")).toBeNull();
    expect(undone.asked).toEqual([["alpha-id", undefined]]);
  });

  it("a place the identity holds when its change rolls back wins over the parked one", () => {
    undone.answer = true;
    saveRepoPlace("alpha-id", place());
    deliver(["beta-id"], { rollback: false, change: 1 });
    const newer = place("C:/repos/alpha-wt");
    saveRepoPlace("alpha-id", newer);
    deliver(["alpha-id", "beta-id"], { rollback: true, change: 1 });
    expect(takeRepoPlace("alpha-id")).toBe(newer);
  });

  it("a left tab's parked place is out of takeRepoPlace's reach", () => {
    saveRepoPlace("alpha-id", place());
    deliver(["beta-id"]);
    expect(takeRepoPlace("alpha-id")).toBeNull();
  });

  it("deletes the places of identities a delivery omits, and nothing else", () => {
    const alpha = place();
    const beta = place(OTHER);
    saveRepoPlace("alpha-id", alpha);
    saveRepoPlace("beta-id", beta);
    const before = useUiStore.getState();
    deliver(["beta-id", "gamma-id"]);
    expect(useUiStore.getState()).toBe(before);
    expect(takeRepoPlace("alpha-id")).toBeNull();
    expect(takeRepoPlace("beta-id")).toBe(beta);
  });

  it("gives a tab that comes back no place", () => {
    saveRepoPlace("alpha-id", place());
    deliver([]);
    deliver(["alpha-id"]);
    expect(takeRepoPlace("alpha-id")).toBeNull();
  });

  it("starts empty in a fresh module instance", async () => {
    saveRepoPlace("alpha-id", place());
    vi.resetModules();
    const fresh = await import("@/lib/stores/repo-place");
    expect(fresh.takeRepoPlace("alpha-id")).toBeNull();
    expect(takeRepoPlace("alpha-id")).not.toBeNull();
  });
});
