import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteLens } from "@/lib/git/types";
import type { RepoTabEntry } from "@/lib/repo-tabs/store";
import {
  __resetNavHistoryForTests,
  registerNavLensReader,
} from "@/lib/stores/nav-history";
import { __resetRepoPlacesForTests } from "@/lib/stores/repo-place";
import {
  type CommitPicks,
  picksWithout,
  type UiState,
  useUiStore,
} from "@/lib/stores/ui";

// How each writer of History's selected commit keeps the picked rows in step. jsdom
// has no View Transitions API, so every navigator applies synchronously.

// Both folders have a tab, so a leave saves the place a return restores.
vi.mock("@/lib/repo-tabs/store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/repo-tabs/store")>();
  return {
    ...real,
    tabForPath: (path: string | null) =>
      path === A || path === B
        ? ({ identity: path, path, name: path } as RepoTabEntry)
        : real.tabForPath(path),
  };
});

const A = "C:/repo-a";
const B = "C:/repo-b";
const st = () => useUiStore.getState();
const picksOf = (
  hashes: string[],
  anchor: string | null = hashes[0],
  unbroken = true,
): CommitPicks => ({ hashes, anchor, unbroken });
/** Every state the store notifies of while `run` runs. */
function statesDuring(run: () => void): UiState[] {
  const seen: UiState[] = [];
  const stop = useUiStore.subscribe((s) => seen.push(s));
  run();
  stop();
  return seen;
}

beforeEach(() => {
  __resetNavHistoryForTests();
  __resetRepoPlacesForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
  st().openRepo({ root: A, name: "a" });
  st().setRepoTab("history");
});
afterEach(() => {
  __resetNavHistoryForTests();
  __resetRepoPlacesForTests();
  useUiStore.setState(useUiStore.getInitialState(), true);
});

describe("picksWithout", () => {
  const picks = picksOf(["a", "b", "c"], "b", false);
  const without = (...gone: string[]) =>
    picksWithout(picks, (h) => gone.includes(h));

  it("is the same object when it names none of them", () => {
    expect(without("x")).toBe(picks);
  });

  it("drops picks and the anchor, and carries unbroken over", () => {
    expect(without("a")).toEqual(picksOf(["b", "c"], "b", false));
    expect(without("b")).toEqual(picksOf(["a", "c"], null, false));
  });

  it("is null only once neither a pick nor the anchor is left", () => {
    expect(without("a", "b", "c")).toBeNull();
    const toggledOff = picksOf([], "b");
    expect(picksWithout(toggledOff, (h) => h === "x")).toBe(toggledOff);
    expect(picksWithout(picksOf(["a"], "b"), (h) => h === "a")).toEqual(
      picksOf([], "b"),
    );
    expect(picksWithout(toggledOff, (h) => h === "b")).toBeNull();
  });
});

describe("the user's own pick", () => {
  it("writes the commit and the picks together, and bumps the epoch once", () => {
    st().openCommit("z");
    const epoch = st().interactionEpoch;
    const picks = picksOf(["a", "b"], "b");
    const seen = statesDuring(() => st().pickCommits("a", picks));
    expect(seen.length).toBeGreaterThan(0);
    // The recorder's own write may follow; no state holds one field without the other.
    expect(
      seen.map((s) => [
        s.selectedCommitHash,
        s.commitPicks,
        s.pendingCommitReveal,
        s.interactionEpoch,
      ]),
    ).toEqual(seen.map(() => ["a", picks, null, epoch + 1]));
  });
});

describe("a commit set from outside", () => {
  it.each(["b", "z"])("openCommit(%s) leaves no pick", (hash) => {
    st().pickCommits("a", picksOf(["a", "b"]));
    const seen = statesDuring(() => st().openCommit(hash));
    expect(seen.map((s) => [s.selectedCommitHash, s.commitPicks])).toEqual(
      seen.map(() => [hash, null]),
    );
    expect(st().pendingCommitReveal).toBe(hash);
  });
});

describe("clearSelectedCommit", () => {
  it.each<[string, CommitPicks | null, CommitPicks | null, string | null]>([
    [
      "the others",
      picksOf(["a", "b", "c"], "b"),
      picksOf(["b", "c"], "b"),
      null,
    ],
    [
      "the last one, which it shows",
      picksOf(["a", "b"], "b"),
      picksOf(["b"], "b"),
      "b",
    ],
    [
      "the last one, its anchor when that was the one cleared",
      picksOf(["a", "b"], "a"),
      picksOf(["b"], "b"),
      "b",
    ],
    ["one that wasn't of several", picksOf(["b"]), picksOf(["b"]), null],
    [
      "one it doesn't touch without an anchor",
      picksOf(["b"], null),
      picksOf(["b"], null),
      null,
    ],
    [
      "one alone, its anchor when that was the one cleared",
      picksOf(["b"], "a"),
      picksOf(["b"], "b"),
      null,
    ],
    ["only an anchor", picksOf(["a"], "b"), picksOf([], "b"), null],
    ["nothing", picksOf(["a"]), null, null],
    ["no picks as they were", null, null, null],
  ])("leaves %s", (_, before, after, shown) => {
    st().openCommit("a");
    useUiStore.setState({ commitPicks: before });
    const epoch = st().interactionEpoch;
    st().clearSelectedCommit();
    expect(st()).toMatchObject({
      selectedCommitHash: shown,
      pendingCommitReveal: null,
      interactionEpoch: epoch,
    });
    expect(st().commitPicks).toEqual(after);
  });
});

describe("landSelectedCommit", () => {
  function land(before: CommitPicks, shown: string | null = "old") {
    useUiStore.setState({ selectedCommitHash: shown, commitPicks: before });
    const epoch = st().interactionEpoch;
    st().landSelectedCommit("new");
    expect(st().selectedCommitHash).toBe("new");
    expect(st().interactionEpoch).toBe(epoch);
    return st().commitPicks;
  }

  it("puts the new id in the old one's place, the anchor included", () => {
    expect(land(picksOf(["a", "old", "b"], "old", false))).toEqual(
      picksOf(["a", "new", "b"], "new", false),
    );
    expect(land(picksOf(["a", "old"], "a"))).toEqual(
      picksOf(["a", "new"], "a"),
    );
  });

  it("renames an id that is only the anchor", () => {
    expect(land(picksOf(["a"], "old"))).toEqual(picksOf(["a"], "new"));
  });

  it("leaves picks that don't hold it alone", () => {
    const others = picksOf(["a", "b"]);
    expect(land(others)).toBe(others);
  });

  it("leaves the picks alone while no commit was shown", () => {
    const picks = picksOf(["old", "b"]);
    expect(land(picks, null)).toBe(picks);
  });
});

describe("Back and Forward", () => {
  it("away to another tab and back keeps the picks", () => {
    const picks = picksOf(["a", "b"], "b");
    st().pickCommits("a", picks);
    st().setRepoTab("changes");
    st().goBack();
    expect(st().repoTab).toBe("history");
    expect(st().commitPicks).toBe(picks);
    st().goForward();
    expect(st().commitPicks).toBe(picks);
  });

  it("onto another commit leaves no pick, one of the picks included", () => {
    st().pickCommits("b", picksOf(["b"]));
    st().openCommit("c");
    st().pickCommits("a", picksOf(["a", "b"]));
    const seen = statesDuring(() => st().goBack());
    expect(st().selectedCommitHash).toBe("b");
    expect(seen.map((s) => s.commitPicks)).toEqual(seen.map(() => null));
    st().pickCommits("b", picksOf(["b"]));
    st().goForward();
    expect(st().selectedCommitHash).toBe("a");
    expect(st().commitPicks).toBeNull();
  });

  describe("into the same repository under the other lens", () => {
    let lens: RemoteLens;
    const applyLens = (_repo: string, l: RemoteLens) => {
      lens = l;
    };
    /** History under origin with `a` and `b` picked, left for a pull request under
     *  upstream, which starts a segment of its own. */
    function leaveForUpstream() {
      lens = "origin";
      registerNavLensReader((repo) => (repo === A ? lens : null));
      const picks = picksOf(["a", "b"]);
      st().pickCommits("a", picks);
      st().openPr({
        repoPath: A,
        repoName: "a",
        kind: "remote",
        ref: "1",
        section: null,
        carryHistory: true,
        beforeSelect: () => {
          lens = "upstream";
        },
      });
      expect(st().navHistory.segments).toHaveLength(2);
      expect(st().commitPicks).toBe(picks);
      return picks;
    }

    it("keeps the picks around the commit still shown", () => {
      const picks = leaveForUpstream();
      st().goBack({ applyLens });
      expect(lens).toBe("origin");
      expect(st()).toMatchObject({
        repoTab: "history",
        selectedCommitHash: "a",
      });
      expect(st().commitPicks).toBe(picks);
    });

    it("leaves no pick when the commit differs", () => {
      leaveForUpstream();
      st().setRepoTab("history");
      st().pickCommits("c", picksOf(["c", "a"]));
      st().goBack({ applyLens });
      expect(st().repoTab).toBe("pulls");
      expect(st().commitPicks).toEqual(picksOf(["c", "a"]));
      st().goBack({ applyLens });
      expect(lens).toBe("origin");
      expect(st().selectedCommitHash).toBe("a");
      expect(st().commitPicks).toBeNull();
    });
  });
});

describe("a repository change", () => {
  it("leaves no pick there, and a return restores the commit alone", () => {
    st().pickCommits("a", picksOf(["a", "b"]));
    st().openRepo({ root: B, name: "b" });
    expect(st().commitPicks).toBeNull();
    st().pickCommits("x", picksOf(["x", "y"]));
    st().openRepo({ root: A, name: "a" });
    expect(st().selectedCommitHash).toBe("a");
    expect(st().commitPicks).toBeNull();
  });

  it.each<[string, () => void]>([
    ["closeRepo", () => st().closeRepo()],
    [
      "openPr",
      () =>
        st().openPr({
          repoPath: B,
          repoName: "b",
          kind: "remote",
          ref: "1",
          section: null,
        }),
    ],
    [
      "openIssue",
      () => st().openIssue({ repoPath: B, repoName: "b", number: 1 }),
    ],
    ["openRun", () => st().openRun({ repoPath: B, repoName: "b", runId: 1 })],
    ["openAgentTab", () => st().openAgentTab({ repoPath: B, repoName: "b" })],
    ["openRepoView", () => st().openRepoView({ repoPath: B, repoName: "b" })],
  ])("%s leaves no pick", async (_, navigate) => {
    st().pickCommits("a", picksOf(["a", "b"]));
    navigate();
    await vi.waitFor(() => expect(st().repoPath).not.toBe(A));
    expect(st().commitPicks).toBeNull();
  });

  it("opening the repository already on screen keeps them", () => {
    const picks = picksOf(["a", "b"]);
    st().pickCommits("a", picks);
    st().openRepo({ root: A, name: "a" });
    expect(st().selectedCommitHash).toBe("a");
    expect(st().commitPicks).toBe(picks);
  });
});

describe("updateCommitPicks", () => {
  it("writes the live repository's picks without a bump", () => {
    st().pickCommits("a", picksOf(["a", "b"]));
    const epoch = st().interactionEpoch;
    st().updateCommitPicks(A, () => picksOf(["b"]));
    expect(st().commitPicks).toEqual(picksOf(["b"]));
    st().updateCommitPicks(A, () => null);
    expect(st().commitPicks).toBeNull();
    expect(st().interactionEpoch).toBe(epoch);
  });

  /** Shows `shown` under `before` and drops the commits `gone`, with a reveal owed. */
  function drop(before: CommitPicks, shown: string | null, ...gone: string[]) {
    useUiStore.setState({
      selectedCommitHash: shown,
      commitPicks: before,
      pendingCommitReveal: "owed",
    });
    const epoch = st().interactionEpoch;
    const seen = statesDuring(() =>
      st().updateCommitPicks(A, (p) =>
        picksWithout(p, (h) => gone.includes(h)),
      ),
    );
    expect(st().interactionEpoch).toBe(epoch);
    return seen;
  }

  it.each([
    ["the commit shown", "a"],
    ["no commit shown", null],
    ["another commit shown", "z"],
  ])("shows the last one left of several, with %s before", (_, shown) => {
    const seen = drop(picksOf(["a", "b", "c"], "b", false), shown, "a", "c");
    expect(st()).toMatchObject({
      selectedCommitHash: "b",
      pendingCommitReveal: null,
    });
    // No listener saw the picks without their commit.
    for (const s of seen) {
      expect(s.commitPicks?.hashes).toEqual(["b"]);
      expect(s.selectedCommitHash).toBe("b");
    }
    expect(seen).not.toEqual([]);
  });

  it.each<[string, string, string, string]>([
    ["takes the anchor that left", "c", "a", "b"],
    ["takes it when it is already shown", "c", "b", "b"],
    ["leaves an anchor that is no pick", "z", "a", "z"],
  ])("the last one left of several %s", (_, anchor, shown, after) => {
    drop(picksOf(["a", "b", "c"], anchor, false), shown, "a", "c");
    expect(st().commitPicks).toEqual(picksOf(["b"], after, false));
  });

  it("gives several left no anchor", () => {
    drop(picksOf(["a", "b", "c"], "a"), "b", "a");
    expect(st().commitPicks).toEqual(picksOf(["b", "c"], null));
  });

  it("gives one alone all along the anchor that left, and one it doesn't touch none", () => {
    drop(picksOf(["b"], "z"), "b", "z");
    expect(st().commitPicks).toEqual(picksOf(["b"], "b"));
    const alone = picksOf(["b"], null);
    drop(alone, "b", "z");
    expect(st().commitPicks).toBe(alone);
  });

  it.each<[string, CommitPicks, string[]]>([
    ["leaves the one already shown", picksOf(["a", "b"]), ["b"]],
    ["leaves several", picksOf(["a", "b", "c"]), ["a"]],
    ["leaves none", picksOf(["b", "c"], "a"), ["b", "c"]],
    ["leaves nothing at all", picksOf(["b", "c"]), ["b", "c"]],
    ["drops only the anchor", picksOf(["b"], "c"), ["c"]],
  ])("keeps the commit shown and its reveal when it %s", (_, before, gone) => {
    drop(before, "a", ...gone);
    expect(st()).toMatchObject({
      selectedCommitHash: "a",
      pendingCommitReveal: "owed",
    });
  });

  it("adds no Back stop for the commit it comes to show", () => {
    st().openCommit("a");
    st().pickCommits("a", picksOf(["a", "b"]));
    const stops = () =>
      st().navHistory.segments.flatMap((seg) =>
        seg.entries.map((e) => [e.tab, e.selection.selectedCommitHash]),
      );
    const before = stops();
    st().updateCommitPicks(A, (p) => picksWithout(p, (h) => h === "a"));
    expect(stops()).toEqual([...before.slice(0, -1), ["history", "b"]]);
  });

  it("notifies of nothing for another repository, no picks or the same object", () => {
    const next = vi.fn(() => null);
    expect(statesDuring(() => st().updateCommitPicks(A, next))).toEqual([]);
    const picks = picksOf(["a", "b"]);
    st().pickCommits("a", picks);
    expect(statesDuring(() => st().updateCommitPicks(B, next))).toEqual([]);
    expect(next).not.toHaveBeenCalled();
    expect(statesDuring(() => st().updateCommitPicks(A, (p) => p))).toEqual([]);
    expect(st().commitPicks).toBe(picks);
  });
});
