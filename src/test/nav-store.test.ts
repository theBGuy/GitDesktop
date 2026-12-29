import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteLens } from "@/lib/git/types";
import type { UserWorktree } from "@/lib/git/worktree";
import type { RepoTabEntry } from "@/lib/repo-tabs/list";
import {
  __resetRepoTabsForTests,
  addRepoTab,
  captureDeparture,
  closeRepoTab,
  type DepartureCell,
  getRepoTabs,
  loadRepoTabs,
  moveRepoTab,
  planRetarget,
  RETARGET_LOOKUP_BOUND_MS,
  tabKnownForPath,
} from "@/lib/repo-tabs/store";
import {
  __resetNavHistoryForTests,
  type BoardAnchor,
  canGoBack,
  canGoForward,
  canReachBack,
  canReachForward,
  currentEntry,
  currentSegment,
  departingTrail,
  dropRepository,
  NAV_HISTORY_CAP,
  NAV_SELECTION_FIELDS,
  type NavCarry,
  type NavEntry,
  type NavHistory,
  type NavSegment,
  type NavTabProbe,
  type NavTargetCheck,
  pruneHiddenTabs,
  readNavAnchor,
  recordNavigation,
  registerNavAnchorProvider,
  registerNavLensReader,
  registerNavTabProbe,
  respellTrail,
  restoreStep,
  restoreTarget,
  sameLocation,
  seedHistory,
  selectionOf,
  syncLens,
} from "@/lib/stores/nav-history";
import {
  __resetRepoPlacesForTests,
  capturePlace,
  placePatch,
  saveRepoPlace,
  takeRepoPlace,
} from "@/lib/stores/repo-place";
import {
  __resetRepointedParkForTests,
  claimWarmRepoShell,
  DEFAULT_LIST_FILTERS,
  type FindingsLimits,
  type ListFilters,
  type OpenPlace,
  type RepoTab,
  registerRepoShellWarmup,
  type UiState,
  useUiStore,
} from "@/lib/stores/ui";

// The real tab store over an in-memory "repo-tabs.json" (every other store file keeps
// the real plugin store), a pass-through lock, a rollback over the in-memory copy, and
// identity and worktree reads a case scripts. By default no path is a repository and
// the identity memo knows nothing, which is what the cases without tabs see.
const tabsFake = vi.hoisted(() => ({
  disk: new Map<string, unknown>(),
  cache: new Map<string, unknown>(),
  opened: false,
  store: null as unknown,
  ids: new Map<string, string>(),
  peek: new Map<string, string>(),
  identity: vi.fn<(repo: string) => Promise<string>>(),
  list: vi.fn<(repo: string, opts?: { prune?: boolean }) => Promise<unknown>>(),
}));

function copyInto(from: Map<string, unknown>, to: Map<string, unknown>) {
  to.clear();
  for (const [k, v] of from) to.set(k, structuredClone(v));
}

vi.mock("@/lib/plugin-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/plugin-store")>();
  const store = {
    get: async (key: string) => structuredClone(tabsFake.cache.get(key)),
    set: async (key: string, value: unknown) => {
      tabsFake.cache.set(key, structuredClone(value));
    },
    save: async () => copyInto(tabsFake.cache, tabsFake.disk),
    entries: async () => [...tabsFake.cache.entries()],
  };
  tabsFake.store = store;
  return {
    ...real,
    memoizedStoreLoader: (file: string) =>
      file === "repo-tabs.json"
        ? async () => {
            if (!tabsFake.opened) {
              tabsFake.opened = true;
              copyInto(tabsFake.disk, tabsFake.cache);
            }
            return store as never;
          }
        : real.memoizedStoreLoader(file),
    reloadToleratingEmptyStore: async (
      s: Parameters<typeof real.reloadToleratingEmptyStore>[0],
    ) =>
      (s as unknown) === store
        ? copyInto(tabsFake.disk, tabsFake.cache)
        : real.reloadToleratingEmptyStore(s),
  };
});
vi.mock("@/lib/app-store-lock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-store-lock")>()),
  withAppStoreLock: (_file: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/plugin-store-rollback", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/plugin-store-rollback")>();
  return {
    ...real,
    writeWithRollback: async (
      s: Parameters<typeof real.writeWithRollback>[0],
      fn: () => Promise<unknown>,
    ) => {
      if ((s as unknown) !== tabsFake.store)
        return real.writeWithRollback(s, fn);
      const before = new Map(tabsFake.cache);
      try {
        return await fn();
      } catch (error) {
        copyInto(before, tabsFake.cache);
        throw error;
      }
    },
  };
});
vi.mock("@/lib/git/repo-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/repo-identity")>()),
  repoIdentityStrict: (repo: string) => tabsFake.identity(repo),
  peekRepoIdentity: (repo: string) => tabsFake.peek.get(repo),
}));
vi.mock("@/lib/git/worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/git/worktree")>()),
  listUserWorktrees: (repo: string, opts?: { prune?: boolean }) =>
    tabsFake.list(repo, opts),
}));

function mainWorktree(path: string): UserWorktree {
  return {
    path,
    branch: "main",
    head: "a".repeat(40),
    isMain: true,
    isDetached: false,
    isLocked: false,
    lockReason: "",
    lastActivityMs: null,
  };
}

// The store wiring: the recorder's subscribe, goBack/goForward, the three
// non-bumping writers and the navigator hop marks, driven through useUiStore.
// jsdom has no View Transitions API, so every navigator applies synchronously.

const REPO = "C:/repos/alpha";
const OTHER = "C:/repos/beta";

const st = () => useUiStore.getState();
const hist = () => st().navHistory;
/** The current segment's entries and stamp; `segmentTabs` reads every segment. */
const entries = (): readonly NavEntry[] =>
  currentSegment(hist())?.entries ?? [];
const lens = () => currentSegment(hist())?.lens ?? null;
/** The user's own click on one row of History. */
const pick = (hash: string) =>
  st().pickCommits(hash, { hashes: [hash], anchor: hash, unbroken: true });
const tabs = () => entries().map((e) => e.tab);
const current = (): NavEntry => entries()[hist().index];

const issue = (n: number) => ({ kind: "remote" as const, id: String(n) });
const pr = (n: number) => ({ kind: "remote" as const, id: String(n) });
const file = (path: string) => ({ path, staged: false, untracked: false });
const anchor = (projectId: string): BoardAnchor => ({
  projectId,
  viewId: "v1",
  itemId: "card-1",
  showArchived: false,
});

function enterRepo(root = REPO) {
  st().openRepo({ root, name: root.split("/").pop() ?? root });
}

/** Counts store notifications from now on; the returned function stops counting. */
function countNotifications() {
  let count = 0;
  const unsubscribe = useUiStore.subscribe(() => {
    count += 1;
  });
  return {
    get count() {
      return count;
    },
    stop: unsubscribe,
  };
}

/** The history invariants (per segment: no two adjacent equal locations, no non-current
 *  entry on a hidden tab, never empty; across segments: the cap, no two equal neighbours,
 *  `segment` and `index` on an entry) and "canGo* true exactly when a press changes
 *  location", a repository or lens change counting as one, checked after every store
 *  change until the returned function runs, or the file's `afterEach` ends it for a case
 *  that failed first. */
function watchInvariants(): () => string[] {
  const problems: string[] = [];
  const unsubscribe = useUiStore.subscribe((s) => {
    const { segments, segment, index } = s.navHistory;
    if (s.view !== "repo") return;
    const total = segments.reduce((n, seg) => n + seg.entries.length, 0);
    if (total > NAV_HISTORY_CAP) problems.push("over the cap");
    const seg: NavSegment | undefined = segments[segment];
    if (segments.length > 0 && (seg === undefined || !seg.entries[index]))
      problems.push(`segment ${segment} index ${index} names no entry`);
    segments.forEach((x, n) => {
      if (x.entries.length === 0) problems.push(`segment ${n} is empty`);
      const prev = segments[n - 1];
      if (prev && prev.repoPath === x.repoPath && prev.lens === x.lens)
        problems.push(`segments ${n - 1} and ${n} are one place`);
      x.entries.forEach((e, i) => {
        if (i > 0 && sameLocation(x.entries[i - 1], e))
          problems.push(`entries ${n}:${i - 1} and ${n}:${i} are one location`);
        if ((n !== segment || i !== index) && s.navHiddenTabs.includes(e.tab))
          problems.push(`entry ${n}:${i} is on hidden tab ${e.tab}`);
      });
    });
    if (seg === undefined) return;
    const here = { tab: s.repoTab, selection: selectionOf(s.repoTab, s) };
    const back = seg.entries[index - 1];
    const fwd = seg.entries[index + 1];
    const backMoves =
      back !== undefined ? !sameLocation(back, here) : segment > 0;
    const fwdMoves =
      fwd !== undefined
        ? !sameLocation(fwd, here)
        : segment < segments.length - 1;
    if (canGoBack(s) !== backMoves)
      problems.push("canGoBack disagrees with the trail");
    if (canGoForward(s) !== fwdMoves)
      problems.push("canGoForward disagrees with the trail");
  });
  openWatches.add(unsubscribe);
  return () => {
    openWatches.delete(unsubscribe);
    unsubscribe();
    return problems;
  };
}

/** The subscriptions `watchInvariants` opened that no call has ended yet. */
const openWatches = new Set<() => void>();

beforeEach(() => {
  useUiStore.setState(useUiStore.getInitialState(), true);
  __resetNavHistoryForTests();
  tabsFake.identity.mockReset();
  tabsFake.identity.mockImplementation(
    async (repo) => tabsFake.ids.get(repo) ?? repo,
  );
  tabsFake.list.mockReset();
  tabsFake.list.mockImplementation(async (repo) => [mainWorktree(repo)]);
});
afterEach(async () => {
  for (const end of openWatches) end();
  openWatches.clear();
  useUiStore.setState(useUiStore.getInitialState(), true);
  __resetNavHistoryForTests();
  // No tab, place or identity answer reaches a later case.
  await __resetRepoTabsForTests();
  tabsFake.disk.clear();
  tabsFake.cache.clear();
  tabsFake.opened = false;
  tabsFake.ids.clear();
  tabsFake.peek.clear();
  __resetRepoPlacesForTests();
  __resetRepointedParkForTests();
});

describe("repo switch and close", () => {
  it("opening a repo leaves one entry at the landing, index 0, stamp null", () => {
    enterRepo();
    expect(hist()).toEqual({
      segments: [
        {
          repoPath: REPO,
          repoName: "alpha",
          lens: null,
          entries: [
            { tab: "changes", selection: { selectedFile: null }, anchor: null },
          ],
        },
      ],
      segment: 0,
      index: 0,
    });
  });

  it("re-opening and switching repos start over; closing leaves nothing", () => {
    enterRepo();
    st().setRepoTab("issues");
    st().setRepoTab("history");
    enterRepo();
    expect(tabs()).toEqual(["changes"]);
    st().setRepoTab("issues");
    useUiStore.setState({
      boardReturn: { anchor: anchor("p"), epoch: st().interactionEpoch },
    });
    enterRepo(OTHER);
    expect(tabs()).toEqual(["changes"]);
    expect(st().boardReturn).toBeNull();
    st().setRepoTab("tags");
    useUiStore.setState({
      boardReturn: { anchor: anchor("p"), epoch: st().interactionEpoch },
    });
    st().closeRepo();
    expect(st().view).toBe("welcome");
    expect(hist().segments).toEqual([]);
    expect(hist().segment).toBe(-1);
    expect(hist().index).toBe(-1);
    expect(st().boardReturn).toBeNull();
  });

  it.each([
    [
      "openPr",
      () =>
        st().openPr({
          kind: "remote",
          repoPath: OTHER,
          repoName: "beta",
          ref: "7",
          section: null,
        }),
      "pulls",
    ],
    [
      "openIssue",
      () => st().openIssue({ repoPath: OTHER, repoName: "beta", number: 7 }),
      "issues",
    ],
    [
      "openRun",
      () => st().openRun({ repoPath: OTHER, repoName: "beta", runId: 7 }),
      "actions",
    ],
    [
      "openAgentTab",
      () => st().openAgentTab({ repoPath: OTHER, repoName: "beta" }),
      "agent",
    ],
    [
      "openRepoView",
      () =>
        st().openRepoView({ repoPath: OTHER, repoName: "beta", tab: "tags" }),
      "tags",
    ],
  ] as const)(
    "a cross-repo %s landing re-seeds at the landing",
    (_n, land, tab) => {
      enterRepo();
      st().setRepoTab("issues");
      st().setRepoTab("history");
      land();
      expect(st().repoPath).toBe(OTHER);
      expect(hist().segments).toHaveLength(1);
      expect(currentSegment(hist())?.repoPath).toBe(OTHER);
      expect(tabs()).toEqual([tab]);
      expect(hist().index).toBe(0);
      expect(lens()).toBeNull();
    },
  );
});

describe("same-repo tab changes push", () => {
  it.each([
    ["setRepoTab", () => st().setRepoTab("pulls"), "pulls"],
    ["openCommit", () => st().openCommit("abc"), "history"],
    ["requestCreate", () => st().requestCreate("issue"), "issues"],
    ["landAmend", () => st().landAmend("abc", null, "t", "b"), "changes"],
    [
      "openPr",
      () =>
        st().openPr({
          kind: "remote",
          repoPath: REPO,
          repoName: "alpha",
          ref: "3",
          section: null,
        }),
      "pulls",
    ],
    [
      "openIssue",
      () => st().openIssue({ repoPath: REPO, repoName: "alpha", number: 3 }),
      "issues",
    ],
    [
      "openRun",
      () => st().openRun({ repoPath: REPO, repoName: "alpha", runId: 3 }),
      "actions",
    ],
    [
      "openAgentTab",
      () => st().openAgentTab({ repoPath: REPO, repoName: "alpha" }),
      "agent",
    ],
    [
      "openRepoView",
      () =>
        st().openRepoView({
          repoPath: REPO,
          repoName: "alpha",
          tab: "findings",
        }),
      "findings",
    ],
  ] as const)(
    "%s pushes one entry and drops forward entries",
    (name, write, tab) => {
      enterRepo();
      st().setRepoTab("tags");
      st().setRepoTab("insights");
      st().goBack();
      expect(tabs()).toEqual(["changes", "tags", "insights"]);
      const epoch = st().interactionEpoch;
      write();
      expect(st().repoTab).toBe(tab);
      expect(tabs()).toEqual(["changes", "tags", tab]);
      expect(hist().index).toBe(2);
      expect(st().interactionEpoch).toBe(
        name === "landAmend" ? epoch : epoch + 1,
      );
    },
  );

  it("records a tab written under an overlay as one push when the repo returns", () => {
    enterRepo();
    st().openSettings();
    const before = hist();
    st().setRepoTab("history");
    expect(hist()).toBe(before);
    st().closeSettings();
    expect(tabs()).toEqual(["changes", "history"]);
    expect(hist().index).toBe(1);
  });
});

describe("unmarked same-tab selections update in place", () => {
  const cases: [string, RepoTab, Partial<UiState>, () => void][] = [
    [
      "selectFile",
      "changes",
      { selectedFile: file("a") },
      () => st().selectFile(file("b")),
    ],
    [
      "clearSelectedFile",
      "changes",
      { selectedFile: file("a") },
      () => st().clearSelectedFile(),
    ],
    [
      "advanceSelectedFile",
      "changes",
      { selectedFile: file("a") },
      () => st().advanceSelectedFile(file("b")),
    ],
    ["pickCommits", "history", { selectedCommitHash: "a" }, () => pick("b")],
    [
      "clearSelectedCommit",
      "history",
      { selectedCommitHash: "a" },
      () => st().clearSelectedCommit(),
    ],
    [
      "landSelectedCommit",
      "history",
      { selectedCommitHash: "a" },
      () => st().landSelectedCommit("b"),
    ],
    [
      "setCompareBranch",
      "compare",
      { compareBranch: "main" },
      () => st().setCompareBranch("dev"),
    ],
    [
      "defaultCompareBranch",
      "compare",
      { compareBranch: "main" },
      () => st().defaultCompareBranch("dev"),
    ],
    [
      "selectCompareCommit",
      "compare",
      { compareBranch: "main" },
      () => st().selectCompareCommit("c"),
    ],
    ["selectPr", "pulls", { selectedPr: pr(1) }, () => st().selectPr(pr(2))],
    [
      "selectPrWithAlign",
      "pulls",
      { selectedPr: pr(1) },
      () => st().selectPrWithAlign(pr(2)),
    ],
    [
      "clearRemoteSelections",
      "pulls",
      { selectedPr: pr(1) },
      () => st().clearRemoteSelections(),
    ],
    [
      "selectIssue",
      "issues",
      { selectedIssue: issue(1) },
      () => st().selectIssue(issue(2)),
    ],
    [
      "selectIssueWithAlign",
      "issues",
      { selectedIssue: issue(1) },
      () => st().selectIssueWithAlign(issue(2)),
    ],
    [
      "selectDiscussion",
      "discussions",
      { selectedDiscussion: { number: 1 } },
      () => st().selectDiscussion({ number: 2 }),
    ],
    ["selectRun", "actions", { selectedRunId: 1 }, () => st().selectRun(2)],
    [
      "selectFinding",
      "findings",
      { selectedFinding: { type: "alert", number: 1 } },
      () => st().selectFinding({ type: "advisory", ghsaId: "GHSA-1" }),
    ],
    [
      "selectTag",
      "tags",
      { selectedTag: { tag: "v1" } },
      () => st().selectTag({ tag: "v2" }),
    ],
    [
      "setSelectedTodo",
      "code-todos",
      { selectedTodo: { path: "a.ts", line: 1, marker: "TODO", text: "x" } },
      () =>
        st().setSelectedTodo({
          path: "a.ts",
          line: 2,
          marker: "TODO",
          text: "x",
        }),
    ],
  ];

  it.each(cases)(
    "%s rewrites the current entry and keeps forward entries",
    (_n, tab, pre, write) => {
      enterRepo();
      useUiStore.setState(pre);
      st().setRepoTab("insights");
      st().setRepoTab(tab);
      st().setRepoTab("tasks");
      st().goBack();
      expect(tabs()).toEqual(["changes", "insights", tab, "tasks"]);
      const before = current();
      write();
      expect(tabs()).toEqual(["changes", "insights", tab, "tasks"]);
      expect(hist().index).toBe(2);
      expect(current().selection).not.toEqual(before.selection);
      expect(current().selection).toEqual(selectionOf(tab, st()));
    },
  );
});

describe("marked selections", () => {
  function onIssues() {
    enterRepo();
    st().setRepoTab("issues");
    st().selectIssue(issue(1));
    st().setRepoTab("tags");
    st().goBack();
  }

  it("a marked change pushes and drops forward entries; an equal one pushes nothing", () => {
    onIssues();
    st().markLinkHop();
    st().selectIssue(issue(2));
    expect(entries().map((e) => e.selection)).toEqual([
      { selectedFile: null },
      { selectedIssue: issue(1) },
      { selectedIssue: issue(2) },
    ]);
    expect(hist().index).toBe(2);
    const before = hist();
    st().markLinkHop();
    st().selectIssue(issue(2));
    expect(hist()).toBe(before);
  });

  it("selectPrWithAlign pushes when marked", () => {
    enterRepo();
    st().setRepoTab("pulls");
    st().markLinkHop();
    st().selectPrWithAlign(pr(4));
    expect(tabs()).toEqual(["changes", "pulls", "pulls"]);
  });

  it("selectIssueWithAlign pushes when marked", () => {
    enterRepo();
    st().setRepoTab("issues");
    st().markLinkHop();
    st().selectIssueWithAlign(issue(4));
    expect(tabs()).toEqual(["changes", "issues", "issues"]);
  });

  it("a mark retired by its microtask never pushes", async () => {
    onIssues();
    st().markLinkHop();
    await Promise.resolve();
    st().selectIssue(issue(2));
    expect(tabs()).toEqual(["changes", "issues", "tags"]);
    expect(current().selection).toEqual({ selectedIssue: issue(2) });
  });

  it("a mark spent by an unrelated store write never pushes", () => {
    onIssues();
    st().markLinkHop();
    st().setActivityOpen(true);
    st().selectIssue(issue(2));
    expect(tabs()).toEqual(["changes", "issues", "tags"]);
    expect(current().selection).toEqual({ selectedIssue: issue(2) });
  });

  it("a write to another tab's selection changes nothing", () => {
    onIssues();
    st().setRepoTab("pulls");
    const before = hist();
    st().selectIssue(issue(9));
    st().markLinkHop();
    pick("abc");
    expect(hist()).toBe(before);
  });
});

describe("goBack / goForward", () => {
  function trail() {
    enterRepo();
    st().setRepoTab("issues");
    st().selectIssue(issue(1));
    st().markLinkHop();
    st().selectIssue(issue(2));
    st().setRepoTab("pulls");
    st().selectPr(pr(3));
  }

  it("applies in one notification, bumps once, pushes nothing", () => {
    trail();
    // The current entry goes stale without the recorder seeing it: the restore
    // must rewrite the departing entry from live state.
    useUiStore.setState({ selectedPr: pr(4), navHistory: { ...hist() } });
    const epoch = st().interactionEpoch;
    const notes = countNotifications();
    st().goBack();
    notes.stop();
    expect(notes.count).toBe(1);
    expect(st().interactionEpoch).toBe(epoch + 1);
    expect(st().repoTab).toBe("issues");
    expect(st().selectedIssue).toEqual(issue(2));
    expect(tabs()).toEqual(["changes", "issues", "issues", "pulls"]);
    expect(hist().index).toBe(2);
    expect(entries()[3].selection).toEqual({ selectedPr: pr(4) });
    st().goBack();
    expect(st().selectedIssue).toEqual(issue(1));
    st().goForward();
    st().goForward();
    expect(st().repoTab).toBe("pulls");
    expect(st().selectedPr).toEqual(pr(4));
    expect(entries()).toHaveLength(4);
    expect(hist().index).toBe(3);
  });

  it("builds a patch with no view, repoPath, repoName or previousView key", () => {
    trail();
    const step = restoreStep(st(), -1, readNavAnchor);
    expect(step).not.toBeNull();
    for (const key of ["view", "repoPath", "repoName", "previousView"])
      expect(Object.hasOwn(step?.patch ?? {}, key)).toBe(false);
  });

  it("writes the stored item unvalidated, and a later prune folds in place", () => {
    trail();
    st().goBack();
    expect(st().selectedIssue).toEqual(issue(2));
    st().clearRemoteSelections();
    expect(current().selection).toEqual({ selectedIssue: null });
    expect(tabs()).toEqual(["changes", "issues", "issues", "pulls"]);
  });

  it("an empty direction sets nothing and reads no anchor", () => {
    enterRepo();
    const provider = vi.fn(() => anchor("p"));
    registerNavAnchorProvider("changes", provider);
    const before = st();
    st().goBack();
    st().goForward();
    expect(st()).toBe(before);
    expect(provider).not.toHaveBeenCalled();
  });

  it("reads the anchor once on the open, then sets nothing and reads none under the overlay", () => {
    enterRepo();
    st().setRepoTab("issues");
    st().goBack();
    const provider = vi.fn(() => anchor("p"));
    registerNavAnchorProvider("changes", provider);
    st().openHelp();
    expect(provider).toHaveBeenCalledTimes(1);
    const before = st();
    st().goBack();
    st().goForward();
    expect(st()).toBe(before);
    expect(provider).toHaveBeenCalledTimes(1);
  });
});

describe("overlays", () => {
  it.each([
    ["Settings", () => st().openSettings(), () => st().closeSettings()],
    ["Help", () => st().openHelp(), () => st().closeHelp()],
    ["Explore", () => st().openExplore(), () => st().closeExplore()],
    ["My Work", () => st().openMyWork(), () => st().closeMyWork()],
  ] as const)(
    "opening and closing %s leaves the history identical when no provider has a new answer",
    (_n, open, close) => {
      enterRepo();
      st().setRepoTab("issues");
      const before = hist();
      open();
      expect(hist()).toBe(before);
      close();
      expect(st().view).toBe("repo");
      expect(hist()).toBe(before);
    },
  );

  it("a location written under an overlay is folded in place when it closes", () => {
    enterRepo();
    st().setRepoTab("issues");
    st().openSettings();
    const before = hist();
    st().selectIssue(issue(5));
    expect(hist()).toBe(before);
    st().closeSettings();
    expect(tabs()).toEqual(["changes", "issues"]);
    expect(current().selection).toEqual({ selectedIssue: issue(5) });
  });

  it("a My Work landing into the same repo pushes on top of the overlaid location", () => {
    enterRepo();
    st().setRepoTab("issues");
    st().openMyWork();
    st().openPr({
      kind: "remote",
      repoPath: REPO,
      repoName: "alpha",
      ref: "7",
      section: null,
    });
    expect(st().view).toBe("repo");
    expect(tabs()).toEqual(["changes", "issues", "pulls"]);
    expect(current().selection).toEqual({ selectedPr: pr(7) });
  });
});

describe("PR restore align", () => {
  it("Back onto a PR entry leaves the align unarmed and clears the reveal one-shots", () => {
    enterRepo();
    st().setRepoTab("pulls");
    st().selectPr(pr(1));
    st().setRepoTab("issues");
    useUiStore.setState({
      pendingPrAlign: false,
      pendingPrSection: "files",
      pendingReviewId: "r1",
    });
    const filters = st().listFilters;
    st().goBack();
    expect(st().selectedPr).toEqual(pr(1));
    expect(st().pendingPrAlign).toBe(false);
    expect(st().pendingPrSection).toBeNull();
    expect(st().pendingReviewId).toBeNull();
    expect(st().listFilters).toBe(filters);
  });

  it("retires an armed align on any entry, and leaves the reveal one-shots alone off Pulls", () => {
    enterRepo();
    st().setRepoTab("pulls");
    st().setRepoTab("issues");
    useUiStore.setState({ pendingPrAlign: true });
    st().goBack();
    expect(st().pendingPrAlign).toBe(false);
    useUiStore.setState({
      pendingPrAlign: true,
      pendingPrSection: "files",
      pendingReviewId: "r1",
    });
    st().goForward();
    expect(st().repoTab).toBe("issues");
    expect(st().pendingPrAlign).toBe(false);
    expect(st().pendingPrSection).toBe("files");
    expect(st().pendingReviewId).toBe("r1");
  });

  it("an open's unanswered align is retired by a cross-segment step", () => {
    readLenses({ [REPO]: "origin", [OTHER]: "origin" });
    enterRepo();
    st().setRepoTab("issues");
    st().openPr({
      kind: "remote",
      repoPath: OTHER,
      repoName: "other",
      ref: "4",
      section: null,
      carryHistory: true,
    });
    expect(st().pendingPrAlign).toBe(true);
    st().goBack();
    expect(st().repoPath).toBe(REPO);
    expect(st().pendingPrAlign).toBe(false);
    st().goForward();
    expect(st().repoPath).toBe(OTHER);
    expect(st().selectedPr).toEqual(pr(4));
    expect(st().pendingPrAlign).toBe(false);
  });
});

describe("issue restore align", () => {
  it("Back onto an issue entry leaves the align unarmed and the list filters as they were", () => {
    enterRepo();
    st().setRepoTab("issues");
    st().selectIssue(issue(1));
    st().setRepoTab("tags");
    const filters = st().listFilters;
    st().goBack();
    expect(st().selectedIssue).toEqual(issue(1));
    expect(st().pendingIssueAlign).toBe(false);
    expect(st().listFilters).toBe(filters);
  });

  it("retires an armed align on any entry", () => {
    enterRepo();
    st().setRepoTab("issues");
    st().setRepoTab("tags");
    useUiStore.setState({ pendingIssueAlign: true });
    st().goBack();
    expect(st().pendingIssueAlign).toBe(false);
    useUiStore.setState({ pendingIssueAlign: true });
    st().goForward();
    expect(st().repoTab).toBe("tags");
    expect(st().pendingIssueAlign).toBe(false);
  });

  it("an open's unanswered align is retired by a cross-segment step", () => {
    readLenses({ [REPO]: "origin", [OTHER]: "origin" });
    enterRepo();
    st().setRepoTab("pulls");
    st().openIssue({
      repoPath: OTHER,
      repoName: "other",
      number: 4,
      carryHistory: true,
    });
    expect(st().pendingIssueAlign).toBe(true);
    st().goBack();
    expect(st().repoPath).toBe(REPO);
    expect(st().pendingIssueAlign).toBe(false);
    st().goForward();
    expect(st().repoPath).toBe(OTHER);
    expect(st().selectedIssue).toEqual(issue(4));
    expect(st().pendingIssueAlign).toBe(false);
  });
});

describe("History's commit reveal marker", () => {
  const X = "a".repeat(40);
  const Y = "b".repeat(40);

  it("openCommit arms it in the set that selects the commit", () => {
    enterRepo();
    st().openCommit(X);
    expect(st().repoTab).toBe("history");
    expect(st().selectedCommitHash).toBe(X);
    expect(st().pendingCommitReveal).toBe(X);
  });

  it("a pick inside History, a pruned selection and a repository switch each drop it", () => {
    enterRepo();
    st().openCommit(X);
    pick(Y);
    expect(st().pendingCommitReveal).toBeNull();

    st().openCommit(X);
    st().clearSelectedCommit();
    expect(st().pendingCommitReveal).toBeNull();

    st().openCommit(X);
    enterRepo(OTHER);
    expect(st().repoPath).toBe(OTHER);
    expect(st().pendingCommitReveal).toBeNull();
  });

  it("a Back/Forward step drops an unanswered one", () => {
    enterRepo();
    st().setRepoTab("issues");
    st().openCommit(X);
    st().goBack();
    expect(st().repoTab).toBe("issues");
    expect(st().pendingCommitReveal).toBeNull();
  });

  it("settleCommitReveal clears only the hash it names, and never bumps the epoch", () => {
    enterRepo();
    st().openCommit(X);
    st().openCommit(Y);
    const epoch = st().interactionEpoch;
    st().settleCommitReveal(X);
    expect(st().pendingCommitReveal).toBe(Y);
    st().settleCommitReveal(Y);
    expect(st().pendingCommitReveal).toBeNull();
    expect(st().interactionEpoch).toBe(epoch);
  });
});

describe("cap and field map", () => {
  it("never exceeds the cap, and index stays on the current location", () => {
    enterRepo();
    for (let i = 0; i < NAV_HISTORY_CAP + 10; i++)
      st().setRepoTab(i % 2 === 0 ? "issues" : "tags");
    expect(entries()).toHaveLength(NAV_HISTORY_CAP);
    expect(hist().index).toBe(NAV_HISTORY_CAP - 1);
    expect(current().tab).toBe(st().repoTab);
  });

  it("covers every selection field of the store's initial state", () => {
    const fromStore = Object.keys(useUiStore.getInitialState())
      .filter((k) => /^(selected[A-Z]|compare(Branch|CommitHash)$)/.test(k))
      .sort();
    const fromMap = [...new Set(Object.values(NAV_SELECTION_FIELDS).flat())];
    expect(fromMap.sort()).toEqual(fromStore);
  });
});

describe("board anchors", () => {
  it("stores the provider's answer on departure and arms the return on restore", () => {
    enterRepo();
    const unregisterA = registerNavAnchorProvider("projects", () =>
      anchor("A"),
    );
    st().setRepoTab("projects");
    st().setRepoTab("issues");
    expect(entries()[1].anchor).toEqual(anchor("A"));
    unregisterA();
    st().goBack();
    expect(st().repoTab).toBe("projects");
    expect(st().boardReturn).toEqual({
      anchor: anchor("A"),
      epoch: st().interactionEpoch,
    });
    const unregisterB = registerNavAnchorProvider("projects", () =>
      anchor("B"),
    );
    st().goForward();
    expect(st().boardReturn).toBeNull();
    expect(entries()[1].anchor).toEqual(anchor("B"));
    unregisterB();
    st().goBack();
    expect(entries()[1].anchor).toEqual(anchor("B"));
    expect(st().boardReturn?.anchor).toEqual(anchor("B"));
    st().clearBoardReturn();
    expect(st().boardReturn).toBeNull();
  });

  it("keeps the board's place across My Work and a landing on a pull request", () => {
    enterRepo();
    const unregister = registerNavAnchorProvider("projects", () => anchor("A"));
    st().setRepoTab("projects");
    st().openMyWork();
    // The overlay unmounts the repository view, and the panel's provider with it.
    unregister();
    st().openPr({
      kind: "remote",
      repoPath: REPO,
      repoName: "alpha",
      ref: "7",
      section: null,
    });
    expect(st().view).toBe("repo");
    expect(st().repoTab).toBe("pulls");
    st().goBack();
    expect(st().repoTab).toBe("projects");
    expect(st().boardReturn?.anchor).toEqual(anchor("A"));
  });

  it("stores a null answer, and arms no return for a projects entry without one", () => {
    enterRepo();
    registerNavAnchorProvider("projects", () => null);
    st().setRepoTab("projects");
    st().setRepoTab("issues");
    expect(entries()[1].anchor).toBeNull();
    st().goBack();
    expect(st().boardReturn).toBeNull();
  });
});

describe("in-store hop marks", () => {
  it("openCommit on the History tab pushes when the commit changes", () => {
    enterRepo();
    st().setRepoTab("history");
    pick("a");
    st().openCommit("b");
    expect(entries().map((e) => e.selection)).toEqual([
      { selectedFile: null },
      { selectedCommitHash: "a" },
      { selectedCommitHash: "b" },
    ]);
  });

  it.each([
    [
      "openPr",
      "pulls",
      { selectedPr: pr(1) },
      () =>
        st().openPr({
          kind: "remote",
          repoPath: REPO,
          repoName: "alpha",
          ref: "2",
          section: null,
        }),
    ],
    [
      "openIssue",
      "issues",
      { selectedIssue: issue(1) },
      () => st().openIssue({ repoPath: REPO, repoName: "alpha", number: 2 }),
    ],
    [
      "openRun",
      "actions",
      { selectedRunId: 1 },
      () => st().openRun({ repoPath: REPO, repoName: "alpha", runId: 2 }),
    ],
  ] as const)("%s on the tab already showing pushes", (_n, tab, pre, land) => {
    enterRepo();
    st().setRepoTab(tab);
    useUiStore.setState(pre);
    land();
    expect(tabs()).toEqual(["changes", tab, tab]);
    expect(hist().index).toBe(2);
  });

  it("a mark armed before a beforeSelect write still lands on the selection", () => {
    enterRepo();
    st().setRepoTab("issues");
    st().selectIssue(issue(1));
    st().openIssue({
      repoPath: REPO,
      repoName: "alpha",
      number: 2,
      beforeSelect: () => st().setActivityOpen(true),
    });
    expect(tabs()).toEqual(["changes", "issues", "issues"]);
  });

  it("openPr: a beforeSelect store write does not spend the navigator's link-hop mark", () => {
    enterRepo();
    st().setRepoTab("pulls");
    useUiStore.setState({ selectedPr: pr(1) });
    st().openPr({
      kind: "remote",
      repoPath: REPO,
      repoName: "alpha",
      ref: "2",
      section: null,
      beforeSelect: () => st().setActivityOpen(true),
    });
    expect(tabs()).toEqual(["changes", "pulls", "pulls"]);
  });

  it("openAgentTab and openRepoView push only through a tab change", () => {
    enterRepo();
    st().setRepoTab("agent");
    const before = hist();
    st().openAgentTab({ repoPath: REPO, repoName: "alpha" });
    st().openRepoView({ repoPath: REPO, repoName: "alpha" });
    expect(hist()).toBe(before);
  });

  it("a landing that flips the lens ends as one entry once the sync runs", () => {
    enterRepo();
    st().syncNavLens(REPO, "origin");
    st().setRepoTab("issues");
    st().openPr({
      kind: "remote",
      repoPath: REPO,
      repoName: "alpha",
      ref: "2",
      section: null,
    });
    expect(tabs()).toEqual(["changes", "issues", "pulls"]);
    st().syncNavLens(REPO, "upstream");
    expect(hist()).toEqual({
      segments: [
        {
          repoPath: REPO,
          repoName: "alpha",
          lens: "upstream",
          entries: [
            { tab: "pulls", selection: { selectedPr: pr(2) }, anchor: null },
          ],
        },
      ],
      segment: 0,
      index: 0,
    });
  });
});

describe("syncNavLens", () => {
  function several() {
    enterRepo();
    st().setRepoTab("issues");
    st().setRepoTab("tags");
    useUiStore.setState({
      boardReturn: { anchor: anchor("p"), epoch: st().interactionEpoch },
    });
  }

  it("stamps a null stamp against origin and keeps every entry", () => {
    several();
    const before = hist();
    const epoch = st().interactionEpoch;
    const notes = countNotifications();
    st().syncNavLens(REPO, "origin");
    notes.stop();
    expect(notes.count).toBe(1);
    expect(entries()).toBe(currentSegment(before)?.entries);
    expect(hist().index).toBe(2);
    expect(lens()).toBe("origin");
    expect(st().boardReturn).not.toBeNull();
    expect(st().interactionEpoch).toBe(epoch);
  });

  it("re-seeds a null stamp against upstream and nulls the board return", () => {
    several();
    const epoch = st().interactionEpoch;
    st().syncNavLens(REPO, "upstream");
    expect(hist()).toEqual({
      segments: [
        {
          repoPath: REPO,
          repoName: "alpha",
          lens: "upstream",
          entries: [
            { tab: "tags", selection: { selectedTag: null }, anchor: null },
          ],
        },
      ],
      segment: 0,
      index: 0,
    });
    expect(st().boardReturn).toBeNull();
    expect(st().interactionEpoch).toBe(epoch);
  });

  it("re-seeds on a flip of a real stamp and nulls the board return", () => {
    several();
    st().syncNavLens(REPO, "origin");
    st().syncNavLens(REPO, "upstream");
    expect(tabs()).toEqual(["tags"]);
    expect(lens()).toBe("upstream");
    expect(st().boardReturn).toBeNull();
  });

  it("sets nothing for an equal stamp, an overlay, or another repo's lens", () => {
    several();
    st().syncNavLens(REPO, "origin");
    let before = st();
    st().syncNavLens(REPO, "origin");
    st().syncNavLens(OTHER, "upstream");
    expect(st()).toBe(before);
    st().openSettings();
    before = st();
    st().syncNavLens(REPO, "upstream");
    expect(st()).toBe(before);
  });

  it("a repo switch leaves the stamp null", () => {
    several();
    st().syncNavLens(REPO, "upstream");
    enterRepo(OTHER);
    expect(lens()).toBeNull();
  });
});

describe("invariants over a scripted session", () => {
  function landOnIssue(n: number) {
    enterRepo();
    st().openIssue({ repoPath: OTHER, repoName: "beta", number: n });
  }

  it("issue #1, hop to #2, list pick of #1 leaves one entry", () => {
    const stop = watchInvariants();
    landOnIssue(1);
    st().markLinkHop();
    st().selectIssue(issue(2));
    st().selectIssue(issue(1));
    expect(entries()).toHaveLength(1);
    expect(canGoBack(st())).toBe(false);
    expect(stop()).toEqual([]);
  });

  it("Back from #2 to #1, then a list pick of #2, leaves one entry", () => {
    const stop = watchInvariants();
    landOnIssue(1);
    st().markLinkHop();
    st().selectIssue(issue(2));
    st().goBack();
    st().selectIssue(issue(2));
    expect(entries()).toHaveLength(1);
    expect(canGoForward(st())).toBe(false);
    expect(stop()).toEqual([]);
  });

  it("a rewrite equal to both neighbours leaves one entry", () => {
    const stop = watchInvariants();
    landOnIssue(1);
    st().markLinkHop();
    st().selectIssue(issue(2));
    st().markLinkHop();
    st().selectIssue(issue(1));
    st().goBack();
    st().selectIssue(issue(1));
    expect(entries()).toHaveLength(1);
    expect(stop()).toEqual([]);
  });

  it("holds through tabs, hops, picks, deselects, restores, a hide and the cap", () => {
    const stop = watchInvariants();
    enterRepo();
    st().setRepoTab("issues");
    st().selectIssue(issue(1));
    st().markLinkHop();
    st().selectIssue(issue(2));
    st().selectIssue(null);
    st().setRepoTab("agent");
    st().setRepoTab("pulls");
    st().selectPr(pr(1));
    st().goBack();
    st().goBack();
    st().setNavHiddenTabs(["agent"]);
    st().goForward();
    st().selectPr(null);
    st().goBack();
    st().setRepoTab("agent");
    for (let i = 0; i < NAV_HISTORY_CAP + 5; i++) {
      st().markLinkHop();
      pick(`c${i}`);
      st().setRepoTab(i % 2 === 0 ? "history" : "tags");
    }
    st().goBack();
    st().goBack();
    st().goForward();
    expect(entries().length).toBeLessThanOrEqual(NAV_HISTORY_CAP);
    expect(stop()).toEqual([]);
  });
});

describe("hidden tabs", () => {
  it("prunes non-current entries in one set that bumps nothing, and merges neighbours", () => {
    enterRepo();
    const unregisterA = registerNavAnchorProvider("projects", () =>
      anchor("A"),
    );
    st().setRepoTab("projects");
    st().setRepoTab("agent");
    unregisterA();
    st().setRepoTab("projects");
    registerNavAnchorProvider("projects", () => anchor("B"));
    st().setRepoTab("issues");
    expect(tabs()).toEqual([
      "changes",
      "projects",
      "agent",
      "projects",
      "issues",
    ]);
    const epoch = st().interactionEpoch;
    const notes = countNotifications();
    st().setNavHiddenTabs(["agent"]);
    notes.stop();
    expect(notes.count).toBe(1);
    expect(st().interactionEpoch).toBe(epoch);
    expect(tabs()).toEqual(["changes", "projects", "issues"]);
    expect(entries()[1].anchor).toEqual(anchor("B"));
    expect(hist().index).toBe(2);
    const before = st();
    st().setNavHiddenTabs(["agent"]);
    expect(st()).toBe(before);
  });

  it("hiding the current tab replaces its stop with Changes; a tab change pushes after it", () => {
    enterRepo();
    st().setRepoTab("issues");
    st().setRepoTab("agent");
    st().setNavHiddenTabs(["agent"]);
    expect(st().repoTab).toBe("changes");
    expect(tabs()).toEqual(["changes", "issues", "changes"]);
    expect(canGoBack(st())).toBe(true);
    st().setRepoTab("history");
    expect(tabs()).toEqual(["changes", "issues", "changes", "history"]);
    st().goBack();
    expect(st().repoTab).toBe("changes");
  });

  it("Back from a hidden-tab move reaches the stop before it, and Forward the Changes stop", () => {
    enterRepo();
    st().setRepoTab("issues");
    st().setRepoTab("agent");
    st().setNavHiddenTabs(["agent"]);
    st().goBack();
    expect(st().repoTab).toBe("issues");
    expect(tabs()).toEqual(["changes", "issues", "changes"]);
    expect(canGoForward(st())).toBe(true);
    st().goForward();
    expect(st().repoTab).toBe("changes");
  });

  it("an agent landing while hidden lands on the row's first shown tab", () => {
    enterRepo();
    st().setNavHiddenTabs(["agent"]);
    st().setRepoTab("issues");
    st().openAgentTab({ repoPath: REPO, repoName: "alpha" });
    expect(st().repoTab).toBe("changes");
  });

  it("an agent stop while hidden is current until left; un-hiding prunes nothing", () => {
    enterRepo();
    st().setNavHiddenTabs(["agent"]);
    st().setRepoTab("issues");
    st().setRepoTab("agent");
    expect(tabs()).toEqual(["changes", "issues", "agent"]);
    st().setRepoTab("tags");
    expect(tabs()).toEqual(["changes", "issues", "tags"]);
    const before = hist();
    st().setNavHiddenTabs([]);
    expect(hist()).toBe(before);
  });
});

/** The lens the registered reader reports per repository; unlisted = cannot tell. */
let lensOf: Record<string, RemoteLens | null> = {};
function readLenses(initial: Record<string, RemoteLens | null> = {}) {
  lensOf = { ...initial };
  registerNavLensReader((repoPath) => lensOf[repoPath] ?? null);
}

/** A Projects provider shaped like the panel's: it answers the opener card once as
 *  `itemId`, then the cursor's (none). */
function boardProvider() {
  const board = { opener: null as string | null };
  const read = vi.fn((): BoardAnchor => {
    const itemId = board.opener;
    board.opener = null;
    return { projectId: "P", viewId: "v1", itemId, showArchived: false };
  });
  registerNavAnchorProvider("projects", read);
  return { board, read };
}

const segmentTabs = () =>
  hist().segments.map((s) => [s.repoPath, s.lens, s.entries.map((e) => e.tab)]);

describe("carried hops", () => {
  it.each([
    [
      "openPr",
      () =>
        st().openPr({
          kind: "remote",
          repoPath: OTHER,
          repoName: "beta",
          ref: "7",
          section: null,
          carryHistory: true,
        }),
      "pulls",
    ],
    [
      "openIssue",
      () =>
        st().openIssue({
          repoPath: OTHER,
          repoName: "beta",
          number: 7,
          carryHistory: true,
        }),
      "issues",
    ],
    [
      "openRun",
      () =>
        st().openRun({
          repoPath: OTHER,
          repoName: "beta",
          runId: 7,
          carryHistory: true,
        }),
      "actions",
    ],
    [
      "openAgentTab",
      () =>
        st().openAgentTab({
          repoPath: OTHER,
          repoName: "beta",
          carryHistory: true,
        }),
      "agent",
    ],
    [
      "openRepoView",
      () =>
        st().openRepoView({
          repoPath: OTHER,
          repoName: "beta",
          tab: "tags",
          carryHistory: true,
        }),
      "tags",
    ],
  ] as const)(
    "a flagged cross-repo %s keeps the history as a second segment",
    (_n, land, tab) => {
      const check = watchInvariants();
      enterRepo();
      st().setRepoTab("issues");
      st().setRepoTab("history");
      useUiStore.setState({
        boardReturn: { anchor: anchor("p"), epoch: st().interactionEpoch },
      });
      land();
      expect(st().repoPath).toBe(OTHER);
      expect(segmentTabs()).toEqual([
        [REPO, null, ["changes", "issues", "history"]],
        [OTHER, null, [tab]],
      ]);
      expect(hist().segments[1].repoName).toBe("beta");
      expect(hist()).toMatchObject({ segment: 1, index: 0 });
      expect(canGoBack(st())).toBe(true);
      expect(canGoForward(st())).toBe(false);
      expect(st().boardReturn).toBeNull();
      // Back crosses the boundary: the departing repository, tab and trail return.
      const epoch = st().interactionEpoch;
      st().goBack();
      expect(st()).toMatchObject({
        repoPath: REPO,
        repoName: "alpha",
        repoTab: "history",
        interactionEpoch: epoch + 1,
        boardReturn: null,
      });
      expect(hist()).toMatchObject({ segment: 0, index: 2 });
      expect(canGoForward(st())).toBe(true);
      expect(check()).toEqual([]);
    },
  );

  it("cuts the departing segment after its current entry", () => {
    enterRepo();
    st().setRepoTab("issues");
    st().setRepoTab("history");
    st().goBack();
    st().openIssue({
      repoPath: OTHER,
      repoName: "beta",
      number: 2,
      carryHistory: true,
    });
    expect(segmentTabs()).toEqual([
      [REPO, null, ["changes", "issues"]],
      [OTHER, null, ["issues"]],
    ]);
  });

  it("records the departing selection as it was before beforeSelect cleared it", () => {
    enterRepo();
    st().setRepoTab("pulls");
    st().selectPr(pr(1));
    st().openIssue({
      repoPath: OTHER,
      repoName: "beta",
      number: 2,
      carryHistory: true,
      beforeSelect: () => st().clearRemoteSelections(),
    });
    expect(hist().segments[0].entries.at(-1)).toEqual({
      tab: "pulls",
      selection: { selectedPr: pr(1) },
      anchor: null,
    });
  });

  it.each([
    [
      "pulls",
      "selectedPr",
      () =>
        st().openPr({
          kind: "remote",
          repoPath: REPO,
          repoName: "alpha",
          ref: "12",
          section: null,
        }),
      pr(12),
    ],
    [
      "issues",
      "selectedIssue",
      () => st().openIssue({ repoPath: REPO, repoName: "alpha", number: 12 }),
      issue(12),
    ],
  ] as const)(
    "a carried hop whose beforeSelect clears the selection keeps the bare %s list behind it",
    (tab, key, jump, item) => {
      const check = watchInvariants();
      enterRepo();
      st().setRepoTab(tab);
      jump();
      expect(entries().map((e) => e.selection)).toEqual([
        { selectedFile: null },
        { [key]: null },
        { [key]: item },
      ]);
      st().openPr({
        kind: "remote",
        repoPath: OTHER,
        repoName: "beta",
        ref: "3",
        section: null,
        carryHistory: true,
        beforeSelect: () => st().clearRemoteSelections(),
      });
      expect(segmentTabs()).toEqual([
        [REPO, null, ["changes", tab, tab]],
        [OTHER, null, ["pulls"]],
      ]);
      st().goBack();
      expect(st()).toMatchObject({ repoPath: REPO, repoTab: tab, [key]: item });
      st().goBack();
      expect(st()).toMatchObject({ repoPath: REPO, repoTab: tab, [key]: null });
      expect(hist()).toMatchObject({ segment: 0, index: 1 });
      expect(check()).toEqual([]);
    },
  );

  it("a flagged same-repo landing whose beforeSelect flips the lens starts a segment", () => {
    readLenses({ [REPO]: "origin" });
    enterRepo();
    st().syncNavLens(REPO, "origin");
    st().setRepoTab("issues");
    st().selectIssue(issue(1));
    st().openPr({
      kind: "remote",
      repoPath: REPO,
      repoName: "alpha",
      ref: "2",
      section: null,
      carryHistory: true,
      beforeSelect: () => {
        lensOf[REPO] = "upstream";
        st().clearRemoteSelections();
      },
    });
    expect(segmentTabs()).toEqual([
      [REPO, "origin", ["changes", "issues"]],
      [REPO, "upstream", ["pulls"]],
    ]);
    expect(hist().segments[0].entries[1].selection).toEqual({
      selectedIssue: issue(1),
    });
    expect(hist()).toMatchObject({ segment: 1, index: 0 });
    // The lens sync then finds the new segment already in step.
    const before = hist();
    st().syncNavLens(REPO, "upstream");
    expect(hist()).toBe(before);
  });

  it("with no lens reader a flagged lens flip starts no segment", () => {
    enterRepo();
    st().setRepoTab("issues");
    st().openPr({
      kind: "remote",
      repoPath: REPO,
      repoName: "alpha",
      ref: "2",
      section: null,
      carryHistory: true,
      beforeSelect: () => st().clearRemoteSelections(),
    });
    expect(segmentTabs()).toEqual([
      [REPO, null, ["changes", "issues", "pulls"]],
    ]);
  });

  it("a flagged landing that changes neither repository nor lens records as unflagged", () => {
    readLenses({ [REPO]: "origin" });
    enterRepo();
    st().setRepoTab("issues");
    st().selectIssue(issue(1));
    st().openIssue({
      repoPath: REPO,
      repoName: "alpha",
      number: 2,
      carryHistory: true,
    });
    st().openAgentTab({
      repoPath: REPO,
      repoName: "alpha",
      carryHistory: true,
    });
    expect(segmentTabs()).toEqual([
      [REPO, null, ["changes", "issues", "issues", "agent"]],
    ]);
    expect(hist().index).toBe(3);
  });

  it("a landing Settings held keeps its flag when resumed", () => {
    enterRepo();
    st().setRepoTab("issues");
    st().openSettings();
    const held: { resume?: () => void } = {};
    st().setSettingsLeaveGuard((resume) => {
      held.resume = resume;
    });
    st().openIssue({
      repoPath: OTHER,
      repoName: "beta",
      number: 2,
      carryHistory: true,
    });
    expect(st().view).toBe("settings");
    st().setSettingsLeaveGuard(null);
    held.resume?.();
    expect(st().repoPath).toBe(OTHER);
    expect(segmentTabs()).toEqual([
      [REPO, null, ["changes", "issues"]],
      [OTHER, null, ["issues"]],
    ]);
  });

  it("an outer landing records its own departure, not a nested navigator's", () => {
    readLenses({ [REPO]: "origin" });
    enterRepo();
    st().setRepoTab("pulls");
    st().selectPr(pr(7));
    st().openIssue({
      repoPath: OTHER,
      repoName: "beta",
      number: 3,
      carryHistory: true,
      beforeSelect: () => {
        lensOf[REPO] = "upstream";
        st().clearRemoteSelections();
        st().openPr({
          kind: "remote",
          repoPath: REPO,
          repoName: "alpha",
          ref: "9",
          section: null,
        });
      },
    });
    // The trail as shown before beforeSelect: its clear and the nested landing never
    // painted, so neither leaves a stop of its own.
    const [departed] = hist().segments;
    expect(departed.lens).toBe("origin");
    expect(departed.entries.map((e) => e.selection)).toEqual([
      { selectedFile: null },
      { selectedPr: pr(7) },
    ]);
    expect(currentSegment(hist())?.repoPath).toBe(OTHER);
  });

  it("the null-stamp window: a fork hop away from a live upstream starts a segment", () => {
    readLenses({ [REPO]: "upstream" });
    enterRepo();
    st().setRepoTab("issues");
    st().setRepoTab("pulls");
    st().selectPr(pr(1));
    expect(lens()).toBeNull();
    st().openPr({
      kind: "remote",
      repoPath: REPO,
      repoName: "alpha",
      ref: "2",
      section: null,
      carryHistory: true,
      beforeSelect: () => {
        lensOf[REPO] = "origin";
        st().clearRemoteSelections();
      },
    });
    expect(hist()).toEqual({
      segments: [
        {
          repoPath: REPO,
          repoName: "alpha",
          lens: "upstream",
          entries: [
            { tab: "pulls", selection: { selectedPr: pr(1) }, anchor: null },
          ],
        },
        {
          repoPath: REPO,
          repoName: "alpha",
          lens: "origin",
          entries: [
            { tab: "pulls", selection: { selectedPr: pr(2) }, anchor: null },
          ],
        },
      ],
      segment: 1,
      index: 0,
    });
    // Back re-applies the departing lens and lands on the departing stop, with no
    // validation: the repository is the open one.
    const validate = vi.fn(async (): Promise<NavTargetCheck> => "open");
    const applyLens = vi.fn((repoPath: string, l: RemoteLens) => {
      lensOf[repoPath] = l;
      st().clearRemoteSelections();
    });
    st().goBack({ validate, applyLens });
    expect(validate).not.toHaveBeenCalled();
    expect(applyLens).toHaveBeenCalledExactlyOnceWith(REPO, "upstream");
    expect(st()).toMatchObject({ repoTab: "pulls", selectedPr: pr(1) });
    expect(hist()).toMatchObject({ segment: 0, index: 0 });
  });

  describe("a landing whose beforeSelect clears under a known, unchanged lens", () => {
    /** Alpha stamped origin with the reader agreeing, on `tab` with `select` run. */
    function knownOrigin(tab: RepoTab, select: () => void) {
      readLenses({ [REPO]: "origin" });
      enterRepo();
      st().syncNavLens(REPO, "origin");
      st().setRepoTab(tab);
      select();
    }
    /** An `openPr` of alpha's `ref` whose `beforeSelect` clears the remote selections,
     *  the raw lens flip with the reader unmoved (the branch chip when not carried). */
    const clearingOpen = (
      ref: string,
      carryHistory: boolean,
      beforeSelect = () => st().clearRemoteSelections(),
    ) =>
      st().openPr({
        kind: "remote",
        repoPath: REPO,
        repoName: "alpha",
        ref,
        section: null,
        ...(carryHistory ? { carryHistory: true } : {}),
        beforeSelect,
      });

    it.each([
      ["carried", true],
      ["not carried", false],
    ] as const)(
      "%s from Issues: the issue stop stays and Back restores it",
      (_n, carryHistory) => {
        const check = watchInvariants();
        knownOrigin("issues", () => st().selectIssue(issue(7)));
        clearingOpen("12", carryHistory);
        expect(segmentTabs()).toEqual([
          [REPO, "origin", ["changes", "issues", "pulls"]],
        ]);
        expect(entries()[1].selection).toEqual({ selectedIssue: issue(7) });
        st().goBack();
        expect(st()).toMatchObject({
          repoTab: "issues",
          selectedIssue: issue(7),
        });
        expect(check()).toEqual([]);
      },
    );

    it.each([
      ["carried", true],
      ["not carried", false],
    ] as const)(
      "%s from Pulls onto another pull request: Back restores the first",
      (_n, carryHistory) => {
        const check = watchInvariants();
        knownOrigin("pulls", () => st().selectPr(pr(5)));
        clearingOpen("9", carryHistory);
        expect(entries().map((e) => e.selection)).toEqual([
          { selectedFile: null },
          { selectedPr: pr(5) },
          { selectedPr: pr(9) },
        ]);
        st().goBack();
        expect(st()).toMatchObject({ repoTab: "pulls", selectedPr: pr(5) });
        expect(check()).toEqual([]);
      },
    );

    it.each([
      ["carried", true],
      ["not carried", false],
    ] as const)(
      "%s onto the pull request already open: the history stays as it was",
      (_n, carryHistory) => {
        const check = watchInvariants();
        knownOrigin("pulls", () => st().selectPr(pr(5)));
        const before = hist();
        clearingOpen("5", carryHistory);
        expect(hist()).toEqual(before);
        expect(st().selectedPr).toEqual(pr(5));
        expect(check()).toEqual([]);
      },
    );

    it("from under My work: the issue stop stays and Back restores it", () => {
      knownOrigin("issues", () => st().selectIssue(issue(7)));
      st().openMyWork();
      expect(st().view).toBe("mywork");
      clearingOpen("12", false);
      expect(tabs()).toEqual(["changes", "issues", "pulls"]);
      expect(entries()[1].selection).toEqual({ selectedIssue: issue(7) });
      st().goBack();
      expect(st()).toMatchObject({
        repoTab: "issues",
        selectedIssue: issue(7),
      });
    });

    it("an untold lens records the clear as found", () => {
      readLenses({});
      enterRepo();
      st().setRepoTab("issues");
      st().selectIssue(issue(7));
      clearingOpen("12", true);
      expect(segmentTabs()).toEqual([
        [REPO, null, ["changes", "issues", "pulls"]],
      ]);
      expect(entries()[1].selection).toEqual({ selectedIssue: null });
    });

    it("a lens the reader turned inside beforeSelect records the clear as found", () => {
      knownOrigin("issues", () => st().selectIssue(issue(7)));
      clearingOpen("12", false, () => {
        lensOf[REPO] = "upstream";
        st().clearRemoteSelections();
      });
      expect(segmentTabs()).toEqual([
        [REPO, "origin", ["changes", "issues", "pulls"]],
      ]);
      expect(entries()[1].selection).toEqual({ selectedIssue: null });
    });
  });
});

const GAMMA = "C:/repos/gamma";

/** A carried issue landing in `repoPath`, named after its folder. */
const carriedIssue = (
  repoPath: string,
  number: number,
  beforeSelect?: () => void,
) =>
  st().openIssue({
    repoPath,
    repoName: repoPath.split("/").pop() ?? repoPath,
    number,
    carryHistory: true,
    beforeSelect,
  });

/** A `validate` whose answers are given by hand, every pending call at once. */
function deferredValidate() {
  const pending: ((answer: NavTargetCheck) => void)[] = [];
  const validate = vi.fn(
    (_target: unknown) =>
      new Promise<NavTargetCheck>((resolve) => {
        pending.push(resolve);
      }),
  );
  const answer = (check: NavTargetCheck) => {
    for (const resolve of pending.splice(0)) resolve(check);
  };
  return { validate, answer };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

/** Alpha, beta, alpha, beta, alpha, standing on the middle alpha: beta lies both
 *  behind (lens "origin") and ahead (lens "upstream"). */
function fiveSegments() {
  readLenses({ [OTHER]: "origin" });
  enterRepo();
  carriedIssue(OTHER, 1);
  carriedIssue(REPO, 2);
  lensOf[OTHER] = "upstream";
  carriedIssue(OTHER, 3);
  carriedIssue(REPO, 4);
  st().goBack();
  st().goBack();
  expect(hist().segment).toBe(2);
}

describe("cross-segment restore", () => {
  it("Back and Forward land the other repository's stop, the board return on Projects", () => {
    const check = watchInvariants();
    enterRepo();
    const { board, read } = boardProvider();
    st().setRepoTab("projects");
    carriedIssue(OTHER, 2, () => {
      board.opener = "card-9";
    });
    const landed = { tab: st().repoTab, issue: st().selectedIssue };
    const applyLens = vi.fn();
    read.mockClear();
    const epoch = st().interactionEpoch;
    st().goBack({ applyLens });
    expect(st()).toMatchObject({
      repoPath: REPO,
      repoName: "alpha",
      repoTab: "projects",
      interactionEpoch: epoch + 1,
      boardReturn: {
        anchor: { projectId: "P", itemId: "card-9" },
        epoch: epoch + 1,
      },
    });
    expect(read).not.toHaveBeenCalled();
    st().goForward({ applyLens });
    expect(st()).toMatchObject({
      repoPath: OTHER,
      repoName: "beta",
      repoTab: landed.tab,
      selectedIssue: landed.issue,
      boardReturn: null,
    });
    // The departing Projects stop read its anchor once, at the landing.
    expect(read).toHaveBeenCalledTimes(1);
    expect(applyLens).not.toHaveBeenCalled();
    expect(hist()).toMatchObject({ segment: 1, index: 0 });
    expect(check()).toEqual([]);
  });

  it("applies the target's lens inside the landing, ahead of the set that restores its selection", () => {
    readLenses({ [REPO]: "upstream", [OTHER]: "origin" });
    enterRepo();
    st().setRepoTab("pulls");
    st().selectPr(pr(1));
    carriedIssue(OTHER, 2, () => st().clearRemoteSelections());
    expect(hist().segments.map((s) => s.lens)).toEqual(["upstream", "origin"]);
    const calls: unknown[] = [];
    const applyLens = vi.fn((repoPath: string, l: RemoteLens) => {
      calls.push([repoPath, l, st().repoPath]);
      lensOf[repoPath] = l;
      st().clearRemoteSelections();
    });
    const epoch = st().interactionEpoch;
    st().goBack({ applyLens });
    expect(calls).toEqual([[REPO, "upstream", OTHER]]);
    expect(st()).toMatchObject({
      repoPath: REPO,
      repoTab: "pulls",
      selectedPr: pr(1),
      interactionEpoch: epoch + 1,
    });
    st().goForward({ applyLens });
    expect(calls.at(-1)).toEqual([OTHER, "origin", REPO]);
    expect(st()).toMatchObject({ repoPath: OTHER, selectedIssue: issue(2) });
    // The departing stop was recorded before the lens apply cleared its selection.
    st().goBack({ applyLens });
    expect(st()).toMatchObject({ repoPath: REPO, selectedPr: pr(1) });
  });

  it("stamps the board return with the press's own epoch, both true at the set", async () => {
    enterRepo();
    const { board, read } = boardProvider();
    st().setRepoTab("projects");
    carriedIssue(OTHER, 2, () => {
      board.opener = "card-9";
    });
    const { validate, answer } = deferredValidate();
    const seen: unknown[] = [];
    const stop = useUiStore.subscribe((s, prev) => {
      if (s.boardReturn && s.boardReturn !== prev.boardReturn)
        seen.push([s.interactionEpoch, s.boardReturn.epoch, s.repoPath]);
    });
    st().goBack({ validate });
    const pressed = st().interactionEpoch;
    expect(validate).toHaveBeenCalledExactlyOnceWith({
      repoPath: REPO,
      repoName: "alpha",
      lens: null,
    });
    expect(st().repoPath).toBe(OTHER);
    answer("open");
    await flush();
    stop();
    expect(seen).toEqual([[pressed, pressed, REPO]]);
    expect(st().interactionEpoch).toBe(pressed);
    // Forward from Projects reads the departing anchor at the landing, not the press.
    read.mockClear();
    st().goForward({ validate });
    expect(read).not.toHaveBeenCalled();
    answer("open");
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    expect(st().repoPath).toBe(OTHER);
  });

  it("a dead target loses every stop of its repository, behind and ahead, in one non-bumping set", async () => {
    const check = watchInvariants();
    readLenses({ [OTHER]: "origin" });
    enterRepo();
    carriedIssue(OTHER, 1);
    carriedIssue(REPO, 2);
    lensOf[OTHER] = "upstream";
    carriedIssue(OTHER, 3);
    carriedIssue(REPO, 4);
    st().goBack();
    st().goBack();
    expect(hist().segments.map((s) => [s.repoPath, s.lens])).toEqual([
      [REPO, null],
      [OTHER, "origin"],
      [REPO, null],
      [OTHER, "upstream"],
      [REPO, null],
    ]);
    expect(hist().segment).toBe(2);
    const { validate, answer } = deferredValidate();
    const onDead = vi.fn();
    st().goBack({ validate, onDead });
    const pressed = st();
    const n = countNotifications();
    answer("gone");
    await flush();
    n.stop();
    expect(n.count).toBe(1);
    expect(onDead).toHaveBeenCalledExactlyOnceWith(
      { repoPath: OTHER, repoName: "beta", lens: "origin" },
      -1,
      "gone",
    );
    expect(st()).toMatchObject({
      repoPath: REPO,
      repoTab: pressed.repoTab,
      selectedIssue: pressed.selectedIssue,
      boardReturn: pressed.boardReturn,
      interactionEpoch: pressed.interactionEpoch,
    });
    expect(segmentTabs()).toEqual([
      [REPO, null, ["changes", "issues", "issues"]],
    ]);
    expect(hist()).toMatchObject({ segment: 0, index: 1 });
    expect(current().selection).toEqual({ selectedIssue: issue(2) });
    // The next Back is a plain step inside the merged segment.
    validate.mockClear();
    st().goBack({ validate, onDead });
    expect(validate).not.toHaveBeenCalled();
    expect(st().repoTab).toBe("changes");
    expect(onDead).toHaveBeenCalledTimes(1);
    expect(check()).toEqual([]);
  });

  it("a dead target on Forward removes its repository's stops behind as well", async () => {
    enterRepo();
    carriedIssue(OTHER, 1);
    carriedIssue(REPO, 2);
    carriedIssue(OTHER, 3);
    st().goBack();
    const { validate, answer } = deferredValidate();
    const onDead = vi.fn();
    st().goForward({ validate, onDead });
    answer("gone");
    await flush();
    expect(onDead).toHaveBeenCalledExactlyOnceWith(
      { repoPath: OTHER, repoName: "beta", lens: null },
      1,
      "gone",
    );
    expect(segmentTabs()).toEqual([[REPO, null, ["changes", "issues"]]]);
    expect(st()).toMatchObject({ repoPath: REPO, repoTab: "issues" });
    expect(canGoForward(st())).toBe(false);
  });

  it("a refused target loses every stop of its repository like a gone one, told refused", async () => {
    const check = watchInvariants();
    fiveSegments();
    const { validate, answer } = deferredValidate();
    const onDead = vi.fn();
    const onUnchecked = vi.fn();
    st().goBack({ validate, onDead, onUnchecked });
    const pressed = st();
    const n = countNotifications();
    answer("refused");
    await flush();
    n.stop();
    expect(n.count).toBe(1);
    expect(onDead).toHaveBeenCalledExactlyOnceWith(
      { repoPath: OTHER, repoName: "beta", lens: "origin" },
      -1,
      "refused",
    );
    expect(onUnchecked).not.toHaveBeenCalled();
    expect(st()).toMatchObject({
      repoPath: REPO,
      repoTab: pressed.repoTab,
      selectedIssue: pressed.selectedIssue,
      interactionEpoch: pressed.interactionEpoch,
    });
    expect(segmentTabs()).toEqual([
      [REPO, null, ["changes", "issues", "issues"]],
    ]);
    expect(hist()).toMatchObject({ segment: 0, index: 1 });
    expect(check()).toEqual([]);
  });

  it.each([
    ["Back", -1, "origin", 1],
    ["Forward", 1, "upstream", 3],
  ] as const)(
    "%s on an unknown check keeps every stop, sets nothing and reports once; the next press lands",
    async (_n, delta, targetLens, landsOn) => {
      fiveSegments();
      const go = (opts: Parameters<UiState["goBack"]>[0]) =>
        delta === -1 ? st().goBack(opts) : st().goForward(opts);
      const { validate, answer } = deferredValidate();
      const onDead = vi.fn();
      const onUnchecked = vi.fn();
      go({ validate, onDead, onUnchecked });
      const pressed = st();
      const n = countNotifications();
      answer("unknown");
      await flush();
      n.stop();
      expect(n.count).toBe(0);
      expect(st()).toBe(pressed);
      expect(hist().segments.map((s) => [s.repoPath, s.lens])).toEqual([
        [REPO, null],
        [OTHER, "origin"],
        [REPO, null],
        [OTHER, "upstream"],
        [REPO, null],
      ]);
      expect(onDead).not.toHaveBeenCalled();
      expect(onUnchecked).toHaveBeenCalledExactlyOnceWith(
        { repoPath: OTHER, repoName: "beta", lens: targetLens },
        delta,
      );
      // The same press again validates anew and lands on "open".
      go({ validate, onDead, onUnchecked });
      expect(validate).toHaveBeenCalledTimes(2);
      answer("open");
      await flush();
      expect(st().repoPath).toBe(OTHER);
      expect(hist().segment).toBe(landsOn);
      expect(onUnchecked).toHaveBeenCalledTimes(1);
      expect(onDead).not.toHaveBeenCalled();
    },
  );

  it("an unknown check for a retired press reports nothing and writes nothing", async () => {
    enterRepo();
    carriedIssue(OTHER, 1);
    const { validate, answer } = deferredValidate();
    const onDead = vi.fn();
    const onUnchecked = vi.fn();
    st().goBack({ validate, onDead, onUnchecked });
    st().setRepoTab("history");
    const after = st();
    answer("unknown");
    await flush();
    expect(onUnchecked).not.toHaveBeenCalled();
    expect(onDead).not.toHaveBeenCalled();
    expect(st()).toBe(after);
  });

  it("a press retired while it validates lands nothing, removes nothing and calls nothing", async () => {
    enterRepo();
    carriedIssue(OTHER, 1);
    const { validate, answer } = deferredValidate();
    const onDead = vi.fn();
    const applyLens = vi.fn();
    st().goBack({ validate, onDead, applyLens });
    st().setRepoTab("history");
    const after = st();
    answer("gone");
    await flush();
    expect(onDead).not.toHaveBeenCalled();
    expect(st()).toBe(after);
    // A plain step back to the boundary, then a crossing a tab change retires.
    st().goBack();
    st().goBack({ validate, onDead, applyLens });
    st().setRepoTab("tags");
    answer("open");
    await flush();
    expect(st()).toMatchObject({ repoPath: OTHER, repoTab: "tags" });
    // Retired even when the step it named is back in place by the settle: an
    // overlay opened and closed, or a selection rewritten in place.
    st().goBack();
    st().goBack({ validate });
    st().openMyWork();
    st().closeMyWork();
    answer("open");
    await flush();
    expect(st().repoPath).toBe(OTHER);
    st().goBack({ validate });
    st().selectIssue(issue(9));
    answer("open");
    await flush();
    expect(st()).toMatchObject({ repoPath: OTHER, selectedIssue: issue(9) });
  });

  it("a second Back while one validates supersedes it: one step", async () => {
    enterRepo();
    st().setRepoTab("issues");
    st().setRepoTab("history");
    carriedIssue(OTHER, 1);
    // One resolver per request, so the older press's answer can come first.
    const answers: ((answer: NavTargetCheck) => void)[] = [];
    const validate = vi.fn(
      (_target: unknown) =>
        new Promise<NavTargetCheck>((resolve) => {
          answers.push(resolve);
        }),
    );
    const onDead = vi.fn();
    st().goBack({ validate, onDead });
    st().goBack({ validate, onDead });
    expect(validate).toHaveBeenCalledTimes(2);
    const [older, newer] = answers;
    const pressed = st();
    // The retired press's dead answer drops no repository and reports nothing.
    older("gone");
    await flush();
    expect(onDead).not.toHaveBeenCalled();
    expect(st()).toBe(pressed);
    expect(segmentTabs()).toEqual([
      [REPO, null, ["changes", "issues", "history"]],
      [OTHER, null, ["issues"]],
    ]);
    const n = countNotifications();
    newer("open");
    await flush();
    n.stop();
    expect(n.count).toBe(1);
    expect(st()).toMatchObject({ repoPath: REPO, repoTab: "history" });
    expect(hist()).toMatchObject({ segment: 0, index: 2 });
    expect(onDead).not.toHaveBeenCalled();
  });

  it("a prune while it validates that removes the target lands nothing", async () => {
    enterRepo();
    st().openAgentTab({
      repoPath: OTHER,
      repoName: "beta",
      carryHistory: true,
    });
    carriedIssue(REPO, 2);
    expect(segmentTabs()).toEqual([
      [REPO, null, ["changes"]],
      [OTHER, null, ["agent"]],
      [REPO, null, ["issues"]],
    ]);
    const { validate, answer } = deferredValidate();
    const onDead = vi.fn();
    st().goBack({ validate, onDead });
    st().setNavHiddenTabs(["agent"]);
    expect(segmentTabs()).toEqual([[REPO, null, ["changes", "issues"]]]);
    answer("gone");
    await flush();
    expect(onDead).not.toHaveBeenCalled();
    expect(st()).toMatchObject({ repoPath: REPO, repoTab: "issues" });
    expect(hist()).toMatchObject({ segment: 0, index: 1 });
  });

  it.each(["gone", "refused", "unknown"] as const)(
    "a prune while it validates that leaves the step crossing into another repository acts on nothing (%s)",
    async (check) => {
      enterRepo();
      st().openAgentTab({
        repoPath: OTHER,
        repoName: "beta",
        carryHistory: true,
      });
      carriedIssue(GAMMA, 2);
      const { validate, answer } = deferredValidate();
      const onDead = vi.fn();
      const onUnchecked = vi.fn();
      const applyLens = vi.fn();
      const lensGone = vi.fn(() => false);
      st().goBack({ validate, onDead, onUnchecked, applyLens, lensGone });
      expect(validate).toHaveBeenCalledTimes(1);
      st().setNavHiddenTabs(["agent"]);
      // The neighbours differ, so the step back now crosses into REPO while the
      // press named OTHER: only the repository compare can refuse the answer.
      expect(segmentTabs()).toEqual([
        [REPO, null, ["changes"]],
        [GAMMA, null, ["issues"]],
      ]);
      const held = st();
      const n = countNotifications();
      answer(check);
      await flush();
      n.stop();
      expect(n.count).toBe(0);
      expect(onDead).not.toHaveBeenCalled();
      expect(onUnchecked).not.toHaveBeenCalled();
      expect(st()).toBe(held);
    },
  );

  it("validates each other repository in its turn", async () => {
    enterRepo();
    carriedIssue(OTHER, 1);
    carriedIssue(GAMMA, 2);
    const { validate, answer } = deferredValidate();
    st().goBack({ validate });
    answer("open");
    await flush();
    expect(st().repoPath).toBe(OTHER);
    st().goBack({ validate });
    expect(validate).toHaveBeenLastCalledWith({
      repoPath: REPO,
      repoName: "alpha",
      lens: null,
    });
    answer("open");
    await flush();
    expect(st().repoPath).toBe(REPO);
    expect(validate).toHaveBeenCalledTimes(2);
  });
});

describe("a restore whose recorded lens is gone", () => {
  /** A lens apply shaped like the hotkey layer's: it drops remote selections. */
  const lensApply = () =>
    vi.fn((repoPath: string, l: RemoteLens) => {
      lensOf[repoPath] = l;
      st().clearRemoteSelections();
    });

  /** Alpha recorded on Upstream at `stop`, then a carried landing in beta. */
  function upstreamStop(stop: () => void) {
    readLenses({ [REPO]: "upstream", [OTHER]: "origin" });
    enterRepo();
    stop();
    carriedIssue(OTHER, 2);
    expect(hist().segments.map((s) => s.lens)).toEqual(["upstream", "origin"]);
  }

  it("drops a remote pull request and its align, and applies no lens", () => {
    upstreamStop(() => {
      st().setRepoTab("pulls");
      st().selectPr(pr(1));
    });
    const applyLens = lensApply();
    const lensGone = vi.fn(() => true);
    const epoch = st().interactionEpoch;
    const check = watchInvariants();
    st().goBack({ applyLens, lensGone });
    const problems = check();
    expect(lensGone).toHaveBeenCalledExactlyOnceWith(REPO, "upstream");
    expect(applyLens).not.toHaveBeenCalled();
    expect(st()).toMatchObject({
      repoPath: REPO,
      repoName: "alpha",
      repoTab: "pulls",
      selectedPr: null,
      pendingPrAlign: false,
      pendingReviewId: null,
      selectedIssue: null,
      interactionEpoch: epoch + 1,
      boardReturn: null,
    });
    expect(segmentTabs()).toEqual([
      [REPO, "origin", ["pulls"]],
      [OTHER, "origin", ["issues"]],
    ]);
    expect(current().selection).toEqual({ selectedPr: null });
    expect(hist()).toMatchObject({ segment: 0, index: 0 });
    expect(problems).toEqual([]);
  });

  it.each([
    [
      "a pull request stop",
      () =>
        upstreamStop(() => {
          st().setRepoTab("pulls");
          st().selectPr(pr(1));
        }),
    ],
    [
      "a Projects stop with an anchor",
      () => {
        readLenses({ [REPO]: "upstream", [OTHER]: "origin" });
        enterRepo();
        const { board } = boardProvider();
        st().setRepoTab("projects");
        carriedIssue(OTHER, 2, () => {
          board.opener = "card-9";
        });
        expect(hist().segments[0].entries[0].anchor).not.toBeNull();
      },
    ],
  ] as const)(
    "publishes the landing onto %s as one state: never the gone lens's history or an armed return",
    (_n, trail) => {
      trail();
      const seen: { lens: RemoteLens | null; boardReturn: unknown }[] = [];
      const unsubscribe = useUiStore.subscribe((s) => {
        if (s.repoPath !== REPO) return;
        seen.push({
          lens: currentSegment(s.navHistory)?.lens ?? null,
          boardReturn: s.boardReturn,
        });
      });
      st().goBack({ applyLens: lensApply(), lensGone: () => true });
      unsubscribe();
      expect(seen.length).toBeGreaterThan(0);
      for (const state of seen)
        expect(state).toEqual({ lens: "origin", boardReturn: null });
    },
  );

  it("re-seeds the landed segment, keeping the trail past it", () => {
    upstreamStop(() => {
      // Stamped Upstream first, so the segment records more than its last stop.
      st().syncNavLens(REPO, "upstream");
      st().setRepoTab("pulls");
      st().selectPr(pr(1));
    });
    expect(segmentTabs()[0]).toEqual([REPO, "upstream", ["changes", "pulls"]]);
    st().goBack({ applyLens: lensApply(), lensGone: () => true });
    expect(segmentTabs()).toEqual([
      [REPO, "origin", ["pulls"]],
      [OTHER, "origin", ["issues"]],
    ]);
    expect(canGoBack(st())).toBe(false);
    expect(canGoForward(st())).toBe(true);
    st().goForward();
    expect(st()).toMatchObject({
      repoPath: OTHER,
      repoTab: "issues",
      selectedIssue: issue(2),
    });
    expect(hist()).toMatchObject({ segment: 1, index: 0 });
  });

  it("leaves no stop minted under the gone lens for an in-segment step", () => {
    upstreamStop(() => {
      st().syncNavLens(REPO, "upstream");
      st().setRepoTab("pulls");
      st().selectPr(pr(1));
      st().setRepoTab("issues");
      st().selectIssue(issue(7));
    });
    expect(segmentTabs()[0]).toEqual([
      REPO,
      "upstream",
      ["changes", "pulls", "issues"],
    ]);
    st().goBack({ applyLens: lensApply(), lensGone: () => true });
    expect(entries()).toHaveLength(1);
    expect(st()).toMatchObject({
      repoPath: REPO,
      repoTab: "issues",
      selectedPr: null,
      selectedIssue: null,
    });
    st().goBack();
    expect(entries()).toHaveLength(1);
    expect(st()).toMatchObject({
      repoPath: REPO,
      selectedPr: null,
      selectedIssue: null,
    });
  });

  it("writes the history the lens sync writes for the same landing", () => {
    const stop = () => {
      st().setRepoTab("pulls");
      st().selectPr(pr(1));
    };
    upstreamStop(stop);
    st().goBack({ applyLens: lensApply(), lensGone: () => true });
    const landed = hist();
    useUiStore.setState(useUiStore.getInitialState(), true);
    __resetNavHistoryForTests();
    upstreamStop(stop);
    st().goBack({ applyLens: () => undefined, lensGone: () => false });
    expect(lens()).toBe("upstream");
    st().clearRemoteSelections();
    st().syncNavLens(REPO, "origin");
    expect(hist()).toEqual(landed);
  });

  it("drops a remote issue", () => {
    upstreamStop(() => {
      st().setRepoTab("issues");
      st().selectIssue(issue(7));
    });
    const applyLens = lensApply();
    st().goBack({ applyLens, lensGone: () => true });
    expect(applyLens).not.toHaveBeenCalled();
    expect(st()).toMatchObject({
      repoPath: REPO,
      repoTab: "issues",
      selectedIssue: null,
    });
  });

  it("keeps a local selection, which no lens minted", () => {
    const local = { kind: "local" as const, id: "L1" };
    upstreamStop(() => {
      st().setRepoTab("pulls");
      st().selectPr(local);
    });
    const applyLens = lensApply();
    st().goBack({ applyLens, lensGone: () => true });
    expect(applyLens).not.toHaveBeenCalled();
    expect(st()).toMatchObject({
      repoPath: REPO,
      repoTab: "pulls",
      selectedPr: local,
      pendingPrAlign: false,
    });
  });

  it("lands on Projects with no board return, the anchor naming the gone lens's catalog", () => {
    readLenses({ [REPO]: "upstream", [OTHER]: "origin" });
    enterRepo();
    const { board } = boardProvider();
    st().setRepoTab("projects");
    carriedIssue(OTHER, 2, () => {
      board.opener = "card-9";
    });
    expect(segmentTabs()[0]).toEqual([REPO, "upstream", ["projects"]]);
    const applyLens = lensApply();
    const epoch = st().interactionEpoch;
    st().goBack({ applyLens, lensGone: () => true });
    expect(applyLens).not.toHaveBeenCalled();
    expect(st()).toMatchObject({
      repoPath: REPO,
      repoTab: "projects",
      interactionEpoch: epoch + 1,
      boardReturn: null,
    });
    expect(segmentTabs()).toEqual([
      [REPO, "origin", ["projects"]],
      [OTHER, "origin", ["issues"]],
    ]);
    expect(current().anchor).toBeNull();
  });

  it("on a same-repository lens crossing keeps a live remote selection on another tab", () => {
    readLenses({ [REPO]: "upstream" });
    enterRepo();
    st().setRepoTab("pulls");
    st().selectPr(pr(1));
    st().openPr({
      kind: "remote",
      repoPath: REPO,
      repoName: "alpha",
      ref: "2",
      section: null,
      carryHistory: true,
      beforeSelect: () => {
        lensOf[REPO] = "origin";
      },
    });
    expect(hist().segments.map((s) => s.lens)).toEqual(["upstream", "origin"]);
    st().selectIssue(issue(5));
    const applyLens = lensApply();
    st().goBack({ applyLens, lensGone: () => true });
    expect(applyLens).not.toHaveBeenCalled();
    expect(st()).toMatchObject({
      repoPath: REPO,
      repoTab: "pulls",
      selectedPr: null,
      selectedIssue: issue(5),
    });
    // The re-seeded segment now matches the Fork one after it, so the two join.
    expect(segmentTabs()).toEqual([[REPO, "origin", ["pulls", "pulls"]]]);
    expect(hist()).toMatchObject({ segment: 0, index: 0 });
    expect(entries().map((e) => e.selection)).toEqual([
      { selectedPr: null },
      { selectedPr: pr(2) },
    ]);
  });

  it("on a same-repository crossing forward joins the preceding Fork segment, losing none of its stops", () => {
    readLenses({ [REPO]: "origin" });
    enterRepo();
    st().setRepoTab("pulls");
    st().selectPr(pr(1));
    st().openPr({
      kind: "remote",
      repoPath: REPO,
      repoName: "alpha",
      ref: "2",
      section: null,
      carryHistory: true,
      beforeSelect: () => {
        lensOf[REPO] = "upstream";
      },
    });
    expect(hist().segments.map((s) => s.lens)).toEqual(["origin", "upstream"]);
    st().goBack({ applyLens: lensApply() });
    expect(hist()).toMatchObject({ segment: 0 });
    const origin = hist().segments[0].entries;
    const applyLens = lensApply();
    st().goForward({ applyLens, lensGone: () => true });
    expect(applyLens).not.toHaveBeenCalled();
    expect(st()).toMatchObject({
      repoPath: REPO,
      repoTab: "pulls",
      selectedPr: null,
    });
    expect(segmentTabs()).toEqual([
      [REPO, "origin", ["changes", "pulls", "pulls"]],
    ]);
    expect(entries().slice(0, origin.length)).toEqual(origin);
    expect(entries()).toHaveLength(origin.length + 1);
    expect(hist()).toMatchObject({ segment: 0, index: origin.length });
    expect(current().selection).toEqual({ selectedPr: null });
    expect(canGoBack(st())).toBe(true);
  });

  it("lands as before when the lens is not known gone", () => {
    upstreamStop(() => {
      st().setRepoTab("pulls");
      st().selectPr(pr(1));
    });
    const applyLens = lensApply();
    const lensGone = vi.fn(() => false);
    st().goBack({ applyLens, lensGone });
    expect(lensGone).toHaveBeenCalledExactlyOnceWith(REPO, "upstream");
    expect(applyLens).toHaveBeenCalledExactlyOnceWith(REPO, "upstream");
    expect(st()).toMatchObject({
      repoTab: "pulls",
      selectedPr: pr(1),
      pendingPrAlign: false,
    });
  });

  it("never asks about a segment recorded with no lens", () => {
    readLenses({});
    enterRepo();
    st().setRepoTab("pulls");
    st().selectPr(pr(1));
    carriedIssue(OTHER, 2);
    expect(hist().segments.map((s) => s.lens)).toEqual([null, null]);
    const applyLens = lensApply();
    const lensGone = vi.fn(() => true);
    st().goBack({ applyLens, lensGone });
    expect(lensGone).not.toHaveBeenCalled();
    expect(st()).toMatchObject({ repoPath: REPO, selectedPr: pr(1) });
  });

  describe("a carried hop made from under an overlay", () => {
    /** Alpha stamped `recorded` with stops on pull request #1 and issue #7, `before`
     *  run there, then Settings opened over it and the reader turned to `live` for
     *  alpha. Returns alpha's segment as it stood under the overlay. */
    function stampedUnderOverlay(
      recorded: RemoteLens,
      live: RemoteLens,
      before?: () => void,
    ): NavSegment {
      readLenses({ [REPO]: recorded, [OTHER]: "origin" });
      enterRepo();
      st().syncNavLens(REPO, recorded);
      st().setRepoTab("pulls");
      st().selectPr(pr(1));
      st().setRepoTab("issues");
      st().selectIssue(issue(7));
      before?.();
      st().openSettings();
      lensOf[REPO] = live;
      return currentSegment(hist()) as NavSegment;
    }

    it("keeps the recorded Upstream stamp and every stop, and Back drops the gone lens's issue", () => {
      const held = stampedUnderOverlay("upstream", "origin");
      carriedIssue(OTHER, 2);
      expect(hist().segments[0]).toEqual(held);
      expect(segmentTabs()).toEqual([
        [REPO, "upstream", ["changes", "pulls", "issues"]],
        [OTHER, "origin", ["issues"]],
      ]);
      expect(hist().segments[0].entries.at(-1)?.selection).toEqual({
        selectedIssue: issue(7),
      });
      const applyLens = lensApply();
      const lensGone = vi.fn(() => true);
      st().goBack({ applyLens, lensGone });
      expect(lensGone).toHaveBeenCalledExactlyOnceWith(REPO, "upstream");
      expect(applyLens).not.toHaveBeenCalled();
      expect(st()).toMatchObject({
        repoPath: REPO,
        repoTab: "issues",
        selectedIssue: null,
      });
      expect(segmentTabs()).toEqual([
        [REPO, "origin", ["issues"]],
        [OTHER, "origin", ["issues"]],
      ]);
      expect(hist()).toMatchObject({ segment: 0, index: 0 });
    });

    it("keeps the recorded Upstream stamp, and Back applies it while it is not known gone", () => {
      stampedUnderOverlay("upstream", "origin");
      carriedIssue(OTHER, 2);
      const applyLens = lensApply();
      st().goBack({ applyLens, lensGone: () => false });
      expect(applyLens).toHaveBeenCalledExactlyOnceWith(REPO, "upstream");
      expect(st()).toMatchObject({
        repoPath: REPO,
        repoTab: "issues",
        selectedIssue: issue(7),
      });
      expect(hist()).toMatchObject({ segment: 0, index: 2 });
    });

    it("keeps a recorded Fork stamp the reader turned Upstream, and Back applies Fork", () => {
      const held = stampedUnderOverlay("origin", "upstream");
      carriedIssue(OTHER, 2);
      expect(hist().segments[0]).toEqual(held);
      expect(held.lens).toBe("origin");
      const applyLens = lensApply();
      st().goBack({ applyLens });
      expect(applyLens).toHaveBeenCalledExactlyOnceWith(REPO, "origin");
      expect(st()).toMatchObject({
        repoPath: REPO,
        repoTab: "issues",
        selectedIssue: issue(7),
      });
    });

    it("keeps the stops up to the pointer, the stop at it as stored", () => {
      const held = stampedUnderOverlay("upstream", "origin", () =>
        st().goBack(),
      );
      expect(hist().index).toBe(1);
      carriedIssue(OTHER, 2);
      const [departed] = hist().segments;
      expect(departed).toEqual({ ...held, entries: held.entries.slice(0, 2) });
      expect(departed.entries[1]).toBe(held.entries[1]);
      expect(departed.lens).toBe("upstream");
    });

    it.each([
      [
        "a tab open",
        () =>
          st().openRepoView({
            repoPath: REPO,
            repoName: "alpha",
            tab: "tags",
            carryHistory: true,
          }),
        { tab: "tags", selection: { selectedTag: null }, anchor: null },
      ],
      [
        "a run open",
        () =>
          st().openRun({
            repoPath: REPO,
            repoName: "alpha",
            runId: 4,
            carryHistory: true,
          }),
        { tab: "actions", selection: { selectedRunId: 4 }, anchor: null },
      ],
      [
        "an issue open",
        () => carriedIssue(REPO, 9),
        { tab: "issues", selection: { selectedIssue: issue(9) }, anchor: null },
      ],
    ] as const)(
      "a same-repository hop (%s) records as before, under the Upstream stamp",
      (_n, open, arrival) => {
        const held = stampedUnderOverlay("upstream", "origin");
        open();
        expect(hist()).toEqual({
          segments: [{ ...held, entries: [...held.entries, arrival] }],
          segment: 0,
          index: 3,
        });
        expect(lens()).toBe("upstream");
      },
    );

    it("a segment with no stamp still takes the live lens", () => {
      readLenses({ [OTHER]: "origin" });
      enterRepo();
      st().setRepoTab("pulls");
      st().selectPr(pr(1));
      st().setRepoTab("issues");
      st().selectIssue(issue(7));
      st().openSettings();
      expect(lens()).toBeNull();
      lensOf[REPO] = "upstream";
      carriedIssue(OTHER, 2);
      expect(segmentTabs()).toEqual([
        [REPO, "upstream", ["issues"]],
        [OTHER, "origin", ["issues"]],
      ]);
      expect(hist().segments[0].entries[0].selection).toEqual({
        selectedIssue: issue(7),
      });
    });

    /** A `beforeSelect` that applies `l` to alpha the way the dock's lens
     *  re-application does: the reader turns and the remote selections clear. */
    const reapply = (l: RemoteLens) => () => {
      lensOf[REPO] = l;
      st().clearRemoteSelections();
    };
    /** A carried open of alpha's pull request `number`, re-applying `l` first. */
    const carriedPr = (number: number, l: RemoteLens) =>
      st().openPr({
        kind: "remote",
        repoPath: REPO,
        repoName: "alpha",
        ref: String(number),
        section: null,
        carryHistory: true,
        beforeSelect: reapply(l),
      });
    const prArrival = (n: number) => ({
      tab: "pulls",
      selection: { selectedPr: pr(n) },
      anchor: null,
    });

    it("a same-repository hop back under the stamp after the live lens moved off it rejoins the segment", () => {
      const held = stampedUnderOverlay("upstream", "origin");
      carriedPr(3, "upstream");
      expect(hist()).toEqual({
        segments: [{ ...held, entries: [...held.entries, prArrival(3)] }],
        segment: 0,
        index: 3,
      });
      expect(hist().segments[0].entries[2]).toBe(held.entries[2]);
      expect(held.entries[2].selection).toEqual({ selectedIssue: issue(7) });
      const applyLens = lensApply();
      st().goBack({ applyLens });
      expect(applyLens).not.toHaveBeenCalled();
      expect(st()).toMatchObject({
        repoPath: REPO,
        repoTab: "issues",
        selectedIssue: issue(7),
      });
    });

    it("a hop back under a Fork stamp the reader turned Upstream rejoins it too", () => {
      const held = stampedUnderOverlay("origin", "upstream");
      carriedPr(3, "origin");
      expect(hist()).toEqual({
        segments: [{ ...held, entries: [...held.entries, prArrival(3)] }],
        segment: 0,
        index: 3,
      });
      expect(lens()).toBe("origin");
      expect(hist().segments[0].entries[2]).toBe(held.entries[2]);
      expect(held.entries[2].selection).toEqual({ selectedIssue: issue(7) });
      const applyLens = lensApply();
      st().goBack({ applyLens });
      expect(applyLens).not.toHaveBeenCalled();
      expect(st()).toMatchObject({
        repoPath: REPO,
        repoTab: "issues",
        selectedIssue: issue(7),
      });
    });

    it("a rejoin keeps the stops up to the pointer, the stop at it as stored", () => {
      const held = stampedUnderOverlay("upstream", "origin", () =>
        st().goBack(),
      );
      expect(hist().index).toBe(1);
      carriedIssue(REPO, 3, reapply("upstream"));
      expect(hist()).toEqual({
        segments: [
          {
            ...held,
            entries: [
              ...held.entries.slice(0, 2),
              {
                tab: "issues",
                selection: { selectedIssue: issue(3) },
                anchor: null,
              },
            ],
          },
        ],
        segment: 0,
        index: 2,
      });
      expect(hist().segments[0].entries[1]).toBe(held.entries[1]);
      expect(held.entries[1].selection).toEqual({ selectedPr: pr(1) });
      expect(lens()).toBe("upstream");
    });

    it("a hop that turns the lens off a stamp the live lens still holds splits as before", () => {
      const held = stampedUnderOverlay("upstream", "upstream");
      carriedPr(3, "origin");
      expect(segmentTabs()).toEqual([
        [REPO, "upstream", ["changes", "pulls", "issues"]],
        [REPO, "origin", ["pulls"]],
      ]);
      expect(hist().segments[0]).toEqual(held);
      expect(hist().segments[0].entries[2]).toBe(held.entries[2]);
      expect(hist()).toMatchObject({ segment: 1, index: 0 });
      expect(current()).toEqual(prArrival(3));
    });

    it("a hop that clears under the stamp it stays under keeps the departing stop", () => {
      const held = stampedUnderOverlay("origin", "origin");
      carriedPr(3, "origin");
      expect(hist()).toEqual({
        segments: [{ ...held, entries: [...held.entries, prArrival(3)] }],
        segment: 0,
        index: 3,
      });
      expect(hist().segments[0].entries[2]).toEqual(held.entries[2]);
      const applyLens = lensApply();
      st().goBack({ applyLens });
      expect(applyLens).not.toHaveBeenCalled();
      expect(st()).toMatchObject({
        repoPath: REPO,
        repoTab: "issues",
        selectedIssue: issue(7),
      });
    });
  });
});

describe("carried hops read the board's anchor once, at the landing set", () => {
  it("a cross-repo hop from Projects stores the opener set in beforeSelect", () => {
    enterRepo();
    const { board, read } = boardProvider();
    st().setRepoTab("projects");
    read.mockClear();
    st().openIssue({
      repoPath: OTHER,
      repoName: "beta",
      number: 2,
      carryHistory: true,
      beforeSelect: () => {
        board.opener = "card-9";
      },
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(hist().segments[0].entries.at(-1)?.anchor?.itemId).toBe("card-9");
    expect(hist().segments).toHaveLength(2);
  });

  it("a fork hop from Projects stores the opener and splits on the lens", () => {
    readLenses({ [REPO]: "origin" });
    enterRepo();
    const { board, read } = boardProvider();
    st().setRepoTab("projects");
    read.mockClear();
    st().openIssue({
      repoPath: REPO,
      repoName: "alpha",
      number: 5,
      carryHistory: true,
      beforeSelect: () => {
        board.opener = "card-9";
        lensOf[REPO] = "upstream";
        st().clearRemoteSelections();
      },
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(segmentTabs()).toEqual([
      [REPO, "origin", ["changes", "projects"]],
      [REPO, "upstream", ["issues"]],
    ]);
    expect(hist().segments[0].entries[1].anchor?.itemId).toBe("card-9");
  });

  it("an opener set before the navigator call is still read once, at the landing", () => {
    enterRepo();
    const { board, read } = boardProvider();
    st().setRepoTab("projects");
    read.mockClear();
    board.opener = "card-9";
    st().openIssue({
      repoPath: OTHER,
      repoName: "beta",
      number: 2,
      carryHistory: true,
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(hist().segments[0].entries.at(-1)?.anchor?.itemId).toBe("card-9");
  });

  it("a hop made under an overlay keeps the stored anchor and reads no provider", () => {
    enterRepo();
    const { board, read } = boardProvider();
    st().setRepoTab("projects");
    st().openMyWork();
    const stored = currentSegment(hist())?.entries.at(-1)?.anchor;
    expect(stored?.itemId).toBeNull();
    read.mockClear();
    st().openIssue({
      repoPath: OTHER,
      repoName: "beta",
      number: 2,
      carryHistory: true,
      beforeSelect: () => {
        board.opener = "card-9";
      },
    });
    expect(read).not.toHaveBeenCalled();
    expect(st().view).toBe("repo");
    expect(hist().segments[0].entries.at(-1)?.anchor).toEqual(stored);
    expect(hist().segments).toHaveLength(2);
  });

  it("a flagged landing that starts no segment reads as today", () => {
    enterRepo();
    const { read } = boardProvider();
    st().setRepoTab("projects");
    read.mockClear();
    st().openIssue({
      repoPath: REPO,
      repoName: "alpha",
      number: 1,
      carryHistory: true,
    });
    expect(read).toHaveBeenCalledTimes(1);
    read.mockClear();
    st().openIssue({
      repoPath: REPO,
      repoName: "alpha",
      number: 2,
      carryHistory: true,
    });
    expect(read).not.toHaveBeenCalled();
    expect(hist().segments).toHaveLength(1);
  });
});

describe("held carried landings", () => {
  const gates: (() => void)[] = [];
  let unregister: () => void = () => undefined;
  const settle = async () => {
    for (const open of gates.splice(0)) open();
    await new Promise((r) => setTimeout(r, 0));
  };
  afterEach(() => unregister());

  it("build from the state, reader and history at the landing, not the request", async () => {
    unregister = registerRepoShellWarmup(() => ({
      settled: new Promise<void>((r) => gates.push(r)),
      stillCurrent: () => true,
    }));
    readLenses({ [REPO]: "origin" });
    enterRepo();
    st().setRepoTab("pulls");
    st().selectPr(pr(1));
    st().openIssue({
      repoPath: OTHER,
      repoName: "beta",
      number: 2,
      carryHistory: true,
      beforeSelect: () => st().clearRemoteSelections(),
    });
    expect(st().repoPath).toBe(REPO);
    st().selectPr(pr(2));
    lensOf[OTHER] = "upstream";
    await settle();
    expect(st().repoPath).toBe(OTHER);
    expect(segmentTabs()).toEqual([
      [REPO, "origin", ["changes", "pulls"]],
      [OTHER, "upstream", ["issues"]],
    ]);
    expect(hist().segments[0].entries[1].selection).toEqual({
      selectedPr: pr(2),
    });
    // An unflagged held landing over that history starts it over.
    st().openRun({ repoPath: "C:/repos/gamma", repoName: "gamma", runId: 1 });
    await settle();
    expect(segmentTabs()).toEqual([["C:/repos/gamma", null, ["actions"]]]);
  });
});

describe("a held navigator claims its caller's place", () => {
  let live = true;
  let unregister: () => void = () => undefined;
  const provider = vi.fn((_root: string, _place?: OpenPlace) => ({
    settled: Promise.resolve(),
    stillCurrent: () => live,
  }));
  const place: OpenPlace = { claim: () => () => true };
  const at = { repoPath: OTHER, repoName: "beta" };
  beforeEach(() => {
    live = true;
    provider.mockClear();
    unregister = registerRepoShellWarmup(provider);
    enterRepo();
  });
  afterEach(() => unregister());

  const navigators: [string, (own: { place?: OpenPlace }) => void][] = [
    [
      "openPr",
      (own) =>
        st().openPr({ ...at, kind: "remote", ref: "1", section: null, ...own }),
    ],
    ["openIssue", (own) => st().openIssue({ ...at, number: 1, ...own })],
    ["openRun", (own) => st().openRun({ ...at, runId: 1, ...own })],
    ["openAgentTab", (own) => st().openAgentTab({ ...at, ...own })],
    ["openRepoView", (own) => st().openRepoView({ ...at, ...own })],
  ];

  it.each(navigators)("%s", async (_name, open) => {
    open({ place });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider.mock.calls[0]).toEqual([OTHER, place]);
    expect(provider.mock.calls[0][1]).toBe(place);
    await flush();
    expect(st().repoPath).toBe(OTHER);
  });

  it.each(navigators)(
    "%s, landing nothing once it is lost",
    async (_name, open) => {
      live = false;
      open({ place });
      await flush();
      expect(st().repoPath).toBe(REPO);
    },
  );

  it.each(navigators)("%s, or a fresh one without it", async (_name, open) => {
    open({});
    expect(provider.mock.calls).toEqual([[OTHER]]);
    await flush();
    expect(st().repoPath).toBe(OTHER);
  });
});

describe("held cross-repository restores", () => {
  const gates: (() => void)[] = [];
  let unregister: () => void = () => undefined;
  let live = true;
  const claimedAt: number[] = [];
  const claim = vi.fn((_root: string) => {
    claimedAt.push(st().interactionEpoch);
    return {
      settled: new Promise<void>((r) => gates.push(r)),
      stillCurrent: () => live,
    };
  });
  const openGates = async () => {
    for (const open of gates.splice(0)) open();
    await flush();
  };
  beforeEach(() => {
    // Nothing leaked from an earlier describe's registration.
    expect(claimWarmRepoShell(OTHER)).toBeNull();
    live = true;
    gates.length = 0;
    claimedAt.length = 0;
    claim.mockClear();
    unregister = registerRepoShellWarmup(claim);
  });
  afterEach(() => unregister());

  it("claim after the press's bump and land once both the warm-up and validation settled", async () => {
    enterRepo();
    st().setRepoTab("history");
    carriedIssue(OTHER, 1);
    await openGates();
    expect(st().repoPath).toBe(OTHER);
    claim.mockClear();
    const validate = vi.fn(async (): Promise<NavTargetCheck> => "open");
    st().goBack({ validate });
    expect(claim).toHaveBeenCalledExactlyOnceWith(REPO);
    expect(claimedAt.at(-1)).toBe(st().interactionEpoch);
    await flush();
    expect(validate).toHaveBeenCalledTimes(1);
    expect(st().repoPath).toBe(OTHER);
    await openGates();
    expect(st()).toMatchObject({ repoPath: REPO, repoTab: "history" });
  });

  it("a warm-up that is no longer current lands nothing and removes nothing", async () => {
    enterRepo();
    carriedIssue(OTHER, 1);
    await openGates();
    const onDead = vi.fn();
    st().goBack({
      validate: async (): Promise<NavTargetCheck> => "gone",
      onDead,
    });
    live = false;
    const before = st();
    await openGates();
    expect(onDead).not.toHaveBeenCalled();
    expect(st()).toBe(before);
    expect(hist().segments).toHaveLength(2);
  });

  it("validation slower than the warm-up holds the landing until it answers dead", async () => {
    enterRepo();
    carriedIssue(OTHER, 1);
    await openGates();
    const { validate, answer } = deferredValidate();
    const onDead = vi.fn();
    st().goBack({ validate, onDead });
    const pressed = st();
    await openGates();
    expect(st()).toBe(pressed);
    const n = countNotifications();
    answer("gone");
    await flush();
    n.stop();
    expect(n.count).toBe(1);
    expect(onDead).toHaveBeenCalledExactlyOnceWith(
      { repoPath: REPO, repoName: "alpha", lens: null },
      -1,
      "gone",
    );
    expect(segmentTabs()).toEqual([[OTHER, null, ["issues"]]]);
    expect(st().repoPath).toBe(OTHER);
  });

  it("validation slower than the warm-up answering unknown keeps every stop and reports once", async () => {
    enterRepo();
    carriedIssue(OTHER, 1);
    await openGates();
    const { validate, answer } = deferredValidate();
    const onDead = vi.fn();
    const onUnchecked = vi.fn();
    st().goBack({ validate, onDead, onUnchecked });
    const pressed = st();
    await openGates();
    expect(st()).toBe(pressed);
    answer("unknown");
    await flush();
    expect(st()).toBe(pressed);
    expect(onUnchecked).toHaveBeenCalledExactlyOnceWith(
      { repoPath: REPO, repoName: "alpha", lens: null },
      -1,
    );
    expect(onDead).not.toHaveBeenCalled();
    expect(segmentTabs()).toEqual([
      [REPO, null, ["changes"]],
      [OTHER, null, ["issues"]],
    ]);
  });

  it("validation slower than the warm-up lands once it answers live", async () => {
    enterRepo();
    st().setRepoTab("history");
    carriedIssue(OTHER, 1);
    await openGates();
    const { validate, answer } = deferredValidate();
    st().goBack({ validate });
    const pressed = st();
    await openGates();
    expect(st()).toBe(pressed);
    answer("open");
    await flush();
    expect(st()).toMatchObject({ repoPath: REPO, repoTab: "history" });
    expect(hist()).toMatchObject({ segment: 0, index: 1 });
  });

  it("a same-repository crossing claims no warm-up and validates nothing", () => {
    readLenses({ [REPO]: "origin" });
    enterRepo();
    st().openIssue({
      repoPath: REPO,
      repoName: "alpha",
      number: 2,
      carryHistory: true,
      beforeSelect: () => {
        lensOf[REPO] = "upstream";
      },
    });
    expect(hist().segments).toHaveLength(2);
    claim.mockClear();
    const validate = vi.fn(async (): Promise<NavTargetCheck> => "open");
    st().goBack({ validate });
    expect(claim).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
    expect(st()).toMatchObject({ repoPath: REPO, repoTab: "changes" });
    expect(hist()).toMatchObject({ segment: 0, index: 0 });
  });
});

describe("the repo-shell warm-up registration", () => {
  const provider = (settled: Promise<void>) =>
    vi.fn((_root: string) => ({ settled, stillCurrent: () => true }));

  it("no warm-up is registered once the suites above disposed theirs", () => {
    expect(claimWarmRepoShell(OTHER)).toBeNull();
  });

  it("dispose clears only its own registration and never restores an earlier one", () => {
    const a = provider(Promise.resolve());
    const b = provider(Promise.resolve());
    const disposeA = registerRepoShellWarmup(a);
    const disposeB = registerRepoShellWarmup(b);
    disposeA();
    expect(claimWarmRepoShell(OTHER)).not.toBeNull();
    expect(b).toHaveBeenCalledExactlyOnceWith(OTHER);
    expect(a).not.toHaveBeenCalled();
    disposeB();
    expect(claimWarmRepoShell(OTHER)).toBeNull();
    disposeB();
    expect(claimWarmRepoShell(OTHER)).toBeNull();
    expect(a).not.toHaveBeenCalled();
  });

  it("disposing the newer registration first never restores the older one", () => {
    const a = provider(Promise.resolve());
    const b = provider(Promise.resolve());
    const disposeA = registerRepoShellWarmup(a);
    const disposeB = registerRepoShellWarmup(b);
    disposeB();
    expect(claimWarmRepoShell(OTHER)).toBeNull();
    expect(a).not.toHaveBeenCalled();
    disposeA();
    expect(claimWarmRepoShell(OTHER)).toBeNull();
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
  });

  it("a second dispose after a newer registration changes nothing", () => {
    const a = provider(Promise.resolve());
    const b = provider(Promise.resolve());
    const disposeA = registerRepoShellWarmup(a);
    disposeA();
    expect(claimWarmRepoShell(OTHER)).toBeNull();
    const disposeB = registerRepoShellWarmup(b);
    disposeA();
    expect(claimWarmRepoShell(OTHER)).not.toBeNull();
    expect(b).toHaveBeenCalledExactlyOnceWith(OTHER);
    disposeB();
    expect(claimWarmRepoShell(OTHER)).toBeNull();
  });

  it("the same function registered twice is two registrations", () => {
    const a = provider(Promise.resolve());
    const first = registerRepoShellWarmup(a);
    const second = registerRepoShellWarmup(a);
    first();
    expect(claimWarmRepoShell(OTHER)).not.toBeNull();
    expect(a).toHaveBeenCalledExactlyOnceWith(OTHER);
    second();
    expect(claimWarmRepoShell(OTHER)).toBeNull();
    expect(a).toHaveBeenCalledTimes(1);
  });
});

// The pure trail rules for a boundary a re-pointed tab crossed: the marker, the pass-over
// walk, the probe stack and the reach selectors, called directly with no tab store.
describe("re-pointed boundaries in the trail", () => {
  const A = "C:/repos/alpha";
  const B = "C:/repos/bravo";
  const C = "C:/repos/charlie";
  const Z = "C:/repos/zulu";
  const ALTERNATE: readonly RepoTab[] = ["changes", "history"];

  const stopOn = (tab: RepoTab): NavEntry => ({
    tab,
    selection: selectionOf(tab, useUiStore.getInitialState()),
    anchor: null,
  });
  /** `count` stops alternating Changes and History, so no two neighbours are one place. */
  const stops = (count: number) =>
    Array.from({ length: count }, (_, i) => stopOn(ALTERNATE[i % 2]));
  const seg = (
    repoPath: string,
    count = 1,
    marked = false,
    entries = stops(count),
  ): NavSegment => ({
    repoPath,
    repoName: repoPath.split("/").pop() ?? null,
    lens: "origin",
    entries,
    ...(marked ? { retargeted: true as const } : {}),
  });
  /** Current on `segment`'s last stop unless `index` names another. */
  const trail = (
    segments: NavSegment[],
    segment: number,
    index = segments[segment].entries.length - 1,
  ): NavHistory => ({ segments, segment, index });
  /** The repository view on the trail's current stop. */
  const at = (navHistory: NavHistory): UiState => {
    const here = navHistory.segments[navHistory.segment];
    return {
      ...useUiStore.getInitialState(),
      view: "repo",
      repoPath: here.repoPath,
      repoName: here.repoName,
      repoTab: here.entries[navHistory.index].tab,
      navHistory,
    };
  };
  const noAnchor = () => undefined;
  /** Each segment's marker key: `true`, or "-" when the key is absent. */
  const marks = (h: NavHistory) =>
    h.segments.map((x) => ("retargeted" in x ? x.retargeted : "-"));
  const step = (h: NavHistory, delta: -1 | 1) => {
    const out = restoreStep(at(h), delta, noAnchor);
    if (out === null) throw new Error("the step goes nowhere");
    return out;
  };
  const reach = (repoPath: string, marked: boolean) => ({
    repoPath,
    repoName: repoPath.split("/").pop() ?? null,
    lens: "origin",
    ...(marked ? { retargets: true } : {}),
  });
  /** Runs `run` with `probe` registered, and always unregisters it. */
  const withProbe = (probe: NavTabProbe, run: () => void) => {
    const unregister = registerNavTabProbe(probe);
    try {
      run();
    } finally {
      unregister();
    }
  };

  it("N1 a carry that re-points marks the arrival segment, and only that carry", () => {
    const prev = at(trail([seg(A)], 0));
    const next: UiState = { ...prev, repoPath: B, repoName: "bravo" };
    const carry = (retargets: boolean): NavCarry => ({
      keepsHistory: true,
      lensFrom: "origin",
      lens: "origin",
      live: prev,
      ...(retargets ? { retargets: true as const } : {}),
    });
    const marked = recordNavigation(next, prev, false, noAnchor, carry(true));
    expect(marked.segments).toStrictEqual([seg(A), seg(B, 1, true)]);
    const plain = recordNavigation(next, prev, false, noAnchor, carry(false));
    expect(plain.segments).toStrictEqual([seg(A), seg(B)]);
  });

  describe("N2 every rewrite keeps the marker", () => {
    // Current on bravo's History stop, behind a marked boundary.
    const marked = () => trail([seg(A, 2), seg(B, 2, true)], 1);

    it("withCurrentEntries: the departing stop rewritten from live state", () => {
      const s = { ...at(marked()), selectedCommitHash: "abc" };
      const out = departingTrail(s, noAnchor);
      expect(currentEntry(out)?.selection).toEqual({
        selectedCommitHash: "abc",
      });
      expect(marks(out)).toEqual(["-", true]);
    });

    it("carriedHistory: the departing segment keeps its marker", () => {
      const prev = at(marked());
      const next: UiState = {
        ...prev,
        repoPath: C,
        repoName: "charlie",
        repoTab: "changes",
      };
      const out = recordNavigation(next, prev, false, noAnchor, {
        keepsHistory: true,
        lensFrom: "origin",
        lens: "origin",
        live: prev,
      });
      expect(out.segments.map((x) => x.repoPath)).toEqual([A, B, C]);
      expect(marks(out)).toEqual(["-", true, "-"]);
    });

    it("seedHistory never marks", () => {
      expect(marks(seedHistory(at(marked())))).toEqual(["-"]);
    });

    it("syncLens: the stamp-only arm and the re-seed arm", () => {
      const unstamped = trail(
        [seg(A, 2), { ...seg(B, 2, true), lens: null }],
        1,
      );
      const stamped = syncLens(at(unstamped), "origin");
      expect(stamped.reseeded).toBe(false);
      expect(marks(stamped.navHistory)).toEqual(["-", true]);
      const reseeded = syncLens(at(marked()), "upstream");
      expect(reseeded.reseeded).toBe(true);
      expect(marks(reseeded.navHistory)).toEqual(["-", true]);
    });

    it("respellTrail: a segment respelled to the open spelling", () => {
      const h = trail([seg(A), seg("C:\\repos\\bravo", 2, true)], 0);
      const out = respellTrail(h, B, [], true);
      expect(out.segments[1].repoPath).toBe(B);
      expect(marks(out)).toEqual(["-", true]);
    });

    it("capturePlace saves it, and placePatch's prune and replace arms restore it", () => {
      const from = at(marked());
      for (const lens of [null, "origin", "upstream"] as const) {
        expect(marks(capturePlace(from, lens, noAnchor).navHistory)).toEqual([
          "-",
          true,
        ]);
      }
      const place = capturePlace(from, null, noAnchor);
      const pruned = placePatch(place, true, ["changes"], "pulls").navHistory;
      expect(pruned?.segments.map((x) => x.entries.length)).toEqual([1, 1]);
      expect(marks(pruned as NavHistory)).toEqual(["-", true]);
      const replaced = placePatch(place, true, ["history"], "changes");
      expect(replaced.repoTab).toBe("changes");
      expect(marks(replaced.navHistory as NavHistory)).toEqual(["-", true]);
    });

    it("restoreStep: across the boundary and back", () => {
      const fwd = step(trail([seg(A, 2), seg(B, 2, true)], 0), 1);
      expect(marks(fwd.navHistory)).toEqual(["-", true]);
      expect(marks(step(fwd.navHistory, -1).navHistory)).toEqual(["-", true]);
    });

    it("normalize: a merge keeps the earlier segment's marker", () => {
      const h = trail(
        [
          seg(Z),
          seg(A, 1, true),
          seg(B),
          seg(A, 1, false, [stopOn("history")]),
        ],
        0,
      );
      const out = dropRepository(h, B, []);
      expect(out.segments.map((x) => x.entries.length)).toEqual([1, 2]);
      expect(marks(out)).toEqual(["-", true]);
    });

    it("normalize: a cap trim keeps the trimmed segment's marker", () => {
      const h = trail([seg(A), seg(B, 26, true), seg(C, 25, true)], 2);
      const out = pruneHiddenTabs(h, []);
      expect(out.segments.map((x) => [x.repoPath, x.entries.length])).toEqual([
        [B, 25],
        [C, 25],
      ]);
      expect(marks(out)).toEqual([true, true]);
    });
  });

  describe("N3 dropRepository: a survivor stays marked only if it and every removed segment were", () => {
    const cases = [
      { name: "[a][b*][c*] minus b keeps c marked", b: true, c: true },
      { name: "[a][b][c*] minus b clears c", b: false, c: true },
      { name: "[a][b*][c] minus b leaves c clear", b: true, c: false },
    ];
    for (const { name, b, c } of cases) {
      const kept = b && c ? true : "-";
      it(name, () => {
        const out = dropRepository(
          trail([seg(A), seg(B, 1, b), seg(C, 1, c)], 0),
          B,
          [],
        );
        expect(out.segments.map((x) => x.repoPath)).toEqual([A, C]);
        expect(marks(out)).toEqual(["-", kept]);
        expect([out.segment, out.index]).toEqual([0, 0]);
      });
      it(`${name}, with c the current segment`, () => {
        const h = trail([seg(A), seg(B, 1, b), seg(C, 3, c)], 2, 1);
        const out = dropRepository(h, B, []);
        expect(marks(out)).toEqual(["-", kept]);
        expect([out.segment, out.index]).toEqual([1, 1]);
        expect(currentEntry(out)).toBe(h.segments[2].entries[1]);
      });
    }
  });

  it("N4 a segment the hidden-tab prune empties counts as removed", () => {
    const tagsOnly = (path: string, marked: boolean) =>
      seg(path, 1, marked, [stopOn("tags")]);
    const both = trail([seg(A), tagsOnly(B, true), seg(C, 1, true)], 2);
    expect(marks(pruneHiddenTabs(both, ["tags"]))).toEqual(["-", true]);
    const one = trail([seg(A), tagsOnly(B, false), seg(C, 1, true)], 2);
    expect(marks(pruneHiddenTabs(one, ["tags"]))).toEqual(["-", "-"]);
  });

  it("N5 [a][b*][a*] minus b merges into one segment", () => {
    const h = trail(
      [seg(A), seg(B, 1, true), seg(A, 1, true, [stopOn("history")])],
      2,
    );
    const out = dropRepository(h, B, []);
    expect(out.segments).toHaveLength(1);
    expect(marks(out)).toEqual(["-"]);
    expect([out.segment, out.index]).toEqual([0, 1]);
  });

  it("N6 a cap trim keeps a later marker", () => {
    const h = trail([seg(A, 2), seg(B, 24), seg(C, 25, true)], 2);
    const out = pruneHiddenTabs(h, []);
    expect(out.segments.map((x) => x.entries.length)).toEqual([1, 24, 25]);
    expect(marks(out)).toEqual(["-", "-", true]);
  });

  describe("N7 the walk", () => {
    it("Back passes a candidate the probe says has its own tab", () => {
      const asked: string[] = [];
      const h = trail([seg(A), seg(B, 2), seg(C, 1, true), seg(Z, 1, true)], 3);
      withProbe(
        (path) => {
          asked.push(path);
          return path === C;
        },
        () => {
          expect(restoreTarget(at(h), -1)).toStrictEqual({
            kind: "segment",
            ...reach(B, true),
          });
          const out = step(h, -1);
          expect([out.navHistory.segment, out.navHistory.index]).toEqual([
            1, 1,
          ]);
          expect(out.crossing).toStrictEqual(reach(B, true));
        },
      );
      expect(asked).toEqual([C, B, C, B]);
    });

    it("Forward passes the same way, landing on the first stop", () => {
      const h = trail([seg(A), seg(B, 1, true), seg(C, 2, true)], 0);
      withProbe(
        (path) => path === B,
        () => {
          expect(restoreTarget(at(h), 1)).toStrictEqual({
            kind: "segment",
            ...reach(C, true),
          });
          const out = step(h, 1);
          expect([out.navHistory.segment, out.navHistory.index]).toEqual([
            2, 0,
          ]);
          expect(out.crossing).toStrictEqual(reach(C, true));
        },
      );
    });

    it("an unmarked boundary never asks the probe", () => {
      const throwing: NavTabProbe = () => {
        throw new Error("asked about an unmarked boundary");
      };
      withProbe(throwing, () => {
        const back = trail([seg(A), seg(B, 2)], 1, 0);
        expect(restoreTarget(at(back), -1)).toStrictEqual({
          kind: "segment",
          ...reach(A, false),
        });
        expect(step(back, -1).crossing).toStrictEqual(reach(A, false));
        expect(canReachBack(at(back))).toBe(true);
        const fwd = trail([seg(A), seg(B, 2)], 0);
        expect(restoreTarget(at(fwd), 1)).toStrictEqual({
          kind: "segment",
          ...reach(B, false),
        });
        expect(canReachForward(at(fwd))).toBe(true);
        // A step inside a segment asks nothing either.
        const inside = trail([seg(A), seg(B, 2, true)], 1, 1);
        expect(restoreTarget(at(inside), -1)).toStrictEqual({ kind: "entry" });
      });
    });

    it("an undefined answer is not a pass", () => {
      const h = trail([seg(A), seg(B, 1, true)], 0);
      withProbe(
        () => undefined,
        () => {
          expect(restoreTarget(at(h), 1)).toStrictEqual({
            kind: "segment",
            ...reach(B, true),
          });
          expect(canReachForward(at(h))).toBe(true);
        },
      );
    });
  });

  it("N8 nothing reachable: null, no step, canReach false while canGo is true", () => {
    const back = at(trail([seg(A), seg(B, 1, true)], 1));
    const fwd = at(trail([seg(B), seg(A, 1, true)], 0));
    withProbe(
      (path) => path === A,
      () => {
        expect(restoreTarget(back, -1)).toBeNull();
        expect(restoreStep(back, -1, noAnchor)).toBeNull();
        expect(canReachBack(back)).toBe(false);
        expect(canGoBack(back)).toBe(true);
        expect(restoreTarget(fwd, 1)).toBeNull();
        expect(canReachForward(fwd)).toBe(false);
        expect(canGoForward(fwd)).toBe(true);
      },
    );
    expect(canReachBack(back)).toBe(true);
    expect(canReachBack({ ...back, view: "settings" })).toBe(false);
  });

  it("N9 the answer names retargets only over a marked boundary", () => {
    const plain = trail([seg(A), seg(B)], 0);
    expect(restoreTarget(at(plain), 1)).toStrictEqual({
      kind: "segment",
      ...reach(B, false),
    });
    expect(step(plain, 1).crossing).toStrictEqual(reach(B, false));
    const marked = trail([seg(A), seg(B, 1, true)], 0);
    expect(restoreTarget(at(marked), 1)).toStrictEqual({
      kind: "segment",
      ...reach(B, true),
    });
    expect(step(marked, 1).crossing).toStrictEqual(reach(B, true));
    const back = trail([seg(A), seg(B, 1, true)], 1);
    expect(step(back, -1).crossing).toStrictEqual(reach(A, true));
  });

  it("N10 normalize keeps a marked trail's identity when nothing changes", () => {
    const h = trail([seg(A, 2), seg(B, 2, true), seg(C, 1, true)], 1, 0);
    expect(pruneHiddenTabs(h, [])).toBe(h);
    expect(dropRepository(h, Z, [])).toBe(h);
    expect(respellTrail(h, B, [], true)).toBe(h);
  });

  it("N11 probe registrations stack, and the test reset leaves them", () => {
    const h = trail([seg(A), seg(B, 1, true)], 0);
    const reaches = () => restoreTarget(at(h), 1) !== null;
    expect(reaches()).toBe(true);
    const unregisterA = registerNavTabProbe(() => true);
    let unregisterB: (() => void) | null = null;
    try {
      expect(reaches()).toBe(false);
      unregisterB = registerNavTabProbe(() => false);
      expect(reaches()).toBe(true);
      unregisterB();
      expect(reaches()).toBe(false);
      __resetNavHistoryForTests();
      expect(reaches()).toBe(false);
    } finally {
      unregisterB?.();
      unregisterA();
      unregisterA();
    }
    expect(reaches()).toBe(true);
  });
});

/** The initial findings depth with every category multiplied by `n`. */
const limitsTimes = (n: number) =>
  Object.fromEntries(
    Object.entries(useUiStore.getInitialState().findingsLimits).map(
      ([k, v]) => [k, v * n],
    ),
  ) as unknown as FindingsLimits;
/** Alpha's and beta's list state, each off the defaults and off the other's. */
const ALPHA_LISTS: ListFilters = {
  ...DEFAULT_LIST_FILTERS,
  prState: "merged",
  prSearch: "alpha",
  historySearchAll: true,
  prLimit: 200,
};
const ALPHA_LIMITS = limitsTimes(2);
const BETA_LISTS: ListFilters = {
  ...DEFAULT_LIST_FILTERS,
  issueState: "closed",
  prSearch: "beta",
  issueLimit: 300,
};
const BETA_LIMITS = limitsTimes(3);
const ALPHA_SCROLL = Object.freeze({ pulls: 300, issues: 12 });
const BETA_SCROLL = Object.freeze({ history: 80 });

/** A settled plan from alpha to beta, as the recorded route hands `openRepo`. */
async function planToBeta() {
  const plan = planRetarget(REPO, { path: OTHER, name: "beta" }, "open");
  expect(plan).not.toBeNull();
  await plan?.settled;
  return plan ?? undefined;
}

describe("a landing that re-points the departing tab", () => {
  const GAMMA = "C:/repos/gamma";
  const ALPHA_WT = "C:/repos/alpha-wt";
  const entryOf = (path: string, name: string): RepoTabEntry => ({
    identity: `${path}/.git`,
    path,
    name,
  });
  const ALPHA_TAB = entryOf(REPO, "alpha");
  const BETA_TAB = entryOf(OTHER, "beta");
  const ZULU_TAB = entryOf("C:/repos/zulu", "zulu");

  // A case's claims die with it, so a slot one case leaves behind never answers later.
  let token = { live: true };
  let gate: Promise<void> = Promise.resolve();
  let release: () => void = () => undefined;
  let unregister: () => void = () => undefined;
  const provider = vi.fn((_root: string) => {
    const claim = token;
    return { settled: gate, stillCurrent: () => claim.live };
  });
  const holdGate = () => {
    gate = new Promise<void>((r) => {
      release = r;
    });
  };

  beforeEach(() => {
    token = { live: true };
    gate = Promise.resolve();
    provider.mockClear();
    unregister = registerRepoShellWarmup(provider);
    for (const t of [ALPHA_TAB, BETA_TAB, ZULU_TAB, entryOf(GAMMA, "gamma")])
      tabsFake.ids.set(t.path, t.identity);
  });
  afterEach(() => {
    token.live = false;
    unregister();
  });

  async function seedTabs(...list: RepoTabEntry[]) {
    tabsFake.disk.set("tabs", structuredClone(list));
    await loadRepoTabs();
    tabsFake.identity.mockClear();
    tabsFake.list.mockClear();
  }
  /** Each segment's marker, "absent" when the key is omitted. */
  const marks = () =>
    hist().segments.map((s) => ("retargeted" in s ? s.retargeted : "absent"));

  const navigators = [
    [
      "openPr",
      (carryHistory: boolean, departure?: DepartureCell) =>
        st().openPr({
          kind: "remote",
          repoPath: OTHER,
          repoName: "beta",
          ref: "7",
          section: null,
          carryHistory,
          departure,
        }),
      "pulls",
    ],
    [
      "openIssue",
      (carryHistory: boolean, departure?: DepartureCell) =>
        st().openIssue({
          repoPath: OTHER,
          repoName: "beta",
          number: 7,
          carryHistory,
          departure,
        }),
      "issues",
    ],
    [
      "openRun",
      (carryHistory: boolean, departure?: DepartureCell) =>
        st().openRun({
          repoPath: OTHER,
          repoName: "beta",
          runId: 7,
          carryHistory,
          departure,
        }),
      "actions",
    ],
    [
      "openAgentTab",
      (carryHistory: boolean, departure?: DepartureCell) =>
        st().openAgentTab({
          repoPath: OTHER,
          repoName: "beta",
          carryHistory,
          departure,
        }),
      "agent",
    ],
    [
      "openRepoView",
      (carryHistory: boolean, departure?: DepartureCell) =>
        st().openRepoView({
          repoPath: OTHER,
          repoName: "beta",
          tab: "tags",
          carryHistory,
          departure,
        }),
      "tags",
    ],
  ] as const;
  const withCarry = navigators.flatMap(([name, land, tab]) =>
    [false, true].map((carry) => [name, carry, land, tab] as const),
  );

  it("U1 openRepo with an entry re-points the tab at its index and keeps its trail", async () => {
    await seedTabs(ALPHA_TAB, ZULU_TAB);
    enterRepo();
    st().setRepoTab("history");
    const retarget = await planToBeta();
    st().openRepo({ root: OTHER, name: "beta" }, { retarget });
    expect(st().repoPath).toBe(OTHER);
    expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
    expect(segmentTabs()).toEqual([
      [REPO, null, ["changes", "history"]],
      [OTHER, null, ["changes"]],
    ]);
    expect(marks()).toEqual(["absent", true]);
    expect([hist().segment, hist().index]).toEqual([1, 0]);
    expect(restoreTarget(st(), -1)).toEqual({
      kind: "segment",
      repoPath: REPO,
      repoName: "alpha",
      lens: null,
      retargets: true,
    });
    expect(takeRepoPlace(ALPHA_TAB.identity)).toBeNull();
    expect(takeRepoPlace(BETA_TAB.identity)).toBeNull();
    await flush();
    expect(tabsFake.disk.get("tabs")).toEqual([BETA_TAB, ZULU_TAB]);
  });

  describe("U2 openRepo without an entry lands as before", () => {
    it("from an un-kept repository: a fresh trail, no Back stop", async () => {
      await seedTabs(ALPHA_TAB);
      enterRepo(OTHER);
      enterRepo(GAMMA);
      expect(getRepoTabs()).toEqual([ALPHA_TAB]);
      expect(segmentTabs()).toEqual([[GAMMA, null, ["changes"]]]);
      expect(marks()).toEqual(["absent"]);
    });

    it("with nothing open", async () => {
      await seedTabs(ALPHA_TAB);
      enterRepo(OTHER);
      expect(getRepoTabs()).toEqual([ALPHA_TAB]);
      expect(segmentTabs()).toEqual([[OTHER, null, ["changes"]]]);
      expect(marks()).toEqual(["absent"]);
    });

    it("to a repository with its own tab: a move that saves the departing place", async () => {
      await seedTabs(ALPHA_TAB, BETA_TAB);
      enterRepo();
      st().setRepoTab("history");
      enterRepo(OTHER);
      expect(getRepoTabs()).toEqual([ALPHA_TAB, BETA_TAB]);
      expect(segmentTabs()).toEqual([[OTHER, null, ["changes"]]]);
      expect(takeRepoPlace(ALPHA_TAB.identity)).not.toBeNull();
    });

    it("to another checkout of the same repository", async () => {
      await seedTabs(ALPHA_TAB);
      tabsFake.peek.set(ALPHA_WT, ALPHA_TAB.identity);
      enterRepo();
      enterRepo(ALPHA_WT);
      expect(st().repoPath).toBe(ALPHA_WT);
      expect(getRepoTabs()).toEqual([ALPHA_TAB]);
      expect(marks()).toEqual(["absent"]);
    });

    it("to the same folder spelled otherwise", async () => {
      await seedTabs(ALPHA_TAB);
      enterRepo();
      st().openRepo({ root: "c:\\repos\\ALPHA", name: "alpha" });
      expect(getRepoTabs()).toEqual([ALPHA_TAB]);
      expect(marks()).toEqual(["absent"]);
    });
  });

  it("U3 an entry whose departing tab closed before the landing lands un-kept", async () => {
    await seedTabs(ALPHA_TAB);
    enterRepo();
    const retarget = await planToBeta();
    closeRepoTab(ALPHA_TAB.identity);
    st().openRepo({ root: OTHER, name: "beta" }, { retarget });
    expect(st().repoPath).toBe(OTHER);
    expect(getRepoTabs()).toEqual([]);
    expect(segmentTabs()).toEqual([[OTHER, null, ["changes"]]]);
  });

  it("U4 a tab moved during the hold is re-pointed at its new index", async () => {
    await seedTabs(ALPHA_TAB, ZULU_TAB);
    enterRepo();
    holdGate();
    st().openPr({
      kind: "remote",
      repoPath: OTHER,
      repoName: "beta",
      ref: "7",
      section: null,
    });
    moveRepoTab(ALPHA_TAB.identity, 1);
    expect(getRepoTabs()).toEqual([ZULU_TAB, ALPHA_TAB]);
    release();
    await flush();
    expect(st().repoPath).toBe(OTHER);
    expect(getRepoTabs()).toEqual([ZULU_TAB, BETA_TAB]);
    expect(marks()).toEqual(["absent", true]);
  });

  it("U5 a target that gained a tab during the hold is a move", async () => {
    await seedTabs(ALPHA_TAB);
    enterRepo();
    holdGate();
    st().openRun({ repoPath: OTHER, repoName: "beta", runId: 7 });
    await flush();
    await addRepoTab({ path: OTHER, name: "beta" });
    release();
    await flush();
    expect(st().repoPath).toBe(OTHER);
    expect(getRepoTabs()).toEqual([ALPHA_TAB, BETA_TAB]);
    expect(segmentTabs()).toEqual([[OTHER, null, ["actions"]]]);
    expect(takeRepoPlace(ALPHA_TAB.identity)).not.toBeNull();
  });

  it.each(withCarry)(
    "U6 %s (carryHistory %s) re-points through its claim and carries a marked segment",
    async (_n, carry, land, tab) => {
      await seedTabs(ALPHA_TAB);
      enterRepo();
      st().setRepoTab("history");
      land(carry);
      expect(st().repoPath).toBe(REPO);
      await flush();
      expect(st().repoPath).toBe(OTHER);
      expect(getRepoTabs()).toEqual([BETA_TAB]);
      expect(segmentTabs()).toEqual([
        [REPO, null, ["changes", "history"]],
        [OTHER, null, [tab]],
      ]);
      expect(marks()).toEqual(["absent", true]);
      expect(takeRepoPlace(ALPHA_TAB.identity)).toBeNull();
      expect(takeRepoPlace(BETA_TAB.identity)).toBeNull();
    },
  );

  const recorders: [string, () => Promise<void>][] = [
    [
      "openRepo",
      async () => {
        const retarget = await planToBeta();
        st().openRepo({ root: OTHER, name: "beta" }, { retarget });
      },
    ],
    ...navigators.map(([name, land]): [string, () => Promise<void>] => [
      name,
      async () => {
        land(false);
        await flush();
      },
    ]),
  ];

  it.each(recorders)(
    "U21 %s keeps the departing folder's list state for a Back and lands on the defaults",
    async (_n, go) => {
      await seedTabs(ALPHA_TAB);
      enterRepo();
      useUiStore.setState({
        listFilters: ALPHA_LISTS,
        findingsLimits: ALPHA_LIMITS,
        listScroll: ALPHA_SCROLL,
      });
      await go();
      expect(st().repoPath).toBe(OTHER);
      expect(getRepoTabs()).toEqual([BETA_TAB]);
      expect(st().listFilters).toBe(DEFAULT_LIST_FILTERS);
      expect(st().findingsLimits).toEqual(
        useUiStore.getInitialState().findingsLimits,
      );
      expect(st().listScroll).toEqual({});
      expect(st().repointedPlaces).toEqual({
        "c:/repos/alpha": {
          path: REPO,
          findingsLimits: ALPHA_LIMITS,
          listFilters: ALPHA_LISTS,
          listScroll: ALPHA_SCROLL,
        },
      });
      expect(st().repointedPlaces["c:/repos/alpha"]?.listFilters).toBe(
        ALPHA_LISTS,
      );
    },
  );

  it("U22 openPr's re-point still arms the align", async () => {
    await seedTabs(ALPHA_TAB);
    enterRepo();
    navigators[0][1](false);
    await flush();
    expect(getRepoTabs()).toEqual([BETA_TAB]);
    expect(st().pendingPrAlign).toBe(true);
  });

  it("U23 a move to a tabbed repository and an open with no plan keep no list state", async () => {
    await seedTabs(ALPHA_TAB, BETA_TAB);
    enterRepo();
    useUiStore.setState({ listFilters: ALPHA_LISTS });
    enterRepo(OTHER);
    expect(st().repointedPlaces).toEqual({});
    enterRepo(GAMMA);
    expect(getRepoTabs()).toEqual([ALPHA_TAB, BETA_TAB]);
    expect(st().repointedPlaces).toEqual({});
  });

  it("U7 with no tab listed a navigator looks nothing up and holds as before", async () => {
    enterRepo();
    const claim = claimWarmRepoShell(OTHER);
    expect(claim).toBe(provider.mock.results[0]?.value);
    st().openPr({
      kind: "remote",
      repoPath: OTHER,
      repoName: "beta",
      ref: "7",
      section: null,
    });
    expect(st().repoPath).toBe(REPO);
    await flush();
    expect(st().repoPath).toBe(OTHER);
    expect(tabsFake.identity).not.toHaveBeenCalled();
    expect(tabsFake.list).not.toHaveBeenCalled();
    expect(getRepoTabs()).toEqual([]);
  });

  it("U8 a navigator superseded during its hold changes no tab", async () => {
    await seedTabs(ALPHA_TAB);
    enterRepo();
    holdGate();
    st().openIssue({ repoPath: OTHER, repoName: "beta", number: 7 });
    await flush();
    token.live = false;
    release();
    await flush();
    expect(st().repoPath).toBe(REPO);
    expect(getRepoTabs()).toEqual([ALPHA_TAB]);
  });

  describe("U9 a landing that made no claim never reads a retired claim's entry", () => {
    // A claim for beta from alpha's tab whose lookup resolved, then retired.
    async function retiredClaim() {
      await seedTabs(ALPHA_TAB);
      enterRepo();
      holdGate();
      st().openPr({
        kind: "remote",
        repoPath: OTHER,
        repoName: "beta",
        ref: "7",
        section: null,
      });
      await flush();
      token.live = false;
      release();
      await flush();
      expect(st().repoPath).toBe(REPO);
    }

    it("with the provider unregistered", async () => {
      await retiredClaim();
      unregister();
      st().openRun({ repoPath: OTHER, repoName: "beta", runId: 7 });
      expect(st().repoPath).toBe(OTHER);
      expect(getRepoTabs()).toEqual([ALPHA_TAB]);
    });

    it("a same-repository request whose queued landing applies after a switch", async () => {
      await retiredClaim();
      enterRepo(OTHER);
      const queued: (() => void)[] = [];
      Object.defineProperty(document, "startViewTransition", {
        configurable: true,
        writable: true,
        value: (update: () => void) => {
          queued.push(update);
          return {
            ready: Promise.resolve(),
            finished: Promise.resolve(),
            updateCallbackDone: Promise.resolve(),
            skipTransition: () => undefined,
          };
        },
      });
      try {
        st().openRun({ repoPath: OTHER, repoName: "beta", runId: 7 });
      } finally {
        Reflect.deleteProperty(document, "startViewTransition");
      }
      expect(queued).toHaveLength(1);
      enterRepo();
      for (const apply of queued) apply();
      expect(st().repoPath).toBe(OTHER);
      expect(getRepoTabs()).toEqual([ALPHA_TAB]);
    });

    it("a live claim for one repository and an unclaimed landing in another", async () => {
      await seedTabs(ALPHA_TAB);
      enterRepo();
      holdGate();
      st().openPr({
        kind: "remote",
        repoPath: OTHER,
        repoName: "beta",
        ref: "7",
        section: null,
      });
      // beta's lookup resolved and its claim still stands; the warm-up holds.
      await flush();
      expect(token.live).toBe(true);
      unregister();
      st().openRun({ repoPath: GAMMA, repoName: "gamma", runId: 7 });
      expect(st().repoPath).toBe(GAMMA);
      expect(getRepoTabs()).toEqual([ALPHA_TAB]);
    });
  });

  it("U10 from under an overlay the re-point still carries the trail", async () => {
    await seedTabs(ALPHA_TAB);
    enterRepo();
    st().setRepoTab("history");
    const retarget = await planToBeta();
    st().openSettings();
    st().openRepo({ root: OTHER, name: "beta" }, { retarget });
    expect(st().view).toBe("repo");
    expect(getRepoTabs()).toEqual([BETA_TAB]);
    expect(segmentTabs()).toEqual([
      [REPO, null, ["changes", "history"]],
      [OTHER, null, ["changes"]],
    ]);
    expect(marks()).toEqual(["absent", true]);
  });

  it("U11 a lookup past its bound lands un-kept and its late entry is never applied", async () => {
    await seedTabs(ALPHA_TAB);
    let answer: (identity: string) => void = () => undefined;
    tabsFake.identity.mockImplementation((repo) =>
      repo === OTHER
        ? new Promise<string>((r) => {
            answer = r;
          })
        : Promise.resolve(tabsFake.ids.get(repo) ?? repo),
    );
    enterRepo();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      st().openPr({
        kind: "remote",
        repoPath: OTHER,
        repoName: "beta",
        ref: "7",
        section: null,
      });
      await vi.advanceTimersByTimeAsync(RETARGET_LOOKUP_BOUND_MS - 1);
      expect(st().repoPath).toBe(REPO);
      await vi.advanceTimersByTimeAsync(1);
      expect(st().repoPath).toBe(OTHER);
      expect(getRepoTabs()).toEqual([ALPHA_TAB]);
      expect(takeRepoPlace(ALPHA_TAB.identity)).not.toBeNull();
      answer(BETA_TAB.identity);
      await vi.advanceTimersByTimeAsync(0);
      expect(getRepoTabs()).toEqual([ALPHA_TAB]);
      expect(marks()).toEqual(["absent"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(navigators)(
    "U12 a carried %s that moves to a tab appends an unmarked segment",
    async (_n, land) => {
      await seedTabs(ALPHA_TAB, BETA_TAB);
      enterRepo();
      land(true);
      await flush();
      expect(st().repoPath).toBe(OTHER);
      expect(getRepoTabs()).toEqual([ALPHA_TAB, BETA_TAB]);
      expect(marks()).toEqual(["absent", "absent"]);
    },
  );

  it("U13 with no provider the claim is null and looks nothing up, tabs listed", async () => {
    unregister();
    await seedTabs(ALPHA_TAB);
    enterRepo();
    expect(claimWarmRepoShell(OTHER)).toBeNull();
    expect(tabsFake.identity).not.toHaveBeenCalled();
    expect(tabsFake.list).not.toHaveBeenCalled();
  });

  describe("U14 two navigators to one repository: each landing reads only its own claim's lookup", () => {
    const queued: (() => void)[] = [];
    beforeEach(() => {
      queued.length = 0;
      Object.defineProperty(document, "startViewTransition", {
        configurable: true,
        writable: true,
        value: (update: () => void) => {
          queued.push(update);
          return {
            ready: Promise.resolve(),
            finished: Promise.resolve(),
            updateCallbackDone: Promise.resolve(),
            skipTransition: () => undefined,
          };
        },
      });
    });
    afterEach(() => {
      Reflect.deleteProperty(document, "startViewTransition");
    });
    const applyQueued = () => {
      for (const apply of queued.splice(0)) apply();
    };
    /** beta's identity reads, answered in call order by `answers`. */
    const betaReads = (...answers: (() => Promise<string>)[]) => {
      tabsFake.identity.mockImplementation((repo) =>
        repo === OTHER
          ? (answers.shift() ?? (() => Promise.resolve(BETA_TAB.identity)))()
          : Promise.resolve(tabsFake.ids.get(repo) ?? repo),
      );
    };
    const openPrBeta = () =>
      st().openPr({
        kind: "remote",
        repoPath: OTHER,
        repoName: "beta",
        ref: "7",
        section: null,
      });
    const openRunBeta = () =>
      st().openRun({ repoPath: OTHER, repoName: "beta", runId: 7 });

    it("the first landing, its claim retired, re-points with its own entry while the second's lookup is out, and the second lands on that tab", async () => {
      await seedTabs(ALPHA_TAB);
      enterRepo();
      applyQueued();
      let answer: (identity: string) => void = () => undefined;
      betaReads(
        () => Promise.resolve(BETA_TAB.identity),
        () =>
          new Promise<string>((r) => {
            answer = r;
          }),
      );
      openPrBeta();
      await flush();
      await flush();
      expect(queued).toHaveLength(1);
      // The second request retires the first claim and holds on its own warm-up,
      // its lookup still out: a landing that read the second claim's entry would
      // find none and land un-kept.
      token.live = false;
      token = { live: true };
      holdGate();
      openRunBeta();
      await flush();
      await flush();
      applyQueued();
      expect(st().repoPath).toBe(OTHER);
      expect(getRepoTabs()).toEqual([BETA_TAB]);
      expect(marks()).toEqual(["absent", true]);
      expect(takeRepoPlace(ALPHA_TAB.identity)).toBeNull();
      answer(BETA_TAB.identity);
      release();
      await flush();
      applyQueued();
      expect(st().repoTab).toBe("actions");
      expect(getRepoTabs()).toEqual([BETA_TAB]);
      expect(marks()).toEqual(["absent", true]);
    });

    it("a first landing queued, then retired by a request for another repository: both land and the tab ends on the second", async () => {
      await seedTabs(ALPHA_TAB);
      enterRepo();
      applyQueued();
      const cell = captureDeparture(REPO);
      openPrBeta();
      await flush();
      await flush();
      expect(queued).toHaveLength(1);
      token.live = false;
      token = { live: true };
      holdGate();
      st().openRun({ repoPath: GAMMA, repoName: "gamma", runId: 7 });
      await flush();
      await flush();
      applyQueued();
      expect(st().repoPath).toBe(OTHER);
      release();
      await flush();
      applyQueued();
      expect([st().repoPath, st().repoTab]).toEqual([GAMMA, "actions"]);
      expect(getRepoTabs()).toEqual([entryOf(GAMMA, "gamma")]);
      // One cell carried through both re-points, each boundary marked.
      expect(marks()).toEqual(["absent", true, true]);
      expect(cell.tab()).toEqual(entryOf(GAMMA, "gamma"));
    });

    it("a move queued, then a request for an untabbed repository: the second lands un-kept and both tabs stay", async () => {
      await seedTabs(ALPHA_TAB, BETA_TAB);
      enterRepo();
      applyQueued();
      openPrBeta();
      await flush();
      await flush();
      expect(queued).toHaveLength(1);
      // Made from alpha's tab while the move to beta's tab is still queued.
      st().openRun({ repoPath: GAMMA, repoName: "gamma", runId: 7 });
      await flush();
      await flush();
      expect(queued).toHaveLength(2);
      applyQueued();
      expect([st().repoPath, st().repoTab]).toEqual([GAMMA, "actions"]);
      expect(getRepoTabs()).toEqual([ALPHA_TAB, BETA_TAB]);
      expect(marks()).not.toContain(true);
    });

    // Both claims current at once, which the warm-up provider never leaves: this
    // pins only that a landing takes its own claim's entry, never another's.
    it("ownership: a landing re-points with its own claim's entry while another claim's lookup is still out", async () => {
      await seedTabs(ALPHA_TAB);
      enterRepo();
      applyQueued();
      let answer: (identity: string) => void = () => undefined;
      betaReads(
        () => Promise.resolve(BETA_TAB.identity),
        () =>
          new Promise<string>((r) => {
            answer = r;
          }),
      );
      openPrBeta();
      await flush();
      await flush();
      expect(queued).toHaveLength(1);
      holdGate();
      openRunBeta();
      await flush();
      applyQueued();
      expect(st().repoPath).toBe(OTHER);
      expect(getRepoTabs()).toEqual([BETA_TAB]);
      expect(marks()).toEqual(["absent", true]);
      answer(BETA_TAB.identity);
      release();
      await flush();
      applyQueued();
      expect(st().repoTab).toBe("actions");
      expect(getRepoTabs()).toEqual([BETA_TAB]);
    });
  });

  /** Alpha's identity reads: the first (the departure's) answers by `first`, later
   *  ones (a Keep's) as the default. */
  const firstAlphaRead = (first: () => Promise<string>) => {
    let reads = 0;
    tabsFake.identity.mockImplementation((repo) =>
      repo === REPO && reads++ === 0
        ? first()
        : Promise.resolve(tabsFake.ids.get(repo) ?? repo),
    );
  };
  const openPrBetaNow = () =>
    st().openPr({
      kind: "remote",
      repoPath: OTHER,
      repoName: "beta",
      ref: "7",
      section: null,
    });

  it.each(["before", "after"] as const)(
    "U15 a held departure read whose folder is kept %s the target's entry resolves re-points nothing",
    async (when) => {
      await seedTabs(ZULU_TAB);
      enterRepo();
      let answerAlpha: (identity: string) => void = () => undefined;
      let answerBeta: (identity: string) => void = () => undefined;
      let betaAnswered = false;
      let reads = 0;
      tabsFake.identity.mockImplementation((repo) => {
        if (repo === REPO && reads++ === 0)
          return new Promise<string>((r) => {
            answerAlpha = r;
          });
        if (repo === OTHER)
          return (
            when === "before"
              ? new Promise<string>((r) => {
                  answerBeta = r;
                })
              : Promise.resolve(tabsFake.ids.get(repo) ?? repo)
          ).then((id) => {
            betaAnswered = true;
            return id;
          });
        return Promise.resolve(tabsFake.ids.get(repo) ?? repo);
      });
      holdGate();
      openPrBetaNow();
      if (when === "after") await flush();
      expect(betaAnswered).toBe(when === "after");
      await addRepoTab({ path: REPO, name: "alpha" });
      answerBeta(BETA_TAB.identity);
      await flush();
      answerAlpha(ALPHA_TAB.identity);
      release();
      await flush();
      expect(st().repoPath).toBe(OTHER);
      expect(getRepoTabs()).toEqual([ZULU_TAB, ALPHA_TAB]);
      expect(marks()).not.toContain(true);
    },
  );

  it.each(["rejects", "is still pending"] as const)(
    "U16 a departure read that %s re-points nothing once the folder is kept in the hold",
    async (how) => {
      await seedTabs(ZULU_TAB);
      enterRepo();
      firstAlphaRead(() =>
        how === "rejects"
          ? Promise.reject(new Error("unreadable"))
          : new Promise<string>(() => undefined),
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        holdGate();
        st().openRun({ repoPath: OTHER, repoName: "beta", runId: 7 });
        await addRepoTab({ path: REPO, name: "alpha" });
        expect(getRepoTabs()).toEqual([ZULU_TAB, ALPHA_TAB]);
        release();
        await vi.advanceTimersByTimeAsync(RETARGET_LOOKUP_BOUND_MS);
        expect(st().repoPath).toBe(OTHER);
        expect(getRepoTabs()).toEqual([ZULU_TAB, ALPHA_TAB]);
        expect(marks()).not.toContain(true);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("U17 a captured tab closed in the hold and its repository kept again lands un-kept, the new tab staying", async () => {
    await seedTabs(ALPHA_TAB, ZULU_TAB);
    enterRepo();
    holdGate();
    openPrBetaNow();
    await flush();
    closeRepoTab(ALPHA_TAB.identity);
    await addRepoTab({ path: REPO, name: "alpha" });
    expect(getRepoTabs()).toEqual([ZULU_TAB, ALPHA_TAB]);
    release();
    await flush();
    expect(st().repoPath).toBe(OTHER);
    expect(getRepoTabs()).toEqual([ZULU_TAB, ALPHA_TAB]);
    expect(marks()).not.toContain(true);
  });

  it.each(
    navigators.flatMap(([name, land]) =>
      [true, false].map((given) => [name, given, land] as const),
    ),
  )(
    "U18 %s (given %s) after the folder was kept during the caller's wait",
    async (_n, given, land) => {
      await seedTabs(ZULU_TAB);
      enterRepo();
      // The caller's capture at its click, before the Keep: no tab.
      const departure = captureDeparture(REPO);
      await departure.settled;
      expect(departure.state()).toBe("none");
      await addRepoTab({ path: REPO, name: "alpha" });
      land(false, given ? departure : undefined);
      await flush();
      expect(st().repoPath).toBe(OTHER);
      if (given) {
        expect(getRepoTabs()).toEqual([ZULU_TAB, ALPHA_TAB]);
        expect(marks()).not.toContain(true);
      } else {
        expect(getRepoTabs()).toEqual([ZULU_TAB, BETA_TAB]);
        expect(marks()).toEqual(["absent", true]);
      }
    },
  );

  it.each(navigators)(
    "U19 %s given a capture taken on the tab re-points it",
    async (_n, land) => {
      await seedTabs(ALPHA_TAB, ZULU_TAB);
      enterRepo();
      st().setRepoTab("history");
      const departure = captureDeparture(REPO);
      expect(departure.state()).toBe("cell");
      land(false, departure);
      await flush();
      expect(st().repoPath).toBe(OTHER);
      expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
      expect(marks()).toEqual(["absent", true]);
    },
  );

  describe("U20 a departure read that answers after the bound, before a queued landing", () => {
    const queued: (() => void)[] = [];
    beforeEach(() => {
      queued.length = 0;
      Object.defineProperty(document, "startViewTransition", {
        configurable: true,
        writable: true,
        value: (update: () => void) => {
          queued.push(update);
          return {
            ready: Promise.resolve(),
            finished: Promise.resolve(),
            updateCallbackDone: Promise.resolve(),
            skipTransition: () => undefined,
          };
        },
      });
    });
    afterEach(() => {
      Reflect.deleteProperty(document, "startViewTransition");
    });
    const applyQueued = () => {
      for (const apply of queued.splice(0)) apply();
    };

    it("re-points the captured cell at the landing", async () => {
      await seedTabs(ALPHA_TAB, ZULU_TAB);
      tabsFake.ids.set(ALPHA_WT, ALPHA_TAB.identity);
      enterRepo(ALPHA_WT);
      applyQueued();
      expect(st().repoPath).toBe(ALPHA_WT);
      // Only the departure's read places the linked checkout, and it primes
      // the memo when it answers, as the real resolver does.
      let answer: () => void = () => undefined;
      let held = true;
      let targetAnswered = false;
      tabsFake.identity.mockImplementation((repo) => {
        const identity = tabsFake.ids.get(repo) ?? repo;
        if (repo === OTHER)
          return Promise.resolve(identity).then((id) => {
            tabsFake.peek.set(repo, id);
            targetAnswered = true;
            return id;
          });
        if (repo === ALPHA_WT && held) {
          held = false;
          return new Promise<string>((r) => {
            answer = () => {
              tabsFake.peek.set(repo, identity);
              r(identity);
            };
          });
        }
        tabsFake.peek.set(repo, identity);
        return Promise.resolve(identity);
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const departure = captureDeparture(ALPHA_WT);
        expect(departure.state()).toBe("pending");
        const plan = planRetarget(
          departure,
          { path: OTHER, name: "beta" },
          "open",
        );
        expect(plan).not.toBeNull();
        let settled = false;
        void plan?.settled.then(() => {
          settled = true;
        });
        // The target's reads answered at once and the advance flushed them, so at
        // the last millisecond only the departure's read keeps the plan waiting.
        await vi.advanceTimersByTimeAsync(RETARGET_LOOKUP_BOUND_MS - 1);
        expect(targetAnswered).toBe(true);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        expect(plan?.entry()).toBeNull();
        st().openRepo(
          { root: OTHER, name: "beta" },
          { retarget: plan ?? undefined },
        );
        expect(st().repoPath).toBe(ALPHA_WT);
        answer();
        await vi.advanceTimersByTimeAsync(0);
        applyQueued();
        expect(st().repoPath).toBe(OTHER);
        expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
        expect(marks()).toEqual(["absent", true]);
        expect(departure.state()).toBe("cell");
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("Back and Forward over re-pointed boundaries", () => {
  const GAMMA = "C:/repos/gamma";
  const ZULU = "C:/repos/zulu";
  const ZULU_WT = "C:/repos/zulu-wt";
  const ALPHA_WT = "C:/repos/alpha-wt";
  const DELTA = "C:/repos/delta";
  const ECHO = "C:/repos/echo";
  const entryOf = (path: string, name: string): RepoTabEntry => ({
    identity: `${path}/.git`,
    path,
    name,
  });
  const ALPHA_TAB = entryOf(REPO, "alpha");
  const BETA_TAB = entryOf(OTHER, "beta");
  const ZULU_TAB = entryOf(ZULU, "zulu");
  // Each folder's identity; the two linked worktrees share their main checkout's.
  const IDS = new Map<string, string>([
    [REPO, ALPHA_TAB.identity],
    [OTHER, BETA_TAB.identity],
    [GAMMA, `${GAMMA}/.git`],
    [DELTA, `${DELTA}/.git`],
    [ECHO, `${ECHO}/.git`],
    [ZULU, ZULU_TAB.identity],
    [ZULU_WT, ZULU_TAB.identity],
    [ALPHA_WT, ALPHA_TAB.identity],
  ]);
  /** Folders whose identity read fails, so their lookup resolves no entry. */
  const unreadable = new Set<string>();

  let token = { live: true };
  let gate: Promise<void> = Promise.resolve();
  let release: () => void = () => undefined;
  let unregister: () => void = () => undefined;
  const provider = vi.fn((_root: string) => {
    const claim = token;
    return { settled: gate, stillCurrent: () => claim.live };
  });
  let check: NavTargetCheck = "open";
  const validate = vi.fn(async (_target: unknown) => check);
  const onOwnTab = vi.fn();
  const onUnchecked = vi.fn();
  const onDead = vi.fn();
  const press = (delta: -1 | 1) => {
    const opts = { validate, onOwnTab, onUnchecked, onDead };
    if (delta === -1) st().goBack(opts);
    else st().goForward(opts);
  };
  const settle = async () => {
    await flush();
    await flush();
  };

  beforeEach(() => {
    token = { live: true };
    gate = Promise.resolve();
    check = "open";
    unreadable.clear();
    for (const fn of [provider, validate, onOwnTab, onUnchecked, onDead])
      fn.mockClear();
    unregister = registerRepoShellWarmup(provider);
    for (const [path, identity] of IDS) tabsFake.ids.set(path, identity);
    // A strict read primes the identity memo, as the real resolver does.
    tabsFake.identity.mockImplementation(async (repo) => {
      if (unreadable.has(repo)) throw new Error("unreadable");
      const identity = tabsFake.ids.get(repo) ?? repo;
      tabsFake.peek.set(repo, identity);
      return identity;
    });
  });
  afterEach(() => {
    token.live = false;
    unregister();
  });

  async function seedTabs(...list: RepoTabEntry[]) {
    tabsFake.disk.set("tabs", structuredClone(list));
    await loadRepoTabs();
    tabsFake.identity.mockClear();
    tabsFake.list.mockClear();
  }
  /** The memo knows these folders' identities without a read. */
  const known = (...paths: string[]) => {
    for (const path of paths) tabsFake.peek.set(path, IDS.get(path) ?? path);
  };
  const nameOf = (path: string) => path.split("/").pop() ?? null;
  const target = (path: string) => ({
    repoPath: path,
    repoName: nameOf(path),
    lens: null,
  });
  const seg = (repoPath: string, marked: boolean): NavSegment => ({
    repoPath,
    repoName: nameOf(repoPath),
    lens: null,
    entries: [
      {
        tab: "changes",
        selection: selectionOf("changes", useUiStore.getInitialState()),
        anchor: null,
      },
    ],
    ...(marked ? { retargeted: true as const } : {}),
  });
  /** The repository view on `here`'s one stop, `stops` lying one after another in
   *  `delta`'s direction, the boundary crossed on the way to each marked by its flag
   *  (a boundary's marker lives on its later segment). */
  const lineUp = (
    delta: -1 | 1,
    here: string,
    stops: [path: string, marked: boolean][],
  ) => {
    const outward = [here, ...stops.map(([path]) => path)];
    const segments =
      delta === 1
        ? outward.map((path, i) => seg(path, i > 0 && stops[i - 1][1]))
        : outward
            .map((path, i) => seg(path, i < stops.length && stops[i][1]))
            .reverse();
    useUiStore.setState({
      view: "repo",
      repoPath: here,
      repoName: nameOf(here),
      repoTab: "changes",
      navHistory: {
        segments,
        segment: delta === 1 ? 0 : segments.length - 1,
        index: 0,
      },
    });
    expect(hist().segments).toBe(segments);
  };
  const marks = () =>
    hist().segments.map((s) => ("retargeted" in s ? s.retargeted : "absent"));
  const reachable = (delta: -1 | 1) =>
    delta === -1 ? canReachBack(st()) : canReachForward(st());
  const lookups = () =>
    tabsFake.identity.mock.calls.length + tabsFake.list.mock.calls.length;
  const noToast = () => {
    expect(onOwnTab).not.toHaveBeenCalled();
    expect(onUnchecked).not.toHaveBeenCalled();
    expect(onDead).not.toHaveBeenCalled();
  };

  describe.each([
    { delta: -1 as const, p: "B" },
    { delta: 1 as const, p: "F" },
  ])("$p: one row of the press table each", ({ delta, p }) => {
    it(`${p}1 unmarked, from a tab into an untabbed repository: lands as before, no lookup`, async () => {
      await seedTabs(BETA_TAB, ZULU_TAB);
      lineUp(delta, OTHER, [[REPO, false]]);
      press(delta);
      await settle();
      expect(st().repoPath).toBe(REPO);
      expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
      expect(lookups()).toBe(0);
      expect(takeRepoPlace(BETA_TAB.identity)).not.toBeNull();
      noToast();
    });

    it(`${p}2 marked, known untabbed: the press re-points the tab and keeps the markers`, async () => {
      await seedTabs(BETA_TAB, ZULU_TAB);
      known(REPO);
      lineUp(delta, OTHER, [[REPO, true]]);
      const before = marks();
      press(delta);
      expect(st().repoPath).toBe(OTHER);
      await settle();
      expect(st().repoPath).toBe(REPO);
      expect(getRepoTabs()).toEqual([ALPHA_TAB, ZULU_TAB]);
      expect(marks()).toEqual(before);
      expect(takeRepoPlace(ALPHA_TAB.identity)).toBeNull();
      noToast();
    });

    it(`${p}2 marked, known untabbed, no entry resolved: lands un-kept`, async () => {
      await seedTabs(BETA_TAB, ZULU_TAB);
      known(REPO);
      unreadable.add(REPO);
      lineUp(delta, OTHER, [[REPO, true]]);
      press(delta);
      await settle();
      expect(st().repoPath).toBe(REPO);
      expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
      expect(takeRepoPlace(BETA_TAB.identity)).not.toBeNull();
      noToast();
    });

    it(`${p}3 marked, its own tab: unreachable, a forced press changes nothing`, async () => {
      await seedTabs(BETA_TAB, ZULU_TAB, ALPHA_TAB);
      lineUp(delta, OTHER, [[REPO, true]]);
      expect(reachable(delta)).toBe(false);
      const { navHistory, interactionEpoch } = st();
      press(delta);
      await settle();
      expect(st().repoPath).toBe(OTHER);
      expect(st().navHistory).toBe(navHistory);
      expect(st().interactionEpoch).toBe(interactionEpoch);
      noToast();
    });

    it(`${p}3 marked, its own tab: the walk goes on to the stop past it`, async () => {
      await seedTabs(BETA_TAB, ZULU_TAB, ALPHA_TAB);
      lineUp(delta, OTHER, [
        [REPO, true],
        [GAMMA, false],
      ]);
      press(delta);
      await settle();
      expect(st().repoPath).toBe(GAMMA);
      expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB, ALPHA_TAB]);
      expect(lookups()).toBe(0);
      noToast();
    });

    it(`${p}4 marked, known as the open repository's own tab: lands in the same tab, no lookup`, async () => {
      await seedTabs(ALPHA_TAB, ZULU_TAB);
      known(ALPHA_WT);
      lineUp(delta, REPO, [[ALPHA_WT, true]]);
      press(delta);
      await settle();
      expect(st().repoPath).toBe(ALPHA_WT);
      expect(getRepoTabs()).toEqual([ALPHA_TAB, ZULU_TAB]);
      expect(lookups()).toBe(0);
      noToast();
    });

    it(`${p}5 marked, unknown, the settle finds its own tab: a notice and nothing else`, async () => {
      await seedTabs(BETA_TAB, ZULU_TAB);
      lineUp(delta, OTHER, [[ZULU_WT, true]]);
      expect(reachable(delta)).toBe(true);
      press(delta);
      const { navHistory, interactionEpoch } = st();
      await settle();
      expect(onOwnTab).toHaveBeenCalledTimes(1);
      expect(onOwnTab).toHaveBeenCalledWith(target(ZULU_WT), delta);
      expect(onUnchecked).not.toHaveBeenCalled();
      expect(st().repoPath).toBe(OTHER);
      expect(st().navHistory).toBe(navHistory);
      expect(st().interactionEpoch).toBe(interactionEpoch);
      expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
      expect(reachable(delta)).toBe(false);
    });

    it(`${p}6 marked, unknown, the settle finds no tab: the press re-points the tab`, async () => {
      await seedTabs(BETA_TAB, ZULU_TAB);
      lineUp(delta, OTHER, [[REPO, true]]);
      press(delta);
      await settle();
      expect(tabsFake.identity).toHaveBeenCalledWith(REPO);
      expect(st().repoPath).toBe(REPO);
      expect(getRepoTabs()).toEqual([ALPHA_TAB, ZULU_TAB]);
      noToast();
    });

    it(`${p}6 marked, unknown, no entry resolved: lands un-kept`, async () => {
      await seedTabs(BETA_TAB, ZULU_TAB);
      unreadable.add(REPO);
      lineUp(delta, OTHER, [[REPO, true]]);
      press(delta);
      await settle();
      expect(st().repoPath).toBe(REPO);
      expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
      expect(takeRepoPlace(BETA_TAB.identity)).not.toBeNull();
      noToast();
    });

    it(`${p}7 marked, unknown, proved another checkout of the open repository: lands in the same tab`, async () => {
      await seedTabs(ALPHA_TAB, ZULU_TAB);
      lineUp(delta, REPO, [[ALPHA_WT, true]]);
      press(delta);
      await settle();
      expect(tabsFake.identity).toHaveBeenCalledWith(ALPHA_WT);
      expect(st().repoPath).toBe(ALPHA_WT);
      expect(getRepoTabs()).toEqual([ALPHA_TAB, ZULU_TAB]);
      noToast();
    });

    it(`${p}8 marked, from an un-kept repository into a known untabbed one: lands as before, no lookup`, async () => {
      await seedTabs(ZULU_TAB);
      known(OTHER, REPO);
      lineUp(delta, OTHER, [[REPO, true]]);
      press(delta);
      await settle();
      expect(st().repoPath).toBe(REPO);
      expect(getRepoTabs()).toEqual([ZULU_TAB]);
      expect(lookups()).toBe(0);
      noToast();
    });

    it(`${p}9 marked, from an un-kept repository into one with its own tab: passed over`, async () => {
      await seedTabs(ZULU_TAB, ALPHA_TAB);
      known(OTHER);
      lineUp(delta, OTHER, [[REPO, true]]);
      expect(reachable(delta)).toBe(false);
      press(delta);
      await settle();
      expect(st().repoPath).toBe(OTHER);
      noToast();
    });

    it(`${p}10 marked, from an un-kept repository, unknown, its own tab found: a notice`, async () => {
      await seedTabs(ZULU_TAB);
      known(OTHER);
      lineUp(delta, OTHER, [[ZULU_WT, true]]);
      press(delta);
      await settle();
      expect(onOwnTab).toHaveBeenCalledWith(target(ZULU_WT), delta);
      expect(st().repoPath).toBe(OTHER);
      expect(getRepoTabs()).toEqual([ZULU_TAB]);
    });

    it(`${p}10 marked, from an un-kept repository, unknown, no tab: lands as before`, async () => {
      await seedTabs(ZULU_TAB);
      known(OTHER);
      lineUp(delta, OTHER, [[REPO, true]]);
      press(delta);
      await settle();
      expect(tabsFake.identity).toHaveBeenCalledWith(REPO);
      expect(st().repoPath).toBe(REPO);
      expect(getRepoTabs()).toEqual([ZULU_TAB]);
      noToast();
    });

    it.each(["gone", "refused"] as const)(
      `${p}11 marked, a %s folder: the drop and its toast, no tab change`,
      async (reason) => {
        await seedTabs(BETA_TAB, ZULU_TAB);
        known(REPO);
        check = reason;
        lineUp(delta, OTHER, [[REPO, true]]);
        press(delta);
        await settle();
        expect(st().repoPath).toBe(OTHER);
        expect(hist().segments.map((s) => s.repoPath)).toEqual([OTHER]);
        expect(onDead).toHaveBeenCalledWith(target(REPO), delta, reason);
        expect(onOwnTab).not.toHaveBeenCalled();
        expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
      },
    );

    it(`${p}12 marked, an unknown check whose lookup found its own tab: the own-tab notice`, async () => {
      await seedTabs(BETA_TAB, ZULU_TAB);
      check = "unknown";
      lineUp(delta, OTHER, [[ZULU_WT, true]]);
      press(delta);
      await settle();
      expect(onOwnTab).toHaveBeenCalledWith(target(ZULU_WT), delta);
      expect(onUnchecked).not.toHaveBeenCalled();
      expect(st().repoPath).toBe(OTHER);
    });

    it(`${p}13 marked, an unknown check otherwise: the unchecked toast, nothing lands`, async () => {
      await seedTabs(BETA_TAB, ZULU_TAB);
      check = "unknown";
      lineUp(delta, OTHER, [[REPO, true]]);
      press(delta);
      await settle();
      expect(onUnchecked).toHaveBeenCalledWith(target(REPO), delta);
      expect(onOwnTab).not.toHaveBeenCalled();
      expect(st().repoPath).toBe(OTHER);
      expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
    });
  });

  it("B14 alpha in tab 2: Back is unreachable in tab 1, a forced press changes nothing, tab 2 untouched", async () => {
    await seedTabs(BETA_TAB, ALPHA_TAB);
    const place = capturePlace(
      { ...st(), view: "repo", repoPath: REPO, repoName: "alpha" },
      null,
      () => undefined,
    );
    saveRepoPlace(ALPHA_TAB.identity, place);
    lineUp(-1, OTHER, [[REPO, true]]);
    expect(canReachBack(st())).toBe(false);
    const { navHistory, interactionEpoch } = st();
    press(-1);
    await settle();
    expect(st().repoPath).toBe(OTHER);
    expect(st().navHistory).toBe(navHistory);
    expect(st().interactionEpoch).toBe(interactionEpoch);
    expect(getRepoTabs()).toEqual([BETA_TAB, ALPHA_TAB]);
    expect(takeRepoPlace(ALPHA_TAB.identity)).toBe(place);
    noToast();
  });

  it("B15 closing tab 2 makes alpha reachable, and the same press re-points tab 1", async () => {
    await seedTabs(BETA_TAB, ALPHA_TAB);
    lineUp(-1, OTHER, [[REPO, true]]);
    expect(canReachBack(st())).toBe(false);
    closeRepoTab(ALPHA_TAB.identity);
    expect(canReachBack(st())).toBe(true);
    press(-1);
    await settle();
    expect(st().repoPath).toBe(REPO);
    expect(getRepoTabs()).toEqual([ALPHA_TAB]);
    noToast();
  });

  it("B16 an unmarked crossing into a repository with its own tab is undone as before, and Forward returns", async () => {
    await seedTabs(ALPHA_TAB, BETA_TAB);
    lineUp(-1, OTHER, [[REPO, false]]);
    press(-1);
    await settle();
    expect(st().repoPath).toBe(REPO);
    press(1);
    await settle();
    expect(st().repoPath).toBe(OTHER);
    expect(getRepoTabs()).toEqual([ALPHA_TAB, BETA_TAB]);
    noToast();
  });

  it("B16 an unmarked crossing into a repository with its own tab, check unknown: the unchecked toast", async () => {
    await seedTabs(ALPHA_TAB, BETA_TAB);
    check = "unknown";
    lineUp(-1, OTHER, [[REPO, false]]);
    press(-1);
    await settle();
    expect(onUnchecked).toHaveBeenCalledWith(target(REPO), -1);
    expect(onOwnTab).not.toHaveBeenCalled();
    expect(st().repoPath).toBe(OTHER);
  });

  it("B17 the notice press keeps the trail, the tabs and the epoch, and the next press passes over", async () => {
    await seedTabs(BETA_TAB, ZULU_TAB);
    lineUp(-1, OTHER, [
      [ZULU_WT, true],
      [GAMMA, false],
    ]);
    press(-1);
    const { navHistory, interactionEpoch } = st();
    await settle();
    expect(onOwnTab).toHaveBeenCalledTimes(1);
    expect(st().repoPath).toBe(OTHER);
    expect(st().navHistory).toBe(navHistory);
    expect(st().interactionEpoch).toBe(interactionEpoch);
    expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
    press(-1);
    await settle();
    expect(st().repoPath).toBe(GAMMA);
    expect(onOwnTab).toHaveBeenCalledTimes(1);
    expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
  });

  it("B18 a press retired during its pinned hold shows no notice", async () => {
    await seedTabs(BETA_TAB, ZULU_TAB);
    lineUp(-1, OTHER, [[ZULU_WT, true]]);
    gate = new Promise<void>((r) => {
      release = r;
    });
    press(-1);
    await settle();
    st().noteUserInteraction();
    release();
    await settle();
    expect(st().repoPath).toBe(OTHER);
    noToast();
  });

  it.each([
    [true, true],
    [false, "absent"],
  ] as const)(
    "B19 a gone stop behind a marked boundary is dropped; marked removed segment %s leaves the survivor %s",
    async (removedMarked, survivor) => {
      await seedTabs(BETA_TAB, ZULU_TAB);
      known(REPO);
      check = "gone";
      lineUp(-1, OTHER, [
        [REPO, true],
        [GAMMA, removedMarked],
      ]);
      press(-1);
      await settle();
      expect(hist().segments.map((s) => s.repoPath)).toEqual([GAMMA, OTHER]);
      expect(marks()).toEqual(["absent", survivor]);
      expect(onDead).toHaveBeenCalledTimes(1);
      expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
    },
  );

  it("B20 Back re-points the tab to alpha and Forward returns it to beta's first stop", async () => {
    await seedTabs(ALPHA_TAB, ZULU_TAB);
    enterRepo();
    const retarget = await planToBeta();
    st().openRepo({ root: OTHER, name: "beta" }, { retarget });
    st().setRepoTab("history");
    expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
    press(-1);
    expect(st().repoTab).toBe("changes");
    press(-1);
    await settle();
    expect(st().repoPath).toBe(REPO);
    expect(getRepoTabs()).toEqual([ALPHA_TAB, ZULU_TAB]);
    press(1);
    await settle();
    expect([st().repoPath, st().repoTab]).toEqual([OTHER, "changes"]);
    expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
    expect(marks()).toEqual(["absent", true]);
    noToast();
  });

  /** Re-points the tab showing `from` to `to` through a settled plan, as a picked open. */
  const repoint = async (from: string, to: string) => {
    // A save still landing from an earlier re-point re-delivers the list, and a plan
    // made before that delivery re-points nothing.
    await settle();
    const retarget = planRetarget(
      from,
      { path: to, name: nameOf(to) ?? undefined },
      "open",
    );
    expect(retarget).not.toBeNull();
    await retarget?.settled;
    st().openRepo(
      { root: to, name: nameOf(to) ?? to },
      { retarget: retarget ?? undefined },
    );
    expect(st().repoPath).toBe(to);
    const shown = getRepoTabs().map((t) => t.path);
    expect(shown).toContain(to);
    expect(shown).not.toContain(from);
  };
  const keptFor = (path: string, listFilters: ListFilters) => ({
    "c:/repos/alpha": {
      path,
      findingsLimits: ALPHA_LIMITS,
      listFilters,
      listScroll: ALPHA_SCROLL,
    },
  });

  it("B31 Back over a re-point brings back the earlier repository's list state", async () => {
    await seedTabs(ALPHA_TAB, ZULU_TAB);
    enterRepo();
    useUiStore.setState({
      listFilters: ALPHA_LISTS,
      findingsLimits: ALPHA_LIMITS,
      listScroll: ALPHA_SCROLL,
    });
    st().setRepoTab("pulls");
    st().selectPr(pr(7));
    await repoint(REPO, OTHER);
    useUiStore.setState({
      listFilters: BETA_LISTS,
      findingsLimits: BETA_LIMITS,
      listScroll: BETA_SCROLL,
    });
    press(-1);
    await settle();
    expect(st().repoPath).toBe(REPO);
    expect(getRepoTabs()).toEqual([ALPHA_TAB, ZULU_TAB]);
    expect(st().listFilters).toBe(ALPHA_LISTS);
    expect(st().findingsLimits).toBe(ALPHA_LIMITS);
    expect(st().listScroll).toBe(ALPHA_SCROLL);
    expect([st().repoTab, st().selectedPr]).toEqual(["pulls", pr(7)]);
    expect(st().listFilters.prState).toBe("merged");
    expect(st().pendingPrAlign).toBe(false);
    expect(Object.keys(st().repointedPlaces)).toEqual(["c:/repos/beta"]);
    press(1);
    await settle();
    expect([st().repoPath, st().repoTab]).toEqual([OTHER, "changes"]);
    expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
    expect(st().listFilters).toBe(BETA_LISTS);
    expect(st().findingsLimits).toBe(BETA_LIMITS);
    expect(st().listScroll).toBe(BETA_SCROLL);
    expect(Object.keys(st().repointedPlaces)).toEqual(["c:/repos/alpha"]);
    noToast();
  });

  it("B31b a re-pointed tab closed while on screen and kept again brings back the list state for Back", async () => {
    await seedTabs(ALPHA_TAB, ZULU_TAB);
    enterRepo();
    useUiStore.setState({
      listFilters: ALPHA_LISTS,
      findingsLimits: ALPHA_LIMITS,
    });
    await repoint(REPO, OTHER);
    await settle();
    expect(await closeRepoTab(BETA_TAB.identity)).toBeNull();
    expect(st().repointedPlaces).toEqual({});
    // Keep adds the tab back: a saved list, not a rollback.
    await addRepoTab({ path: OTHER, name: "beta" });
    expect(getRepoTabs()).toEqual([ZULU_TAB, BETA_TAB]);
    press(-1);
    await settle();
    expect(st().repoPath).toBe(REPO);
    expect(getRepoTabs()).toEqual([ZULU_TAB, ALPHA_TAB]);
    expect(st().listFilters).toBe(ALPHA_LISTS);
    expect(st().findingsLimits).toBe(ALPHA_LIMITS);
    noToast();
  });

  it("B31d a re-pointed tab closed while on screen and kept again after another visit brings back no list state", async () => {
    await seedTabs(ALPHA_TAB, ZULU_TAB);
    enterRepo();
    useUiStore.setState({
      listFilters: ALPHA_LISTS,
      findingsLimits: ALPHA_LIMITS,
    });
    await repoint(REPO, OTHER);
    await settle();
    expect(await closeRepoTab(BETA_TAB.identity)).toBeNull();
    const visit = st().repoVisit;
    // Back and Forward with no tab on screen re-point nothing: two landings, so the
    // repository is on screen again in a later visit.
    press(-1);
    await settle();
    expect(st().repoPath).toBe(REPO);
    press(1);
    await settle();
    expect(st().repoPath).toBe(OTHER);
    expect(st().repoVisit).toBeGreaterThan(visit);
    await addRepoTab({ path: OTHER, name: "beta" });
    expect(getRepoTabs()).toEqual([ZULU_TAB, BETA_TAB]);
    expect(st().repointedPlaces).toEqual({});
    press(-1);
    await settle();
    expect(st().repoPath).toBe(REPO);
    expect(getRepoTabs()).toEqual([ZULU_TAB, ALPHA_TAB]);
    expect(st().listFilters).toBe(DEFAULT_LIST_FILTERS);
    noToast();
  });

  it("B31c a re-pointed tab whose close fails to save keeps the list state for Back", async () => {
    await seedTabs(ALPHA_TAB, ZULU_TAB);
    enterRepo();
    useUiStore.setState({
      listFilters: ALPHA_LISTS,
      findingsLimits: ALPHA_LIMITS,
    });
    await repoint(REPO, OTHER);
    await settle();
    const save = vi
      .spyOn(tabsFake.store as { save: () => Promise<void> }, "save")
      .mockRejectedValueOnce(new Error("disk full"));
    try {
      expect(await closeRepoTab(BETA_TAB.identity)).not.toBeNull();
    } finally {
      save.mockRestore();
    }
    expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
    press(-1);
    await settle();
    expect(st().repoPath).toBe(REPO);
    expect(getRepoTabs()).toEqual([ALPHA_TAB, ZULU_TAB]);
    expect(st().listFilters).toBe(ALPHA_LISTS);
    noToast();
  });

  it("B32 a marked Back that re-points nothing restores nothing", async () => {
    await seedTabs(BETA_TAB, ZULU_TAB);
    unreadable.add(REPO);
    lineUp(-1, OTHER, [[REPO, true]]);
    useUiStore.setState({ repointedPlaces: keptFor(REPO, ALPHA_LISTS) });
    press(-1);
    await settle();
    expect(st().repoPath).toBe(REPO);
    expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
    expect(st().listFilters).toBe(DEFAULT_LIST_FILTERS);
    expect(st().findingsLimits).toEqual(
      useUiStore.getInitialState().findingsLimits,
    );
    expect(st().listScroll).toEqual({});
    expect(st().repointedPlaces).toEqual({});
    noToast();
  });

  it("B33 an entry saved in a letter-case variant of the folder is not restored where paths are case-sensitive", async () => {
    await seedTabs(BETA_TAB, ZULU_TAB);
    known(REPO);
    lineUp(-1, OTHER, [[REPO, true]]);
    useUiStore.setState({
      repointedPlaces: keptFor("C:/Repos/Alpha", ALPHA_LISTS),
    });
    press(-1);
    await settle();
    expect(getRepoTabs()).toEqual([ALPHA_TAB, ZULU_TAB]);
    expect(st().listFilters).toBe(DEFAULT_LIST_FILTERS);
    expect(Object.keys(st().repointedPlaces)).toEqual(["c:/repos/beta"]);
    noToast();
  });

  it("B34 an entry whose repository left the trail is dropped at the next write", async () => {
    const kept = () => Object.keys(st().repointedPlaces).sort();
    await seedTabs(ALPHA_TAB);
    enterRepo();
    await repoint(REPO, OTHER);
    await repoint(OTHER, GAMMA);
    press(-1);
    await settle();
    press(-1);
    await settle();
    expect(st().repoPath).toBe(REPO);
    // The departing trail still holds beta's and gamma's forward segments, which the
    // landing's own record truncates after the set.
    await repoint(REPO, DELTA);
    expect(hist().segments.map((s) => s.repoPath)).toEqual([REPO, DELTA]);
    expect(kept()).toEqual([
      "c:/repos/alpha",
      "c:/repos/beta",
      "c:/repos/gamma",
    ]);
    await repoint(DELTA, ECHO);
    expect(kept()).toEqual(["c:/repos/alpha", "c:/repos/delta"]);
    noToast();
  });

  it("B20b an open queued before a marked press and applied after it: the screen leaves the captured tab, nothing is re-pointed", async () => {
    await seedTabs(BETA_TAB, ZULU_TAB);
    known(REPO);
    lineUp(-1, OTHER, [[REPO, true]]);
    const queued: (() => void)[] = [];
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      writable: true,
      value: (update: () => void) => {
        queued.push(update);
        return {
          ready: Promise.resolve(),
          finished: Promise.resolve(),
          updateCallbackDone: Promise.resolve(),
          skipTransition: () => undefined,
        };
      },
    });
    try {
      st().openRepo({ root: ZULU, name: "zulu" });
      press(-1);
      await settle();
    } finally {
      Reflect.deleteProperty(document, "startViewTransition");
    }
    expect(queued).toHaveLength(2);
    for (const apply of queued) apply();
    expect(st().repoPath).toBe(ZULU);
    expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
    noToast();
  });

  it.each(["gone", "refused"] as const)(
    "B21 an unmarked crossing into a %s folder: the drop and its toast, no tab change",
    async (reason) => {
      await seedTabs(BETA_TAB, ZULU_TAB);
      check = reason;
      lineUp(-1, OTHER, [[REPO, false]]);
      press(-1);
      await settle();
      expect(hist().segments.map((s) => s.repoPath)).toEqual([OTHER]);
      expect(onDead).toHaveBeenCalledWith(target(REPO), -1, reason);
      expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
      expect(lookups()).toBe(0);
    },
  );

  it("B22 a retired press's pin does not revive when the epoch climbs back to it", async () => {
    await seedTabs(BETA_TAB, ZULU_TAB);
    lineUp(-1, OTHER, [[ZULU_WT, true]]);
    gate = new Promise<void>(() => undefined);
    press(-1);
    const pinnedAt = st().interactionEpoch;
    st().noteUserInteraction();
    useUiStore.setState(useUiStore.getInitialState(), true);
    lineUp(-1, OTHER, [[ZULU_WT, true]]);
    while (st().interactionEpoch < pinnedAt) st().noteUserInteraction();
    expect(st().interactionEpoch).toBe(pinnedAt);
    known(ZULU_WT);
    expect(canReachBack(st())).toBe(false);
  });

  it("B23 a queued landing whose destination the memo learned has its own tab lands nothing and gives the notice once", async () => {
    await seedTabs(BETA_TAB, ZULU_TAB);
    // The lookup leaves the memo cold, so the hold lands; the memo learns zulu's tab
    // between the hold and the queued landing, whose step the pin still finds.
    tabsFake.identity.mockImplementation(
      async (repo) => tabsFake.ids.get(repo) ?? repo,
    );
    lineUp(-1, OTHER, [[ZULU_WT, true]]);
    const queued: (() => void)[] = [];
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      writable: true,
      value: (update: () => void) => {
        queued.push(update);
        return {
          ready: Promise.resolve(),
          finished: Promise.resolve(),
          updateCallbackDone: Promise.resolve(),
          skipTransition: () => undefined,
        };
      },
    });
    try {
      press(-1);
      await settle();
    } finally {
      Reflect.deleteProperty(document, "startViewTransition");
    }
    expect(queued).toHaveLength(1);
    known(ZULU_WT);
    const { navHistory, interactionEpoch } = st();
    for (const apply of queued) apply();
    expect(st().repoPath).toBe(OTHER);
    expect(st().navHistory).toBe(navHistory);
    expect(st().interactionEpoch).toBe(interactionEpoch);
    expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
    expect(onOwnTab).toHaveBeenCalledTimes(1);
    expect(onOwnTab).toHaveBeenCalledWith(target(ZULU_WT), -1);
    expect(onUnchecked).not.toHaveBeenCalled();
    expect(onDead).not.toHaveBeenCalled();
    expect(canReachBack(st())).toBe(false);
  });

  it("B24 a tab-list change during the hold, with no epoch bump: the press does nothing, silently", async () => {
    await seedTabs(BETA_TAB, ZULU_TAB);
    known(REPO);
    lineUp(-1, OTHER, [[REPO, true]]);
    gate = new Promise<void>((r) => {
      release = r;
    });
    press(-1);
    const epoch = st().interactionEpoch;
    await addRepoTab({ path: REPO, name: "alpha" });
    release();
    await settle();
    expect(st().interactionEpoch).toBe(epoch);
    expect(st().repoPath).toBe(OTHER);
    expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB, ALPHA_TAB]);
    noToast();
  });

  it("B25 a second press during a pinned hold walks without the first press's pin", async () => {
    await seedTabs(BETA_TAB, ZULU_TAB);
    lineUp(-1, OTHER, [[ZULU_WT, true]]);
    gate = new Promise<void>((r) => {
      release = r;
    });
    press(-1);
    // The first press's lookup has settled and taught the memo zulu's tab; the
    // warm-up still holds.
    await settle();
    await settle();
    expect(tabKnownForPath(ZULU_WT)).toEqual(ZULU_TAB);
    const epoch = st().interactionEpoch;
    press(-1);
    expect(st().interactionEpoch).toBe(epoch);
    release();
    await settle();
    expect(onOwnTab).toHaveBeenCalledTimes(1);
    expect(onOwnTab).toHaveBeenCalledWith(target(ZULU_WT), -1);
    expect(st().repoPath).toBe(OTHER);
    expect(st().interactionEpoch).toBe(epoch);
    expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
  });

  describe.each([
    { delta: -1 as const, p: "B" },
    { delta: 1 as const, p: "F" },
  ])(
    "$p: a repository with its own tab, recorded under two lenses",
    ({ delta, p }) => {
      /** `lineUp` from beta, each stop under its own lens. */
      const lensedLineUp = (
        stops: [path: string, lens: RemoteLens | null, marked: boolean][],
      ) => {
        lineUp(
          delta,
          OTHER,
          stops.map(([path, , marked]) => [path, marked]),
        );
        const lenses = [null, ...stops.map(([, lens]) => lens)];
        if (delta === -1) lenses.reverse();
        const h = hist();
        useUiStore.setState({
          navHistory: {
            ...h,
            segments: h.segments.map((s, i) => ({ ...s, lens: lenses[i] })),
          },
        });
      };
      // Alpha under upstream behind a marked boundary, then under origin behind an
      // unmarked one.
      const twoLenses: [string, RemoteLens, boolean][] = [
        [REPO, "upstream", true],
        [REPO, "origin", false],
      ];

      it(`${p}26 passing over it passes over its other lens too: unreachable, a forced press changes nothing`, async () => {
        await seedTabs(BETA_TAB, ALPHA_TAB);
        lensedLineUp(twoLenses);
        expect(reachable(delta)).toBe(false);
        const { navHistory, interactionEpoch } = st();
        press(delta);
        await settle();
        expect(st().repoPath).toBe(OTHER);
        expect(st().navHistory).toBe(navHistory);
        expect(st().interactionEpoch).toBe(interactionEpoch);
        noToast();
      });

      it(`${p}26 the walk goes on to the different repository past both`, async () => {
        await seedTabs(BETA_TAB, ALPHA_TAB);
        lensedLineUp([...twoLenses, [GAMMA, null, false]]);
        press(delta);
        await settle();
        expect(st().repoPath).toBe(GAMMA);
        expect(getRepoTabs()).toEqual([BETA_TAB, ALPHA_TAB]);
        noToast();
      });

      it(`${p}26 closing its tab makes both of its stops reachable again`, async () => {
        await seedTabs(BETA_TAB, ALPHA_TAB);
        lensedLineUp(twoLenses);
        closeRepoTab(ALPHA_TAB.identity);
        expect(restoreTarget(st(), delta)).toEqual({
          kind: "segment",
          repoPath: REPO,
          repoName: "alpha",
          lens: "upstream",
          retargets: true,
        });
        press(delta);
        await settle();
        expect(st().repoPath).toBe(REPO);
        expect(restoreTarget(st(), delta)).toEqual({
          kind: "segment",
          repoPath: REPO,
          repoName: "alpha",
          lens: "origin",
        });
      });
    },
  );

  describe.each([
    { delta: -1 as const, p: "B" },
    { delta: 1 as const, p: "F" },
  ])(
    "$p: a repository with its own tab, recorded in two of its folders",
    ({ delta, p }) => {
      const GAMMA_TAB = entryOf(GAMMA, "gamma");

      it(`${p}31 passing over it passes over its other folder behind an unmarked boundary: unreachable, a forced press changes nothing`, async () => {
        await seedTabs(BETA_TAB, ALPHA_TAB);
        known(ALPHA_WT);
        lineUp(delta, OTHER, [
          [REPO, true],
          [ALPHA_WT, false],
        ]);
        expect(reachable(delta)).toBe(false);
        const { navHistory, interactionEpoch } = st();
        press(delta);
        await settle();
        expect(st().repoPath).toBe(OTHER);
        expect(st().navHistory).toBe(navHistory);
        expect(st().interactionEpoch).toBe(interactionEpoch);
        noToast();
      });

      it(`${p}31 a folder memory cannot place stays reachable`, async () => {
        await seedTabs(BETA_TAB, ALPHA_TAB);
        lineUp(delta, OTHER, [
          [REPO, true],
          [ALPHA_WT, false],
        ]);
        expect(restoreTarget(st(), delta)).toEqual({
          kind: "segment",
          ...target(ALPHA_WT),
        });
        expect(reachable(delta)).toBe(true);
      });

      it(`${p}31 a different repository's tab behind the unmarked boundary is reached as before`, async () => {
        await seedTabs(BETA_TAB, ALPHA_TAB, GAMMA_TAB);
        lineUp(delta, OTHER, [
          [REPO, true],
          [GAMMA, false],
        ]);
        expect(restoreTarget(st(), delta)).toEqual({
          kind: "segment",
          ...target(GAMMA),
        });
        press(delta);
        await settle();
        expect(st().repoPath).toBe(GAMMA);
        expect(getRepoTabs()).toEqual([BETA_TAB, ALPHA_TAB, GAMMA_TAB]);
        noToast();
      });
    },
  );

  it("B27 marked, an unknown check whose lookup proved its own tab but failed its worktree read: the own-tab notice", async () => {
    await seedTabs(BETA_TAB, ZULU_TAB);
    check = "unknown";
    tabsFake.list.mockImplementation(async (repo) => {
      if (repo === ZULU_WT) throw new Error("unreadable");
      return [mainWorktree(repo)];
    });
    lineUp(-1, OTHER, [[ZULU_WT, true]]);
    press(-1);
    await settle();
    expect(tabsFake.identity).toHaveBeenCalledWith(ZULU_WT);
    expect(onOwnTab).toHaveBeenCalledTimes(1);
    expect(onOwnTab).toHaveBeenCalledWith(target(ZULU_WT), -1);
    expect(onUnchecked).not.toHaveBeenCalled();
    expect(st().repoPath).toBe(OTHER);
    expect(getRepoTabs()).toEqual([BETA_TAB, ZULU_TAB]);
  });

  it.each([-1, 1] as const)(
    "B28 marked, no tab at the press, the destination's tab published during an unknown check (%s): the own-tab notice",
    async (delta) => {
      await seedTabs();
      // No plan is made over an empty tab list; the check adds zulu's tab.
      validate.mockImplementationOnce(async () => {
        await addRepoTab({ path: ZULU, name: "zulu" });
        known(ZULU_WT);
        return "unknown";
      });
      lineUp(delta, OTHER, [[ZULU_WT, true]]);
      press(delta);
      await settle();
      expect(getRepoTabs()).toEqual([ZULU_TAB]);
      expect(onOwnTab).toHaveBeenCalledTimes(1);
      expect(onOwnTab).toHaveBeenCalledWith(target(ZULU_WT), delta);
      expect(onUnchecked).not.toHaveBeenCalled();
      expect(st().repoPath).toBe(OTHER);
    },
  );

  it.each([-1, 1] as const)(
    "B29 a landing that now finds the same repository behind a boundary marked otherwise than the press's lands nothing, silently (%s)",
    async (delta) => {
      const GAMMA_TAB = entryOf(GAMMA, "gamma");
      await seedTabs(BETA_TAB, ALPHA_TAB, GAMMA_TAB);
      known(REPO);
      // Outward: alpha (marked), gamma (marked), alpha again (unmarked), each alpha
      // stop on a tab of its own; the press passes over the first two.
      lineUp(delta, OTHER, [
        [REPO, true],
        [GAMMA, true],
        [REPO, false],
      ]);
      const h = hist();
      const near = delta === -1 ? h.segments.length - 2 : 1;
      const far = delta === -1 ? 0 : h.segments.length - 1;
      const onTab = (s: NavSegment, tab: RepoTab): NavSegment => ({
        ...s,
        entries: [{ ...s.entries[0], tab }],
      });
      useUiStore.setState({
        navHistory: {
          ...h,
          segments: h.segments.map((s, i) =>
            i === near ? onTab(s, "history") : i === far ? onTab(s, "tags") : s,
          ),
        },
      });
      expect(restoreTarget(st(), delta)).toEqual({
        kind: "segment",
        ...target(REPO),
      });
      // Closing alpha's tab during the check makes the nearer, marked stop the one
      // the walk finds.
      validate.mockImplementationOnce(async () => {
        closeRepoTab(ALPHA_TAB.identity);
        return "open";
      });
      press(delta);
      const { navHistory, interactionEpoch } = st();
      await settle();
      expect([st().repoPath, st().repoTab]).toEqual([OTHER, "changes"]);
      expect(st().navHistory).toBe(navHistory);
      expect(st().interactionEpoch).toBe(interactionEpoch);
      expect(getRepoTabs()).toEqual([BETA_TAB, GAMMA_TAB]);
      noToast();
      expect(restoreTarget(st(), delta)).toEqual({
        kind: "segment",
        ...target(REPO),
        retargets: true,
      });
    },
  );

  it.each([
    [true, 0],
    [false, 1],
  ] as const)(
    "B30 a queued landing reads the departing anchor only when it lands: memo learned its own tab %s, %s reads",
    async (learned, reads) => {
      await seedTabs(BETA_TAB, ZULU_TAB);
      tabsFake.identity.mockImplementation(
        async (repo) => tabsFake.ids.get(repo) ?? repo,
      );
      const read = vi.fn(() => null);
      const unregisterAnchor = registerNavAnchorProvider("changes", read);
      lineUp(-1, OTHER, [[ZULU_WT, true]]);
      const queued: (() => void)[] = [];
      Object.defineProperty(document, "startViewTransition", {
        configurable: true,
        writable: true,
        value: (update: () => void) => {
          queued.push(update);
          return {
            ready: Promise.resolve(),
            finished: Promise.resolve(),
            updateCallbackDone: Promise.resolve(),
            skipTransition: () => undefined,
          };
        },
      });
      try {
        press(-1);
        await settle();
        expect(queued).toHaveLength(1);
        if (learned) known(ZULU_WT);
        for (const apply of queued) apply();
      } finally {
        Reflect.deleteProperty(document, "startViewTransition");
        unregisterAnchor();
      }
      expect(read).toHaveBeenCalledTimes(reads);
      expect(st().repoPath).toBe(learned ? OTHER : ZULU_WT);
      expect(onOwnTab).toHaveBeenCalledTimes(learned ? 1 : 0);
    },
  );
});
