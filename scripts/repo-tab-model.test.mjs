// Pins the repository tab strip's pure model: shown names and collision
// suffixes, the overflow fold, wrapping steps, roving focus, where focus goes on
// a close, and the drop slot under the pointer.
//
// The import below reaches straight into `src/` and relies on Node's default type
// stripping (>= 23.6), which resolves no bundler aliases, so `tab-model.ts` must
// stay import-free (the first test fails when it gains a runtime import). Node's
// stdlib test runner only: the CI `guards` job runs this glob with no install.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  closeFocusTarget,
  dropIndex,
  foldTabs,
  MORE_REM,
  PLUS_REM,
  rovingTarget,
  SLOT_MIN_REM,
  stepTab,
  TAB_MIN_REM,
  tabViews,
} from "../src/features/repo-tabs/tab-model.ts";

const MODEL = new URL(
  "../src/features/repo-tabs/tab-model.ts",
  import.meta.url,
);

/** Import or export-from statements that load a module at runtime. */
export function runtimeImports(source) {
  const found = [];
  const re =
    /^\s*(?:import\s+(?!type\b)[^;]*?from\s*["']([^"']+)["']|import\s*["']([^"']+)["']|export\s+(?!type\b)[^;]*?from\s*["']([^"']+)["']|.*\bimport\s*\(\s*["']([^"']+)["'])/gm;
  for (const m of source.matchAll(re)) found.push(m[1] ?? m[2] ?? m[3] ?? m[4]);
  return found;
}

test("tab-model.ts loads no module at runtime", () => {
  const source = readFileSync(MODEL, "utf8");
  assert.deepEqual(runtimeImports(source), []);
});

test("the import scan sees each runtime form (control)", () => {
  assert.deepEqual(
    runtimeImports(
      [
        'import { a } from "@/lib/x";',
        'import "./side";',
        'export { b } from "./y";',
        'const z = await import("./z");',
        'import type { T } from "./types";',
      ].join("\n"),
    ),
    ["@/lib/x", "./side", "./y", "./z"],
  );
});

const tab = (identity, path, name) => ({ identity, path, name });
const row = (path, name, alias) => ({ path, name, alias });

test("tabViews: the main row's alias, else the tab's name; the row's spelling", () => {
  const views = tabViews(
    [
      tab("id-a", "C:/Repos/Alpha", "Alpha"),
      tab("id-b", "C:\\repos\\beta", "beta"),
    ],
    [row("c:\\repos\\ALPHA", "Alpha", " Aleph "), row("D:/elsewhere", "x")],
  );
  assert.deepEqual(views, [
    {
      identity: "id-a",
      name: "Aleph",
      suffix: null,
      rowPath: "c:\\repos\\ALPHA",
    },
    {
      identity: "id-b",
      name: "beta",
      suffix: null,
      rowPath: "C:\\repos\\beta",
    },
  ]);
  assert.equal(tabViews([tab("id", "C:/r", "r")], undefined)[0].name, "r");
  // A blank alias is no alias.
  assert.equal(
    tabViews([tab("id", "C:/r", "r")], [row("C:/r", "r", "   ")])[0].name,
    "r",
  );
});

test("tabViews: two api tabs both carry their parent folder; one closed drops it", () => {
  const two = [
    tab("w", "C:\\work\\api", "api"),
    tab("h", "C:/home/api", "api"),
    tab("o", "C:/home/other", "other"),
  ];
  assert.deepEqual(
    tabViews(two, []).map((v) => v.suffix),
    ["work", "home", null],
  );
  assert.deepEqual(
    tabViews([two[0], two[2]], []).map((v) => v.suffix),
    [null, null],
  );
});

const suffixes = (tabs) => tabViews(tabs, []).map((v) => v.suffix);

test("tabViews: parents that collide too give the nearest ancestor that differs", () => {
  assert.deepEqual(
    suffixes([
      tab("a", "C:/client-a/src/api", "api"),
      tab("b", "C:/client-b/src/api", "api"),
    ]),
    ["client-a", "client-b"],
  );
  // Backslash paths, a trailing separator included.
  assert.deepEqual(
    suffixes([
      tab("a", "C:\\client-a\\src\\api", "api"),
      tab("b", "C:\\client-b\\src\\api\\", "api"),
    ]),
    ["client-a", "client-b"],
  );
  // Names compare as exact strings: the label is what must differ.
  assert.deepEqual(
    suffixes([
      tab("a", "C:/Client/src/api", "api"),
      tab("b", "C:/client/src/api", "api"),
    ]),
    ["Client", "client"],
  );
});

test("tabViews: labels that still collide move to the shortest distinct run together", () => {
  // The first and third tabs meet on "x" and move on together; the first does
  // not stay on "x".
  assert.deepEqual(
    suffixes([
      tab("1", "/x/p/api", "api"),
      tab("2", "/y/p/api", "api"),
      tab("3", "/x/q/r/api", "api"),
      tab("4", "/z/q/r/api", "api"),
    ]),
    ["x/p", "y", "x/q/r", "z"],
  );
  // The two "x" collide and advance; "n" is already unique and stays.
  assert.deepEqual(
    suffixes([
      tab("1", "/m/x/api", "api"),
      tab("2", "/x/k/api", "api"),
      tab("3", "/n/k/api", "api"),
    ]),
    ["x", "x/k", "n"],
  );
});

test("tabViews: labels no ancestor tells apart take the full path", () => {
  // Same parents, one aliased to the other's name.
  assert.deepEqual(
    tabViews(
      [tab("a", "C:/work/api", "api"), tab("s", "C:/work/server", "server")],
      [row("C:/work/server", "server", "api")],
    ).map((v) => [v.name, v.suffix]),
    [
      ["api", "C:/work/api"],
      ["api", "C:/work/server"],
    ],
  );
  // Two drive roots under one alias, which had no ancestor at all.
  assert.deepEqual(
    tabViews(
      [tab("c", "C:\\", "C:\\"), tab("e", "E:/", "E:/")],
      [row("C:\\", "C:\\", "root"), row("E:/", "E:/", "root")],
    ).map((v) => [v.name, v.suffix]),
    [
      ["root", "C:/"],
      ["root", "E:/"],
    ],
  );
});

test("tabViews: a folder named like its group's name keeps every label distinct", () => {
  const views = tabViews(
    [
      tab("p", "C:/work/api-1", "api-1"),
      tab("c", "C:/work/api-1/api", "api"),
      tab("e", "E:/work/api-1/api", "api"),
    ],
    [row("C:/work/api-1", "api-1", "api")],
  );
  const labels = views.map((v) => `${v.name} ${v.suffix}`);
  assert.deepEqual(labels, ["api work", "api C:", "api E:"]);
  assert.equal(new Set(labels).size, 3);
});

test("tabViews: a path that runs out of ancestors", () => {
  // A root's empty name is no name, so the run decides.
  assert.deepEqual(
    suffixes([tab("a", "/src/api", "api"), tab("b", "/home/src/api", "api")]),
    ["/src", "home"],
  );
  // A member with no ancestor at a depth differs from one that has it.
  assert.deepEqual(
    suffixes([tab("a", "src/api", "api"), tab("b", "C:/x/src/api", "api")]),
    ["src", "x"],
  );
});

test("tabViews: a group whose parents already differ keeps the one-folder suffix", () => {
  assert.deepEqual(
    suffixes([
      tab("w", "C:/deep/a/work/api", "api"),
      tab("h", "D:/deep/a/home/api", "api"),
      tab("o", "C:/deep/a/work/other", "other"),
    ]),
    ["work", "home", null],
  );
  // A root-level folder has no parent name to show, as before.
  assert.deepEqual(
    suffixes([tab("r", "/api", "api"), tab("x", "/x/api", "api")]),
    [null, "x"],
  );
});

test("tabViews: an alias equal to another tab's folder name collides", () => {
  const views = tabViews(
    [tab("a", "C:/x/alpha", "alpha"), tab("b", "C:/y/beta", "beta")],
    [row("C:/y/beta", "beta", "alpha")],
  );
  assert.deepEqual(
    views.map((v) => [v.name, v.suffix]),
    [
      ["alpha", "x"],
      ["alpha", "y"],
    ],
  );
});

/** A label as the strip shows it, written here independently of the model:
 *  whitespace runs read as one space, the ends as none. */
const shownLabel = (v) =>
  (v.suffix === null ? v.name : `${v.name} ${v.suffix}`)
    .replace(/\s+/g, " ")
    .trim();

/** The first label two views share as shown, else null. */
function sharedLabel(views) {
  const seen = new Set();
  for (const v of views) {
    const label = shownLabel(v);
    if (seen.has(label)) return label;
    seen.add(label);
  }
  return null;
}

const pairs = (views) => views.map((v) => [v.name, v.suffix]);

test("the shared-label oracle reads labels as shown (control)", () => {
  assert.equal(
    sharedLabel([
      { name: "api", suffix: "team  x" },
      { name: "api", suffix: "team x" },
    ]),
    "api team x",
  );
  assert.equal(
    sharedLabel([
      { name: "api", suffix: "x" },
      { name: "api", suffix: "y" },
    ]),
    null,
  );
});

test("tabViews: a bare name equal to another tab's name plus suffix moves both", () => {
  const views = tabViews(
    [
      tab("a", "/client-a/src/api", "api"),
      tab("b", "/client-b/src/api", "api"),
      tab("o", "/z/other", "other"),
    ],
    [row("/z/other", "other", "api client-a")],
  );
  assert.deepEqual(pairs(views), [
    ["api", "client-a/src"],
    ["api", "client-b"],
    ["api client-a", "z"],
  ]);
});

test("tabViews: suffixes that differ only in whitespace move on", () => {
  assert.deepEqual(
    suffixes([
      tab("1", "/m/team  x/api", "api"),
      tab("2", "/team x/k/api", "api"),
      tab("3", "/n/k/api", "api"),
    ]),
    ["team  x", "team x/k", "n"],
  );
});

test("tabViews: tabs no folder tells apart end on their strip position", () => {
  // One path saved twice.
  assert.deepEqual(
    suffixes([tab("1", "C:/work/api", "api"), tab("2", "C:/work/api", "api")]),
    ["(1)", "(2)"],
  );
  // Paths that differ only in a whitespace run show alike.
  assert.deepEqual(
    suffixes([tab("1", "/a  b/api", "api"), tab("2", "/a b/api", "api")]),
    ["(1)", "(2)"],
  );
});

test("tabViews: names that differ only in whitespace take a suffix", () => {
  // A trailing space shows as none.
  assert.deepEqual(
    pairs(
      tabViews([tab("1", "/p/api ", "api "), tab("2", "/q/api", "api")], []),
    ),
    [
      ["api ", "p"],
      ["api", "q"],
    ],
  );
  // A doubled space shows as one.
  assert.deepEqual(
    pairs(
      tabViews([tab("1", "/p/a  b", "a  b"), tab("2", "/q/a b", "a b")], []),
    ),
    [
      ["a  b", "p"],
      ["a b", "q"],
    ],
  );
});

/** Universe U: every pair of 400 entries (the same entry twice included), then
 *  12,000 seeded lists of three to five entries. Built around whitespace twins,
 *  aliases equal to another tab's label, roots and repeated paths. */
function universe() {
  const paths = [];
  for (const root of ["/", "C:/", "C:\\", ""]) {
    const sep = root === "C:\\" ? "\\" : "/";
    for (const leaf of ["api", "api x"]) {
      paths.push(root + leaf);
      for (const parent of ["x", "team x", "team  x"]) {
        paths.push(root + parent + sep + leaf);
        for (const grand of ["k", "x"])
          paths.push(root + grand + sep + parent + sep + leaf);
      }
    }
  }
  const entries = [];
  for (const path of paths) {
    const name = path.split(/[\\/]/).pop();
    for (const alias of [
      undefined,
      "api",
      "api team x",
      "api  team x",
      " api x ",
    ])
      entries.push({ path, name, alias });
  }
  const lists = [];
  for (let i = 0; i < entries.length; i++)
    for (let j = i; j < entries.length; j++)
      lists.push([entries[i], entries[j]]);
  let seed = 12345;
  const next = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed;
  };
  for (let t = 0; t < 12000; t++) {
    const list = [];
    for (let n = 0; n < 3 + (t % 3); n++)
      list.push(entries[next() % entries.length]);
    lists.push(list);
  }
  return { paths, entries, lists };
}

test("tabViews: no two tabs of a generated list share a label as shown", () => {
  const { paths, entries, lists } = universe();
  assert.equal(paths.length, 80);
  assert.equal(entries.length, 400);
  assert.equal(lists.length, 92200);
  let failures = 0;
  let first = null;
  for (const list of lists) {
    const views = tabViews(
      list.map((e, k) => tab(`id${k}`, e.path, e.name)),
      list
        .filter((e) => e.alias !== undefined)
        .map((e) => row(e.path, e.name, e.alias)),
    );
    if (sharedLabel(views) === null) continue;
    failures++;
    first ??= { list, labels: views.map(shownLabel) };
  }
  assert.equal(
    failures,
    0,
    `${failures} lists share a label; first: ${JSON.stringify(first)}`,
  );
});

const REM = 16;
const range = (n) => Array.from({ length: n }, (_, i) => i);
const fit = (width, hasSlot) =>
  Math.max(
    1,
    Math.floor(
      (width - (PLUS_REM + (hasSlot ? SLOT_MIN_REM : 0) + MORE_REM) * REM) /
        (TAB_MIN_REM * REM),
    ),
  );

test("foldTabs: no tabs, one tab and an unmeasured strip fold nothing", () => {
  for (const count of [0, 1, 6, 15])
    assert.deepEqual(
      foldTabs({
        width: null,
        rem: REM,
        count,
        currentIndex: -1,
        hasSlot: true,
      }),
      { visible: range(count), folded: [] },
    );
  assert.deepEqual(
    foldTabs({
      width: 568,
      rem: REM,
      count: 1,
      currentIndex: 0,
      hasSlot: true,
    }),
    { visible: [0], folded: [] },
  );
});

test("foldTabs: every tab shows while they fit at their minimum", () => {
  // 1280 px holds 6 tabs at 96 px plus + and the slot.
  for (const hasSlot of [false, true])
    assert.deepEqual(
      foldTabs({ width: 1280, rem: REM, count: 6, currentIndex: 2, hasSlot }),
      { visible: range(6), folded: [] },
    );
  // The boundary: exactly count × min + fixed fits.
  const exact = 6 * TAB_MIN_REM * REM + PLUS_REM * REM;
  assert.equal(
    foldTabs({
      width: exact,
      rem: REM,
      count: 6,
      currentIndex: 0,
      hasSlot: false,
    }).folded.length,
    0,
  );
  assert.ok(
    foldTabs({
      width: exact - 1,
      rem: REM,
      count: 6,
      currentIndex: 0,
      hasSlot: false,
    }).folded.length > 0,
  );
});

test("foldTabs: fifteen tabs at 568, 640 and 1280 px, with and without the slot", () => {
  for (const width of [568, 640, 1280])
    for (const hasSlot of [false, true]) {
      const shown = fit(width, hasSlot);
      assert.ok(shown < 15, `${width}/${hasSlot} folds`);
      // Current at 0: the first cells show.
      assert.deepEqual(
        foldTabs({ width, rem: REM, count: 15, currentIndex: 0, hasSlot }),
        { visible: range(shown), folded: range(15).slice(shown) },
      );
      // Current past the cut takes the last visible cell.
      const last = foldTabs({
        width,
        rem: REM,
        count: 15,
        currentIndex: 14,
        hasSlot,
      });
      assert.deepEqual(last.visible, [...range(shown - 1), 14]);
      assert.deepEqual(last.folded, range(15).slice(shown - 1, 14));
      // None current.
      assert.deepEqual(
        foldTabs({ width, rem: REM, count: 15, currentIndex: -1, hasSlot })
          .visible,
        range(shown),
      );
    }
});

test("foldTabs: at least one tab shows however narrow the strip", () => {
  assert.deepEqual(
    foldTabs({
      width: 10,
      rem: REM,
      count: 15,
      currentIndex: 9,
      hasSlot: true,
    }),
    { visible: [9], folded: range(15).filter((i) => i !== 9) },
  );
});

test("stepTab wraps and starts from an end with no base", () => {
  assert.equal(stepTab(6, 5, 1), 0);
  assert.equal(stepTab(6, 0, -1), 5);
  assert.equal(stepTab(6, 2, 1), 3);
  assert.equal(stepTab(6, -1, 1), 0);
  assert.equal(stepTab(6, -1, -1), 5);
  assert.equal(stepTab(1, 0, 1), 0);
  assert.equal(stepTab(0, -1, 1), -1);
});

test("rovingTarget clamps at both ends", () => {
  assert.equal(rovingTarget("ArrowLeft", 0, 4), 0);
  assert.equal(rovingTarget("ArrowRight", 3, 4), 3);
  assert.equal(rovingTarget("ArrowRight", 1, 4), 2);
  assert.equal(rovingTarget("ArrowLeft", 2, 4), 1);
  assert.equal(rovingTarget("Home", 3, 4), 0);
  assert.equal(rovingTarget("End", 0, 4), 3);
  assert.equal(rovingTarget("End", 0, 0), -1);
});

test("closeFocusTarget: right, else left, else keep, else plus, else outside", () => {
  const visible = ["a", "b", "c"];
  const at = (closing, hasKeep = true, hasPlus = true, v = visible) =>
    closeFocusTarget({ visible: v, closing, hasKeep, hasPlus });
  assert.equal(at("b"), "c");
  assert.equal(at("c"), "b");
  assert.equal(at("a", true, true, ["a"]), "keep");
  assert.equal(at("a", false, true, ["a"]), "plus");
  assert.equal(at("a", false, false, ["a"]), "outside");
  // A hostile identity is a plain string here.
  assert.equal(at(`x" \\ y`, true, true, [`x" \\ y`, "z"]), "z");
});

test("dropIndex: the visible cell under the pointer", () => {
  const cells = [
    { left: 0, width: 100 },
    { left: 100, width: 100 },
    { left: 200, width: 100 },
  ];
  assert.equal(dropIndex(-5, cells), 0);
  assert.equal(dropIndex(50, cells), 0);
  assert.equal(dropIndex(100, cells), 1);
  assert.equal(dropIndex(299, cells), 2);
  assert.equal(dropIndex(900, cells), 2);
  assert.equal(dropIndex(10, []), -1);
});
