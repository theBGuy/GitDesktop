// Pins the stage-over-markers prompt that Mark resolved and every generic stage
// route share: one file reads as Mark resolved always has, a bulk action never
// titles itself after one file, and a file whose markers couldn't be read is
// hedged ("possible", "any") rather than asserted, naming its refusal (binary,
// too large) when the caller knows it, and a set of binary files alone asks
// about the files as they are on disk, with no claim about markers. Also pins the
// prompt Continue asks before it skips a cherry-pick with nothing staged, and what
// Abort's question says about the other edits that go with it.
//
// The import reaches straight into `src/` under Node's type stripping, so
// `conflict-confirms.ts` must stay free of runtime and aliased imports.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  abortLossesCopy,
  markerStagePrompt,
  skipPickPrompt,
} from "../src/features/repository/conflict-confirms.ts";

const marked = (name) => ({ name, unchecked: false });
const unchecked = (name) => ({ name, unchecked: true });
const binary = (name) => ({ name, unchecked: true, cause: "binary" });
const tooLarge = (name) => ({ name, unchecked: true, cause: "tooLarge" });

test("one marked file reads exactly as Mark resolved's prompt", () => {
  assert.deepEqual(markerStagePrompt([marked("a.ts")], false), {
    title: "Stage a.ts with conflict markers?",
    body: "a.ts still has conflict markers. Staging it marks the conflict resolved with the markers in the file, and they'll be committed unless you remove them first.",
    confirmLabel: "Stage anyway",
    confirmVariant: "destructive",
  });
});

test("a bulk action with one flagged file keeps the generic title", () => {
  const prompt = markerStagePrompt([marked("a.ts")], true);
  assert.equal(prompt.title, "Stage files with conflict markers?");
  assert.equal(
    prompt.body,
    "a.ts still has conflict markers. Staging it marks the conflict resolved with the markers in the file, and they'll be committed unless you remove them first.",
  );
});

test("an unreadable file is hedged, never asserted to hold markers", () => {
  assert.deepEqual(markerStagePrompt([unchecked("big.lock")], false), {
    title: "Stage big.lock with possible conflict markers?",
    body: "big.lock couldn't be checked for conflict markers. Staging it marks the conflict resolved with any markers in the file, and they'll be committed unless you remove them first.",
    confirmLabel: "Stage anyway",
    confirmVariant: "destructive",
  });
});

test("a binary file alone asks about the file, never about markers", () => {
  assert.deepEqual(markerStagePrompt([binary("logo.png")], false), {
    title: "Stage logo.png as it is on disk?",
    body: "logo.png looks like a binary file, so GitDesktop can't merge it or check what it holds. Staging it marks the conflict resolved with the file exactly as it is on disk now.",
    confirmLabel: "Stage anyway",
    confirmVariant: "destructive",
  });
});

test("a bulk action with one binary file keeps a singular generic title", () => {
  const prompt = markerStagePrompt([binary("logo.png")], true);
  assert.equal(prompt.title, "Stage a binary file as it is on disk?");
  assert.equal(
    prompt.body,
    "logo.png looks like a binary file, so GitDesktop can't merge it or check what it holds. Staging it marks the conflict resolved with the file exactly as it is on disk now.",
  );
});

test("several binary files read as one group", () => {
  assert.deepEqual(
    markerStagePrompt([binary("a.png"), binary("b.png")], false),
    {
      title: "Stage binary files as they are on disk?",
      body: "a.png, b.png look like binary files, so GitDesktop can't merge them or check what they hold. Staging them marks those conflicts resolved with the files exactly as they are on disk now.",
      confirmLabel: "Stage anyway",
      confirmVariant: "destructive",
    },
  );
});

test("a binary file beside a marked one keeps the marker prompt", () => {
  const prompt = markerStagePrompt([binary("logo.png"), marked("a.ts")], true);
  assert.equal(prompt.title, "Stage files with possible conflict markers?");
  assert.equal(
    prompt.body,
    "a.ts still has conflict markers. logo.png looks like a binary file, so it wasn't checked for conflict markers. Staging them marks those conflicts resolved with any markers in the files, and they'll be committed unless you remove them first.",
  );
});

test("a too-large file says why it wasn't checked", () => {
  assert.deepEqual(markerStagePrompt([tooLarge("big.lock")], false), {
    title: "Stage big.lock with possible conflict markers?",
    body: "big.lock is too large to read here, so it wasn't checked for conflict markers. Staging it marks the conflict resolved with any markers in the file, and they'll be committed unless you remove them first.",
    confirmLabel: "Stage anyway",
    confirmVariant: "destructive",
  });
});

test("a mixed set orders marked, binary, too large, then uncaused", () => {
  const prompt = markerStagePrompt(
    [
      unchecked("odd.txt"),
      tooLarge("big.lock"),
      binary("a.png"),
      marked("a.ts"),
      tooLarge("huge.json"),
      binary("b.png"),
    ],
    true,
  );
  assert.equal(prompt.title, "Stage files with possible conflict markers?");
  assert.equal(
    prompt.body,
    "a.ts still has conflict markers. a.png, b.png look like binary files, so they weren't checked for conflict markers. big.lock, huge.json are too large to read here, so they weren't checked for conflict markers. odd.txt couldn't be checked for conflict markers. Staging them marks those conflicts resolved with any markers in the files, and they'll be committed unless you remove them first.",
  );
});

test("an uncaused unreadable file keeps the generic sentence word for word", () => {
  const prompt = markerStagePrompt(
    [unchecked("x.bin"), unchecked("y.bin")],
    true,
  );
  assert.equal(
    prompt.body,
    "x.bin, y.bin couldn't be checked for conflict markers. Staging them marks those conflicts resolved with any markers in the files, and they'll be committed unless you remove them first.",
  );
});

test("a mixed set names both groups and pluralizes the consequence", () => {
  const prompt = markerStagePrompt(
    [marked("a.ts"), unchecked("img.png"), marked("b.ts")],
    true,
  );
  assert.equal(prompt.title, "Stage files with possible conflict markers?");
  assert.equal(
    prompt.body,
    "a.ts, b.ts still have conflict markers. img.png couldn't be checked for conflict markers. Staging them marks those conflicts resolved with any markers in the files, and they'll be committed unless you remove them first.",
  );
});

test("more than three flagged files collapse to a count", () => {
  const prompt = markerStagePrompt(
    ["a", "b", "c", "d"].map((n) => marked(`${n}.ts`)),
    true,
  );
  assert.equal(prompt.title, "Stage files with conflict markers?");
  assert.ok(
    prompt.body.startsWith("4 files still have conflict markers. Staging them"),
    prompt.body,
  );
});

test("three flagged files are still named", () => {
  const prompt = markerStagePrompt(
    ["a", "b", "c"].map((n) => marked(`${n}.ts`)),
    true,
  );
  assert.ok(
    prompt.body.startsWith("a.ts, b.ts, c.ts still have conflict markers."),
    prompt.body,
  );
});

const SKIP_LEAD = "Nothing is staged, so there's nothing to commit.";
const SKIP_TAIL =
  "If you skip it, your files stay as they are, but the original commit's message and author aren't used.";
const stageFirst = (which) =>
  `${SKIP_LEAD} If the changes in ${which} belong to this cherry-pick, go back and stage them first. ${SKIP_TAIL}`;

test("the skip prompt names one file by its base name", () => {
  assert.deepEqual(skipPickPrompt(["src/lib/a.txt"]), {
    title: "Skip the cherry-pick?",
    body: stageFirst("a.txt"),
    confirmLabel: "Skip cherry-pick",
    confirmVariant: "default",
    cancelLabel: "Go back",
  });
});

for (const [name, paths, which] of [
  ["two files", ["a.txt", "src/b.txt"], "a.txt and b.txt"],
  ["three files", ["a.txt", "b.txt", "c.txt"], "a.txt, b.txt and c.txt"],
  ["four files as a count", ["a", "b", "c", "d"], "4 files"],
  ["five files as a count", ["a", "b", "c", "d", "e"], "5 files"],
  [
    "a count that holds an untracked folder",
    ["a", "b", "c", "new/"],
    "4 files or folders",
  ],
  [
    "twins by the folder that differs, the third file by its base name",
    ["src/a/index.ts", "src/b/index.ts", "src/c.ts"],
    "a/index.ts, b/index.ts and c.ts",
  ],
  [
    "twins whose nearest folders match too",
    ["x/lib/index.ts", "y/lib/index.ts"],
    "x/lib/index.ts and y/lib/index.ts",
  ],
  [
    "a twin at the repository's top",
    ["index.ts", "src/index.ts"],
    "index.ts and src/index.ts",
  ],
  ["an untracked folder", ["src/new/"], "new/"],
]) {
  test(`the skip prompt names ${name}`, () => {
    assert.equal(skipPickPrompt(paths).body, stageFirst(which));
  });
}

test("the skip prompt names no file when none could be read", () => {
  assert.equal(
    skipPickPrompt([]).body,
    `${SKIP_LEAD} If you have unstaged changes that belong to this cherry-pick, go back and stage them first. ${SKIP_TAIL}`,
  );
});

test("Abort counts the files it names and says how to keep them", () => {
  const paths = ["a", "b", "c"];
  const one = "Your other changes in this file will be lost too:";
  const many = "Your other changes in these 3 files will be lost too:";
  for (const [keep, single, several] of [
    [
      "unstage",
      "To keep them, go back and unstage the file first.",
      "To keep them, go back and unstage these files first.",
    ],
    [
      "copy",
      "To keep them, go back and copy the file somewhere else first.",
      "To keep them, go back and copy these files somewhere else first.",
    ],
    ["nothing", null, null],
  ]) {
    assert.deepEqual(abortLossesCopy("merge", { paths: ["a"], keep }), {
      lead: one,
      keep: single,
    });
    assert.deepEqual(abortLossesCopy("merge", { paths, keep }), {
      lead: many,
      keep: several,
    });
  }
});

test("Abort adds nothing when no other edit would go", () => {
  for (const op of ["merge", "rebase", "cherry-pick", "revert"])
    assert.equal(abortLossesCopy(op, { paths: [], keep: "nothing" }), null);
});

test("Abort says that it couldn't check, by what each operation takes", () => {
  const unknown = { paths: null, keep: "nothing" };
  for (const op of ["merge", "cherry-pick", "revert"])
    assert.deepEqual(abortLossesCopy(op, unknown), {
      lead: `Couldn't check for other changes. If you staged any since the ${op} stopped, they'll be lost too.`,
      keep: null,
    });
  assert.deepEqual(abortLossesCopy("rebase", unknown), {
    lead: "Couldn't check for other changes. If you changed other files since the rebase stopped, those changes will be lost too.",
    keep: null,
  });
});
