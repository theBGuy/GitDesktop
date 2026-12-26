import { describe, expect, it } from "vitest";
import {
  carryCells,
  closeOtherTabs,
  closeTab,
  closeTabAt,
  folderName,
  healTab,
  insertOrHeal,
  moveTab,
  namesGitFolder,
  parseTabs,
  type RepoTabEntry,
  retargetTab,
  sameTabs,
  tabWithIdentity,
} from "@/lib/repo-tabs/list";

const tab = (n: number): RepoTabEntry => ({
  identity: `C:/repos/r${n}/.git`,
  path: `C:/repos/r${n}`,
  name: `r${n}`,
});
const SIXTEEN = Array.from({ length: 16 }, (_, i) => tab(i));
const ids = (tabs: readonly RepoTabEntry[]) => tabs.map((t) => t.name);

describe("parseTabs", () => {
  it.each([
    ["absent", undefined],
    ["a string", "C:/repos/demo"],
    ["a number", 7],
    ["an object", { identity: "x", path: "x", name: "x" }],
    ["null", null],
  ])("reads %s as no tabs", (_name, value) => {
    expect(parseTabs(value)).toEqual([]);
  });

  it("skips bad entries one by one and keeps the rest in order", () => {
    const good1 = tab(1);
    const good2 = tab(2);
    expect(
      parseTabs([
        null,
        good1,
        7,
        {},
        { identity: "C:/repos/x/.git", path: "C:/repos/x" },
        { identity: "C:/repos/y/.git", path: "", name: "y" },
        { identity: 3, path: "C:/repos/z", name: "z" },
        // The same identity as good1 under normPath.
        { identity: "c:\\Repos\\R1\\.git", path: "C:/elsewhere", name: "dup" },
        good2,
      ]),
    ).toEqual([good1, good2]);
  });

  it("keeps only the three fields", () => {
    expect(parseTabs([{ ...tab(1), place: "history", at: 5 }])).toEqual([
      tab(1),
    ]);
  });

  it("keeps two repositories with the same folder name as two tabs", () => {
    const a = {
      identity: "C:/work/app/.git",
      path: "C:/work/app",
      name: "app",
    };
    const b = { identity: "D:/oss/app/.git", path: "D:/oss/app", name: "app" };
    expect(parseTabs([a, b])).toEqual([a, b]);
  });

  it("round-trips a long non-ASCII name unchanged", () => {
    const name = "Überprüfungsrepository für Ärztekammer-Schnittstellen ŽŠČ";
    const entry = { identity: "C:/repos/ü/.git", path: "C:/repos/ü", name };
    expect(name.length).toBeGreaterThanOrEqual(40);
    expect(parseTabs(JSON.parse(JSON.stringify([entry])))).toEqual([entry]);
  });
});

describe("matching and naming", () => {
  it("matches identities under normPath", () => {
    const t = {
      identity: "C:/repos/demo/.git",
      path: "C:/repos/demo",
      name: "d",
    };
    expect(tabWithIdentity([t], "c:\\Repos\\Demo\\.git")).toBe(t);
    expect(tabWithIdentity([t], "C:/repos/demo")).toBeUndefined();
  });

  it.each([
    ["C:/repos/demo", "demo"],
    ["C:\\repos\\demo", "demo"],
    ["C:/repos/demo/", "demo"],
    ["/home/u/app", "app"],
  ])("names %s by its last segment", (path, name) => {
    expect(folderName(path)).toBe(name);
  });
});

describe("insertOrHeal", () => {
  it("appends a new repository", () => {
    expect(insertOrHeal(tab(3))([tab(1), tab(2)])).toEqual([
      tab(1),
      tab(2),
      tab(3),
    ]);
  });

  it("returns the list itself when the identity already has a tab", () => {
    const list = [tab(1)];
    const again = { ...tab(1), identity: "c:/REPOS/r1/.git", path: "C:/x" };
    expect(insertOrHeal(again)(list)).toBe(list);
  });

  it("heals a tab at the same main path under another identity in place", () => {
    const stale = {
      identity: "C:/old/r1/.git",
      path: "C:\\repos\\r1",
      name: "r1",
    };
    expect(insertOrHeal(tab(1))([tab(0), stale, tab(2)])).toEqual([
      tab(0),
      { identity: tab(1).identity, path: "C:\\repos\\r1", name: "r1" },
      tab(2),
    ]);
  });
});

describe("closeTab and closeOtherTabs", () => {
  it("closes by identity under normPath", () => {
    expect(closeTab("c:\\repos\\R1\\.git")([tab(0), tab(1), tab(2)])).toEqual([
      tab(0),
      tab(2),
    ]);
  });

  it("returns the list itself for an unknown identity", () => {
    const list = [tab(0)];
    expect(closeTab("C:/nope/.git")(list)).toBe(list);
    expect(closeOtherTabs("C:/nope/.git")(list)).toBe(list);
  });

  it("keeps only the named tab", () => {
    expect(closeOtherTabs(tab(1).identity)([tab(0), tab(1), tab(2)])).toEqual([
      tab(1),
    ]);
  });
});

describe("closeTabAt", () => {
  it("closes the tab whose own folder is the path, in any spelling", () => {
    const list = [tab(0), tab(1), tab(2)];
    expect(closeTabAt("c:\\REPOS\\r1")(list)).toEqual([tab(0), tab(2)]);
  });

  it("returns the list itself when no tab has that folder", () => {
    const list = [tab(0), tab(1)];
    expect(closeTabAt("C:/repos/r9")(list)).toBe(list);
    expect(closeTabAt(tab(1).identity)(list)).toBe(list);
  });
});

describe("moveTab", () => {
  const move = (identity: string, to: number) => moveTab(identity, to)(SIXTEEN);

  it("moves the first tab to the end and the last to the front", () => {
    expect(ids(move(tab(0).identity, 15))).toEqual([
      ...ids(SIXTEEN.slice(1)),
      "r0",
    ]);
    expect(ids(move(tab(15).identity, 0))).toEqual([
      "r15",
      ...ids(SIXTEEN.slice(0, 15)),
    ]);
  });

  it("clamps and truncates the target index", () => {
    expect(ids(move(tab(3).identity, -5))[0]).toBe("r3");
    expect(ids(move(tab(3).identity, 99))[15]).toBe("r3");
    expect(ids(move(tab(3).identity, 2.7))[2]).toBe("r3");
  });

  it.each([
    ["its own index", tab(4).identity, 4],
    ["NaN", tab(4).identity, Number.NaN],
    ["an unknown identity", "C:/nope/.git", 0],
  ])("returns the list itself for %s", (_n, identity, to) => {
    expect(move(identity, to)).toBe(SIXTEEN);
  });

  it("keeps every tab", () => {
    const input = [...SIXTEEN];
    const before = ids(input);
    const moved = moveTab(tab(7).identity, 1)(input);
    expect(moved).not.toBe(input);
    expect(ids(input)).toEqual(before);
    expect(moved).toHaveLength(16);
    expect(sameTabs([...moved].sort(byName), [...input].sort(byName))).toBe(
      true,
    );
  });
});

describe("retargetTab", () => {
  const target: RepoTabEntry = {
    identity: "C:/repos/zulu/.git",
    path: "C:/repos/zulu",
    name: "zulu",
  };

  it("replaces the tab in place, keeping every other entry", () => {
    const list = [tab(0), tab(1), tab(2)];
    const next = retargetTab("c:\\Repos\\R1\\.git", target)(list);
    expect(next).toEqual([tab(0), target, tab(2)]);
    expect(next[0]).toBe(list[0]);
    expect(next[1]).toBe(target);
    expect(next[2]).toBe(list[2]);
  });

  it("returns the list itself when no tab has the old identity", () => {
    const list = [tab(0), tab(1)];
    expect(retargetTab("C:/nope/.git", target)(list)).toBe(list);
  });

  it("returns the list itself when the target's identity already has a tab", () => {
    const list = [tab(0), tab(1)];
    const listed = { ...tab(0), identity: "c:/REPOS/r0/.git", path: "D:/x" };
    expect(retargetTab(tab(1).identity, listed)(list)).toBe(list);
    // The old tab's own repository, through another checkout.
    const own = { ...tab(1), path: "C:/repos/r1-wt" };
    expect(retargetTab(tab(1).identity, own)(list)).toBe(list);
  });

  it("returns the list itself when the target's main path has a tab under another identity", () => {
    const list = [tab(0), tab(1)];
    const atPath = {
      identity: "D:/moved/.git",
      path: "c:\\Repos\\R0",
      name: "x",
    };
    expect(retargetTab(tab(1).identity, atPath)(list)).toBe(list);
  });

  it("re-points the only tab of a one-tab list", () => {
    const list = [tab(1)];
    expect(retargetTab(tab(1).identity, target)(list)).toEqual([target]);
  });
});

describe("healTab", () => {
  const GIT = "C:/repos/proj/.bare";
  const inGit: RepoTabEntry = {
    identity: GIT,
    path: "c:\\Repos\\Proj\\.bare",
    name: ".bare",
  };
  const healed: RepoTabEntry = {
    identity: "C:\\REPOS\\proj\\.bare",
    path: "C:/repos/proj/main",
    name: "main",
  };

  it("tells a tab at its Git folder from one at a checkout", () => {
    expect(namesGitFolder(inGit)).toBe(true);
    expect(namesGitFolder(healed)).toBe(false);
    expect(namesGitFolder(tab(1))).toBe(false);
  });

  it("replaces the path and name in place, keeping the stored identity's spelling", () => {
    const tabs = [tab(0), inGit, tab(2)];
    expect(healTab(healed, GIT)(tabs)).toEqual([
      tab(0),
      { identity: GIT, path: healed.path, name: "main" },
      tab(2),
    ]);
    expect(tabs[1]).toBe(inGit);
  });

  it("replaces a folder that isn't the identity when that is the one judged", () => {
    const parent = { ...inGit, path: "C:\\repos\\proj", name: "proj" };
    expect(healTab(healed, "c:/repos/proj")([tab(0), parent])).toEqual([
      tab(0),
      { identity: GIT, path: healed.path, name: "main" },
    ]);
  });

  it.each<[string, RepoTabEntry[], RepoTabEntry]>([
    ["no tab has the identity", [tab(0), tab(1)], healed],
    ["the list is empty", [], healed],
    [
      "the tab has another folder than the one judged",
      [tab(0), { ...healed, path: "C:/repos/proj/feat", name: "feat" }],
      healed,
    ],
    [
      "the entry names the Git folder too",
      [tab(0), inGit],
      { ...healed, path: GIT },
    ],
    [
      "another tab has the folder",
      [inGit, { ...tab(1), path: "c:\\repos\\PROJ\\main" }],
      healed,
    ],
  ])("returns the same list when %s", (_n, tabs, entry) => {
    expect(healTab(entry, GIT)(tabs)).toBe(tabs);
  });
});

const byName = (a: RepoTabEntry, b: RepoTabEntry) =>
  a.name.localeCompare(b.name);

describe("carryCells", () => {
  const counter = (from: number) => {
    let n = from;
    return () => ++n;
  };

  it("keeps each identity's number, under normPath, wherever its tab moves", () => {
    const prev = [tab(0), tab(1), tab(2)];
    const respelled = { ...tab(0), identity: "c:\\REPOS\\r0\\.git" };
    const next = [tab(2), respelled, tab(1)];
    expect(carryCells(prev, [7, 8, 9], next, null, counter(9))).toEqual([
      9, 7, 8,
    ]);
  });

  it("mints a new number for a new identity, and never reuses one", () => {
    const mint = counter(9);
    const prev = [tab(0), tab(1)];
    // tab(1) closed and tab(2) added.
    expect(carryCells(prev, [7, 8], [tab(0), tab(2)], null, mint)).toEqual([
      7, 10,
    ]);
    // tab(1) added back: a different cell from the one it had.
    expect(
      carryCells(
        [tab(0), tab(2)],
        [7, 10],
        [tab(0), tab(2), tab(1)],
        null,
        mint,
      ),
    ).toEqual([7, 10, 11]);
  });

  it("hands a re-pointed tab's number to the tab that replaced it", () => {
    const prev = [tab(0), tab(1)];
    const next = [tab(0), tab(5)];
    const move = { from: "c:/repos/R1/.git", to: tab(5).identity };
    expect(carryCells(prev, [7, 8], next, move, counter(9))).toEqual([7, 8]);
    // Chained: the same number again.
    const again = [tab(0), tab(6)];
    expect(
      carryCells(
        next,
        [7, 8],
        again,
        { from: tab(5).identity, to: tab(6).identity },
        counter(9),
      ),
    ).toEqual([7, 8]);
  });

  it.each([
    [
      "`from` is still listed",
      [tab(0), tab(1)],
      [7, 8],
      [tab(0), tab(1), tab(5)],
      [7, 8, 10],
    ],
    [
      "`to` was already listed",
      [tab(0), tab(1), tab(5)],
      [7, 8, 9],
      [tab(0), tab(5)],
      [7, 9],
    ],
  ])("follows nothing when %s", (_n, prev, prevCells, next, cells) => {
    const move = { from: tab(1).identity, to: tab(5).identity };
    expect(carryCells(prev, prevCells, next, move, counter(9))).toEqual(cells);
  });

  it("follows nothing for a move whose `from` was never listed", () => {
    const move = { from: tab(4).identity, to: tab(5).identity };
    expect(
      carryCells([tab(0)], [7], [tab(0), tab(5)], move, counter(9)),
    ).toEqual([7, 10]);
  });
});
