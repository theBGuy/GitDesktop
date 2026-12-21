// Pins the section keys the AI-ignore filter and PR file views share.
// The import reaches straight into src/ under Node's type stripping in the
// installless guards job, so diff-split.ts must stay free of aliased imports
// (relative runtime imports carry their .ts suffix) — and this dep-free suite
// never joins frontend.yml's node_modules-required roster.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

import { hunksMatchContent } from "../src/features/diff/hunk-match.ts";
import {
  extractNewSideLines,
  synthesizeThreadHunk,
} from "../src/features/pulls/suggestion-utils.ts";
import * as diffSplit from "../src/lib/git/diff-split.ts";
import {
  binaryIndexOids,
  binaryRowPaths,
  binarySizeSummary,
  classifyHeaderOnlyDiff,
  DIFF_SECTION_BOUNDARY,
  decodeQuotedPath,
  diffLines,
  diffSectionStats,
  HEADER_ONLY_MESSAGE,
  headerOnlyMessage,
  isTypechangeDiff,
  MODE_CHANGE,
  markerLabel,
  nameLabel,
  parseModeChange,
  patchLines,
  quoteCStyle,
  resolveRequestedPath,
  sectionFilePath,
  sectionIsBinary,
  sectionNames,
  sectionOldPath,
  splitUnifiedDiff,
  typechangeHalves,
  withBlankContextSpaces,
} from "../src/lib/git/diff-split.ts";

// ---------------------------------------------------------------- headerShapes

const shapes = [
  {
    name: "a plain modification",
    path: "src/plain.txt",
    section:
      "diff --git a/src/plain.txt b/src/plain.txt\n" +
      "index 1111111..2222222 100644\n" +
      "--- a/src/plain.txt\n" +
      "+++ b/src/plain.txt\n" +
      "@@ -1,3 +1,3 @@\n" +
      " context\n-old\n---marker\n+new\n+++marker\n",
  },
  {
    name: "a pure rename without old or new file header lines",
    path: "src/renamed.txt",
    section:
      "diff --git a/src/original.txt b/src/renamed.txt\n" +
      "similarity index 100%\n" +
      "rename from src/original.txt\n" +
      "rename to src/renamed.txt\n",
  },
  {
    name: "a plain old side with a C-quoted new side containing an escaped carriage return",
    path: "src/mixed\rname.txt",
    section:
      'diff --git a/src/mixed.txt "b/src/mixed\\rname.txt"\n' +
      "similarity index 100%\n" +
      "rename from src/mixed.txt\n" +
      'rename to "src/mixed\\rname.txt"\n',
  },
  {
    name: "a header with both sides C-quoted as octal UTF-8 bytes",
    path: "src/modified-café.txt",
    section:
      'diff --git "a/src/modified-caf\\303\\251.txt" "b/src/modified-caf\\303\\251.txt"\n' +
      '--- "a/src/modified-caf\\303\\251.txt"\n' +
      '+++ "b/src/modified-caf\\303\\251.txt"\n' +
      "@@ -1 +1 @@\n-old\n+new\n",
  },
  {
    name: "a deletion with a null new side",
    path: "src/deleted.txt",
    // Fallback direction is pinned by the headerless-deletion case below:
    // without a diff --git line the --- side alone keys nothing.
    section:
      "diff --git a/src/deleted.txt b/src/deleted.txt\n" +
      "deleted file mode 100644\n" +
      "--- a/src/deleted.txt\n" +
      "+++ /dev/null\n" +
      "@@ -1 +0,0 @@\n-removed\n",
  },
  {
    name: "a path containing a space with its trailing tab field",
    path: "docs/space name.txt",
    section:
      "diff --git a/docs/space name.txt b/docs/space name.txt\n" +
      "--- a/docs/space name.txt\t\n" +
      "+++ b/docs/space name.txt\t\n" +
      "@@ -1 +1 @@\n-old\n+new\n",
  },
  {
    name: "a new file with a null old side",
    path: "src/created.txt",
    section:
      "diff --git a/src/created.txt b/src/created.txt\n" +
      "new file mode 100644\n" +
      "--- /dev/null\n" +
      "+++ b/src/created.txt\n" +
      "@@ -0,0 +1 @@\n+created\n",
  },
  {
    name: "a deletion keyed only by its quoted diff-header path",
    path: "src/café.txt",
    section:
      'diff --git "a/src/caf\\303\\251.txt" "b/src/caf\\303\\251.txt"\n' +
      "deleted file mode 100644\n" +
      '--- "a/src/caf\\303\\251.txt"\n' +
      "+++ /dev/null\n" +
      "@@ -1 +0,0 @@\n-removed\n",
  },
  {
    name: "a deletion whose path contains a b-side separator",
    path: "docs/a b/c.txt",
    section:
      "diff --git a/docs/a b/c.txt b/docs/a b/c.txt\n" +
      "deleted file mode 100644\n" +
      "--- a/docs/a b/c.txt\t\n" +
      "+++ /dev/null\n" +
      "@@ -1 +0,0 @@\n-secret\n",
  },
  {
    name: "a pure rename into a path containing a b-side separator",
    path: "src/a b/new.txt",
    section:
      "diff --git a/src/old.txt b/src/a b/new.txt\n" +
      "similarity index 100%\n" +
      "rename from src/old.txt\n" +
      "rename to src/a b/new.txt\n",
  },
  {
    name: "a pure rename between paths that both contain a b-side separator",
    path: "x b/z.txt",
    section:
      "diff --git a/x b/y.txt b/x b/z.txt\n" +
      "similarity index 100%\n" +
      "rename from x b/y.txt\n" +
      "rename to x b/z.txt\n",
  },
  {
    name: "a pure rename whose header also reads as an unrenamed path",
    path: "n.txt",
    section:
      "diff --git a/p b/n.txt b/p b/n.txt\n" +
      "similarity index 100%\n" +
      "rename from p b/n.txt b/p\n" +
      "rename to n.txt\n",
  },
  {
    name: "a copy into a path containing a b-side separator",
    path: "src/a b/copy.txt",
    section:
      "diff --git a/src/base.txt b/src/a b/copy.txt\n" +
      "similarity index 100%\n" +
      "copy from src/base.txt\n" +
      "copy to src/a b/copy.txt\n",
  },
  {
    name: "a deletion with both sides C-quoted and a b-side separator inside the quotes",
    path: "docs/café b/x.txt",
    section:
      'diff --git "a/docs/caf\\303\\251 b/x.txt" "b/docs/caf\\303\\251 b/x.txt"\n' +
      "deleted file mode 100644\n" +
      '--- "a/docs/caf\\303\\251 b/x.txt"\t\n' +
      "+++ /dev/null\n" +
      "@@ -1 +0,0 @@\n-secret\n",
  },
  {
    name: "a mode change whose path contains a b-side separator",
    path: "bin/a b/run.sh",
    section:
      "diff --git a/bin/a b/run.sh b/bin/a b/run.sh\n" +
      "old mode 100644\n" +
      "new mode 100755\n",
  },
  {
    name: "a binary change whose path contains a b-side separator",
    path: "img/a b/logo.png",
    section:
      "diff --git a/img/a b/logo.png b/img/a b/logo.png\n" +
      "index 1111111..2222222 100644\n" +
      "Binary files a/img/a b/logo.png and b/img/a b/logo.png differ\n",
  },
  {
    name: "an empty new file whose path contains a b-side separator",
    path: "a b/empty.txt",
    section:
      "diff --git a/a b/empty.txt b/a b/empty.txt\n" +
      "new file mode 100644\n" +
      "index 0000000..e69de29\n",
  },
  {
    name: "a deletion whose path repeats the b-side separator",
    path: "a b/b b/c.txt",
    section:
      "diff --git a/a b/b b/c.txt b/a b/b b/c.txt\n" +
      "deleted file mode 100644\n" +
      "--- a/a b/b b/c.txt\t\n" +
      "+++ /dev/null\n" +
      "@@ -1 +0,0 @@\n-gone\n",
  },
  {
    name: "a C-quoted old side beside a plain new side containing a b-side separator",
    path: "p b/q.txt",
    section: 'diff --git "a/caf\\303\\251.txt" b/p b/q.txt\n',
  },
  {
    name: "a modification whose new-side name is empty, keyed by its diff header",
    path: "src/empty-plus.txt",
    section:
      "diff --git a/src/empty-plus.txt b/src/empty-plus.txt\n" +
      "--- a/src/empty-plus.txt\n" +
      "+++ b/\n" +
      "@@ -1 +1 @@\n-old\n+new\n",
  },
  {
    name: "a header-only rename without extended headers",
    path: "src/after.txt",
    section: "diff --git a/src/before.txt b/src/after.txt\n",
  },
  {
    name: "a binary rename whose raw destination starts with a quote",
    path: '"q".txt',
    section:
      'diff --git a/old.txt b/"q".txt\n' +
      "rename from old.txt\n" +
      'rename to "q".txt\n' +
      'Binary files a/old.txt and b/"q".txt differ\n',
  },
  {
    name: "a synthetic header with differing bare names of uneven length",
    path: "yx",
    section: "diff --git a/x b/yx\n",
  },
  {
    name: "a binary rename to a name whose quotes are part of the filename",
    path: '"secret.txt"',
    section:
      'diff --git a/old2.txt b/"secret.txt"\n' +
      "rename from old2.txt\n" +
      'rename to "secret.txt"\n' +
      'Binary files a/old2.txt and b/"secret.txt" differ\n',
  },
  {
    name: "a git-quoted rename destination containing escaped quotes",
    path: '"escaped".txt',
    section:
      'diff --git a/old3.txt "b/\\"escaped\\".txt"\n' +
      "rename from old3.txt\n" +
      'rename to "\\"escaped\\".txt"\n' +
      "Binary files differ\n",
  },
  {
    name: "a raw rename destination containing quotes and a backslash",
    path: '"x\\y"',
    section:
      'diff --git a/old4.txt b/"x\\y"\n' +
      "rename from old4.txt\n" +
      'rename to "x\\y"\n',
  },
  {
    name: "a C-quoted old side with an escaped quote beside a plain new side",
    path: "z.txt",
    section: 'diff --git "a/x\\" b/y.txt" b/z.txt\n',
  },
  {
    name: "a raw binary rename whose old name contains a b-side-like quote run",
    path: '"secret.png"',
    section:
      'diff --git a/dir "b/old.png b/"secret.png"\n' +
      'rename from dir "b/old.png\n' +
      'rename to "secret.png"\n' +
      "Binary files differ\n",
  },
  {
    name: "a modification with an embedded line separator",
    path: "secret\u2028x.env",
    section:
      "diff --git a/secret\u2028x.env b/secret\u2028x.env\n" +
      "--- a/secret\u2028x.env\n" +
      "+++ b/secret\u2028x.env\n" +
      "@@ -1 +1 @@\n-old\n+new\n",
  },
  {
    name: "a new file with an embedded paragraph separator",
    path: "created\u2029x.env",
    section:
      "diff --git a/created\u2029x.env b/created\u2029x.env\n" +
      "new file mode 100644\n" +
      "--- /dev/null\n" +
      "+++ b/created\u2029x.env\n" +
      "@@ -0,0 +1 @@\n+created\n",
  },
  {
    name: "a rename destination with an embedded line separator",
    path: "renamed\u2028x.env",
    section:
      "diff --git a/rename-ls-old.env b/renamed\u2028x.env\n" +
      "similarity index 100%\n" +
      "rename from rename-ls-old.env\n" +
      "rename to renamed\u2028x.env\n",
  },
  {
    name: "a copy destination with an embedded line separator",
    path: "copied\u2028x.env",
    section:
      "diff --git a/copy-ls-old.env b/copied\u2028x.env\n" +
      "similarity index 100%\n" +
      "copy from copy-ls-old.env\n" +
      "copy to copied\u2028x.env\n",
  },
  {
    name: "a deletion with an embedded line separator",
    path: "deleted\u2028x.env",
    section:
      "diff --git a/deleted\u2028x.env b/deleted\u2028x.env\n" +
      "deleted file mode 100644\n" +
      "--- a/deleted\u2028x.env\n" +
      "+++ /dev/null\n" +
      "@@ -1 +0,0 @@\n-removed\n",
  },
  {
    name: "a mode change with an embedded line separator",
    path: "bin/run\u2028x.sh",
    section:
      "diff --git a/bin/run\u2028x.sh b/bin/run\u2028x.sh\n" +
      "old mode 100644\n" +
      "new mode 100755\n",
  },
  {
    name: "a binary change with an embedded line separator",
    path: "img/logo\u2028x.png",
    section:
      "diff --git a/img/logo\u2028x.png b/img/logo\u2028x.png\n" +
      "index 1111111..2222222 100644\n" +
      "Binary files a/img/logo\u2028x.png and b/img/logo\u2028x.png differ\n",
  },
  {
    name: "a raw line separator in the old name beside a C-quoted rename destination",
    path: "quoted-new\rx.env",
    section:
      'diff --git a/raw\u2028old.env "b/quoted-new\\rx.env"\n' +
      "similarity index 100%\n" +
      "rename from raw\u2028old.env\n" +
      'rename to "quoted-new\\rx.env"\n',
  },
  {
    name: "a deletion whose content has a line separator before a rename-like suffix",
    path: "src/ls-content.txt",
    section:
      "diff --git a/src/ls-content.txt b/src/ls-content.txt\n" +
      "deleted file mode 100644\n" +
      "--- a/src/ls-content.txt\n" +
      "+++ /dev/null\n" +
      "@@ -1 +0,0 @@\n-x\u2028rename to decoy.txt\n",
  },
  {
    name: "content with a carriage return before a diff-like suffix",
    path: "src/cr-content.txt",
    section:
      "diff --git a/src/cr-content.txt b/src/cr-content.txt\n" +
      "--- a/src/cr-content.txt\n" +
      "+++ b/src/cr-content.txt\n" +
      "@@ -1 +1,2 @@\n-old\n" +
      "+first\rdiff --git a/decoy.txt b/decoy.txt\n+second\n",
  },
  {
    name: "content with a line separator before a diff-like suffix",
    path: "src/ls-split-content.txt",
    section:
      "diff --git a/src/ls-split-content.txt b/src/ls-split-content.txt\n" +
      "--- a/src/ls-split-content.txt\n" +
      "+++ b/src/ls-split-content.txt\n" +
      "@@ -1 +1,2 @@\n-old\n" +
      "+first\u2028diff --git a/decoy.txt b/decoy.txt\n+second\n",
  },
  {
    name: "a modification with an embedded raw carriage return",
    path: "raw\rx.env",
    section:
      "diff --git a/raw\rx.env b/raw\rx.env\n" +
      "--- a/raw\rx.env\n" +
      "+++ b/raw\rx.env\n" +
      "@@ -1 +1 @@\n-old\n+new\n",
  },
];

for (const { name, path, section } of shapes) {
  test(`the path and full section survive ${name}`, () => {
    assert.equal(sectionFilePath(section), path, name);
    assert.deepEqual([...splitUnifiedDiff(section)], [[path, section]], name);
  });
}

test("a CR-only rename destination falls through to the diff header", () => {
  const path = "src/cr-only-fallback.txt";
  const section =
    "diff --git a/src/cr-only-fallback.txt b/src/cr-only-fallback.txt\n" +
    "rename to \r\n";
  assert.equal(sectionFilePath(section), path);
  assert.deepEqual([...splitUnifiedDiff(section)], [[path, section]]);
});

// ------------------------------------------------------------ combinedSections

const combined = shapes.map(({ section }) => section).join("");

test("all sections retain their keys and round-trip byte-identically", () => {
  const sections = splitUnifiedDiff(combined);
  assert.deepEqual(
    [...sections.keys()],
    shapes.map(({ path }) => path),
  );
  assert.equal([...sections.values()].join(""), combined);
});

test("all sections resolve by filename in the synthetic PR diff", () => {
  const sections = splitUnifiedDiff(combined);
  for (const { name, path, section } of shapes) {
    assert.equal(sections.get(path), section, name);
  }
});

test("CRLF sections retain the same full paths and section bytes", () => {
  const crlf = combined.replaceAll("\n", "\r\n");
  const sections = splitUnifiedDiff(crlf);
  assert.deepEqual(
    [...sections.keys()],
    shapes.map(({ path }) => path),
  );
  assert.equal([...sections.values()].join(""), crlf);
  for (const { name, path, section } of shapes) {
    assert.equal(sectionFilePath(section.replaceAll("\n", "\r\n")), path, name);
  }
});

// -------------------------------------------------------------- surrogatePairs

test("literal and octal-escaped emoji decode without replacement characters", () => {
  const fixtures = [
    { name: "literal emoji", token: '"b/icons/😀\\t.txt"' },
    {
      name: "octal emoji",
      token: '"b/icons/\\360\\237\\230\\200\\t.txt"',
    },
  ];
  const expected = "icons/😀\t.txt";
  for (const { name, token } of fixtures) {
    const section = `diff --git a/icons/old.txt ${token}\n`;
    const path = sectionFilePath(section);
    assert.equal(path.includes("\uFFFD"), false, name);
    assert.equal(path, expected, name);
    assert.deepEqual(
      [...splitUnifiedDiff(section)],
      [[expected, section]],
      name,
    );
  }
});

// -------------------------------------------------------------- longQuotedRuns

// A patch sets the length of an unescaped run inside a quoted name; this one
// is past the engine's argument limit for spreading the run's bytes into push.
const LONG_RUN = "n".repeat(200_000);
const longOld = `${LONG_RUN}caf\\303\\251.txt`;
const longNew = `${LONG_RUN}caf\\303\\251-2.txt`;
const longRename =
  `diff --git "a/${longOld}" "b/${longNew}"\n` +
  "similarity index 100%\n" +
  `rename from "${longOld}"\n` +
  `rename to "${longNew}"\n`;

test("a quoted rename destination with a long unescaped run decodes whole", () => {
  const path = `${LONG_RUN}café-2.txt`;
  assert.equal(sectionFilePath(longRename), path);
  assert.deepEqual([...splitUnifiedDiff(longRename)], [[path, longRename]]);
});

test("a quoted rename source with a long unescaped run decodes whole", () => {
  assert.deepEqual(classifyHeaderOnlyDiff(longRename), {
    kind: "rename",
    oldPath: `${LONG_RUN}café.txt`,
    newPath: `${LONG_RUN}café-2.txt`,
  });
});

test("negative control: spreading the long run's bytes into push throws", () => {
  const bytes = [];
  assert.throws(
    () => bytes.push(...new TextEncoder().encode(LONG_RUN)),
    RangeError,
  );
});

// -------------------------------------------------------------- hunkStatistics

test("a carriage return inside content preserves section keys and counts", () => {
  const { path, section } = shapes.find(
    ({ path }) => path === "src/cr-content.txt",
  );
  assert.deepEqual([...splitUnifiedDiff(section).keys()], [path]);
  assert.deepEqual(diffSectionStats(section), [
    { path, added: 2, deleted: 1, isBinary: false },
  ]);
});

test("per-file counts exclude headers and include hunk lines starting with three signs", () => {
  const diff = shapes[0].section + shapes[1].section + shapes[4].section;
  assert.deepEqual(diffSectionStats(diff), [
    { path: "src/plain.txt", added: 2, deleted: 2, isBinary: false },
    { path: "src/renamed.txt", added: 0, deleted: 0, isBinary: false },
    { path: "src/deleted.txt", added: 0, deleted: 1, isBinary: false },
  ]);
});

// ----------------------------------------------------- emptyAndHeaderlessInput

test("empty input has no path, sections, or statistics", () => {
  assert.equal(sectionFilePath(""), undefined);
  assert.deepEqual([...splitUnifiedDiff("")], []);
  assert.deepEqual(diffSectionStats(""), []);
});

test("headerless input without a usable new-side path is dropped", () => {
  const fixtures = [
    { name: "unkeyable text", diff: "@@ -1 +1 @@\n-old\n+new\n" },
    {
      name: "deletion without a diff header",
      diff: "--- a/src/deleted.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-removed\n",
    },
  ];
  for (const { name, diff } of fixtures) {
    assert.equal(sectionFilePath(diff), undefined, name);
    assert.deepEqual([...splitUnifiedDiff(diff)], [], name);
    assert.deepEqual(diffSectionStats(diff), [], name);
  }
});

test("a headerless patch with a usable new-side path is retained", () => {
  // Current contract accepts +++ b/path even without a diff --git header.
  const diff = "--- a/loose.txt\n+++ b/loose.txt\n@@ -1 +1 @@\n-old\n+new\n";
  assert.equal(sectionFilePath(diff), "loose.txt");
  assert.deepEqual([...splitUnifiedDiff(diff)], [["loose.txt", diff]]);
  assert.deepEqual(diffSectionStats(diff), [
    { path: "loose.txt", added: 1, deleted: 1, isBinary: false },
  ]);
});

// -------------------------------------------------------------- binaryMarkers

const binarySections = [
  {
    name: "a modified binary",
    path: "img/logo.png",
    section:
      "diff --git a/img/logo.png b/img/logo.png\n" +
      "index 1111111..2222222 100644\n" +
      "Binary files a/img/logo.png and b/img/logo.png differ\n",
  },
  {
    name: "an added binary",
    path: "img/new.png",
    section:
      "diff --git a/img/new.png b/img/new.png\n" +
      "new file mode 100644\n" +
      "index 0000000..3333333\n" +
      "Binary files /dev/null and b/img/new.png differ\n",
  },
  {
    name: "a deleted binary, keyed by its header's b-side name",
    path: "img/old.png",
    section:
      "diff --git a/img/old.png b/img/old.png\n" +
      "deleted file mode 100644\n" +
      "index 4444444..0000000\n" +
      "Binary files a/img/old.png and /dev/null differ\n",
  },
  {
    name: "a renamed binary without hunks, keyed by its new path",
    path: "img/after.png",
    section:
      "diff --git a/img/before.png b/img/after.png\n" +
      "similarity index 90%\n" +
      "rename from img/before.png\n" +
      "rename to img/after.png\n" +
      "index 5555555..6666666 100644\n" +
      "Binary files a/img/before.png and b/img/after.png differ\n",
  },
  {
    name: "a C-quoted binary, keyed by its decoded path",
    path: "img/café.png",
    section:
      'diff --git "a/img/caf\\303\\251.png" "b/img/caf\\303\\251.png"\n' +
      "index 7777777..8888888 100644\n" +
      'Binary files "a/img/caf\\303\\251.png" and "b/img/caf\\303\\251.png" differ\n',
  },
  {
    // reconstruct_file_diff (forge/gitlab.rs) writes the header and both file
    // lines, then GitLab's own per-file diff text.
    name: "a GitLab-rebuilt binary, file headers ahead of the marker",
    path: "img/gl.png",
    section:
      "diff --git a/img/gl.png b/img/gl.png\n" +
      "--- a/img/gl.png\n" +
      "+++ b/img/gl.png\n" +
      "Binary files a/img/gl.png and b/img/gl.png differ\n",
  },
];

// Text diffs whose hunk CONTENT mentions binary files: every hunk line carries
// its +/-/space prefix, so none of them may read as git's marker.
const contentMentions = [
  {
    name: "a context line",
    path: "docs/context.md",
    added: 1,
    deleted: 1,
    section:
      "diff --git a/docs/context.md b/docs/context.md\n" +
      "index 1111111..2222222 100644\n" +
      "--- a/docs/context.md\n" +
      "+++ b/docs/context.md\n" +
      "@@ -1,2 +1,2 @@\n" +
      " Binary files a and b differ\n" +
      "-old\n+new\n",
  },
  {
    name: "an added line",
    path: "docs/added.md",
    added: 1,
    deleted: 0,
    section:
      "diff --git a/docs/added.md b/docs/added.md\n" +
      "index 1111111..2222222 100644\n" +
      "--- a/docs/added.md\n" +
      "+++ b/docs/added.md\n" +
      "@@ -1 +1,2 @@\n" +
      " intro\n" +
      "+Binary files a/x and b/x differ\n",
  },
  {
    name: "a deleted line",
    path: "docs/deleted.md",
    added: 0,
    deleted: 1,
    section:
      "diff --git a/docs/deleted.md b/docs/deleted.md\n" +
      "index 1111111..2222222 100644\n" +
      "--- a/docs/deleted.md\n" +
      "+++ b/docs/deleted.md\n" +
      "@@ -1,2 +1 @@\n" +
      " intro\n" +
      "-Binary files a/x and b/x differ\n",
  },
];

test("git's binary marker reads as binary on every section shape", () => {
  for (const { name, path, section } of binarySections) {
    assert.equal(sectionIsBinary(section), true, name);
    assert.deepEqual([...splitUnifiedDiff(section).keys()], [path], name);
  }
  // The suite's existing quoting fixtures with a marker read the same way.
  for (const { name, section } of shapes.filter(({ section }) =>
    /(?<![^\n])Binary files /.test(section),
  ))
    assert.equal(sectionIsBinary(section), true, name);
});

test("a text diff whose content mentions binary files is not binary", () => {
  for (const { name, section } of contentMentions) {
    // The trap: the loose substring check matches this content.
    assert.equal(section.includes("Binary files "), true, name);
    assert.equal(sectionIsBinary(section), false, name);
  }
});

test("sections without the marker are not binary", () => {
  for (const path of [
    "src/plain.txt",
    "src/renamed.txt",
    "bin/a b/run.sh",
    "a b/empty.txt",
  ]) {
    const { section } = shapes.find((shape) => shape.path === path);
    assert.equal(sectionIsBinary(section), false, path);
  }
  assert.equal(sectionIsBinary(""), false);
});

test("per-file stats flag the marker section and only it", () => {
  const diff =
    binarySections[0].section +
    contentMentions.map(({ section }) => section).join("");
  assert.deepEqual(diffSectionStats(diff), [
    { path: "img/logo.png", added: 0, deleted: 0, isBinary: true },
    ...contentMentions.map(({ path, added, deleted }) => ({
      path,
      added,
      deleted,
      isBinary: false,
    })),
  ]);
});

// ---------------------------------------------------------------- binaryRows

const rowDiff =
  binarySections.map(({ section }) => section).join("") +
  contentMentions.map(({ section }) => section).join("") +
  ["src/renamed.txt", "bin/a b/run.sh", "a b/empty.txt", "img/a b/logo.png"]
    .map((path) => shapes.find((shape) => shape.path === path).section)
    .join("");

test("rows flag binary only at 0/0 forge counts over a marker section", () => {
  const sections = splitUnifiedDiff(rowDiff);
  const files = [
    ...binarySections.map(({ path }) => ({ path, additions: 0, deletions: 0 })),
    // A spaced binary path from the quoting fixtures.
    { path: "img/a b/logo.png", additions: 0, deletions: 0 },
    // Text rows keep their counts.
    ...contentMentions.map(({ path, added, deleted }) => ({
      path,
      additions: added,
      deletions: deleted,
    })),
    // Pure rename, mode-only change and empty new file: 0/0, no marker.
    { path: "src/renamed.txt", additions: 0, deletions: 0 },
    { path: "bin/a b/run.sh", additions: 0, deletions: 0 },
    { path: "a b/empty.txt", additions: 0, deletions: 0 },
    // A row the (truncated) diff has no section for.
    { path: "img/missing.png", additions: 0, deletions: 0 },
  ];
  assert.deepEqual(
    [...binaryRowPaths(files, sections)].sort(),
    [...binarySections.map(({ path }) => path), "img/a b/logo.png"].sort(),
  );
});

test("a marker section under nonzero forge counts keeps the counts", () => {
  // GitHub's too-large fallback writes the marker for huge text files too, and
  // a moved head can pair new counts with an old diff.
  const sections = splitUnifiedDiff(binarySections[0].section);
  for (const counts of [
    { additions: 1200, deletions: 0 },
    { additions: 0, deletions: 3 },
    { additions: 5, deletions: 5 },
  ])
    assert.deepEqual(
      [...binaryRowPaths([{ path: "img/logo.png", ...counts }], sections)],
      [],
      JSON.stringify(counts),
    );
});

test("a one-file binary PR flags its only row", () => {
  const { path, section } = binarySections[0];
  assert.deepEqual(
    [
      ...binaryRowPaths(
        [{ path, additions: 0, deletions: 0 }],
        splitUnifiedDiff(section),
      ),
    ],
    [path],
  );
});

test("empty files or an empty section map flag nothing", () => {
  const sections = splitUnifiedDiff(rowDiff);
  assert.deepEqual([...binaryRowPaths([], sections)], []);
  assert.deepEqual([...binaryRowPaths([], new Map())], []);
  assert.deepEqual(
    [
      ...binaryRowPaths(
        [{ path: "img/logo.png", additions: 0, deletions: 0 }],
        splitUnifiedDiff(""),
      ),
    ],
    [],
  );
});

// ---------------------------------------------------------- header-only diffs

// Shapes as git 2.51 prints them for a per-file diff (the probe that recorded
// them ran `git diff --no-index -- /dev/null empty.txt` and `--cached` diffs
// in a scratch repo), plus a forge patch's rename sections.
const headerOnly = [
  {
    name: "an untracked empty file (--no-index)",
    text: "diff --git a/empty.txt b/empty.txt\nnew file mode 100644\nindex 0000000..e69de29\n",
    expected: { kind: "new-empty" },
    message: "New empty file",
  },
  {
    name: "a deleted empty file",
    text: "diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\nindex e69de29..0000000\n",
    expected: { kind: "deleted-empty" },
    message: "Deleted empty file",
  },
  {
    name: "a file made executable",
    text: "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n",
    expected: {
      kind: "mode",
      transition: "to-exec",
      oldMode: "100644",
      newMode: "100755",
    },
    message: "File is now executable",
  },
  {
    name: "a file no longer executable",
    text: "diff --git a/run.sh b/run.sh\nold mode 100755\nnew mode 100644\n",
    expected: {
      kind: "mode",
      transition: "from-exec",
      oldMode: "100755",
      newMode: "100644",
    },
    message: "File is no longer executable",
  },
  {
    name: "another mode pair",
    text: "diff --git a/link b/link\nold mode 120000\nnew mode 100644\n",
    expected: {
      kind: "mode",
      transition: "other",
      oldMode: "120000",
      newMode: "100644",
    },
    message: "File mode changed from 120000 to 100644",
  },
  {
    name: "a pure rename",
    text: "diff --git a/a.txt b/b.txt\nsimilarity index 100%\nrename from a.txt\nrename to b.txt\n",
    expected: { kind: "rename", oldPath: "a.txt", newPath: "b.txt" },
    message: "Renamed with no content changes",
  },
  {
    name: "a pure copy",
    text: "diff --git a/a.txt b/c.txt\nsimilarity index 100%\ncopy from a.txt\ncopy to c.txt\n",
    expected: { kind: "copy", oldPath: "a.txt", newPath: "c.txt" },
    message: "Copied with no content changes",
  },
  {
    // git pairs an empty file's delete and add into this rename (probed).
    name: "a renamed empty file reads as a rename",
    text: "diff --git a/gone.txt b/new.txt\nsimilarity index 100%\nrename from gone.txt\nrename to new.txt\n",
    expected: { kind: "rename", oldPath: "gone.txt", newPath: "new.txt" },
    message: "Renamed with no content changes",
  },
  {
    name: "a rename over the empty blob still reads as a rename, not an empty file",
    text: "diff --git a/e.txt b/f.txt\nsimilarity index 100%\nrename from e.txt\nrename to f.txt\nindex e69de29..e69de29 100644\n",
    expected: { kind: "rename", oldPath: "e.txt", newPath: "f.txt" },
    message: "Renamed with no content changes",
  },
  {
    name: "trailing blank lines",
    text: "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n\n\n",
    expected: {
      kind: "mode",
      transition: "to-exec",
      oldMode: "100644",
      newMode: "100755",
    },
    message: "File is now executable",
  },
  {
    name: "trailing blank CRLF lines",
    text: "diff --git a/gone.txt b/gone.txt\r\ndeleted file mode 100644\r\nindex e69de29..0000000\r\n\r\n",
    expected: { kind: "deleted-empty" },
    message: "Deleted empty file",
  },
  {
    name: "a mode change riding a rename",
    text: "diff --git a/a.sh b/b.sh\nold mode 100644\nnew mode 100755\nsimilarity index 100%\nrename from a.sh\nrename to b.sh\n",
    expected: {
      kind: "rename",
      transition: "to-exec",
      oldMode: "100644",
      newMode: "100755",
      oldPath: "a.sh",
      newPath: "b.sh",
    },
    message: "Renamed with no content changes",
  },
  {
    name: "C-quoted non-ASCII paths on both ends of a rename",
    text: 'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251-2.txt"\nsimilarity index 100%\nrename from "caf\\303\\251.txt"\nrename to "caf\\303\\251-2.txt"\n',
    expected: { kind: "rename", oldPath: "café.txt", newPath: "café-2.txt" },
    message: "Renamed with no content changes",
  },
  {
    name: "a C-quoted new empty file",
    text: 'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\nnew file mode 100644\nindex 0000000..e69de29\n',
    expected: { kind: "new-empty" },
    message: "New empty file",
  },
  {
    name: "CRLF transport",
    text: "diff --git a/run.sh b/run.sh\r\nold mode 100644\r\nnew mode 100755\r\n",
    expected: {
      kind: "mode",
      transition: "to-exec",
      oldMode: "100644",
      newMode: "100755",
    },
    message: "File is now executable",
  },
  {
    name: "a CRLF rename keeps the paths whole",
    text: "diff --git a/a.txt b/b.txt\r\nsimilarity index 100%\r\nrename from a.txt\r\nrename to b.txt\r\n",
    expected: { kind: "rename", oldPath: "a.txt", newPath: "b.txt" },
    message: "Renamed with no content changes",
  },
];

for (const { name, text, expected, message } of headerOnly) {
  test(`classifyHeaderOnlyDiff: ${name}`, () => {
    const diff = classifyHeaderOnlyDiff(text);
    assert.deepEqual(diff, expected);
    assert.equal(headerOnlyMessage(diff), message);
  });
}

const notHeaderOnly = [
  { name: "an empty string", text: "" },
  { name: "whitespace only", text: "\n  \n" },
  {
    name: "a section with a hunk",
    text: "diff --git a/f.txt b/f.txt\nindex 1111111..2222222 100644\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-a\n+b\n",
  },
  {
    name: "a mode change with an edit",
    text: "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\nindex 1111111..2222222\n--- a/run.sh\n+++ b/run.sh\n@@ -1 +1 @@\n-a\n+b\n",
  },
  {
    name: "a binary section",
    text: "diff --git a/x.png b/x.png\nindex 1111111..2222222 100644\nBinary files a/x.png and b/x.png differ\n",
  },
  {
    name: "a new binary file",
    text: "diff --git a/x.png b/x.png\nnew file mode 100644\nindex 0000000..2222222\nBinary files /dev/null and b/x.png differ\n",
  },
  { name: "a bare header", text: "diff --git a/f.txt b/f.txt\n" },
  {
    name: "an index line alone",
    text: "diff --git a/f.txt b/f.txt\nindex 1111111..2222222 100644\n",
  },
  {
    name: "an unrecognized header line",
    text: "diff --git a/f.txt b/f.txt\nnew mode 100755\nsomething else\n",
  },
  {
    name: "half a mode change",
    text: "diff --git a/run.sh b/run.sh\nnew mode 100755\n",
  },
  {
    name: "a rename missing its destination",
    text: "diff --git a/a.txt b/b.txt\nsimilarity index 100%\nrename from a.txt\n",
  },
  {
    name: "file headers with no hunk",
    text: "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n",
  },
  { name: "text without a diff header", text: "new file mode 100644\n" },
  {
    name: "a rename beside a new-file header",
    text: "diff --git a/a.txt b/b.txt\nnew file mode 100644\nrename from a.txt\nrename to b.txt\n",
  },
  {
    name: "a header line after a blank line",
    text: "diff --git a/run.sh b/run.sh\nold mode 100644\n\nnew mode 100755\n",
  },
  {
    name: "a hunk after a blank line",
    text: "diff --git a/f.txt b/f.txt\nnew file mode 100644\n\n@@ -0,0 +1 @@\n+a\n",
  },
  {
    name: "a header that only starts after leading blank lines",
    text: "\n\ndiff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n",
  },
];

test("classifyHeaderOnlyDiff: hunk lines shaped like headers never read as header-only", () => {
  // The scan ends at the first `---` line, so what follows can't steer it.
  const text =
    "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n--- a/run.sh\n+++ b/run.sh\n@@ -1 +1 @@\n-old mode 100644\n+new mode 100755\n";
  assert.equal(classifyHeaderOnlyDiff(text), null);
});

for (const { name, text } of notHeaderOnly) {
  test(`classifyHeaderOnlyDiff: ${name} is not header-only`, () => {
    assert.equal(classifyHeaderOnlyDiff(text), null);
  });
}

// A byte cap (the forge read limit) can end a text inside a name; only a move
// line ended by LF names anything.
const cutMoves = [
  [
    "a cut rename destination",
    "diff --git a/docs/old.md b/docs/new.md\nsimilarity index 100%\nrename from docs/old.md\nrename to docs/ne",
  ],
  [
    "a cut copy destination",
    "diff --git a/lib/orig.rs b/lib/copy.rs\nsimilarity index 100%\ncopy from lib/orig.rs\ncopy to lib/co",
  ],
  [
    "a cut CRLF rename destination",
    "diff --git a/a.txt b/b.txt\r\nsimilarity index 100%\r\nrename from a.txt\r\nrename to b.t",
  ],
  [
    "a cut rename source after its destination",
    "diff --git a/docs/old.md b/docs/new.md\nrename to docs/new.md\nrename from docs/ol",
  ],
];

for (const [name, text] of cutMoves) {
  test(`classifyHeaderOnlyDiff: ${name} names nothing`, () => {
    assert.equal(classifyHeaderOnlyDiff(text), null);
    // The same lines ended by LF classify, so the cut alone decides.
    assert.notEqual(classifyHeaderOnlyDiff(`${text}\n`), null);
  });
}

test("classifyHeaderOnlyDiff: a quiet final line without LF keeps the rename", () => {
  assert.deepEqual(
    classifyHeaderOnlyDiff(
      "diff --git a/e.txt b/f.txt\nsimilarity index 100%\nrename from e.txt\nrename to f.txt\nindex e69de29..e69de29 100644",
    ),
    { kind: "rename", oldPath: "e.txt", newPath: "f.txt" },
  );
});

test("header-only copy: total Records, sentence case, no trailing period", () => {
  assert.deepEqual(Object.keys(MODE_CHANGE).sort(), [
    "from-exec",
    "other",
    "to-exec",
  ]);
  assert.deepEqual(Object.keys(HEADER_ONLY_MESSAGE).sort(), [
    "copy",
    "deleted-empty",
    "mode",
    "new-empty",
    "rename",
  ]);
  const all = [
    ...Object.values(MODE_CHANGE).map((f) => f("100644", "100755")),
    ...headerOnly.map(({ text }) =>
      headerOnlyMessage(classifyHeaderOnlyDiff(text)),
    ),
  ];
  for (const message of all) {
    assert.match(message, /^[A-Z]/, message);
    assert.doesNotMatch(message, /\.$/, message);
  }
});

// ------------------------------------------------------------ binaryIndexOids

const MARKER = "Binary files a/x.png and b/x.png differ\n";
const binSection = (...lines) =>
  "diff --git a/x.png b/x.png\n" + lines.map((l) => `${l}\n`).join("") + MARKER;
// A symlink at x replaced by a binary file: git splits the typechange into a
// deletion section and a creation section of the one path.
const TYPECHANGE =
  "diff --git a/x b/x\n" +
  "deleted file mode 120000\n" +
  "index 3333ccc..0000000\n" +
  "--- a/x\n" +
  "+++ /dev/null\n" +
  "@@ -1 +0,0 @@\n" +
  "-target\n" +
  "diff --git a/x b/x\n" +
  "new file mode 100644\n" +
  "index 0000000..4444ddd\n" +
  "Binary files /dev/null and b/x differ\n";
// The reverse: a binary file at x replaced by a symlink, binary section first.
const TYPECHANGE_TO_LINK =
  "diff --git a/x b/x\n" +
  "deleted file mode 100644\n" +
  "index 5555eee..0000000\n" +
  "Binary files a/x and /dev/null differ\n" +
  "diff --git a/x b/x\n" +
  "new file mode 120000\n" +
  "index 0000000..6666fff\n" +
  "--- /dev/null\n" +
  "+++ b/x\n" +
  "@@ -0,0 +1 @@\n" +
  "+target\n";
const HEX40A = "a".repeat(40);
const HEX40B = "b".repeat(40);
const HEX64A = "c".repeat(64);
const HEX64B = "d".repeat(64);

const oidShapes = [
  {
    name: "a modified binary, mode suffix accepted",
    text: binSection("index 0123abc..89defab 100644"),
    want: { old: "0123abc", new: "89defab" },
  },
  {
    name: "an added binary",
    text: binSection("new file mode 100644", "index 0000000..abc1234"),
    want: { old: null, new: "abc1234" },
  },
  {
    name: "a deleted binary",
    text: binSection("deleted file mode 100644", "index abc1234..0000000"),
    want: { old: "abc1234", new: null },
  },
  {
    name: "a rename with similarity lines before the index line",
    text:
      "diff --git a/old.png b/new.png\n" +
      "similarity index 80%\n" +
      "rename from old.png\n" +
      "rename to new.png\n" +
      "index 1111aaa..2222bbb 100644\n" +
      "Binary files a/old.png and b/new.png differ\n",
    path: "new.png",
    want: { old: "1111aaa", new: "2222bbb" },
  },
  {
    name: "a typechange: the binary section's ids, not the text section's",
    text: TYPECHANGE,
    path: "x",
    want: { old: null, new: "4444ddd" },
  },
  {
    name: "a typechange with the binary section first: its old id",
    text: TYPECHANGE_TO_LINK,
    path: "x",
    want: { old: "5555eee", new: null },
  },
  {
    name: "full 40-hex ids",
    text: binSection(`index ${HEX40A}..${HEX40B} 100644`),
    want: { old: HEX40A, new: HEX40B },
  },
  {
    name: "full 64-hex ids (sha256)",
    text: binSection(`index ${HEX64A}..${HEX64B}`),
    want: { old: HEX64A, new: HEX64B },
  },
  {
    name: "CRLF line endings",
    text:
      "diff --git a/x.png b/x.png\r\n" +
      "index 0123abc..89defab 100644\r\n" +
      "Binary files a/x.png and b/x.png differ\r\n",
    want: { old: "0123abc", new: "89defab" },
  },
  {
    name: "all-zero sides at 40 chars",
    text: binSection(`index ${"0".repeat(40)}..${"0".repeat(40)}`),
    want: { old: null, new: null },
  },
  {
    name: "all-zero sides at 7 chars",
    text: binSection("index 0000000..0000000"),
    want: { old: null, new: null },
  },
];

for (const { name, text, want, path = "x.png" } of oidShapes) {
  test(`binaryIndexOids: ${name}`, () => {
    assert.deepEqual(binaryIndexOids(text, path), want);
  });
}

const oidRejects = [
  {
    name: "a reconstructed section with no index line",
    text: binSection(),
  },
  {
    name: "a non-binary section",
    text:
      "diff --git a/x.txt b/x.txt\n" +
      "index 0123abc..89defab 100644\n" +
      "--- a/x.txt\n" +
      "+++ b/x.txt\n" +
      "@@ -1 +1 @@\n" +
      "-a\n" +
      "+b\n",
    path: "x.txt",
  },
  { name: "uppercase hex", text: binSection("index 0123ABC..89defab 100644") },
  { name: "a 3-hex id", text: binSection("index abc..89defab") },
  { name: "a 1-hex id", text: binSection("index 0123abc..f") },
  { name: "a 65-hex id", text: binSection(`index ${"e".repeat(65)}..89defab`) },
];

for (const { name, text, path = "x.png" } of oidRejects) {
  test(`binaryIndexOids: null for ${name}`, () => {
    assert.equal(binaryIndexOids(text, path), null);
  });
}

test("binaryIndexOids: both-absent is a parse, distinct from no parse", () => {
  const oids = binaryIndexOids(binSection("index 0000000..0000000"), "x.png");
  assert.notEqual(oids, null);
  assert.deepEqual(binarySizeSummary(oids, { oldSize: 1, newSize: 1 }), {
    kind: "blank",
  });
});

// ------------------------------------------------------ index-line congruence

// binaryIndexOids' line shape must match QUIET_LINE's index arm; a mode-only
// section built around a line classifies exactly when that line is quiet.
const quiet = (line) =>
  classifyHeaderOnlyDiff(
    `diff --git a/x b/x\nold mode 100644\nnew mode 100755\n${line}\n`,
  ) !== null;

const indexLinesAccepted = [
  "index 0123abc..89defab",
  "index 0123abc..89defab 100644",
  "index 0000000..abc1234",
  "index abc1234..0000000 100755",
  `index ${HEX40A}..${HEX40B}`,
  `index ${HEX64A}..${HEX64B} 100644`,
];
const indexLinesRejected = [
  "index 0123ABC..89defab",
  "index 0123abc...89defab",
  "index 0123abc 89defab",
  "index ..abc1234",
  "index 0123abc..89defab 10064",
  "index 0123abc..89defab 100644 ",
  "index 0123abc..89defab 100648",
  " index 0123abc..89defab",
];

test("index-line congruence: accepted lines are quiet", () => {
  for (const line of indexLinesAccepted) {
    assert.notEqual(binaryIndexOids(binSection(line), "x.png"), null, line);
    assert.equal(quiet(line), true, line);
  }
});

test("index-line congruence: rejected lines are not quiet", () => {
  for (const line of indexLinesRejected) {
    assert.equal(binaryIndexOids(binSection(line), "x.png"), null, line);
    assert.equal(quiet(line), false, line);
  }
});

// ------------------------------------------------------------ parseModeChange

test("parseModeChange: the MODE_CHANGE sentences", () => {
  assert.equal(
    parseModeChange(
      binSection(
        "old mode 100644",
        "new mode 100755",
        "index 0123abc..89defab",
      ),
      "x.png",
    ),
    MODE_CHANGE["to-exec"]("100644", "100755"),
  );
  assert.equal(
    parseModeChange(
      binSection(
        "old mode 100755",
        "new mode 100644",
        "index 0123abc..89defab",
      ),
      "x.png",
    ),
    MODE_CHANGE["from-exec"]("100755", "100644"),
  );
  assert.equal(
    parseModeChange(
      binSection(
        "old mode 100644",
        "new mode 100664",
        "index 0123abc..89defab",
      ),
      "x.png",
    ),
    MODE_CHANGE.other("100644", "100664"),
  );
  assert.equal(
    MODE_CHANGE.other("100644", "100664"),
    "File mode changed from 100644 to 100664",
  );
});

test("parseModeChange: null without both mode lines or a binary section", () => {
  assert.equal(
    parseModeChange(
      binSection("old mode 100644", "index 0123abc..89defab"),
      "x.png",
    ),
    null,
  );
  assert.equal(
    parseModeChange(
      binSection("new mode 100755", "index 0123abc..89defab"),
      "x.png",
    ),
    null,
  );
  assert.equal(
    parseModeChange(binSection("index 0123abc..89defab"), "x.png"),
    null,
  );
  assert.equal(
    parseModeChange(
      "diff --git a/x b/x\nold mode 100644\nnew mode 100755\n",
      "x",
    ),
    null,
  );
});

// ---------------------------------------------------------- binarySizeSummary

const L = (n) => n.toLocaleString();
const BOTH = { old: "0123abc", new: "89defab" };
const pair = (oldSize, newSize) =>
  binarySizeSummary(BOTH, { oldSize, newSize });

test("binarySizeSummary: blank while the read has no answer", () => {
  assert.deepEqual(binarySizeSummary(BOTH, undefined), { kind: "blank" });
});

test("binarySizeSummary: deleted and new files", () => {
  assert.deepEqual(
    binarySizeSummary(
      { old: "abc1234", new: null },
      { oldSize: 921600, newSize: null },
    ),
    {
      kind: "end",
      label: "Deleted file",
      size: "900 KB",
      sr: `Deleted file, ${L(921600)} bytes.`,
    },
  );
  assert.deepEqual(
    binarySizeSummary(
      { old: null, new: "abc1234" },
      { oldSize: null, newSize: 700 },
    ),
    {
      kind: "end",
      label: "New file",
      size: "700 B",
      sr: `New file, ${L(700)} bytes.`,
    },
  );
});

test("binarySizeSummary: an unsized present side is never a partial claim", () => {
  const blank = { kind: "blank" };
  assert.deepEqual(
    binarySizeSummary(
      { old: "abc1234", new: null },
      { oldSize: null, newSize: null },
    ),
    blank,
  );
  assert.deepEqual(
    binarySizeSummary(
      { old: null, new: "abc1234" },
      { oldSize: null, newSize: null },
    ),
    blank,
  );
  assert.deepEqual(pair(null, 700), blank);
  assert.deepEqual(pair(700, null), blank);
  assert.deepEqual(pair(null, null), blank);
  assert.deepEqual(
    binarySizeSummary({ old: null, new: null }, { oldSize: 5, newSize: 5 }),
    blank,
  );
});

test("binarySizeSummary: same size, different contents", () => {
  assert.deepEqual(pair(5021, 5021), {
    kind: "same",
    text: "Same size (4.9 KB), different contents",
    sr: `Same size, ${L(5021)} bytes, different contents.`,
  });
});

test("binarySizeSummary: exact bytes when the rounded sizes match", () => {
  assert.deepEqual(pair(1882112, 1885184), {
    kind: "pair",
    sizes: `${L(1882112)} → ${L(1885184)} bytes`,
    delta: "3.0 KB larger (+0.2%)",
    sr: `Size changed from ${L(1882112)} bytes to ${L(1885184)} bytes, ${L(3072)} bytes larger, 0.2 percent larger.`,
  });
  // 1048570 B rounds to 1024 KB, which carries to the 1.0 MB of 1048576 B.
  assert.deepEqual(pair(1048570, 1048576), {
    kind: "pair",
    sizes: `${L(1048570)} → ${L(1048576)} bytes`,
    delta: "6 B larger (<0.1%)",
    sr: `Size changed from ${L(1048570)} bytes to ${L(1048576)} bytes, 6 bytes larger, less than 0.1 percent larger.`,
  });
});

test("binarySizeSummary: rounded sizes when they differ", () => {
  assert.deepEqual(pair(48230, 51918), {
    kind: "pair",
    sizes: "47.1 KB → 50.7 KB",
    delta: "3.6 KB larger (+8%)",
    sr: `Size changed from ${L(48230)} bytes to ${L(51918)} bytes, ${L(3688)} bytes larger, 8 percent larger.`,
  });
});

test("binarySizeSummary: a shrink carries a true minus", () => {
  const line = pair(1240064, 742400);
  assert.equal(line.sizes, "1.2 MB → 725 KB");
  assert.equal(line.delta, "486 KB smaller (−40%)");
  const minus = line.delta.slice(line.delta.indexOf("(") + 1)[0];
  assert.equal(minus.codePointAt(0), 0x2212);
  assert.match(line.sr, /bytes smaller, 40 percent smaller\.$/);
});

test("binarySizeSummary: growth from 10x is a multiplier", () => {
  const line = pair(2048, 10485760);
  assert.equal(line.sizes, "2.0 KB → 10.0 MB");
  assert.equal(line.delta, `10.0 MB larger (${L(5120)}×)`);
  assert.equal(pair(1000, 10000).delta, `8.8 KB larger (${L(10)}×)`);
  assert.equal(pair(1000, 9990).delta, "8.8 KB larger (+899%)");
});

test("binarySizeSummary: the sentence speaks the ratio the delta shows", () => {
  assert.equal(
    pair(1000, 12000).sr,
    `Size changed from ${L(1000)} bytes to ${L(12000)} bytes, ${L(11000)} bytes larger, 12 times larger.`,
  );
  assert.equal(pair(1000, 12000).delta, "10.7 KB larger (12×)");
  assert.equal(
    pair(100000, 99950).sr,
    `Size changed from ${L(100000)} bytes to ${L(99950)} bytes, 50 bytes smaller, less than 0.1 percent smaller.`,
  );
  assert.match(
    pair(10000, 9980).sr,
    /20 bytes smaller, 0\.2 percent smaller\.$/,
  );
  assert.match(pair(1240064, 742400).sr, /, 40 percent smaller\.$/);
  for (const [o, n] of [
    [2048, 10485760],
    [1240064, 742400],
    [100000, 100050],
    [10000, 10095],
  ])
    assert.doesNotMatch(pair(o, n).sr, /[−%×+]/);
  // No clause where the delta has no parenthetical.
  assert.match(pair(0, 700).sr, /, 700 bytes larger\.$/);
  assert.match(pair(5021, 0).sr, /bytes smaller\.$/);
});

test("binarySizeSummary: shrinks stay percents, truncated, never -100%", () => {
  assert.equal(pair(10485760, 524288).delta, "9.5 MB smaller (−95%)");
  assert.equal(pair(10485760, 524288).sizes, "10.0 MB → 512 KB");
  // A raw -95.7% truncates toward zero.
  assert.equal(pair(10000, 430).delta, "9.3 KB smaller (−95%)");
  assert.equal(pair(10485760, 2048).delta, "10.0 MB smaller (−99%)");
  const floor = pair(1000000, 400).delta;
  assert.match(floor, /\(−99%\)$/);
  assert.doesNotMatch(floor, /−100%/);
  assert.doesNotMatch(floor, /×/);
});

test("binarySizeSummary: sub-1% and sub-0.1% spellings", () => {
  // 0.95% renders through toFixed(1), whose float reading of 0.95 is 0.9.
  assert.equal(pair(10000, 10095).delta, "95 B larger (+0.9%)");
  assert.equal(pair(10000, 9980).delta, "20 B smaller (−0.2%)");
  assert.equal(pair(100000, 100050).delta, "50 B larger (<0.1%)");
  assert.equal(pair(100000, 99950).delta, "50 B smaller (<0.1%)");
});

test("binarySizeSummary: a magnitude rounding to 1.0 takes the whole-percent spelling", () => {
  assert.equal(pair(10000, 10097).delta, "97 B larger (+1%)");
  assert.equal(pair(10000, 10100).delta, "100 B larger (+1%)");
  // A shrink still truncates, but never to a 0%.
  assert.equal(pair(10000, 9903).delta, "97 B smaller (−1%)");
  for (const line of [pair(10000, 10097), pair(10000, 9903)])
    assert.doesNotMatch(line.delta, /1\.0%|[+−]0%/);
});

test("binarySizeSummary: a 1-byte count is singular in every sentence", () => {
  const added = binarySizeSummary(
    { old: null, new: "abc1" },
    { oldSize: null, newSize: 1 },
  );
  assert.equal(added.sr, "New file, 1 byte.");
  assert.equal(
    pair(2048, 2049).sr,
    `Size changed from ${L(2048)} bytes to ${L(2049)} bytes, 1 byte larger, less than 0.1 percent larger.`,
  );
  assert.equal(
    pair(1, 2).sr,
    "Size changed from 1 byte to 2 bytes, 1 byte larger, 100 percent larger.",
  );
  assert.equal(pair(1, 1).sr, "Same size, 1 byte, different contents.");
  for (const line of [added, pair(2048, 2049), pair(1, 2), pair(1, 1)])
    assert.doesNotMatch(line.sr, /\b1 bytes/);
});

test("binarySizeSummary: a typechange sizes its lone side with no new or deleted claim", () => {
  assert.equal(isTypechangeDiff(TYPECHANGE, "x"), true);
  assert.equal(
    isTypechangeDiff(binSection("index 0123abc..89defab"), "x.png"),
    false,
  );
  const oids = binaryIndexOids(TYPECHANGE, "x");
  const line = binarySizeSummary(
    oids,
    { oldSize: null, newSize: 716800 },
    isTypechangeDiff(TYPECHANGE, "x"),
  );
  assert.deepEqual(line, {
    kind: "size",
    text: "700 KB",
    sr: `${L(716800)} bytes.`,
  });
  const deleted = binarySizeSummary(
    { old: "abc1234", new: null },
    { oldSize: 921600, newSize: null },
    true,
  );
  assert.equal(deleted.kind, "size");
  for (const l of [line, deleted])
    assert.doesNotMatch(JSON.stringify(l), /New file|Deleted file/);
  // Without the flag the same answer still names the end.
  assert.equal(
    binarySizeSummary(oids, { oldSize: null, newSize: 716800 }).label,
    "New file",
  );
});

const OTHER_SECTION =
  "diff --git a/y.txt b/y.txt\n--- a/y.txt\n+++ b/y.txt\n@@ -1 +1 @@\n-a\n+b\n";

test("splitUnifiedDiff: a binary creation joins its typechange's deletion, in order", () => {
  const split = splitUnifiedDiff(
    OTHER_SECTION + TYPECHANGE + OTHER_SECTION.replace(/y/g, "z"),
  );
  assert.deepEqual([...split.keys()], ["y.txt", "x", "z.txt"]);
  const text = split.get("x");
  assert.equal(text, TYPECHANGE);
  assert.equal(isTypechangeDiff(text, "x"), true);
  const line = binarySizeSummary(
    binaryIndexOids(text, "x"),
    { oldSize: null, newSize: 716800 },
    isTypechangeDiff(text, "x"),
  );
  assert.equal(line.kind, "size");
  assert.doesNotMatch(JSON.stringify(line), /New file|Deleted file/);
});

test("splitUnifiedDiff: a binary deletion yields to its symlink creation", () => {
  const split = splitUnifiedDiff(
    OTHER_SECTION + TYPECHANGE_TO_LINK + OTHER_SECTION.replace(/y/g, "z"),
  );
  assert.deepEqual([...split.keys()], ["y.txt", "x", "z.txt"]);
  const text = split.get("x");
  assert.equal(
    text,
    TYPECHANGE_TO_LINK.slice(TYPECHANGE_TO_LINK.indexOf("diff --git", 1)),
  );
  assert.match(text, /^new file mode 120000$/m);
  assert.equal(isTypechangeDiff(text, "x"), false);
  assert.equal(sectionIsBinary(text), false);
});

// A local per-file diff's literal pathspec also matches files under a
// same-named directory, so one FileDiff can carry another path's sections.
const textSection = (path, kind) =>
  kind === "deleted"
    ? `diff --git a/${path} b/${path}\ndeleted file mode 100644\n` +
      `index 1111aaa..0000000\n--- a/${path}\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n`
    : `diff --git a/${path} b/${path}\nnew file mode 100644\n` +
      `index 0000000..2222bbb\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+a\n`;
const binaryEnd = (path, kind) =>
  kind === "deleted"
    ? `diff --git a/${path} b/${path}\ndeleted file mode 100644\n` +
      `index 7777aaa..0000000\nBinary files a/${path} and /dev/null differ\n`
    : `diff --git a/${path} b/${path}\nnew file mode 100755\n` +
      `index 0000000..8888bbb\nBinary files /dev/null and b/${path} differ\n`;

const dirShapes = [
  {
    name: "a text file replaced by a directory holding a binary",
    text:
      textSection("assets", "deleted") + binaryEnd("assets/logo.png", "new"),
    row: "assets",
    oids: null,
    typechange: false,
  },
  {
    name: "a directory's binary replaced by a binary file",
    text: binaryEnd("x/a.png", "deleted") + binaryEnd("x", "new"),
    row: "x",
    oids: { old: null, new: "8888bbb" },
    typechange: false,
  },
  {
    name: "a binary file replaced by a directory",
    text: binaryEnd("x", "deleted") + textSection("x/a.txt", "new"),
    row: "x",
    oids: { old: "7777aaa", new: null },
    typechange: false,
  },
  {
    name: "a binary deleted beside a new directory's binary",
    text: binaryEnd("x", "deleted") + binaryEnd("x/b.png", "new"),
    row: "x",
    oids: { old: "7777aaa", new: null },
    typechange: false,
  },
];

for (const { name, text, row, oids, typechange } of dirShapes) {
  test(`row-path scope: ${name}`, () => {
    assert.deepEqual(binaryIndexOids(text, row), oids);
    assert.equal(isTypechangeDiff(text, row), typechange);
    assert.equal(parseModeChange(text, row), null);
    if (oids === null) return;
    const line = binarySizeSummary(
      oids,
      { oldSize: oids.old && 900, newSize: oids.new && 700 },
      typechange,
    );
    assert.equal(line.kind, "end");
    assert.equal(line.label, oids.new ? "New file" : "Deleted file");
  });
}

test("row-path scope: a nested binary's mode never reads as the row's", () => {
  const text =
    textSection("x", "deleted") +
    "diff --git a/x/run b/x/run\nold mode 100644\nnew mode 100755\n" +
    "index 1234abc..5678def\nBinary files a/x/run and b/x/run differ\n";
  assert.equal(parseModeChange(text, "x"), null);
  assert.equal(parseModeChange(text, "x/run"), MODE_CHANGE["to-exec"]());
});

test("splitUnifiedDiff: a text typechange keeps only its creation section", () => {
  const deletion = (mode, line) =>
    `diff --git a/x b/x\ndeleted file mode ${mode}\nindex 1111aaa..0000000\n` +
    `--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-${line}\n`;
  const creation = (mode, line) =>
    `diff --git a/x b/x\nnew file mode ${mode}\nindex 0000000..2222bbb\n` +
    `--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+${line}\n`;
  for (const [name, gone, made] of [
    [
      "text to symlink",
      deletion("100644", "hello"),
      creation("120000", "target"),
    ],
    [
      "symlink to text",
      deletion("120000", "target"),
      creation("100644", "hello"),
    ],
  ]) {
    const split = splitUnifiedDiff(
      OTHER_SECTION + gone + made + OTHER_SECTION.replace(/y/g, "z"),
    );
    assert.deepEqual([...split.keys()], ["y.txt", "x", "z.txt"], name);
    assert.equal(split.get("x"), made, name);
    assert.equal(isTypechangeDiff(split.get("x"), "x"), false, name);
  }
});

// The PR split's join rule: only a binary LATER section joins its path's
// earlier one; every other same-path pair keeps the later section alone.
test("splitUnifiedDiff: two binary sections of one path join, in order", () => {
  const pair = binaryEnd("x", "deleted") + binaryEnd("x", "new");
  const split = splitUnifiedDiff(
    OTHER_SECTION + pair + OTHER_SECTION.replace(/y/g, "z"),
  );
  assert.deepEqual([...split.keys()], ["y.txt", "x", "z.txt"]);
  assert.equal(split.get("x"), pair);
  assert.equal(split.get("y.txt"), OTHER_SECTION);
});

test("splitUnifiedDiff: a text section after a binary one stays last-wins", () => {
  const made = TYPECHANGE_TO_LINK.slice(
    TYPECHANGE_TO_LINK.indexOf("diff --git", 1),
  );
  assert.equal(splitUnifiedDiff(TYPECHANGE_TO_LINK).get("x"), made);
  // The all-text pair, in either order of kinds.
  const pair = textSection("x", "deleted") + textSection("x", "new");
  assert.equal(splitUnifiedDiff(pair).get("x"), textSection("x", "new"));
  // A binary creation still joins, byte for byte.
  assert.equal(splitUnifiedDiff(TYPECHANGE).get("x"), TYPECHANGE);
});

test("typechangeHalves: both orders, in git's order", () => {
  const linkToBinary = typechangeHalves(TYPECHANGE, "x");
  const textEnd = TYPECHANGE.indexOf("diff --git", 1);
  assert.deepEqual(linkToBinary, {
    binary: TYPECHANGE.slice(textEnd),
    text: TYPECHANGE.slice(0, textEnd),
    binaryFirst: false,
    binaryEnd: "added",
  });
  const binaryEndAt = TYPECHANGE_TO_LINK.indexOf("diff --git", 1);
  assert.deepEqual(typechangeHalves(TYPECHANGE_TO_LINK, "x"), {
    binary: TYPECHANGE_TO_LINK.slice(0, binaryEndAt),
    text: TYPECHANGE_TO_LINK.slice(binaryEndAt),
    binaryFirst: true,
    binaryEnd: "removed",
  });
  // CRLF line ends still name the end.
  const crlf = TYPECHANGE.replace(/\n/g, "\r\n");
  assert.equal(typechangeHalves(crlf, "x")?.binaryEnd, "added");
  // The PR split's joined pair halves the same way.
  assert.deepEqual(
    typechangeHalves(splitUnifiedDiff(TYPECHANGE).get("x"), "x"),
    linkToBinary,
  );
});

test("typechangeHalves: a C-quoted path halves by its decoded name", () => {
  const path = "café.png";
  const q = "caf\\303\\251.png";
  const patch =
    `diff --git "a/${q}" "b/${q}"\ndeleted file mode 120000\n` +
    `index 3333ccc..0000000\n--- "a/${q}"\n+++ /dev/null\n@@ -1 +0,0 @@\n-target\n` +
    `diff --git "a/${q}" "b/${q}"\nnew file mode 100644\n` +
    `index 0000000..4444ddd\nBinary files /dev/null and "b/${q}" differ\n`;
  const text = splitUnifiedDiff(patch).get(path);
  assert.equal(text, patch);
  assert.equal(typechangeHalves(text, path)?.binaryEnd, "added");
});

test("typechangeHalves: null on every other shape", () => {
  const binary = binaryEnd("x", "new");
  const textGone = textSection("x", "deleted");
  const noEnd = binary.replace("new file mode 100755\n", "");
  const bothEnds = binary.replace(
    "new file mode 100755\n",
    "deleted file mode 100644\nnew file mode 100755\n",
  );
  for (const [name, text] of [
    ["one binary section", binary],
    ["one text section", textGone],
    ["three sections", textGone + binary + textSection("x", "new")],
    ["two binary sections", binaryEnd("x", "deleted") + binary],
    ["two text sections", textGone + textSection("x", "new")],
    ["a binary half naming no end", textGone + noEnd],
    ["a binary half naming both ends", textGone + bothEnds],
    ["a nested path's section", textGone + binaryEnd("x/a.png", "new")],
    ["an empty text", ""],
  ])
    assert.equal(typechangeHalves(text, "x"), null, name);
});

test("binarySizeSummary: a 0-byte side takes no parenthetical", () => {
  assert.deepEqual(pair(0, 700), {
    kind: "pair",
    sizes: "0 B → 700 B",
    delta: "700 B larger",
    sr: `Size changed from ${L(0)} bytes to ${L(700)} bytes, ${L(700)} bytes larger.`,
  });
  assert.equal(pair(5021, 0).delta, "4.9 KB smaller");
});

// ------------------------------------------------- PR typechange join (opt-in)

test("joinTypechanges: a binary→symlink keeps both halves, in git's order", () => {
  const split = splitUnifiedDiff(
    OTHER_SECTION + TYPECHANGE_TO_LINK + OTHER_SECTION.replace(/y/g, "z"),
    { joinTypechanges: true },
  );
  assert.deepEqual([...split.keys()], ["y.txt", "x", "z.txt"]);
  assert.equal(split.get("x"), TYPECHANGE_TO_LINK);
  const halves = typechangeHalves(split.get("x"), "x");
  assert.notEqual(halves, null);
  assert.equal(halves.binaryFirst, true);
  assert.equal(split.get("y.txt"), OTHER_SECTION);
});

test("joinTypechanges: symlink→binary still joins; an all-text pair stays last-wins", () => {
  const opts = { joinTypechanges: true };
  assert.equal(splitUnifiedDiff(TYPECHANGE, opts).get("x"), TYPECHANGE);
  assert.notEqual(typechangeHalves(TYPECHANGE, "x"), null);
  for (const pair of [
    textSection("x", "deleted") + textSection("x", "new"),
    textSection("x", "new") + textSection("x", "deleted"),
  ])
    assert.equal(
      splitUnifiedDiff(pair, opts).get("x"),
      pair.slice(pair.indexOf("diff --git", 1)),
    );
});

test("joinTypechanges is opt-in: the default keeps the symlink section alone", () => {
  const made = TYPECHANGE_TO_LINK.slice(
    TYPECHANGE_TO_LINK.indexOf("diff --git", 1),
  );
  assert.equal(splitUnifiedDiff(TYPECHANGE_TO_LINK).get("x"), made);
  assert.equal(splitUnifiedDiff(TYPECHANGE_TO_LINK, {}).get("x"), made);
  assert.equal(
    splitUnifiedDiff(TYPECHANGE_TO_LINK, { joinTypechanges: false }).get("x"),
    made,
  );
});

// ------------------------------------------------------------ sectionOldPath

test("sectionOldPath: a rename or copy source, decoded; nothing else", () => {
  const rows = [
    [
      "a rename",
      "diff --git a/old.txt b/x\nsimilarity index 80%\nrename from old.txt\nrename to x\n" +
        "index 1111aaa..2222bbb 100644\n--- a/old.txt\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n",
      "old.txt",
    ],
    [
      "a copy",
      "diff --git a/src/a.ts b/src/b.ts\nsimilarity index 90%\ncopy from src/a.ts\ncopy to src/b.ts\n",
      "src/a.ts",
    ],
    [
      "a path with a space",
      "diff --git a/a b.txt b/c.txt\nrename from a b.txt\nrename to c.txt\n",
      "a b.txt",
    ],
    [
      "a quoted non-ASCII source",
      'diff --git "a/\\303\\251.txt" b/new.txt\nrename from "\\303\\251.txt"\nrename to new.txt\n',
      "é.txt",
    ],
    [
      "CRLF header lines",
      "diff --git a/old b/x\r\nrename from old\r\nrename to x\r\n",
      "old",
    ],
    [
      "a plain modification",
      "diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n",
      undefined,
    ],
    // The header ends at the first `---` or `@@` line: nothing after it is read.
    [
      "a rename line after the --- line",
      "diff --git a/x b/x\n--- a/x\n+++ b/x\nrename from evil\n",
      undefined,
    ],
    [
      "a rename line after a hunk header",
      "diff --git a/x b/x\n@@ -1 +1 @@\nrename from evil\n",
      undefined,
    ],
    ["not a section", "rename from old\n", undefined],
    ["an empty text", "", undefined],
  ];
  for (const [name, section, want] of rows)
    assert.equal(sectionOldPath(section), want, name);
});

test("a rename source holding a JS line terminator reads whole", () => {
  // Built at runtime: U+2028 and U+2029 never sit in this file's bytes.
  const separators = [String.fromCharCode(0x2028), String.fromCharCode(0x2029), "\r"];
  for (const sep of separators) {
    const from = `old${sep}name.png`;
    const label = `U+${sep.charCodeAt(0).toString(16).padStart(4, "0")}`;
    const renamed =
      `diff --git a/${from} b/new.png\nsimilarity index 90%\n` +
      `rename from ${from}\nrename to new.png\nindex 1111aaa..2222bbb 100644\n` +
      "Binary files a/x and b/new.png differ\n";
    assert.equal(sectionOldPath(renamed), from, `sectionOldPath: ${label}`);
    const pure = `diff --git a/${from} b/new.png\nsimilarity index 100%\nrename from ${from}\nrename to new.png\n`;
    assert.deepEqual(
      classifyHeaderOnlyDiff(pure),
      { kind: "rename", oldPath: from, newPath: "new.png" },
      `classifyHeaderOnlyDiff: ${label}`,
    );
  }
});

// ---------------------------------------------------------------- patchLines

test("patchLines: the lines each side's hunks draw, bounded by the counts", () => {
  const twoHunks =
    "diff --git a/f b/f\n--- a/f\n+++ b/f\n" +
    "@@ -2,3 +2,3 @@\n a\n-b\n+B\n c\n" +
    "@@ -10,2 +10,3 @@\n x\n+y\n z\n";
  const { old, new: added } = patchLines(twoHunks);
  assert.deepEqual([...old], [2, 3, 4, 10, 11]);
  assert.deepEqual([...added], [2, 3, 4, 10, 11, 12]);
  assert.deepEqual(
    [...patchLines("@@ -0,0 +1,2 @@\n+a\n+b\n").new],
    [1, 2],
  );
  assert.deepEqual([...patchLines("@@ -0,0 +1,2 @@\n+a\n+b\n").old], []);
  assert.deepEqual([...patchLines("@@ -1,2 +0,0 @@\n-a\n-b\n").old], [1, 2]);
  assert.deepEqual([...patchLines("").old], []);
});

/** CommitComments' hunk walks (`patchPositions`, `newSideLines`), read from
 *  its source: a component module this installless suite can't import, so
 *  their text is type-stripped here, and every value it imports from
 *  diff-split.ts is bound from that module. */
function loadCommitWalks() {
  const text = readFileSync(
    new URL("../src/features/pulls/CommitComments.tsx", import.meta.url),
    "utf8",
  ).replace(/\r\n/g, "\n");
  const imported = /^import \{([^}]*)\} from "@\/lib\/git\/diff-split";$/m.exec(
    text,
  );
  const counts = text.match(/^const HUNK_COUNTS = .*;$/m);
  const bodies = ["patchPositions", "newSideLines"].map((name) => {
    const at = text.indexOf(`function ${name}(`);
    const end = text.indexOf("\n}\n", at);
    return at < 0 || end < 0 ? null : text.slice(at, end + 2);
  });
  if (!imported || !counts || bodies.includes(null))
    throw new Error("CommitComments' hunk walks moved; update this loader");
  const names = imported[1]
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "" && !name.startsWith("type "));
  for (const name of names)
    if (typeof diffSplit[name] !== "function")
      throw new Error(`diff-split.ts exports no function ${name}`);
  const js = stripTypeScriptTypes(`${counts[0]}\n${bodies.join("\n")}\n`);
  return new Function(
    ...names,
    `${js}\nreturn { patchPositions, newSideLines };`,
  )(...names.map((name) => diffSplit[name]));
}

/** The new-side lines the suggestion pre-fill reads in a section: each line it
 *  can extract on its own (every fixture's lines sit under 64). */
function suggestionLines(text) {
  const out = [];
  for (let n = 1; n <= 64; n++)
    if (extractNewSideLines(text, n, n) !== null) out.push(n);
  return out;
}

test("patchLines().new equals newSideLines on every fixture", () => {
  const { newSideLines } = loadCommitWalks();
  const fixtures = [
    "@@ -2,3 +2,3 @@\n a\n-b\n+B\n c\n@@ -10,2 +10,3 @@\n x\n+y\n z\n",
    "@@ -0,0 +1,2 @@\n+a\n+b\n",
    "@@ -1,2 +0,0 @@\n-a\n-b\n",
    "@@ -3 +3 @@\n-a\n+b\n",
    "@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n",
    "@@ -1,2 +1,2 @@\r\n a\r\n-b\r\n+c\r\n",
    "@@ -1,1 +1,1 @@\n-a\n-b\n-c\n+d\n+e\n",
    "@@ -5,2 +5,2 @@\n \n-x\n+y\n",
    TYPECHANGE,
    TYPECHANGE_TO_LINK,
    OTHER_SECTION + OTHER_SECTION.replace(/y/g, "z"),
    textSection("x", "deleted") + textSection("x", "new"),
    "",
    "no hunk at all\n",
  ];
  for (const text of fixtures) {
    assert.deepEqual(
      [...patchLines(text).new],
      [...newSideLines(text)],
      JSON.stringify(text),
    );
    assert.deepEqual(
      [...patchLines(text).new],
      suggestionLines(text),
      `suggestion: ${JSON.stringify(text)}`,
    );
  }
});

test("every hunk walk holds the same new-side lines, artifact and blank lines alike", () => {
  const { patchPositions, newSideLines } = loadCommitWalks();
  const rows = [
    [
      "a normal section",
      "diff --git a/f b/f\n--- a/f\n+++ b/f\n" +
        "@@ -2,3 +2,3 @@\n a\n-b\n+B\n c\n@@ -10,2 +10,3 @@\n x\n+y\n z\n",
      [2, 3, 4, 10, 11, 12],
    ],
    // A byte cap that ends right after a newline: the hunk still owes lines,
    // and the split's empty tail is none of them.
    ["a byte-capped section", "@@ -1,3 +1,3 @@\n-old\n+new\n", [1]],
    ["a section capped in its context", "@@ -1,3 +1,3 @@\n a\n-b\n+B\n", [1, 2]],
    ["a joined typechange, link first", TYPECHANGE, []],
    ["a joined typechange, binary first", TYPECHANGE_TO_LINK, [1]],
    [
      "a joined text typechange",
      textSection("x", "deleted") + textSection("x", "new"),
      [1],
    ],
    // `diff.suppressBlankEmpty`: a blank context line written without its space.
    ["a suppress-blank-empty hunk", "@@ -1,4 +1,4 @@\n a\n-b\n+B\n\n d\n", [1, 2, 3, 4]],
    ["a suppress-blank-empty CRLF hunk", "@@ -1,3 +1,3 @@\r\n a\r\n\r\n c\r\n", [1, 2, 3]],
  ];
  for (const [name, text, want] of rows) {
    assert.deepEqual([...patchLines(text).new], want, `patchLines: ${name}`);
    assert.deepEqual([...newSideLines(text)], want, `newSideLines: ${name}`);
    assert.deepEqual(
      patchPositions(text).filter((line) => line !== null),
      want,
      `patchPositions: ${name}`,
    );
    assert.deepEqual(suggestionLines(text), want, `suggestion: ${name}`);
  }
  // hunk-match reads the same lines: it accepts the files a whole hunk was cut
  // from, blank context lines included, and never closes a cut hunk on the
  // split's empty tail, even where the file's next line is blank.
  const matches = [
    ["a normal section", "@@ -2,3 +2,3 @@\n a\n-b\n+B\n c\n", "0\na\nb\nc\nz\n", "0\na\nB\nc\nz\n", true],
    ["a byte-capped section", "@@ -1,3 +1,3 @@\n a\n-b\n+B\n", "a\nb\n\n", "a\nB\n\n", false],
    ["a joined typechange's text half", typechangeHalves(TYPECHANGE_TO_LINK, "x").text, "", "target\n", true],
    ["a suppress-blank-empty hunk", "@@ -1,4 +1,4 @@\n a\n-b\n+B\n\n d\n", "a\nb\n\nd\n", "a\nB\n\nd\n", true],
    ["a blank line after the change", "@@ -1,3 +1,3 @@\n-a\n+b\n\n x\n", "a\n\nx\ny\n", "b\n\nx\ny\n", true],
  ];
  for (const [name, text, oldText, newText, want] of matches)
    assert.equal(hunksMatchContent(text, oldText, newText), want, `hunk-match: ${name}`);
});

test("the suggestion pre-fill reads only the lines a section's hunks hold", () => {
  // The final newline's empty tail is no line 3.
  const section = "@@ -1,2 +1,2 @@\n a\n-b\n+c\n";
  assert.equal(extractNewSideLines(section, 3, 3), null);
  assert.deepEqual(extractNewSideLines(section, 1, 2), ["a", "c"]);
  // A blank context line written without its space is a line of the hunk.
  assert.deepEqual(
    extractNewSideLines("@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n", 1, 3),
    ["a", "", "c"],
  );
  // A joined typechange's second header is never a line of the first hunk.
  for (let n = 1; n <= 4; n++)
    assert.equal(extractNewSideLines(TYPECHANGE, n, n), null, `line ${n}`);
});

test("diffLines drops only the empty tail a final newline leaves", () => {
  assert.deepEqual(diffLines("a\nb\n"), ["a", "b"]);
  assert.deepEqual(diffLines("a\nb"), ["a", "b"]);
  assert.deepEqual(diffLines("a\n\n"), ["a", ""]);
  assert.deepEqual(diffLines("a\r\n"), ["a\r"]);
  assert.deepEqual(diffLines(""), []);
  assert.deepEqual(diffLines("\n"), [""]);
});

test("withBlankContextSpaces restores only the blank context rows a hunk owes", () => {
  const lf = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,4 +1,4 @@\n a\n\n b\n-c\n+d\n";
  assert.equal(
    withBlankContextSpaces(lf),
    "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,4 +1,4 @@\n a\n \n b\n-c\n+d\n",
  );
  const crlf = lf.replace(/\n/g, "\r\n");
  assert.equal(
    withBlankContextSpaces(crlf),
    crlf.replace("\r\n\r\n b", "\r\n \r\n b"),
  );
  // The last row of a hunk, and a text with no final newline.
  assert.equal(withBlankContextSpaces("@@ -1,2 +1,2 @@\n a\n\n"), "@@ -1,2 +1,2 @@\n a\n \n");
  assert.equal(withBlankContextSpaces("@@ -1,2 +1,2 @@\n a\n\r"), "@@ -1,2 +1,2 @@\n a\n \r");
  // Nothing to restore: the same string comes back, even past a full hunk.
  for (const text of [
    "@@ -1 +1 @@\n-a\n+b\n\n",
    "@@ -1,2 +1,2 @@\n a\n \n",
    "\n\n",
    "",
    TYPECHANGE,
  ])
    assert.equal(withBlankContextSpaces(text), text, JSON.stringify(text));
  // Every hunk walk reads the restored text as it reads the original.
  for (const text of [lf, crlf, "@@ -5,2 +5,2 @@\n \n-x\n+y\n", "@@ -1,3 +1,3 @@\n a\n-b\n+B\n"]) {
    const restored = withBlankContextSpaces(text);
    assert.deepEqual([...patchLines(restored).new], [...patchLines(text).new]);
    assert.deepEqual([...patchLines(restored).old], [...patchLines(text).old]);
  }
});

/** ReviewThreads' hunk parse and Apply recovery (`parseHunk`, `newSideLines`,
 *  `recoverOriginals`), type-stripped from its source like
 *  {@link loadCommitWalks}: they import nothing. */
function loadThreadWalks() {
  const text = readFileSync(
    new URL("../src/features/pulls/ReviewThreads.tsx", import.meta.url),
    "utf8",
  ).replace(/\r\n/g, "\n");
  const bodies = ["parseHunk", "newSideLines", "recoverOriginals"].map((name) => {
    const at = text.indexOf(`\nfunction ${name}(`);
    const end = text.indexOf("\n}\n", at);
    return at < 0 || end < 0 ? null : text.slice(at + 1, end + 2);
  });
  if (bodies.includes(null))
    throw new Error("ReviewThreads' hunk walks moved; update this loader");
  const js = stripTypeScriptTypes(`${bodies.join("\n")}\n`);
  return new Function(
    `${js}\nreturn { parseHunk, recoverOriginals };`,
  )();
}

test("a synthesized thread hunk over a blank context line keeps Apply and its labels", () => {
  const { parseHunk, recoverOriginals } = loadThreadWalks();
  const section =
    "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n a\n\n-b\n+c\n";
  const numbered = (hunk) =>
    parseHunk(hunk)
      .filter((l) => l.number !== null)
      .map((l) => [l.number, l.text]);

  // Anchored on the blank line 2 itself.
  const single = synthesizeThreadHunk(section, { line: 2, startLine: 0 });
  assert.deepEqual(numbered(single), [[2, " "]]);
  for (const provider of ["gitlab", "bitbucket"]) {
    const thread = { line: 2, startLine: 0 };
    assert.deepEqual(
      recoverOriginals(thread, parseHunk(single), undefined, provider),
      { lines: [""], startLine: 2 },
      provider,
    );
  }

  // A range whose first line is the blank line 2, ending on changed line 3.
  const thread = { line: 3, startLine: 2 };
  const range = synthesizeThreadHunk(section, thread);
  assert.deepEqual(numbered(range), [
    [2, " "],
    [3, "+c"],
  ]);
  const parsed = parseHunk(range);
  assert.deepEqual(recoverOriginals(thread, parsed, undefined, "gitlab"), {
    lines: ["c"],
    startLine: 3,
  });
  assert.deepEqual(
    recoverOriginals(thread, parsed, { above: 1, below: 0 }, "gitlab"),
    { lines: ["", "c"], startLine: 2 },
  );
  assert.deepEqual(recoverOriginals(thread, parsed, undefined, "bitbucket"), {
    lines: ["", "c"],
    startLine: 2,
  });
});

/** What Apply's verify compares each expected line against: Rust's
 *  `split_line_ending` (src-tauri/src/git/ops.rs) over the file's
 *  `split_inclusive('\n')` pieces, which drops "\r\n", else "\n", else nothing. */
function splitLineEndings(content) {
  return (content.match(/[^\n]*\n|[^\n]+$/g) ?? []).map((piece) => {
    if (piece.endsWith("\r\n")) return piece.slice(0, -2);
    if (piece.endsWith("\n")) return piece.slice(0, -1);
    return piece;
  });
}

// A CRLF file whose last line has no terminator: git's patch rows carry the "\r"
// and the last row is followed by "\ No newline at end of file" (the decoy: its
// "\r" is file content, which split_line_ending keeps).
const CRLF_NEW = "a\r\n\r\nc\r\nx\r";
const CRLF_HUNK = [
  "@@ -1,4 +1,4 @@",
  " a\r",
  " \r",
  "-b\r",
  "+c\r",
  " x\r",
  "\\ No newline at end of file",
].join("\n");
// A forge that suppressed the blank context row's space sends it as "\r" alone.
const CRLF_SECTION = `diff --git a/f b/f\n--- a/f\n+++ b/f\n${CRLF_HUNK.replace("\n \r\n", "\n\r\n")}\n`;

test("Apply's expected lines equal what split_line_ending reads from the CRLF file", () => {
  const { parseHunk, recoverOriginals } = loadThreadWalks();
  const want = splitLineEndings(CRLF_NEW);
  assert.deepEqual(want, ["a", "", "c", "x\r"]);
  const range = (from, to) => want.slice(from - 1, to);

  // GitHub's own diffHunk: a bare fence on a ranged comment replaces the range.
  assert.deepEqual(
    recoverOriginals({ line: 4, startLine: 1 }, parseHunk(CRLF_HUNK), undefined, "github"),
    { lines: range(1, 4), startLine: 1 },
    "github diffHunk",
  );
  // GitLab and Bitbucket: the hunk synthesized from the file's section.
  for (const [from, to] of [
    [1, 4],
    [2, 2],
    [3, 3],
    [4, 4],
  ]) {
    const thread = { line: to, startLine: from === to ? 0 : from };
    const hunk = synthesizeThreadHunk(CRLF_SECTION, thread);
    const glRange = { above: to - from, below: 0 };
    assert.deepEqual(
      recoverOriginals(thread, parseHunk(hunk), glRange, "gitlab"),
      { lines: range(from, to), startLine: from },
      `gitlab ${from}-${to}`,
    );
    assert.deepEqual(
      recoverOriginals(thread, parseHunk(hunk), undefined, "bitbucket"),
      { lines: range(from, to), startLine: from },
      `bitbucket ${from}-${to}`,
    );
  }

  // The same rows newline-terminated: the last row's "\r" is the CRLF terminator.
  const terminated = CRLF_HUNK.replace("\n\\ No newline at end of file", "");
  assert.deepEqual(
    recoverOriginals({ line: 4, startLine: 0 }, parseHunk(terminated), undefined, "github"),
    { lines: splitLineEndings("a\r\n\r\nc\r\nx\r\n").slice(3), startLine: 4 },
    "terminated last row",
  );
});

test("the suggestion pre-fill carries no carriage return", () => {
  assert.deepEqual(extractNewSideLines(CRLF_SECTION, 1, 4), ["a", "", "c", "x"]);
});

// ------------------------------------------------- a C-quoted name opening U+FEFF

// The quoted rename/copy names carry no a/ or b/ prefix, so U+FEFF opens the
// decoded bytes: a BOM-eating decode would read a sibling's name. Built at
// runtime: no U+FEFF sits in this file's bytes.
test("a C-quoted name keeps a leading U+FEFF", () => {
  const bom = String.fromCharCode(0xfeff);
  const forms = [
    // core.quotePath's octal escapes of U+FEFF's UTF-8 bytes.
    ["octal escapes", "\\357\\273\\277", "", ""],
    // A raw U+FEFF, quoted because a tab elsewhere in the name forces it.
    ["a raw U+FEFF", bom, "\\t", "\t"],
  ];
  for (const [form, lead, escaped, raw] of forms) {
    const oldName = `${lead}old${escaped}.png`;
    const newName = `${lead}new${escaped}.png`;
    const oldPath = `${bom}old${raw}.png`;
    const newPath = `${bom}new${raw}.png`;
    const renamed = `diff --git "a/${oldName}" "b/${newName}"\nsimilarity index 90%\nrename from "${oldName}"\nrename to "${newName}"\n`;
    assert.equal(sectionOldPath(renamed), oldPath, `rename source, ${form}`);
    assert.equal(sectionFilePath(renamed), newPath, `rename destination, ${form}`);
    const edited = `${renamed}index 1111111..2222222 100644\nBinary files "a/${oldName}" and "b/${newName}" differ\n`;
    assert.equal(sectionOldPath(edited), oldPath, `edited rename source, ${form}`);
    const plus = `diff --git "a/${newName}" "b/${newName}"\nindex 1111111..2222222 100644\n--- "a/${newName}"\n+++ "b/${newName}"\n@@ -1 +1 @@\n-a\n+b\n`;
    assert.equal(sectionFilePath(plus), newPath, `+++ name, ${form}`);
    const plusRename = `diff --git "a/${oldName}" "b/${newName}"\n--- "a/${oldName}"\n+++ "b/${newName}"\n`;
    assert.equal(sectionOldPath(plusRename), oldPath, `--- source, ${form}`);
  }
});

// A forge host's text arm: hunk-match refuses a new file's base listing.
test("hunk-match refuses a directory listing as a new file's old side", () => {
  const added = "diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1,2 @@\n+a\n+b\n";
  assert.equal(hunksMatchContent(added, "tree base:x\n\na.txt\n", "a\nb\n"), false);
  assert.equal(hunksMatchContent(added, "", "a\nb\n"), true);
  const deleted = "diff --git a/x b/x\ndeleted file mode 100644\n--- a/x\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n";
  assert.equal(hunksMatchContent(deleted, "a\nb\n", "tree head:x\n\na.txt\n"), false);
  assert.equal(hunksMatchContent(deleted, "a\nb\n", ""), true);
});

// ---------------------------------------------------------- sectionOldPath (---)

test("sectionOldPath: a body-withheld rename reads its source from the --- line", () => {
  const rows = [
    ["plain", "diff --git a/old.svg b/new.svg\n--- a/old.svg\n+++ b/new.svg\n", "old.svg"],
    [
      "C-quoted",
      'diff --git "a/caf\\303\\251.svg" b/new.svg\n--- "a/caf\\303\\251.svg"\n+++ b/new.svg\n',
      `caf${String.fromCharCode(0xe9)}.svg`,
    ],
    [
      "a space, with git's trailing TAB",
      "diff --git a/my old.svg b/new.svg\n--- a/my old.svg\t\n+++ b/new.svg\t\n",
      "my old.svg",
    ],
    [
      "a space, without a TAB",
      "diff --git a/my old.svg b/new.svg\n--- a/my old.svg\n+++ b/new.svg\n",
      "my old.svg",
    ],
    [
      "CRLF lines",
      "diff --git a/old.svg b/new.svg\r\n--- a/old.svg\r\n+++ b/new.svg\r\n",
      "old.svg",
    ],
    [
      "a hunk after the header",
      "diff --git a/old b/new\n--- a/old\n+++ b/new\n@@ -1 +1 @@\n-a\n+b\n",
      "old",
    ],
    // Not renames: the same path on both sides, or an absent side.
    ["unchanged path", "diff --git a/x.svg b/x.svg\n--- a/x.svg\n+++ b/x.svg\n", undefined],
    ["a new file", "diff --git a/n.svg b/n.svg\n--- /dev/null\n+++ b/n.svg\n", undefined],
    ["a deleted file", "diff --git a/d.svg b/d.svg\n--- a/d.svg\n+++ /dev/null\n", undefined],
    ["no a/ prefix", "diff --git a/o b/n\n--- o\n+++ b/n\n", undefined],
  ];
  for (const [name, section, want] of rows)
    assert.equal(sectionOldPath(section), want, name);
  // A git rename keeps reading its `rename from` line.
  assert.equal(
    sectionOldPath(
      "diff --git a/old.txt b/x\nrename from old.txt\nrename to x\n--- a/decoy\n+++ b/x\n",
    ),
    "old.txt",
  );
});

// A BOM file: the patch carries U+FEFF at the start of new-side line 1, and a
// U+FEFF that opens line 2 is content (the decoy). Built at runtime: no BOM
// sits in this file's bytes.
const BOM = String.fromCharCode(0xfeff);
const BOM_NEW = `${BOM}a\n${BOM}b\nc\n`;
const BOM_HUNK = `@@ -1,3 +1,3 @@\n ${BOM}a\n-${BOM}old\n+${BOM}b\n c`;
const BOM_SECTION = `diff --git a/f b/f\n--- a/f\n+++ b/f\n${BOM_HUNK}\n`;

/** replace_file_lines (git/ops.rs) strips one leading BOM before it splits. */
function backendLines(raw) {
  return splitLineEndings(raw.startsWith(BOM) ? raw.slice(1) : raw);
}

test("Apply's expected lines drop the BOM only from line 1, as the backend reads it", () => {
  const { parseHunk, recoverOriginals } = loadThreadWalks();
  const want = backendLines(BOM_NEW);
  assert.deepEqual(want, ["a", `${BOM}b`, "c"]);
  for (const [from, to] of [
    [1, 2],
    [2, 3],
  ]) {
    const expected = { lines: want.slice(from - 1, to), startLine: from };
    const thread = { line: to, startLine: from };
    assert.deepEqual(
      recoverOriginals(thread, parseHunk(BOM_HUNK), undefined, "github"),
      expected,
      `github ${from}-${to}`,
    );
    const hunk = synthesizeThreadHunk(BOM_SECTION, thread);
    assert.deepEqual(
      recoverOriginals(thread, parseHunk(hunk), { above: to - from, below: 0 }, "gitlab"),
      expected,
      `gitlab ${from}-${to}`,
    );
    assert.deepEqual(
      recoverOriginals(thread, parseHunk(hunk), undefined, "bitbucket"),
      expected,
      `bitbucket ${from}-${to}`,
    );
  }
});

test("the suggestion pre-fill drops the BOM only from line 1", () => {
  assert.deepEqual(extractNewSideLines(BOM_SECTION, 1, 2), ["a", `${BOM}b`]);
  assert.deepEqual(extractNewSideLines(BOM_SECTION, 2, 3), [`${BOM}b`, "c"]);
});

// ------------------------------------------------- request decoding and labels

const cc = (...codes) => String.fromCharCode(...codes);

test("the strict decoder reads git's nine named escapes and three-digit octals", () => {
  const rows = [
    ['"a\\tb"', `a${cc(9)}b`],
    ['"\\a\\b\\f\\n\\r\\t\\v\\"\\\\"', cc(7, 8, 12, 10, 13, 9, 11, 34, 92)],
    ['"\\101"', "A"],
    ['"caf\\303\\251.txt"', "café.txt"],
    ['"\\357\\273\\277lead.txt"', `${cc(0xfeff)}lead.txt`],
    [
      `"${String.fromCodePoint(0x1f600)}\\t"`,
      `${String.fromCodePoint(0x1f600)}${cc(9)}`,
    ],
    ['""', ""],
  ];
  for (const [request, name] of rows) {
    assert.equal(decodeQuotedPath(request), name, request);
    assert.equal(resolveRequestedPath(request), name, request);
  }
});

test("the strict decoder leaves every other spelling literal", () => {
  const literal = [
    '"\\401"',
    '"\\1"',
    '"\\12"',
    '"\\q"',
    '"a\\"',
    '"a"b"',
    '"\\000"',
    '"\\377"',
    '"',
    '"abc',
    'abc"',
    "a\\tb",
    "src/caf\\303\\251.txt",
  ];
  for (const request of literal) {
    assert.equal(decodeQuotedPath(request), undefined, request);
    assert.equal(resolveRequestedPath(request), request, request);
  }
});

test("git's quoting escapes quotes, backslashes and controls and keeps the rest raw", () => {
  const rows = [
    ['a"b\\c', '"a\\"b\\\\c"'],
    [cc(7, 8, 9, 10, 11, 12, 13), '"\\a\\b\\t\\n\\v\\f\\r"'],
    [`x${cc(1)}y${cc(27)}z${cc(127)}`, '"x\\001y\\033z\\177"'],
    ["café ü.txt", '"café ü.txt"'],
  ];
  for (const [name, quoted] of rows)
    assert.equal(quoteCStyle(name), quoted, name);
});

test("a quoted name decodes back to itself unless it holds a NUL", () => {
  const names = [
    '"q"',
    'in"ner.txt',
    "back\\slash.txt",
    `t${cc(9)}ab.txt`,
    `new${cc(10)}line.txt`,
    `${cc(0xfeff)}lead.txt`,
    `del${cc(127)}.txt`,
    "café.txt",
  ];
  for (const name of names)
    assert.equal(decodeQuotedPath(quoteCStyle(name)), name, name);
  assert.equal(decodeQuotedPath(quoteCStyle(`a${cc(0)}b`)), undefined);
});

test("a section's label is its decoded name, quoted only when quote-led, holding a control or blank", () => {
  const rows = [
    ["diff --git a/x.txt b/x.txt\n--- a/x.txt\n+++ b/x.txt\n", "x.txt"],
    [
      'diff --git "a/\\"q\\"" "b/\\"q\\""\nnew file mode 100644\n--- /dev/null\n+++ "b/\\"q\\""\n',
      '"\\"q\\""',
    ],
    [
      'diff --git "a/in\\"ner.txt" "b/in\\"ner.txt"\n--- "a/in\\"ner.txt"\n+++ "b/in\\"ner.txt"\n',
      'in"ner.txt',
    ],
    [
      'diff --git "a/t\\tab.txt" "b/t\\tab.txt"\n--- "a/t\\tab.txt"\n+++ "b/t\\tab.txt"\n',
      '"t\\tab.txt"',
    ],
    [
      'diff --git "a/back\\\\slash.txt" "b/back\\\\slash.txt"\n--- "a/back\\\\slash.txt"\n+++ "b/back\\\\slash.txt"\n',
      "back\\slash.txt",
    ],
    [
      "diff --git a/p b/n.txt b/p b/n.txt\nsimilarity index 100%\nrename from p b/n.txt b/p\nrename to n.txt\n",
      "n.txt",
    ],
    [
      "diff --git a/p b/n.txt b/p b/n.txt\nnew file mode 100644\n--- /dev/null\n+++ b/p b/n.txt\t\n",
      "p b/n.txt",
    ],
    [
      "diff --git a/cut/old name.txt b/cut/new.txt\nsimilarity index 90%\n",
      "cut/new.txt",
    ],
    // git's own output for files named one and two spaces: a blank name is
    // quoted, since the path tools refuse a blank request.
    [
      "diff --git a/  b/ \nnew file mode 100644\nindex 0000000..587be6b\n--- /dev/null\n+++ b/ \t\n@@ -0,0 +1 @@\n+x\n",
      '" "',
    ],
    [
      "diff --git a/   b/  \nnew file mode 100644\nindex 0000000..975fbec\n--- /dev/null\n+++ b/  \t\n@@ -0,0 +1 @@\n+y\n",
      '"  "',
    ],
    // Only a wholly blank name is quoted: one led by a space stays raw.
    [
      "diff --git a/ lead.txt b/ lead.txt\n--- a/ lead.txt\t\n+++ b/ lead.txt\t\n",
      " lead.txt",
    ],
    ["diff --git nonsense\n", undefined],
  ];
  for (const [section, label] of rows)
    assert.equal(markerLabel(section), label, section);
});

test("a name's label is the name raw unless it needs git's quoting", () => {
  const rows = [
    ["a.txt", "a.txt"],
    ["café.txt", "café.txt"],
    [" lead.txt", " lead.txt"],
    ["old\\name", "old\\name"],
    ['"all"', '"\\"all\\""'],
    ["t\tb.txt", '"t\\tb.txt"'],
    ["del\x7f.txt", '"del\\177.txt"'],
    [" ", '" "'],
  ];
  for (const [name, label] of rows)
    assert.equal(nameLabel(name), label, JSON.stringify(name));
});

test("a blank name's quoted label resolves back to the name", () => {
  for (const name of [" ", "  "])
    assert.equal(decodeQuotedPath(quoteCStyle(name)), name);
});

test("a section's names are its file and, for a rename, its old name", () => {
  assert.deepEqual(
    sectionNames(
      "diff --git a/p b/n.txt b/p b/n.txt\nsimilarity index 100%\nrename from p b/n.txt b/p\nrename to n.txt\n",
    ),
    { file: "n.txt", old: "p b/n.txt b/p" },
  );
  assert.deepEqual(sectionNames("diff --git a/x.txt b/x.txt\n"), {
    file: "x.txt",
    old: undefined,
  });
  assert.deepEqual(sectionNames("diff --git nonsense\n"), {
    file: undefined,
    old: undefined,
  });
});

// The case file's `cuts` texts, each joined with no final LF, as the forge read
// limit leaves one; read_forge.rs and generate.rs read the same rows.
const CASE_FILE = "../src-tauri/src/mcp_server/pr_diff_path_cases.json";
const CUTS = JSON.parse(
  readFileSync(new URL(CASE_FILE, import.meta.url), "utf8"),
).cuts;

test("a cut final line names no file row and keys no section", () => {
  assert.equal(CUTS.length, 18);
  for (const cut of CUTS) {
    const text = cut.diff.join("\n");
    const files = cut.sections.flatMap((row) => row.file ?? []);
    assert.deepEqual(
      diffSectionStats(text).map((s) => s.path),
      files,
      text,
    );
    // A Map key per name: parts sharing one (a U+FFFD decode) share a key.
    assert.deepEqual(
      [...splitUnifiedDiff(text).keys()],
      [...new Set(files)],
      text,
    );
    assert.deepEqual(
      text
        .split(DIFF_SECTION_BOUNDARY)
        .map((part) => sectionOldPath(part) ?? null),
      cut.sections.map((row) => row.old),
      text,
    );
  }
});

test("a final line ended by LF is still a name source", () => {
  for (const cut of CUTS) {
    const whole = `${cut.diff.join("\n")}\n`;
    assert.deepEqual(
      whole.split(DIFF_SECTION_BOUNDARY).map((part) => {
        const { file, old } = sectionNames(part);
        return { file: file ?? null, old: old ?? null };
      }),
      cut.restored,
      whole,
    );
  }
  assert.equal(sectionFilePath("diff --git a/x.txt b/x.txt\n"), "x.txt");
  assert.equal(sectionFilePath("diff --git a/x.txt b/x.txt"), undefined);
});
