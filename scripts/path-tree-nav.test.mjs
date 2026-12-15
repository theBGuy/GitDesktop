// Pins the shared tree-walk helpers in src/lib/path-tree.ts: the Left/Right
// decision against a verbatim copy of the Changes list's inline decision it
// replaced, plus the chain-head, hiding-folder and folder-label helpers.
// Direct .ts import via Node's type stripping; the module stays import-free.
// Negative controls run entirely in memory.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  flattenPathTree,
  folderChainHead,
  folderRowLabel,
  hidingFolder,
  isInsideFolder,
  pathBasename,
  TREE_INDENT_PX,
  treeArrowStep,
  treeFileOrder,
} from "../src/lib/path-tree.ts";

const getPath = (item) => item.path;
const items = (paths) => paths.map((path) => Object.freeze({ path }));

/**
 * The reference: ChangesPanel's `rowDepth`, `onArrowRight` and `onArrowLeft`
 * as they read before the shared helper, copied verbatim with types stripped.
 * Only the effects change: `toggleFolder(...)` returns `{ type: "toggle" }`,
 * `moveCursor(row, i)` returns `{ type: "move", index: i }`, and falling
 * through returns null.
 */
function referenceStep(navRows, index, key) {
  const toggleFolder = () => ({ type: "toggle" });
  const moveCursor = (_row, to) => ({ type: "move", index: to });

  /** The indent level a row sits at; headers and list-mode files are at the root. */
  function rowDepth(row) {
    if (row.type === "header") return 0;
    if (row.type === "folder") return row.depth;
    return row.depth ?? 0;
  }

  function onArrowRight(row, index) {
    if (row.type !== "folder") return null;
    if (row.collapsed) {
      return toggleFolder(row.section, row.path, true);
    }
    const child = navRows[index + 1];
    if (child && rowDepth(child) > row.depth)
      return moveCursor(child, index + 1);
    return null;
  }

  function onArrowLeft(row, index) {
    if (row.type === "folder" && !row.collapsed) {
      return toggleFolder(row.section, row.path, true);
    }
    const depth = rowDepth(row);
    for (let i = index - 1; i >= 0; i--) {
      const candidate = navRows[i];
      if (candidate.type === "folder" && candidate.depth < depth) {
        return moveCursor(candidate, i);
      }
    }
    return null;
  }

  return key === "ArrowLeft"
    ? onArrowLeft(navRows[index], index)
    : onArrowRight(navRows[index], index);
}

/** The panel's nav-row shape over one flattened tree. */
function navRowsOf(paths, collapsed) {
  return flattenPathTree(items(paths), getPath, collapsed).map((row) =>
    row.kind === "folder"
      ? {
          type: "folder",
          section: "unstaged",
          path: row.path,
          depth: row.depth,
          collapsed: collapsed.has(row.path),
        }
      : { type: "file", depth: row.depth },
  );
}

/** What the helper reads of a nav row, mapped the way the panel maps it. */
const infoOf = (row) => ({
  folder: row.type === "folder",
  depth: row.type === "header" ? 0 : (row.depth ?? 0),
  collapsed: row.type === "folder" && row.collapsed,
});

/** Every directory any path sits under (all prefixes, so mid-chain folds too). */
function dirsOf(paths) {
  const dirs = new Set();
  for (const path of paths) {
    const segments = path.split("/");
    for (let i = 1; i < segments.length; i++)
      dirs.add(segments.slice(0, i).join("/"));
  }
  return [...dirs];
}

const CORPUS = {
  flat: ["a.ts", "b.ts", "c.ts"],
  oneFolder: ["src/a.ts", "src/b.ts"],
  nestedThree: ["a/x.ts", "a/b/y.ts", "a/b/c/z.ts", "a/b/c/w.ts"],
  compactedChain: ["a/b/c/x.ts", "a/b/c/y.ts", "root.ts"],
  rootFileBesideFolders: ["readme.md", "src/a.ts", "lib/b.ts"],
  siblingFolders: ["x/1.ts", "y/2.ts", "z/3.ts", "y/deep/4.ts"],
  stringPrefixSibling: ["src/a/x.ts", "src/ab/y.ts", "src/a/z.ts"],
  singleFile: ["only.ts"],
};

/** Runs `step` against the reference over every (shape, subset, index, key). */
function compareOverCorpus(step) {
  let cases = 0;
  const mismatches = [];
  for (const [name, paths] of Object.entries(CORPUS)) {
    const dirs = dirsOf(paths);
    for (let mask = 0; mask < 2 ** dirs.length; mask++) {
      const collapsed = new Set(dirs.filter((_, i) => mask & (1 << i)));
      const rows = navRowsOf(paths, collapsed);
      for (let index = 0; index < rows.length; index++) {
        for (const key of ["ArrowLeft", "ArrowRight"]) {
          cases++;
          const expected = referenceStep(rows, index, key);
          const actual = step(rows.length, (i) => infoOf(rows[i]), index, key);
          if (JSON.stringify(actual) !== JSON.stringify(expected))
            mismatches.push({ name, mask, index, key, expected, actual });
        }
      }
    }
  }
  return { cases, mismatches };
}

test("treeArrowStep equals the Changes list's inline decision over the corpus", (t) => {
  const { cases, mismatches } = compareOverCorpus(treeArrowStep);
  assert.ok(cases > 0, "the corpus produced no cases");
  t.diagnostic(`${cases} (shape, subset, index, key) cases`);
  assert.deepEqual(mismatches, []);
});

test("treeArrowStep control: a helper whose Left on a file returns null diverges", () => {
  const broken = (length, rowAt, index, key) =>
    key === "ArrowLeft" && !rowAt(index).folder
      ? null
      : treeArrowStep(length, rowAt, index, key);
  const { mismatches } = compareOverCorpus(broken);
  assert.ok(mismatches.length > 0, "the equivalence test is blind");
  assert.ok(
    mismatches.every((m) => m.key === "ArrowLeft" && m.actual === null),
  );
});

/** Hand-built rows for the table: [folder, depth, collapsed]. */
const rowsOf = (spec) =>
  spec.map(([folder, depth, collapsed]) => ({ folder, depth, collapsed }));
const stepOver = (spec, index, key) => {
  const rows = rowsOf(spec);
  return treeArrowStep(rows.length, (i) => rows[i], index, key);
};

const TABLE = [
  // Right
  [
    "Right on a collapsed folder toggles",
    [[true, 0, true]],
    0,
    "ArrowRight",
    { type: "toggle" },
  ],
  [
    "Right on an open folder steps into its first child",
    [
      [true, 0, false],
      [false, 1, false],
    ],
    0,
    "ArrowRight",
    { type: "move", index: 1 },
  ],
  [
    "Right on an open childless folder (next row not deeper) does nothing",
    [
      [true, 0, false],
      [false, 0, false],
    ],
    0,
    "ArrowRight",
    null,
  ],
  [
    "Right on an open folder that is the last row does nothing",
    [
      [false, 0, false],
      [true, 0, false],
    ],
    1,
    "ArrowRight",
    null,
  ],
  [
    "Right on a file does nothing",
    [
      [true, 0, false],
      [false, 1, false],
    ],
    1,
    "ArrowRight",
    null,
  ],
  // Left
  [
    "Left on an open folder toggles",
    [
      [true, 0, false],
      [false, 1, false],
    ],
    0,
    "ArrowLeft",
    { type: "toggle" },
  ],
  [
    "Left on a collapsed folder at depth 0 does nothing",
    [
      [true, 0, true],
      [true, 0, true],
    ],
    1,
    "ArrowLeft",
    null,
  ],
  [
    "Left on a nested collapsed folder moves to its parent",
    [
      [true, 0, false],
      [false, 1, false],
      [true, 1, true],
    ],
    2,
    "ArrowLeft",
    { type: "move", index: 0 },
  ],
  [
    "Left on a file at depth 0 does nothing",
    [
      [true, 0, true],
      [false, 0, false],
    ],
    1,
    "ArrowLeft",
    null,
  ],
  [
    "Left on a nested file moves to the nearest shallower folder",
    [
      [true, 0, false],
      [true, 1, false],
      [false, 2, false],
      [false, 2, false],
    ],
    3,
    "ArrowLeft",
    { type: "move", index: 1 },
  ],
  [
    "Left on the first row does nothing",
    [
      [false, 0, false],
      [false, 0, false],
    ],
    0,
    "ArrowLeft",
    null,
  ],
];

for (const [name, spec, index, key, expected] of TABLE) {
  test(`${name}`, () => {
    assert.deepEqual(stepOver(spec, index, key), expected);
  });
}

test("table control: an inverted table row fails", () => {
  assert.throws(() =>
    assert.deepEqual(
      stepOver(
        [
          [true, 0, false],
          [false, 1, false],
        ],
        1,
        "ArrowLeft",
      ),
      null,
    ),
  );
});

test("folderChainHead strips a compacted label's extra segments", () => {
  const rows = flattenPathTree(
    items(["a/b/c/x.ts", "z.ts"]),
    getPath,
    new Set(),
  );
  const folder = rows.find((row) => row.kind === "folder");
  assert.equal(folder.path, "a/b/c");
  assert.equal(folder.label, "a/b/c");
  assert.equal(folderChainHead(folder), "a");
  assert.equal(folderChainHead({ path: "src/a/b", label: "a/b" }), "src/a");
  assert.equal(folderChainHead({ path: "src/a", label: "a" }), "src/a");
  assert.equal(folderChainHead({ path: "a", label: "a" }), "a");
});

test("hidingFolder names the outermost collapsed ancestor", () => {
  assert.equal(hidingFolder("a/b/c/x.ts", new Set(["a/b", "a/b/c"])), "a/b");
  assert.equal(hidingFolder("a/b/c/x.ts", new Set(["a/b/c"])), "a/b/c");
  assert.equal(hidingFolder("a/b/c/x.ts", new Set()), null);
  assert.equal(hidingFolder("x.ts", new Set(["x.ts"])), null);
  // A sibling prefix is not an ancestor.
  assert.equal(hidingFolder("src/ab/x.ts", new Set(["src/a"])), null);
  assert.equal(hidingFolder("src/a/x.ts", new Set(["src/a"])), "src/a");
});

test("folderRowLabel keeps the Changes spelling and drops the state on request", () => {
  assert.equal(folderRowLabel("src/a", 1, true), "src/a — 1 file, collapsed");
  assert.equal(folderRowLabel("src/a", 3, false), "src/a — 3 files, expanded");
  assert.equal(
    folderRowLabel("src/a", 3, false, true),
    "src/a — 3 files, expanded",
  );
  assert.equal(folderRowLabel("src/a", 1, true, false), "src/a — 1 file");
  assert.equal(folderRowLabel("src/a", 0, false, false), "src/a — 0 files");
});

test("TREE_INDENT_PX is the Changes list's indent step", () => {
  assert.equal(TREE_INDENT_PX, 12);
});

/** The corpus plus two names that differ only in case, in one folder and as two folders. */
const ORDER_CORPUS = {
  ...CORPUS,
  givenOrderDiffers: ["z.ts", "b/y.ts", "a/x.ts"],
  caseTwinFiles: ["src/Read.ts", "src/read.ts", "src/a.ts"],
  caseTwinFolders: ["Lib/x.ts", "lib/y.ts", "lib/z.ts", "Lib/w.ts"],
};

const leavesOf = (list) =>
  flattenPathTree(list, getPath, new Set())
    .filter((row) => row.kind === "leaf")
    .map((row) => row.item);

test("treeFileOrder is the unfolded tree's leaf order, idempotent and closed under subsequences", () => {
  let subsequences = 0;
  for (const [name, paths] of Object.entries(ORDER_CORPUS)) {
    const list = items(paths);
    const ordered = treeFileOrder(list, getPath);
    assert.deepEqual(ordered, leavesOf(list), name);
    assert.deepEqual(treeFileOrder(ordered, getPath), ordered, name);
    for (let mask = 0; mask < 2 ** ordered.length; mask++) {
      const sub = ordered.filter((_, i) => mask & (1 << i));
      subsequences++;
      assert.deepEqual(treeFileOrder(sub, getPath), sub, `${name} ${mask}`);
    }
  }
  assert.ok(subsequences > 0);
  assert.deepEqual(
    treeFileOrder(items(ORDER_CORPUS.givenOrderDiffers), getPath).map(getPath),
    ["a/x.ts", "b/y.ts", "z.ts"],
  );
});

test("treeFileOrder control: the given order is not tree order", () => {
  const given = items(ORDER_CORPUS.givenOrderDiffers);
  assert.throws(() => assert.deepEqual(treeFileOrder(given, getPath), given));
});

/** git status's untracked directories (a nested repository) end in "/". */
const TRAILING_SLASH = ["a/x.ts", "a/sub/", "sub/", "z.ts"];

const rowShape = (row) =>
  row.kind === "folder"
    ? ["folder", row.path, row.label, row.depth, row.fileCount]
    : ["leaf", row.item.path, row.depth];

test("a path ending in / is one leaf named with its slash, under its parent", () => {
  const rows = flattenPathTree(items(TRAILING_SLASH), getPath, new Set());
  assert.deepEqual(rows.map(rowShape), [
    ["folder", "a", "a", 0, 2],
    ["leaf", "a/sub/", 1],
    ["leaf", "a/x.ts", 1],
    ["leaf", "sub/", 0],
    ["leaf", "z.ts", 0],
  ]);
  assert.equal(pathBasename("sub/"), "sub/");
  assert.equal(pathBasename("a/sub/"), "sub/");
  assert.equal(pathBasename("a/x.ts"), "x.ts");
  assert.equal(pathBasename("x.ts"), "x.ts");
});

test("a collapsed parent hides a trailing-slash leaf", () => {
  // A fold at the leaf's own path without its trailing slash never hides it.
  const rows = flattenPathTree(items(TRAILING_SLASH), getPath, new Set(["a"]));
  assert.deepEqual(rows.map(rowShape), [
    ["folder", "a", "a", 0, 2],
    ["leaf", "sub/", 0],
    ["leaf", "z.ts", 0],
  ]);
  assert.equal(hidingFolder("a/sub/", new Set(["a"])), "a");
  assert.equal(hidingFolder("a/sub/", new Set(["a/sub"])), null);
  assert.equal(hidingFolder("sub/", new Set(["sub"])), null);
});

test("isInsideFolder: strictly inside, and a trailing-slash leaf belongs to its parent", () => {
  assert.equal(isInsideFolder("sub/", "sub"), false);
  assert.equal(isInsideFolder("sub/x", "sub"), true);
  assert.equal(isInsideFolder("Sub/x", "sub"), false);
  assert.equal(isInsideFolder("sub/x.ts", "sub"), true);
  assert.equal(isInsideFolder("sub/inner/", "sub"), true);
  assert.equal(isInsideFolder("a/sub/", "a"), true);
  assert.equal(isInsideFolder("a/b/sub/", "a"), true);
  assert.equal(isInsideFolder("a/b/sub/", "a/b"), true);
  assert.equal(isInsideFolder("a/b/c.ts", "a"), true);
  assert.equal(isInsideFolder("a/sub/", "a/sub"), false);
  assert.equal(isInsideFolder("subx/y", "sub"), false);
  assert.equal(isInsideFolder("other/sub/x", "sub"), false);
  assert.equal(isInsideFolder("sub", "sub"), false);
});

test("a trailing-slash leaf and a real folder of the same name are two rows", () => {
  const rows = flattenPathTree(items(["sub/", "sub/x.ts"]), getPath, new Set());
  assert.deepEqual(rows.map(rowShape), [
    ["folder", "sub", "sub", 0, 1],
    ["leaf", "sub/x.ts", 1],
    ["leaf", "sub/", 0],
  ]);
});

test("a trailing-slash leaf compacts like a file: a lone chain above it merges", () => {
  const rows = flattenPathTree(items(["a/b/sub/"]), getPath, new Set());
  assert.deepEqual(rows.map(rowShape), [
    ["folder", "a/b", "a/b", 0, 1],
    ["leaf", "a/b/sub/", 1],
  ]);
  assert.deepEqual(
    treeFileOrder(items(["z.ts", "sub/", "a/sub/"]), getPath).map(getPath),
    ["a/sub/", "sub/", "z.ts"],
  );
});
