// Pins the file list a PR prompt reads off the diff when the forge's file-list
// read came back empty: per-file counts from `diffSectionStats`, the disclosure
// both prompt builders append, and the gate the description generator shares.
// A non-empty list must render exactly as `assemble_pr_recipe` in generate.rs
// does, since the MCP twin's git lists never derive.
//
// `prompt.ts` imports extensionless and through `@/`, so the shared src hooks
// go in first and the imports are dynamic.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { installSrcHooks } from "./lib/src-import-hooks.mjs";

const hooks = installSrcHooks();
after(() => hooks.deregister());

const { binaryRowPaths, diffSectionStats, splitUnifiedDiff } = await import(
  "@/lib/git/diff-split"
);
const { forgeFileRows } = await import("@/lib/git/forge-file-rows");
const { buildPrPrompt, buildReviewPrompt, promptFileList } = await import(
  "@/lib/ai/prompt"
);

const DERIVED_LINE = "[file list derived from the diff]";

// Two edits (one with a `+++`/`---`-spelled hunk line each), a binary, a pure
// rename with no `+++` line, and a C-quoted non-ASCII path.
const DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,3 @@",
  " keep",
  "-old",
  "+new",
  "+++plus",
  "diff --git a/src/b.rs b/src/b.rs",
  "--- a/src/b.rs",
  "+++ b/src/b.rs",
  "@@ -1 +1 @@",
  "--- dashes",
  "+x",
  "diff --git a/img.png b/img.png",
  "index 3333333..4444444 100644",
  "Binary files a/img.png and b/img.png differ",
  "diff --git a/old.txt b/new.txt",
  "similarity index 100%",
  "rename from old.txt",
  "rename to new.txt",
  'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
  "new file mode 100644",
  "--- /dev/null",
  '+++ "b/caf\\303\\251.txt"',
  "@@ -0,0 +1 @@",
  "+hi",
  "",
].join("\n");

const EXPECTED = [
  { path: "src/a.ts", added: 2, deleted: 1, isBinary: false },
  { path: "src/b.rs", added: 1, deleted: 1, isBinary: false },
  { path: "img.png", added: 0, deleted: 0, isBinary: true },
  { path: "new.txt", added: 0, deleted: 0, isBinary: false },
  { path: "café.txt", added: 1, deleted: 0, isBinary: false },
];

const EXPECTED_SECTION = [
  "## Files changed",
  "src/a.ts +2 -1",
  "src/b.rs +1 -1",
  "img.png (binary)",
  "new.txt +0 -0",
  "café.txt +1 -0",
  DERIVED_LINE,
].join("\n");

const PR_BASE = {
  diffTruncated: false,
  commitSubjects: [],
  baseBranch: "main",
  headBranch: "feat",
  repoInstructions: null,
  globalInstructions: "",
  availableLabels: [],
};

const REVIEW_BASE = {
  title: "t",
  body: "",
  commitSubjects: [],
  diffTruncated: false,
};

/** The "## Files changed" section of a rendered prompt. */
function filesSection(prompt) {
  const start = prompt.indexOf("## Files changed");
  assert.ok(start >= 0, "prompt has no Files changed section");
  const end = prompt.indexOf("\n\n", start);
  return prompt.slice(start, end < 0 ? undefined : end);
}

test("diffSectionStats names every section and counts only hunk lines", () => {
  assert.deepEqual(diffSectionStats(DIFF), EXPECTED);
});

test("diffSectionStats reads a CRLF diff to the same list", () => {
  assert.deepEqual(diffSectionStats(DIFF.replaceAll("\n", "\r\n")), EXPECTED);
});

test("an unkeyable or non-string input never blanks the rest", () => {
  const withJunk = `diff --git garbage\n+x\n${DIFF}diff --git nonsense\n`;
  assert.deepEqual(diffSectionStats(withJunk), EXPECTED);
  assert.deepEqual(diffSectionStats(undefined), []);
  assert.deepEqual(diffSectionStats(""), []);
});

test("promptFileList derives only for an empty list beside a non-empty diff", () => {
  assert.deepEqual(promptFileList([], DIFF), {
    files: EXPECTED,
    derived: true,
  });
  // A genuinely empty diff keeps the description generator's refusal.
  assert.deepEqual(promptFileList([], ""), { files: [], derived: false });
  assert.deepEqual(promptFileList([], " \n"), { files: [], derived: false });
  const listed = [{ path: "x", added: 1, deleted: 0, isBinary: false }];
  assert.deepEqual(promptFileList(listed, DIFF), {
    files: listed,
    derived: false,
  });
});

test("both prompt builders list derived files under the same disclosure", () => {
  const pr = buildPrPrompt({ ...PR_BASE, diffText: DIFF, files: [] }).prompt;
  const review = buildReviewPrompt(
    { ...REVIEW_BASE, diffText: DIFF, files: [] },
    "general",
  ).prompt;
  assert.equal(filesSection(pr), EXPECTED_SECTION);
  assert.equal(filesSection(review), EXPECTED_SECTION);
});

test("the ignore-rules line still follows a derived list", () => {
  const pr = buildPrPrompt({
    ...PR_BASE,
    diffText: DIFF,
    files: [],
    excludedFiles: 2,
  }).prompt;
  assert.equal(
    filesSection(pr),
    `${EXPECTED_SECTION}\n[2 additional changed file(s) hidden by the user's AI ignore rules]`,
  );
});

test("an empty list beside an empty diff still renders (none)", () => {
  const pr = buildPrPrompt({ ...PR_BASE, diffText: "", files: [] }).prompt;
  const review = buildReviewPrompt(
    { ...REVIEW_BASE, diffText: "", files: [] },
    "general",
  ).prompt;
  assert.equal(filesSection(pr), "## Files changed\n(none)");
  assert.equal(filesSection(review), "## Files changed\n(none)");
});

// The Rust files section, pinned as whitespace-collapsed source text before its
// test module, with the TS side rendered for real against the same list.
const RUST_PR_FILES_SECTION =
  'let mut files_section = format!( "## Files changed\\n{}", if file_summary.is_empty() { "(none)" } else { &file_summary } );';
const RUST_FILE_SUMMARY_LINE =
  'if f.is_binary { format!("{} (binary)", f.path) } else { format!("{} +{} -{}", f.path, f.added, f.deleted) }';

test("a listed PR file section matches generate.rs and never discloses", () => {
  const raw = readFileSync(
    resolve(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "src-tauri/src/mcp_server/generate.rs",
    ),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const testsAt = raw.indexOf("\n#[cfg(test)]\nmod tests");
  assert.ok(testsAt > 0, "generate.rs test module marker not found");
  const source = raw.slice(0, testsAt);
  const recipeAt = source.indexOf("fn assemble_pr_recipe(");
  assert.ok(recipeAt > 0, "assemble_pr_recipe not found");
  const recipe = source.slice(recipeAt, source.indexOf("\nfn ", recipeAt + 1));
  assert.ok(
    recipe.replace(/\s+/g, " ").includes(RUST_PR_FILES_SECTION),
    "generate.rs PR files section drifted from its pinned format",
  );
  assert.ok(
    source.replace(/\s+/g, " ").includes(RUST_FILE_SUMMARY_LINE),
    "generate.rs file summary line drifted from its pinned format",
  );
  const files = [
    { path: "x.rs", added: 3, deleted: 1, isBinary: false },
    { path: "y.png", added: 0, deleted: 0, isBinary: true },
  ];
  const pr = buildPrPrompt({ ...PR_BASE, diffText: DIFF, files }).prompt;
  assert.equal(
    filesSection(pr),
    "## Files changed\nx.rs +3 -1\ny.png (binary)",
  );
});

// The forge's files read failed or capped: a partial list says so, an empty one
// says unavailable, and the flag changes nothing when unset or when derived.
const PARTIAL_LINE =
  "[file list may be incomplete — the diff is authoritative]";
const UNAVAILABLE_LINE = "[file list unavailable — the diff is authoritative]";

/** The Files changed section from both builders, which must agree. */
function bothFilesSections(
  diffText,
  files,
  filesUnknown,
  provider,
  diffTruncated = false,
) {
  const input = { diffText, files, filesUnknown, provider, diffTruncated };
  const pr = buildPrPrompt({ ...PR_BASE, ...input });
  const review = buildReviewPrompt({ ...REVIEW_BASE, ...input }, "general");
  const fromPr = filesSection(pr.prompt);
  assert.equal(filesSection(review.prompt), fromPr);
  return fromPr;
}

test("filesUnknown absent or false renders byte-identically", () => {
  const files = [{ path: "x.rs", added: 3, deleted: 1, isBinary: false }];
  for (const unknown of [undefined, false]) {
    for (const provider of [undefined, "gitlab"]) {
      assert.equal(
        bothFilesSections(DIFF, [], unknown, provider),
        EXPECTED_SECTION,
      );
      assert.equal(
        bothFilesSections(DIFF, files, unknown, provider),
        "## Files changed\nx.rs +3 -1",
      );
      assert.equal(
        bothFilesSections("", [], unknown, provider),
        "## Files changed\n(none)",
      );
    }
  }
});

test("filesUnknown discloses a partial or unavailable list in both builders", () => {
  const files = [{ path: "x.rs", added: 3, deleted: 1, isBinary: false }];
  assert.equal(
    bothFilesSections(DIFF, files, true),
    `## Files changed\nx.rs +3 -1\n${PARTIAL_LINE}`,
  );
  assert.equal(
    bothFilesSections("", [], true),
    `## Files changed\n(none)\n${UNAVAILABLE_LINE}`,
  );
  // A derived list is whole from the diff, so it keeps its own single line.
  assert.equal(bothFilesSections(DIFF, [], true), EXPECTED_SECTION);
});

test("GitLab unknown listed, empty and derived files disclose the shared diff limit in both builders", () => {
  const disclosure =
    "[GitLab's changes limit applies to the file list and diff; both may be incomplete]";
  const files = [{ path: "x.rs", added: 3, deleted: 1, isBinary: false }];
  for (const [diff, list, expected] of [
    [DIFF, files, `## Files changed\nx.rs +3 -1\n${disclosure}`],
    ["", [], `## Files changed\n(none)\n${disclosure}`],
    [DIFF, [], EXPECTED_SECTION.replace(DERIVED_LINE, disclosure)],
  ]) {
    const section = bothFilesSections(diff, list, true, "gitlab");
    assert.equal(section, expected);
    assert.ok(!section.includes("diff is authoritative"), section);
  }
});

test("GitHub, Bitbucket and absent-provider unknown file sections stay byte-identical", () => {
  const files = [{ path: "x.rs", added: 3, deleted: 1, isBinary: false }];
  for (const provider of ["github", "bitbucket", undefined]) {
    assert.equal(
      bothFilesSections(DIFF, files, true, provider),
      `## Files changed\nx.rs +3 -1\n${PARTIAL_LINE}`,
    );
    assert.equal(
      bothFilesSections("", [], true, provider),
      `## Files changed\n(none)\n${UNAVAILABLE_LINE}`,
    );
    assert.equal(bothFilesSections(DIFF, [], true, provider), EXPECTED_SECTION);
  }
});

// A cut diff can't stand in for a partial list, so the line says it was cut,
// on every provider and in place of GitLab's own line.
const CUT_PARTIAL_LINE =
  "[file list may be incomplete, and the diff below was cut short — a changed file may appear in neither]";
const CUT_UNAVAILABLE_LINE =
  "[file list unavailable, and the diff below was cut short — files past the cut are named nowhere in this prompt]";

test("an unknown list beside a cut diff says the diff was cut in both builders", () => {
  const files = [{ path: "x.rs", added: 3, deleted: 1, isBinary: false }];
  for (const provider of ["github", "bitbucket", undefined, "gitlab"]) {
    for (const [diff, list, expected] of [
      [DIFF, files, `## Files changed\nx.rs +3 -1\n${CUT_PARTIAL_LINE}`],
      ["", [], `## Files changed\n(none)\n${CUT_UNAVAILABLE_LINE}`],
      [DIFF, [], EXPECTED_SECTION.replace(DERIVED_LINE, CUT_PARTIAL_LINE)],
    ]) {
      const section = bothFilesSections(diff, list, true, provider, true);
      assert.equal(section, expected);
      assert.ok(!section.includes("diff is authoritative"), section);
      assert.ok(!section.includes("GitLab's changes limit"), section);
    }
  }
});

test("a known list beside a cut diff renders as it does beside an uncut one", () => {
  const files = [{ path: "x.rs", added: 3, deleted: 1, isBinary: false }];
  for (const provider of ["github", "bitbucket", undefined, "gitlab"]) {
    for (const [diff, list] of [
      [DIFF, files],
      [DIFF, []],
      ["", []],
    ]) {
      assert.equal(
        bothFilesSections(diff, list, false, provider, true),
        bothFilesSections(diff, list, false, provider, false),
      );
    }
  }
});

test("the review prompt's unknown commit list says when the diff was cut", () => {
  const commits = (commitSubjects, diffTruncated) => {
    const { prompt } = buildReviewPrompt(
      {
        ...REVIEW_BASE,
        diffText: DIFF,
        files: [],
        commitSubjects,
        commitsUnknown: true,
        diffTruncated,
      },
      "general",
    );
    const start = prompt.indexOf("## Commits");
    assert.ok(start >= 0, "prompt has no Commits section");
    return prompt.slice(start, prompt.indexOf("\n\n", start));
  };
  assert.equal(
    commits(["a"], true),
    "## Commits\n- a\n[commit list may be incomplete, and the diff below was cut short]",
  );
  assert.equal(
    commits([], true),
    "## Commits\n[commit list unavailable, and the diff below was cut short]",
  );
  assert.equal(
    commits(["a"], false),
    "## Commits\n- a\n[commit list may be incomplete — the diff is authoritative]",
  );
  assert.equal(
    commits([], false),
    "## Commits\n[commit list unavailable — the diff is authoritative]",
  );
});

// The generator's cut note promises full coverage from its lists only while
// neither may be partial; with neither flag it stays the generate.rs twin's.
const PR_NOTE_COMPLETE =
  "[diff truncated — Rely on the commit list and file summary above for full coverage.]";
const PR_NOTE_PARTIAL =
  "[diff truncated — The commit list and file summary above may name changes the diff leaves out, though they may be incomplete too.]";

test("the PR generator's cut note promises full coverage only from complete lists", () => {
  const rust = readFileSync(
    resolve(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "src-tauri/src/mcp_server/generate.rs",
    ),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const testsAt = rust.indexOf("\n#[cfg(test)]\nmod tests");
  assert.ok(testsAt > 0, "generate.rs test module marker not found");
  assert.ok(
    rust.slice(0, testsAt).includes(`"\\n${PR_NOTE_COMPLETE}"`),
    "generate.rs cut note drifted from its pinned text",
  );
  const note = (flags) =>
    buildPrPrompt({
      ...PR_BASE,
      diffText: DIFF,
      files: [],
      diffTruncated: true,
      ...flags,
    }).prompt;
  for (const flags of [{}, { filesUnknown: false, commitsUnknown: false }]) {
    const prompt = note(flags);
    assert.ok(prompt.includes(`\n${PR_NOTE_COMPLETE}`), prompt);
    assert.ok(!prompt.includes(PR_NOTE_PARTIAL), prompt);
  }
  for (const flags of [
    { filesUnknown: true },
    { commitsUnknown: true },
    { filesUnknown: true, commitsUnknown: true },
  ]) {
    const prompt = note(flags);
    assert.ok(prompt.includes(`\n${PR_NOTE_PARTIAL}`), prompt);
    assert.ok(!prompt.includes("full coverage"), prompt);
  }
});

/** The truncation note of a review prompt over a cut diff. */
function reviewCutNote(input) {
  const { prompt } = buildReviewPrompt(
    { ...REVIEW_BASE, diffTruncated: true, ...input },
    "general",
  );
  const start = prompt.indexOf("\n[diff truncated");
  assert.ok(start >= 0, "prompt has no truncation note");
  return prompt.slice(start + 1, prompt.indexOf("]\n", start) + 1);
}

const row = (path) => ({ path, added: 1, deleted: 0, isBinary: false });

test("a cut review note names the listed files the diff has no section for", () => {
  // Every listed file has a section, by either of its names: nothing to name.
  const shown = [row("src/a.ts"), row("old.txt"), row("img.png")];
  const quiet = reviewCutNote({ diffText: DIFF, files: shown });
  assert.ok(!quiet.includes("no section"), quiet);
  assert.equal(
    reviewCutNote({ diffText: DIFF, files: [] }),
    reviewCutNote({ diffText: DIFF, files: shown }),
  );
  // A few: named in list order, a quoted name labelled as the markers print it.
  assert.ok(
    reviewCutNote({
      diffText: DIFF,
      files: [row("src/a.ts"), row("src/payment.ts"), row('"q"')],
    }).startsWith(
      '[diff truncated — 2 listed file(s) have no section in the diff: src/payment.ts, "\\"q\\"". ',
    ),
  );
});

test("a cut review note caps the names it gives", () => {
  const files = Array.from({ length: 23 }, (_, i) => row(`gone/${i}.ts`));
  const names = files
    .slice(0, 20)
    .map((f) => f.path)
    .join(", ");
  assert.ok(
    reviewCutNote({ diffText: DIFF, files }).startsWith(
      `[diff truncated — 23 listed file(s) have no section in the diff; the first 20: ${names}, and 3 more. `,
    ),
  );
  const atCap = files.slice(0, 20);
  assert.ok(
    reviewCutNote({ diffText: DIFF, files: atCap }).startsWith(
      `[diff truncated — 20 listed file(s) have no section in the diff: ${names}. `,
    ),
  );
});

test("a cut review note never names a file the budget left out twice", () => {
  // A lockfile the budget drops has a section, so only the omission names it.
  const lock = `diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\n--- a/pnpm-lock.yaml\n+++ b/pnpm-lock.yaml\n@@ -1 +1,40 @@\n-a\n${"+b\n".repeat(40)}`;
  const note = reviewCutNote({
    diffText: DIFF + lock,
    files: [row("src/a.ts"), row("pnpm-lock.yaml"), row("gone.ts")],
    budgetProfile: { diffCharBudget: DIFF.length },
  });
  assert.ok(
    note.startsWith(
      "[diff truncated — 1 file(s) omitted: pnpm-lock.yaml. 1 listed file(s) have no section in the diff: gone.ts. ",
    ),
    note,
  );
  assert.equal(note.split("pnpm-lock.yaml").length, 2, note);
});

const DELTA_HEADER = "## Changes since that review";

/** The delta section of a review prompt built over a prior review whose delta
 *  computed ("ok"), with `delta` layered on top. */
function deltaSection(delta) {
  const { prompt } = buildReviewPrompt(
    {
      ...REVIEW_BASE,
      diffText: DIFF,
      files: [],
      priorFindings: "- an earlier finding",
      deltaState: "ok",
      ...delta,
    },
    "general",
  );
  const start = prompt.indexOf(DELTA_HEADER);
  assert.ok(start >= 0, "prompt has no delta section");
  const end = prompt.indexOf("\n\n", start);
  return prompt.slice(start, end < 0 ? undefined : end);
}

test("a delta emptied only by withheld sections never reads as unchanged", () => {
  const section = deltaSection({ deltaDiffText: "", deltaUnreadableFiles: 1 });
  assert.equal(
    section,
    `${DELTA_HEADER}\n(the changes since that review were withheld because they couldn't be checked against the user's AI ignore rules — re-review the full diff below.)`,
  );
  assert.ok(!section.includes("(no textual changes)"), section);
});

test("a delta emptied by both causes names each of them", () => {
  assert.equal(
    deltaSection({
      deltaDiffText: "",
      deltaExcludedFiles: 1,
      deltaUnreadableFiles: 1,
    }),
    `${DELTA_HEADER}\n(every file changed since that review is hidden by the user's AI ignore rules or was withheld because it couldn't be checked against them — re-review the full diff below.)`,
  );
});

test("a delta with withheld sections left out says so after what remains", () => {
  const delta = "diff --git a/y b/y\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-c\n+d\n";
  assert.equal(
    deltaSection({ deltaDiffText: delta, deltaUnreadableFiles: 1 }),
    `${DELTA_HEADER}\n${delta.trimEnd()}\n[1 section(s) of the delta withheld — the full current diff below is authoritative.]`,
  );
});

// A cut current diff is no stand-in for what the delta leaves out, so every
// line that would call it authoritative or send the reader to "the full diff"
// says it was cut instead; an uncut diff keeps each line byte for byte.
const CUT_TAIL = ", though it was cut short and may not show every change.)";

test("a cut diff's delta notes say the diff was cut", () => {
  const delta = "diff --git a/y b/y\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-c\n+d\n";
  const shown = `${DELTA_HEADER}\n${delta.trimEnd()}`;
  for (const [input, cut, uncut] of [
    [
      { deltaDiffText: delta, deltaUnreadableFiles: 1 },
      "[1 section(s) of the delta withheld — the current diff below was cut short, so it may not show them either.]",
      "[1 section(s) of the delta withheld — the full current diff below is authoritative.]",
    ],
    [
      { deltaDiffText: delta, deltaTruncated: true },
      "[delta truncated — the current diff below was cut short too, so neither shows every change.]",
      "[delta truncated — the full current diff below is authoritative.]",
    ],
  ]) {
    assert.equal(
      deltaSection({ ...input, diffTruncated: true }),
      `${shown}\n${cut}`,
    );
    assert.equal(
      deltaSection({ ...input, diffTruncated: false }),
      `${shown}\n${uncut}`,
    );
  }
});

test("a cut diff's delta bodies send the reader to a diff they say was cut", () => {
  const delta = "diff --git a/y b/y\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-c\n+d\n";
  for (const [input, cut, uncut] of [
    [
      { deltaDiffText: "", deltaUnreadableFiles: 1 },
      `(the changes since that review were withheld because they couldn't be checked against the user's AI ignore rules — re-review the diff below${CUT_TAIL}`,
      "(the changes since that review were withheld because they couldn't be checked against the user's AI ignore rules — re-review the full diff below.)",
    ],
    [
      { deltaDiffText: "", deltaExcludedFiles: 1, deltaUnreadableFiles: 1 },
      `(every file changed since that review is hidden by the user's AI ignore rules or was withheld because it couldn't be checked against them — re-review the diff below${CUT_TAIL}`,
      "(every file changed since that review is hidden by the user's AI ignore rules or was withheld because it couldn't be checked against them — re-review the full diff below.)",
    ],
    [
      // No room left beside the diff, so the delta is dropped.
      { deltaDiffText: delta, budgetProfile: { promptCharBudget: 1 } },
      `(The delta was omitted to keep the current diff in context — re-review the diff below${CUT_TAIL}`,
      "(The delta was omitted to keep the current diff in context — re-review the full diff below.)",
    ],
    [
      { deltaState: "rewritten" },
      `(The branch was rewritten since the last review — re-review the diff below from scratch${CUT_TAIL}`,
      "(The branch was rewritten since the last review — re-review the full diff below from scratch.)",
    ],
    [
      { deltaState: "indeterminate" },
      `(The previous commit isn't available locally — re-review the diff below from scratch${CUT_TAIL}`,
      "(The previous commit isn't available locally — re-review the full diff below from scratch.)",
    ],
    [
      { deltaState: "head-unchanged" },
      `(The PR head is unchanged since the last review; the base branch may have advanced. Re-review the diff below${CUT_TAIL}`,
      "(The PR head is unchanged since the last review; the base branch may have advanced. Re-review the full diff below.)",
    ],
  ]) {
    assert.equal(
      deltaSection({ ...input, diffTruncated: true }),
      `${DELTA_HEADER}\n${cut}`,
    );
    assert.equal(
      deltaSection({ ...input, diffTruncated: false }),
      `${DELTA_HEADER}\n${uncut}`,
    );
  }
});

const DELTA_CUT_LINE =
  "[delta truncated — the current diff below was cut short too, so neither shows every change.]";
const DELTA_UNCUT_LINE =
  "[delta truncated — the full current diff below is authoritative.]";

test("a delta cut before any of it could be shown says so, never unchanged", () => {
  const delta = "diff --git a/y b/y\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-c\n+d\n";
  // The delta's own budget drops its only section; the read cut one to nothing.
  const budgetEmptied = {
    deltaDiffText: delta,
    budgetProfile: { deltaCharBudget: 5, perFileCap: 100_000 },
  };
  for (const input of [
    budgetEmptied,
    { ...budgetEmptied, deltaExcludedFiles: 1, deltaUnreadableFiles: 1 },
    { deltaDiffText: "", deltaTruncated: true },
  ]) {
    assert.equal(
      deltaSection({ ...input, diffTruncated: false }),
      `${DELTA_HEADER}\n(the changes since that review were cut before any could be shown — re-review the full diff below.)\n${DELTA_UNCUT_LINE}`,
    );
    assert.equal(
      deltaSection({ ...input, diffTruncated: true }),
      `${DELTA_HEADER}\n(the changes since that review were cut before any could be shown — re-review the diff below${CUT_TAIL}\n${DELTA_CUT_LINE}`,
    );
  }
});

test("a cut delta whose read part is all hidden or withheld speaks only for that part", () => {
  const read = "the part of the delta that was read";
  for (const [counts, cut, uncut] of [
    [
      { deltaExcludedFiles: 1 },
      `(every file in ${read} is hidden by the user's AI ignore rules)`,
      `(every file in ${read} is hidden by the user's AI ignore rules)`,
    ],
    [
      { deltaUnreadableFiles: 1 },
      `(the changes in ${read} were withheld because they couldn't be checked against the user's AI ignore rules — re-review the diff below${CUT_TAIL}`,
      `(the changes in ${read} were withheld because they couldn't be checked against the user's AI ignore rules — re-review the full diff below.)`,
    ],
    [
      { deltaExcludedFiles: 1, deltaUnreadableFiles: 1 },
      `(every file in ${read} is hidden by the user's AI ignore rules or was withheld because it couldn't be checked against them — re-review the diff below${CUT_TAIL}`,
      `(every file in ${read} is hidden by the user's AI ignore rules or was withheld because it couldn't be checked against them — re-review the full diff below.)`,
    ],
  ]) {
    const input = { deltaDiffText: "", deltaTruncated: true, ...counts };
    assert.equal(
      deltaSection({ ...input, diffTruncated: true }),
      `${DELTA_HEADER}\n${cut}\n${DELTA_CUT_LINE}`,
    );
    assert.equal(
      deltaSection({ ...input, diffTruncated: false }),
      `${DELTA_HEADER}\n${uncut}\n${DELTA_UNCUT_LINE}`,
    );
  }
  // An uncut delta keeps its claim about every changed file.
  assert.equal(
    deltaSection({ deltaDiffText: "", deltaExcludedFiles: 1 }),
    `${DELTA_HEADER}\n(every file changed since that review is hidden by the user's AI ignore rules)`,
  );
});

// One section the prompt budget must trim (past its per-file cap), beside DIFF.
const BIG = `diff --git a/big.ts b/big.ts\n--- a/big.ts\n+++ b/big.ts\n@@ -1 +1,9000 @@\n-a\n${"+a line of filler text\n".repeat(9000)}`;

test("a diff only the prompt budget trimmed is never called authoritative or the full diff", () => {
  const lists = {
    diffText: DIFF + BIG,
    files: [row("src/a.ts"), row("big.ts")],
    filesUnknown: true,
    commitSubjects: ["a"],
    commitsUnknown: true,
    diffTruncated: false,
  };
  const cutLines = [
    CUT_PARTIAL_LINE,
    "[commit list may be incomplete, and the diff below was cut short]",
  ];
  const delta = "diff --git a/y b/y\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-c\n+d\n";
  const pr = buildPrPrompt({ ...PR_BASE, ...lists });
  const reviews = [
    { deltaState: "rewritten" },
    { deltaState: "head-unchanged" },
    {
      deltaState: "ok",
      deltaDiffText: delta,
      deltaUnreadableFiles: 1,
      deltaTruncated: true,
    },
    { deltaState: "ok", deltaDiffText: "", deltaUnreadableFiles: 1 },
  ].map((extra) =>
    buildReviewPrompt(
      {
        ...REVIEW_BASE,
        ...lists,
        priorFindings: "- an earlier finding",
        ...extra,
      },
      "general",
    ),
  );
  for (const { system, prompt } of [pr, ...reviews]) {
    for (const line of cutLines) assert.ok(prompt.includes(line), prompt);
    assert.ok(!`${system}${prompt}`.includes("authoritative"), prompt);
    assert.ok(!`${system}${prompt}`.includes("full diff"), prompt);
  }
  assert.ok(pr.prompt.includes(`\n${PR_NOTE_PARTIAL}`), pr.prompt);
  assert.ok(reviews[2].prompt.includes(DELTA_CUT_LINE), reviews[2].prompt);
  for (const review of reviews)
    assert.equal(review.coverage.diffTruncated, true);
});

test("the PR generator's cut note holds in every list state", () => {
  const listed = [row("src/a.ts")];
  for (const [files, filesUnknown, commitsUnknown, note] of [
    [listed, false, false, PR_NOTE_COMPLETE],
    [[], false, false, PR_NOTE_COMPLETE],
    [listed, true, false, PR_NOTE_PARTIAL],
    [[], true, false, PR_NOTE_PARTIAL],
    [listed, false, true, PR_NOTE_PARTIAL],
    [[], false, true, PR_NOTE_PARTIAL],
  ]) {
    for (const diffText of [DIFF + BIG, DIFF]) {
      const { prompt } = buildPrPrompt({
        ...PR_BASE,
        diffText,
        files,
        filesUnknown,
        commitsUnknown,
        diffTruncated: diffText === DIFF,
      });
      assert.ok(prompt.includes(`\n${note}`), prompt);
    }
  }
});

test("a cut review note names a listed copy source whose own section was cut", () => {
  const copy = [
    "diff --git a/z.ts b/a.ts",
    "similarity index 90%",
    "copy from z.ts",
    "copy to a.ts",
    "--- a/z.ts",
    "+++ b/a.ts",
    "@@ -1 +1 @@",
    "-z",
    "+a",
    "",
  ].join("\n");
  const note = reviewCutNote({
    diffText: copy,
    files: [row("a.ts"), row("z.ts")],
  });
  assert.ok(
    note.startsWith(
      "[diff truncated — 1 listed file(s) have no section in the diff: z.ts. ",
    ),
    note,
  );
  // A rename's old name is the same file, so it still vouches for its row.
  const renamed = reviewCutNote({
    diffText: copy.replaceAll("copy ", "rename "),
    files: [row("a.ts"), row("z.ts")],
  });
  assert.ok(!renamed.includes("no section"), renamed);
});

// A file<->symlink typechange in each direction, as git splits it.
const LINK_TO_BINARY =
  "diff --git a/x b/x\ndeleted file mode 120000\nindex 3333ccc..0000000\n--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-target\n" +
  "diff --git a/x b/x\nnew file mode 100644\nindex 0000000..4444ddd\nBinary files /dev/null and b/x differ\n";
const BINARY_TO_LINK =
  "diff --git a/x b/x\ndeleted file mode 100644\nindex 5555eee..0000000\nBinary files a/x and /dev/null differ\n" +
  "diff --git a/x b/x\nnew file mode 120000\nindex 0000000..6666fff\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+target\n";

test("a typechange's row takes the Files tab's binary verdict, listed or not", () => {
  const tab = (files, text) =>
    binaryRowPaths(files, splitUnifiedDiff(text, { joinTypechanges: true }));
  for (const [text, textCounts] of [
    [LINK_TO_BINARY, { added: 0, deleted: 1 }],
    [BINARY_TO_LINK, { added: 1, deleted: 0 }],
  ]) {
    // Complete list: the forge's counts and the tab's verdict over both halves.
    for (const counts of [
      { additions: 0, deletions: 0 },
      { additions: 1, deletions: 1 },
    ]) {
      const listed = [{ path: "x", ...counts }];
      for (const partial of [false, true]) {
        assert.deepEqual(forgeFileRows(text, listed, partial), [
          {
            path: "x",
            added: counts.additions,
            deleted: counts.deletions,
            isBinary: tab(listed, text).has("x"),
          },
        ]);
      }
    }
    assert.ok(tab([{ path: "x", additions: 0, deletions: 0 }], text).has("x"));
    // Partial list without it: one row for both halves, counted off the text,
    // its text half's lines keeping it off binary as the tab's rule does.
    const other = [{ path: "f", additions: 1, deletions: 0 }];
    assert.deepEqual(forgeFileRows(text, other, true), [
      { path: "f", added: 1, deleted: 0, isBinary: false },
      { path: "x", ...textCounts, isBinary: false },
    ]);
    assert.deepEqual(forgeFileRows(text, other, false), [
      { path: "f", added: 1, deleted: 0, isBinary: false },
    ]);
  }
});

test("a derived prompt list gives a typechange one row, beside an edit and a binary", () => {
  const edit = "diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -0,0 +1 @@\n+y\n";
  const binary =
    "diff --git a/img.png b/img.png\nindex 1111111..2222222 100644\nBinary files a/img.png and b/img.png differ\n";
  for (const [text, counts] of [
    [LINK_TO_BINARY, { added: 0, deleted: 1 }],
    [BINARY_TO_LINK, { added: 1, deleted: 0 }],
  ]) {
    assert.deepEqual(promptFileList([], text + edit + binary), {
      files: [
        { path: "x", ...counts, isBinary: false },
        { path: "f", added: 1, deleted: 0, isBinary: false },
        { path: "img.png", added: 0, deleted: 0, isBinary: true },
      ],
      derived: true,
    });
  }
});
