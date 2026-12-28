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
  it.each<[string, CommitPicks | null, CommitPicks | null]>([
    ["the others", picksOf(["a", "b", "c"], "b"), picksOf(["b", "c"], "b")],
    ["only an anchor", picksOf(["a"], "b"), picksOf([], "b")],
    ["nothing", picksOf(["a"]), null],
    ["no picks as they were", null, null],
  ])("leaves %s", (_, before, after) => {
    st().openCommit("a");
    useUiStore.setState({ commitPicks: before });
    const epoch = st().interactionEpoch;
    st().clearSelectedCommit();
    expect(st()).toMatchObject({
      selectedCommitHash: null,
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
