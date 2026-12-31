// Pins "Resolve all with AI"'s prefilter (src/lib/git/conflict-prefilter.ts):
// the blocked gate's equivalence with ConflictResolveView's old inline check,
// the skip-reason priority, partition's order and fail-toward-inclusion arm,
// and every summary-toast string. Also pins the two wiring lines a refactor
// could drop: the view's gate swap and the store's stale re-checks.
//
// Not testable here: the store's async run against real IPC, the banner hold's
// focus behavior, and the walk landing. Those need the live app.
//
// The import reaches straight into `src/` under Node's type stripping, so the
// module must stay free of runtime imports.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  BINARY_REFUSAL,
  blockInputsOf,
  conflictAiBlockReason,
  exceedsPromptSection,
  LINKED_ANCESTOR_TAIL,
  MARKER_SCAN_TIMED_OUT,
  PREFILTER_READ_REASON,
  PROMPT_SECTION_MAX,
  partition,
  prefilterToast,
  SIDES_READ_CHUNK,
  SUBMODULE_REFUSAL,
  sidesRefusal,
  TOO_LARGE_REFUSAL,
} from "../src/lib/git/conflict-prefilter.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) =>
  readFileSync(join(REPO_ROOT, file), "utf8").replace(/\r\n/g, "\n");
const HELPER = "src/lib/git/conflict-prefilter.ts";

const verdict = ({
  undecodable = false,
  workingUndecodable = false,
  ignored = false,
  unreadable = false,
  promptTooLarge = false,
  resolved = false,
} = {}) => ({
  undecodable,
  workingUndecodable,
  aiIgnored: { ignored, unreadable },
  promptTooLarge,
  resolved,
});
const ok = (value) => ({ status: "fulfilled", value });
const failed = { status: "rejected", reason: new Error("read failed") };

test("the blocked gate matches the view's old inline check plus the budget on every flag row", () => {
  for (const undecodable of [false, true])
    for (const workingUndecodable of [false, true])
      for (const ignored of [false, true])
        for (const unreadable of [false, true])
          for (const promptTooLarge of [false, true]) {
            const v = verdict({
              undecodable,
              workingUndecodable,
              ignored,
              unreadable,
              promptTooLarge,
            });
            assert.equal(
              conflictAiBlockReason(v) !== null,
              undecodable || ignored || promptTooLarge,
              JSON.stringify(v),
            );
          }
});

/** A sides read's four versions; `null` is a side with no stage. */
const sidesOf = ({ working = "", ours = "", theirs = "", base = "" } = {}) => ({
  working,
  ours,
  theirs,
  base,
  undecodable: false,
  workingUndecodable: false,
  aiIgnored: { ignored: false, unreadable: false },
});

test("the prompt budget counts UTF-16 code units in every version", () => {
  assert.equal(PROMPT_SECTION_MAX, 80_000);
  const at = "a".repeat(80_000);
  const over = "a".repeat(80_001);
  assert.equal(
    exceedsPromptSection(
      sidesOf({ working: at, ours: at, theirs: at, base: at }),
    ),
    false,
  );
  for (const side of ["working", "ours", "theirs", "base"])
    assert.equal(
      exceedsPromptSection(sidesOf({ [side]: over })),
      true,
      `${side} at 80,001`,
    );
  // Null sides have no version to send.
  assert.equal(
    exceedsPromptSection(
      sidesOf({ working: at, ours: null, theirs: null, base: null }),
    ),
    false,
  );
  // A modify/delete: an empty working file over a large surviving side.
  assert.equal(
    exceedsPromptSection(
      sidesOf({ working: "", ours: null, theirs: "t".repeat(90_000) }),
    ),
    true,
  );
  // 40,001 astral characters are 80,002 code units.
  const astral = "\u{1F600}".repeat(40_001);
  assert.equal(astral.length, 80_002);
  assert.equal(exceedsPromptSection(sidesOf({ working: astral })), true);
  assert.equal(
    exceedsPromptSection(sidesOf({ base: "\u{1F600}".repeat(40_000) })),
    false,
  );
});

test("blockInputsOf carries the gate's flags and the budget verdict", () => {
  const s = sidesOf({ ours: "o".repeat(80_001) });
  assert.deepEqual(blockInputsOf(s), {
    undecodable: false,
    workingUndecodable: false,
    aiIgnored: { ignored: false, unreadable: false },
    promptTooLarge: true,
  });
  assert.equal(conflictAiBlockReason(blockInputsOf(s)), "tooLarge");
  assert.equal(conflictAiBlockReason(blockInputsOf(sidesOf())), null);
});

test("the blocked gate's reason priority", () => {
  const cases = [
    [
      {
        undecodable: true,
        workingUndecodable: true,
        ignored: true,
        unreadable: true,
      },
      "undecodable",
    ],
    [{ undecodable: true, ignored: true, unreadable: true }, "partUndecodable"],
    [{ ignored: true, unreadable: true }, "unreadableName"],
    [{ ignored: true }, "excluded"],
    [{ undecodable: true, promptTooLarge: true }, "partUndecodable"],
    [
      { ignored: true, unreadable: true, promptTooLarge: true },
      "unreadableName",
    ],
    [{ ignored: true, promptTooLarge: true }, "excluded"],
    [{ promptTooLarge: true }, "tooLarge"],
    // Impossible in real data (unreadable implies ignored): pinned to queue.
    [{ unreadable: true }, null],
    [{ workingUndecodable: true }, null],
    [{}, null],
  ];
  for (const [flags, want] of cases)
    assert.equal(
      conflictAiBlockReason(verdict(flags)),
      want,
      JSON.stringify(flags),
    );
  // The prefilter's own reason never reaches the view's gate.
  assert.equal(conflictAiBlockReason(verdict({ resolved: true })), null);
});

test("partition keeps click order across chunk boundaries and outranks with resolved", () => {
  assert.equal(SIDES_READ_CHUNK, 4);
  const paths = Array.from({ length: 9 }, (_, i) => `d/f${i}.txt`);
  const reads = [
    ok(verdict()),
    ok(verdict({ undecodable: true, workingUndecodable: true })),
    failed,
    ok(verdict()),
    ok(verdict({ ignored: true })),
    failed,
    ok(verdict({ resolved: true, undecodable: true, ignored: true })),
    ok(verdict({ undecodable: true })),
    ok(verdict({ ignored: true, unreadable: true })),
  ];
  assert.deepEqual(partition(paths, reads), {
    queued: ["d/f0.txt", "d/f2.txt", "d/f3.txt", "d/f5.txt"],
    skipped: [
      { path: "d/f1.txt", reason: "undecodable" },
      { path: "d/f4.txt", reason: "excluded" },
      { path: "d/f6.txt", reason: "resolved" },
      { path: "d/f7.txt", reason: "partUndecodable" },
      { path: "d/f8.txt", reason: "unreadableName" },
    ],
  });
});

test("partition: empty, all skipped, all failed", () => {
  assert.deepEqual(partition([], []), { queued: [], skipped: [] });
  assert.deepEqual(
    partition(
      ["a/logo.psd", "b/logo.psd"],
      [
        ok(verdict({ undecodable: true, workingUndecodable: true })),
        ok(verdict({ undecodable: true, workingUndecodable: true })),
      ],
    ).queued,
    [],
  );
  const all = partition(["x", "y", "z"], [failed, failed, failed]);
  assert.deepEqual(all, { queued: ["x", "y", "z"], skipped: [] });
  assert.equal(prefilterToast({ total: 3, ...all }), null);
});

const skip = (path, reason) => ({ path, reason });

test("toast copy", () => {
  const rows = [
    [{ total: 3, queued: ["a", "b", "c"], skipped: [] }, null],
    [
      {
        total: 3,
        queued: ["a", "b"],
        skipped: [skip("art/logo.psd", "undecodable")],
      },
      "Resolving 2 of 3 files with AI. Skipped logo.psd (it isn't UTF-8 text).",
    ],
    [
      {
        total: 3,
        queued: ["a", "b"],
        skipped: [skip("x/y.bin", "partUndecodable")],
      },
      "Resolving 2 of 3 files with AI. Skipped y.bin (part of it isn't UTF-8 text).",
    ],
    [
      { total: 2, queued: ["a"], skipped: [skip("secrets.env", "excluded")] },
      "Resolving 1 of 2 files with AI. Skipped secrets.env (it's excluded from AI).",
    ],
    [
      {
        total: 2,
        queued: ["a"],
        skipped: [skip("d/bad\uFFFDname", "unreadableName")],
      },
      "Resolving 1 of 2 files with AI. Skipped bad\uFFFDname (its name isn't readable text).",
    ],
    [
      { total: 2, queued: ["a"], skipped: [skip("done.ts", "resolved")] },
      "Resolving 1 of 2 files with AI. Skipped done.ts (it's already resolved).",
    ],
    [
      {
        total: 7,
        queued: ["a", "b", "c", "d"],
        skipped: [
          skip("1", "undecodable"),
          skip("2", "excluded"),
          skip("3", "undecodable"),
        ],
      },
      "Resolving 4 of 7 files with AI. Skipped 3 files: 2 aren't UTF-8 text, 1 is excluded from AI.",
    ],
    [
      {
        total: 9,
        queued: ["a", "b", "c", "d"],
        skipped: [
          skip("1", "excluded"),
          skip("2", "unreadableName"),
          skip("3", "partUndecodable"),
          skip("4", "resolved"),
          skip("5", "resolved"),
        ],
      },
      "Resolving 4 of 9 files with AI. Skipped 5 files: 2 are already resolved, 1 has a part that isn't UTF-8 text, 1 has a name that isn't readable text, 1 is excluded from AI.",
    ],
    [
      {
        total: 4,
        queued: [],
        skipped: [
          skip("a", "partUndecodable"),
          skip("b", "partUndecodable"),
          skip("c", "unreadableName"),
          skip("d", "unreadableName"),
        ],
      },
      "Nothing to resolve with AI: 2 files have parts that aren't UTF-8 text, 2 have names that aren't readable text.",
    ],
    [
      {
        total: 3,
        queued: [],
        skipped: [
          skip("a", "undecodable"),
          skip("b", "undecodable"),
          skip("c", "excluded"),
        ],
      },
      "Nothing to resolve with AI: 2 files aren't UTF-8 text, 1 is excluded from AI.",
    ],
    [
      {
        total: 2,
        queued: [],
        skipped: [
          skip("a/logo.psd", "excluded"),
          skip("b/logo.psd", "undecodable"),
        ],
      },
      "Nothing to resolve with AI: 1 file isn't UTF-8 text, 1 is excluded from AI.",
    ],
    // The single-file route's one skip: no "/" in a root path.
    [
      { total: 1, queued: [], skipped: [skip("README.md", "resolved")] },
      "Nothing to resolve with AI: README.md is already resolved.",
    ],
  ];
  for (const [input, want] of rows)
    assert.equal(prefilterToast(input), want, JSON.stringify(input));
  assert.equal(PREFILTER_READ_REASON, "Reading the conflicted files…");
});

test("no copy blames the user's rules for an unreadable name", () => {
  const lines = [
    prefilterToast({
      total: 2,
      queued: ["a"],
      skipped: [skip("n", "unreadableName")],
    }),
    prefilterToast({
      total: 3,
      queued: [],
      skipped: [
        skip("n", "unreadableName"),
        skip("m", "unreadableName"),
        skip("o", "unreadableName"),
      ],
    }),
  ];
  for (const line of lines)
    assert.doesNotMatch(line, /pattern|ignore|exclude|rule/i);
});

// Mutants load from memory: a load hook serves each mutated source under the
// helper's own URL plus a query, so nothing is written to disk and its one
// type import still resolves beside the real file.
const HELPER_URL = pathToFileURL(join(REPO_ROOT, HELPER)).href;
const mutants = new Map();
registerHooks({
  load(url, context, next) {
    const source = mutants.get(url);
    if (source === undefined) return next(url, context);
    return { format: "module-typescript", source, shortCircuit: true };
  },
});

/** Imports the helper with `from` replaced by `to`, from memory. */
async function importMutated(from, to) {
  const source = read(HELPER);
  const out = source.replace(from, to);
  assert.notEqual(out, source, `mutation did not apply: ${from}`);
  const url = `${HELPER_URL}?mutant=${mutants.size}`;
  mutants.set(url, out);
  return import(url);
}

test("a failed read queues: a fail-closed partition goes red", async () => {
  const mutated = await importMutated(
    'if (read?.status !== "fulfilled") {\n      queued.push(path);',
    'if (read?.status !== "fulfilled") {\n      skipped.push({ path, reason: "excluded" });',
  );
  const run = (mod) => mod.partition(["x"], [failed]).queued;
  assert.deepEqual(run({ partition }), ["x"]);
  assert.notDeepEqual(run(mutated), ["x"]);
});

test("the gate keeps the view's population: a resolved-aware gate goes red", async () => {
  const mutated = await importMutated(
    "if (sides.undecodable) {",
    'if ("resolved" in sides && sides.resolved) return "excluded";\n  if (sides.undecodable) {',
  );
  const v = verdict({ resolved: true });
  assert.equal(conflictAiBlockReason(v), null);
  assert.notEqual(mutated.conflictAiBlockReason(v), null);
});

/** Resolve all over a small file, one past the prompt budget, one the read
 *  refused as too large to show, and a binary one. */
function overBudgetWalk(mod) {
  const paths = ["small.ts", "big.json", "huge.log", "logo.png"];
  const reads = [
    ok(verdict()),
    ok(verdict({ promptTooLarge: true })),
    ok({ refused: "tooLarge" }),
    ok({ refused: "binary" }),
  ];
  const split = mod.partition(paths, reads);
  return { split, toast: mod.prefilterToast({ total: 4, ...split }) };
}

test("Resolve all skips a file past the prompt budget beside the read refusals", () => {
  const { split, toast } = overBudgetWalk({ partition, prefilterToast });
  assert.deepEqual(split.queued, ["small.ts"]);
  assert.equal(
    toast,
    "Resolving 1 of 4 files with AI. Skipped 3 files: 1 is binary, 2 are too large for AI.",
  );
});

test("the budget arm is the gate's: a gate without it goes red", async () => {
  const mutated = await importMutated(
    'if (sides.promptTooLarge) return "tooLarge";',
    "",
  );
  assert.deepEqual(overBudgetWalk(mutated).split.queued, [
    "small.ts",
    "big.json",
  ]);
});

/** The wiring a refactor could silently drop. */
function pinWiring(view, store) {
  assert.match(
    view,
    /if \(conflictAiBlockReason\(blockInputsOf\(resolved\)\) !== null\) \{/,
  );
  // The prefilter's verdict comes from the same inputs builder.
  assert.match(
    store,
    /\(s\): PrefilterRead => \(\{\s*\.\.\.blockInputsOf\(s\),\s*resolved: noLongerConflicted\(s\),\s*\}\)/,
  );
  assert.doesNotMatch(
    view,
    /resolved\.undecodable \|\| resolved\.aiIgnored\.ignored/,
  );
  // One re-check after the exclude read, one after each chunk, one at settle.
  assert.equal(store.match(/if \(stale\(\)\) return null;/g)?.length, 2);
  assert.match(store, /if \(split === null \|\| stale\(\)\) return;/);
  assert.match(store, /tolerateRepoReadError: true/);
  assert.match(store, /\.catch\(\(\): string\[\] => \[\]\)/);
}

test("the view swap and the store's stale re-checks are wired", () => {
  const view = read("src/features/repository/ConflictResolveView.tsx");
  const store = read("src/lib/stores/conflict-resolve.ts");
  pinWiring(view, store);
  const mutate = (s, from, to) => {
    const out = s.replace(from, to);
    assert.notEqual(out, s, `mutation did not apply: ${from}`);
    return out;
  };
  assert.throws(() =>
    pinWiring(
      mutate(
        view,
        "conflictAiBlockReason(blockInputsOf(resolved)) !== null",
        "resolved.undecodable || resolved.aiIgnored.ignored",
      ),
      store,
    ),
  );
  // A gate that reads the flags without the budget drops the shared reason.
  assert.throws(() =>
    pinWiring(
      mutate(
        view,
        "conflictAiBlockReason(blockInputsOf(resolved)) !== null",
        "conflictAiBlockReason({ ...resolved, promptTooLarge: false }) !== null",
      ),
      store,
    ),
  );
  assert.throws(() =>
    pinWiring(
      view,
      mutate(
        store,
        "...blockInputsOf(s),",
        "undecodable: s.undecodable,\n              workingUndecodable: s.workingUndecodable,\n              aiIgnored: s.aiIgnored,\n              promptTooLarge: false,",
      ),
    ),
  );
  assert.throws(() =>
    pinWiring(view, mutate(store, "if (stale()) return null;", "")),
  );
  assert.throws(() =>
    pinWiring(
      view,
      mutate(store, "split === null || stale()", "split === null"),
    ),
  );
  assert.throws(() =>
    pinWiring(view, mutate(store, "tolerateRepoReadError: true", "")),
  );
});

const RUST = "src-tauri/src/git/conflict.rs";
const OPS = "src-tauri/src/git/ops.rs";
const RUST_TOO_LARGE =
  /^pub\(crate\) const RESOLVE_TOO_LARGE_REFUSAL: &str =\s*"([^"\\]*)";$/m;
const RUST_BINARY =
  /^pub\(crate\) const RESOLVE_BINARY_REFUSAL: &str =\s*"([^"\\]*)";$/m;
const RUST_SENTENCE =
  /AppError::InvalidArgument\(format!\(\s*"[^"{]* \{shown\}([^"{]*)\{why\}([^"{]*)"/;
const OPS_LINKED =
  /^pub\(crate\) const DISCARD_LINKED: &str =\s*"([^"\\]*)";$/m;
const API = "src/lib/git/api/submodules.ts";
const RUST_SUBMODULE =
  /^pub\(crate\) const SUBMODULE_REFUSAL: &str =\s*"([^"\\]*)";$/m;
const API_SUBMODULE =
  /^export const SUBMODULE_CONFLICT_REFUSAL =\s*"([^"\\]*)";$/m;

/** Throws unless each refusal twin matches the backend's spelling. `api` is
 *  api/submodules.ts and `submodule` this module's own copy of that sentence. */
function pinRefusalStrings(
  rust,
  ops,
  api = read(API),
  submodule = SUBMODULE_REFUSAL,
) {
  const rustSubmodule = RUST_SUBMODULE.exec(rust);
  assert.ok(rustSubmodule, "conflict.rs must declare SUBMODULE_REFUSAL");
  const apiSubmodule = API_SUBMODULE.exec(api);
  assert.ok(apiSubmodule, `${API} must declare SUBMODULE_CONFLICT_REFUSAL`);
  assert.equal(submodule, rustSubmodule[1]);
  assert.equal(apiSubmodule[1], rustSubmodule[1]);
  // Raised by the sides read and the whole-side accept, through the constant.
  assert.ok(
    rust.split("InvalidArgument(SUBMODULE_REFUSAL.into())").length - 1 >= 2,
    "conflict.rs must raise SUBMODULE_REFUSAL through its constant twice",
  );
  const tooLarge = RUST_TOO_LARGE.exec(rust);
  assert.ok(tooLarge, "conflict.rs must declare RESOLVE_TOO_LARGE_REFUSAL");
  const binary = RUST_BINARY.exec(rust);
  assert.ok(binary, "conflict.rs must declare RESOLVE_BINARY_REFUSAL");
  const sentence = RUST_SENTENCE.exec(rust);
  assert.ok(sentence, "conflict.rs must keep conflict_path_refusal's sentence");
  const linked = OPS_LINKED.exec(ops);
  assert.ok(linked, "ops.rs must declare DISCARD_LINKED");
  assert.equal(TOO_LARGE_REFUSAL, tooLarge[1]);
  assert.equal(BINARY_REFUSAL, binary[1]);
  assert.equal(
    LINKED_ANCESTOR_TAIL,
    `${sentence[1]}${linked[1]}${sentence[2]}`,
  );
  // Both refusals are raised through the constants, never a re-spelled literal.
  assert.match(rust, /InvalidArgument\(RESOLVE_TOO_LARGE_REFUSAL\.into\(\)\)/);
  assert.match(rust, /InvalidArgument\(RESOLVE_BINARY_REFUSAL\.into\(\)\)/);
}

const mutate = (s, from, to) => {
  // A string `from` is replaced literally, so a `to` built from a declared value
  // keeps any `$&`; a RegExp `from` keeps the `$1` references the store table uses.
  const out = s.replace(from, typeof from === "string" ? () => to : to);
  assert.notEqual(out, s, `mutation did not apply: ${from}`);
  return out;
};

test("the refusal twins match the backend's strings", () => {
  const rust = read(RUST);
  const ops = read(OPS);
  pinRefusalStrings(rust, ops);
  assert.throws(() =>
    pinRefusalStrings(
      mutate(rust, "file is too large to show", "file is too big to show"),
      ops,
    ),
  );
  assert.throws(() =>
    pinRefusalStrings(
      mutate(rust, "binary file — resolve", "binary file - resolve"),
      ops,
    ),
  );
  assert.throws(() =>
    pinRefusalStrings(rust, mutate(ops, "symbolic link or junction", "link")),
  );
  assert.throws(() =>
    pinRefusalStrings(
      mutate(
        rust,
        "InvalidArgument(RESOLVE_BINARY_REFUSAL.into())",
        'InvalidArgument("binary file — resolve this conflict by hand".into())',
      ),
      ops,
    ),
  );
  // Each copy of the submodule sentence, and its raise through the constant.
  assert.throws(() =>
    pinRefusalStrings(
      mutate(rust, "submodule conflict — pick", "submodule conflict - pick"),
      ops,
    ),
  );
  assert.throws(() =>
    pinRefusalStrings(
      rust,
      ops,
      mutate(read(API), "pick a commit to resolve it", "pick a commit"),
    ),
  );
  assert.throws(() =>
    pinRefusalStrings(rust, ops, undefined, "submodule conflict"),
  );
  assert.throws(() =>
    pinRefusalStrings(
      mutate(
        rust,
        "InvalidArgument(SUBMODULE_REFUSAL.into())",
        'InvalidArgument("submodule conflict — pick a commit to resolve it".into())',
      ),
      ops,
    ),
  );
});

// The marker scan's timeout sentence, which the scan's retry rule and the stage
// gate match to tell a spent budget from any other io failure.
const RUST_SCAN_TIMED_OUT =
  /^const MARKER_SCAN_TIMED_OUT: &str =\s*"([^"\\]*)";$/m;

/** Throws unless the TS twin matches conflict.rs's sentence, raised once as a
 *  TimedOut io error through the constant and surfaced as `AppError::Io`. */
function pinMarkerScanTimeout(rust, ts = MARKER_SCAN_TIMED_OUT) {
  const rustConst = RUST_SCAN_TIMED_OUT.exec(rust);
  assert.ok(rustConst, "conflict.rs must declare MARKER_SCAN_TIMED_OUT");
  assert.equal(ts, rustConst[1]);
  assert.equal(
    rust.match(/std::io::ErrorKind::TimedOut,\s*MARKER_SCAN_TIMED_OUT,\s*\)/g)
      ?.length ?? 0,
    2,
    "scan_markers and run_blocking_bounded must each raise their timeout through MARKER_SCAN_TIMED_OUT",
  );
  assert.equal(rust.split(`"${rustConst[1]}"`).length - 1, 1);
  assert.match(
    rust,
    /Err\(e\) => Err\(AppError::Io\(e\)\),/,
    "the scan must surface its io error as AppError::Io",
  );
}

test("the marker scan's timeout twin matches the backend's sentence", () => {
  const rust = read(RUST);
  pinMarkerScanTimeout(rust);
  assert.throws(() =>
    pinMarkerScanTimeout(
      mutate(rust, "took too long to check", "took too long to scan"),
    ),
  );
  assert.throws(() =>
    pinMarkerScanTimeout(
      rust,
      "file took too long to scan for conflict markers",
    ),
  );
  assert.throws(() =>
    pinMarkerScanTimeout(
      mutate(
        rust,
        "std::io::ErrorKind::TimedOut,\n                MARKER_SCAN_TIMED_OUT,",
        'std::io::ErrorKind::TimedOut,\n                "file took too long to check for conflict markers",',
      ),
    ),
  );
  // A swapped sentence at the run_blocking_bounded site (12-space indent) alone,
  // which the scan_markers site's match would otherwise cover.
  assert.throws(
    () =>
      pinMarkerScanTimeout(
        mutate(
          rust,
          "std::io::ErrorKind::TimedOut,\n            MARKER_SCAN_TIMED_OUT,",
          'std::io::ErrorKind::TimedOut,\n            "file took too long to scan for conflict markers",',
        ),
      ),
    /scan_markers and run_blocking_bounded/,
  );
  assert.throws(() =>
    pinMarkerScanTimeout(
      mutate(
        rust,
        "Err(e) => Err(AppError::Io(e)),",
        "Err(e) => Err(AppError::InvalidArgument(e.to_string())),",
      ),
    ),
  );
});

// The submodule read's "not a submodule conflict" refusal and its frontend twin,
// which the submodule query matches to re-read the file.
const SUBMODULE_DIR = "src-tauri/src/git/submodule";
const SUBMODULE_RS = `${SUBMODULE_DIR}/gitlink_conflict.rs`;
const WORKINGTREE = "src/lib/git/queries/workingtree.ts";
const RUST_NOT_SUBMODULE =
  /^pub\(crate\) const NOT_SUBMODULE_CONFLICT: &str =\s*"([^"\\]*)";$/m;
const TS_NOT_SUBMODULE = /^const NOT_SUBMODULE_CONFLICT =\s*"([^"\\]*)";$/m;

// rustfmt and biome wrap a long declaration after its `=`; each one-line pin
// reads that spelling as its twins do. Each row: the pin, its one-line form
// (the control), the file, the declared name and the formatter's indent.
test("refusal-constant pins read a declaration wrapped after its =", () => {
  const pins = [
    [
      RUST_BINARY,
      /^pub\(crate\) const RESOLVE_BINARY_REFUSAL: &str = "([^"\\]*)";$/m,
      RUST,
      "RESOLVE_BINARY_REFUSAL",
      "    ",
    ],
    [
      OPS_LINKED,
      /^pub\(crate\) const DISCARD_LINKED: &str = "([^"\\]*)";$/m,
      OPS,
      "DISCARD_LINKED",
      "    ",
    ],
    [
      RUST_SCAN_TIMED_OUT,
      /^const MARKER_SCAN_TIMED_OUT: &str = "([^"\\]*)";$/m,
      RUST,
      "MARKER_SCAN_TIMED_OUT",
      "    ",
    ],
    [
      RUST_NOT_SUBMODULE,
      /^pub\(crate\) const NOT_SUBMODULE_CONFLICT: &str = "([^"\\]*)";$/m,
      SUBMODULE_RS,
      "NOT_SUBMODULE_CONFLICT",
      "    ",
    ],
    [
      TS_NOT_SUBMODULE,
      /^const NOT_SUBMODULE_CONFLICT = "([^"\\]*)";$/m,
      WORKINGTREE,
      "NOT_SUBMODULE_CONFLICT",
      "  ",
    ],
  ];
  for (const [pin, oneLine, file, name, indent] of pins) {
    const source = read(file);
    const found = pin.exec(source);
    assert.ok(found, `${file} must declare ${name}`);
    const respell = (gap) =>
      source.slice(0, found.index) +
      found[0].replace(/=\s*"/, () => `=${gap}"`) +
      source.slice(found.index + found[0].length);
    const flat = respell(" ");
    const wrapped = respell(`\n${indent}`);
    assert.equal(pin.exec(flat)?.[1], found[1], `${name} one line`);
    assert.equal(pin.exec(wrapped)?.[1], found[1], `${name} wrapped`);
    assert.equal(oneLine.exec(flat)?.[1], found[1], `${name} control, flat`);
    assert.equal(oneLine.exec(wrapped), null, `${name} control, wrapped`);
    const renamed = wrapped.replace(`const ${name}`, () => `const ${name}_OLD`);
    assert.equal(pin.exec(renamed), null, `${name} renamed`);
  }
});

// The module's other .rs files, subfolders included, so the spelled-once check
// covers all of it.
function otherSubmoduleFiles() {
  const names = readdirSync(join(REPO_ROOT, SUBMODULE_DIR), { recursive: true })
    .filter((name) => name.endsWith(".rs") && name !== "gitlink_conflict.rs")
    .sort();
  assert.ok(names.length > 0, `${SUBMODULE_DIR} holds no other .rs file`);
  return names.map((name) => read(`${SUBMODULE_DIR}/${name}`));
}

function pinNotSubmoduleConflict(rust, ts, others = otherSubmoduleFiles()) {
  const rustConst = RUST_NOT_SUBMODULE.exec(rust);
  assert.ok(rustConst, `${SUBMODULE_RS} must declare NOT_SUBMODULE_CONFLICT`);
  const tsConst = TS_NOT_SUBMODULE.exec(ts);
  assert.ok(tsConst, `${WORKINGTREE} must declare NOT_SUBMODULE_CONFLICT`);
  assert.equal(tsConst[1], rustConst[1], "the twin spells another string");
  // Raised through the constant, and spelled nowhere else in the module.
  assert.match(
    rust,
    /InvalidArgument\(NOT_SUBMODULE_CONFLICT\.into\(\)\)/,
    "raised through the constant",
  );
  const spelled = [rust, ...others].join("\n").split(`"${rustConst[1]}"`);
  assert.equal(spelled.length - 1, 1, `spelled once across ${SUBMODULE_DIR}`);
}

// Breaks each rule of the pin in turn. Every control builds its text from the
// string `rust` declares, so a rename of both declarations keeps each one applying.
function breakEachRule(rust, ts) {
  const declared = RUST_NOT_SUBMODULE.exec(rust);
  assert.ok(declared, `${SUBMODULE_RS} must declare NOT_SUBMODULE_CONFLICT`);
  const literal = `"${declared[1]}"`;
  const drifted = mutate(rust, literal, `"${declared[1]}!"`);
  assert.throws(
    () => pinNotSubmoduleConflict(drifted, ts),
    /the twin spells another string/,
  );
  const tsDrifted = mutate(ts, literal, `"${declared[1]} drifted"`);
  assert.throws(
    () => pinNotSubmoduleConflict(rust, tsDrifted),
    /the twin spells another string/,
  );
  const inlined = mutate(
    rust,
    "InvalidArgument(NOT_SUBMODULE_CONFLICT.into())",
    `InvalidArgument(${literal}.into())`,
  );
  assert.throws(
    () => pinNotSubmoduleConflict(inlined, ts),
    /raised through the constant/,
  );
  // A second spelling in another file of the module.
  const others = otherSubmoduleFiles();
  const planted = [`${others[0]}\n${literal}`, ...others.slice(1)];
  assert.throws(
    () => pinNotSubmoduleConflict(rust, ts, planted),
    /spelled once across/,
  );
}

test("the not-a-submodule-conflict twin matches the backend's string", () => {
  const rust = read(SUBMODULE_RS);
  const ts = read(WORKINGTREE);
  pinNotSubmoduleConflict(rust, ts);
  breakEachRule(rust, ts);
  // Renamed in both texts, the pin and every control behave as on the real pair;
  // the new name holds `$&`, which a string replacement would expand.
  const [, value] = RUST_NOT_SUBMODULE.exec(rust);
  const rename = (text) =>
    mutate(text, `"${value}"`, `"${value} ($& renamed)"`);
  const [renamedRust, renamedTs] = [rename(rust), rename(ts)];
  pinNotSubmoduleConflict(renamedRust, renamedTs);
  breakEachRule(renamedRust, renamedTs);
});

const pathRefusal = (why, linkedLeaf = false) => ({
  summary: `Can't resolve the conflict in a/b — ${why}. Nothing was changed.`,
  linkedLeaf,
});

test("only refusals no retry can heal classify", () => {
  const rows = [
    [TOO_LARGE_REFUSAL, null, "tooLarge"],
    [BINARY_REFUSAL, null, "binary"],
    [SUBMODULE_REFUSAL, null, "submodule"],
    ["x", pathRefusal("it's a symbolic link", true), "linkedLeaf"],
    [
      "x",
      pathRefusal("it's reached through a symbolic link or junction"),
      "linkedPath",
    ],
    // Other path-gate refusals keep the walk's blocked screen, which names them.
    ["x", pathRefusal('its path starts with "-"'), null],
    // presentError's summary capitalizes; only the lead-stripped message matches.
    ["Binary file — resolve this conflict by hand", null, null],
    ["Submodule conflict — pick a commit to resolve it", null, null],
    ["file is too large", null, null],
    ["", null, null],
  ];
  for (const [detail, refusal, want] of rows)
    assert.equal(sidesRefusal(detail, refusal), want, JSON.stringify(detail));
});

test("partition skips a classified refusal and queues the rest in order", () => {
  const paths = ["big.log", "a.png", "link/x", "bin/tool", "ok.ts", "flaky.ts"];
  const reads = [
    ok({ refused: "tooLarge" }),
    ok({ refused: "binary" }),
    ok({ refused: "linkedPath" }),
    ok({ refused: "linkedLeaf" }),
    ok(verdict()),
    failed,
  ];
  const split = partition(paths, reads);
  assert.deepEqual(split, {
    queued: ["ok.ts", "flaky.ts"],
    skipped: [
      { path: "big.log", reason: "tooLarge" },
      { path: "a.png", reason: "binary" },
      { path: "link/x", reason: "linkedPath" },
      { path: "bin/tool", reason: "linkedLeaf" },
    ],
  });
  assert.equal(
    prefilterToast({ total: 6, ...split }),
    "Resolving 2 of 6 files with AI. Skipped 4 files: 1 is binary, 1 is too large for AI, 1 is a symbolic link, 1 has a path through a link.",
  );
  const rows = [
    [
      { total: 2, queued: ["a"], skipped: [skip("art/logo.psd", "binary")] },
      "Resolving 1 of 2 files with AI. Skipped logo.psd (it's a binary file).",
    ],
    [
      { total: 2, queued: ["a"], skipped: [skip("big.log", "tooLarge")] },
      "Resolving 1 of 2 files with AI. Skipped big.log (it's too large for AI).",
    ],
    [
      { total: 2, queued: ["a"], skipped: [skip("bin/tool", "linkedLeaf")] },
      "Resolving 1 of 2 files with AI. Skipped tool (it's a symbolic link).",
    ],
    [
      {
        total: 3,
        queued: [],
        skipped: [
          skip("a", "linkedLeaf"),
          skip("b", "linkedLeaf"),
          skip("c", "linkedPath"),
        ],
      },
      "Nothing to resolve with AI: 2 files are symbolic links, 1 has a path through a link.",
    ],
    [
      { total: 2, queued: ["a"], skipped: [skip("l/x.ts", "linkedPath")] },
      "Resolving 1 of 2 files with AI. Skipped x.ts (its path goes through a link).",
    ],
    [
      {
        total: 7,
        queued: [],
        skipped: [
          skip("a", "binary"),
          skip("b", "binary"),
          skip("c", "tooLarge"),
          skip("d", "tooLarge"),
          skip("e", "linkedPath"),
          skip("f", "linkedPath"),
          skip("g", "partUndecodable"),
        ],
      },
      "Nothing to resolve with AI: 1 file has a part that isn't UTF-8 text, 2 are binary, 2 are too large for AI, 2 have paths through a link.",
    ],
  ];
  for (const [input, want] of rows)
    assert.equal(prefilterToast(input), want, JSON.stringify(input));
});

test("Resolve all skips a submodule conflict with its reason", () => {
  const split = partition(
    ["libs/SoloPlay", "ok.ts"],
    [ok({ refused: "submodule" }), ok(verdict())],
  );
  assert.deepEqual(split, {
    queued: ["ok.ts"],
    skipped: [{ path: "libs/SoloPlay", reason: "submodule" }],
  });
  const rows = [
    [
      { total: 2, ...split },
      "Resolving 1 of 2 files with AI. Skipped SoloPlay (it's a submodule conflict).",
    ],
    [
      { total: 1, queued: [], skipped: [skip("libs/SoloPlay", "submodule")] },
      "Nothing to resolve with AI: SoloPlay is a submodule conflict.",
    ],
    [
      {
        total: 3,
        queued: ["a"],
        skipped: [skip("b", "submodule"), skip("c", "submodule")],
      },
      "Resolving 1 of 3 files with AI. Skipped 2 files: 2 are submodule conflicts.",
    ],
    // REASON_ORDER: right after tooLarge, ahead of the link reasons.
    [
      {
        total: 5,
        queued: [],
        skipped: [
          skip("a", "linkedLeaf"),
          skip("b", "submodule"),
          skip("c", "submodule"),
          skip("d", "tooLarge"),
          skip("e", "binary"),
        ],
      },
      "Nothing to resolve with AI: 1 file is binary, 1 is too large for AI, 2 are submodule conflicts, 1 is a symbolic link.",
    ],
  ];
  for (const [input, want] of rows)
    assert.equal(prefilterToast(input), want, JSON.stringify(input));
});

test("classification stays narrow: a mutant skipping every path refusal goes red", async () => {
  const narrow = await importMutated(
    ".endsWith(LINKED_ANCESTOR_TAIL)",
    ".length > 0",
  );
  const other = pathRefusal('its path starts with "-"');
  assert.equal(sidesRefusal("x", other), null);
  assert.equal(narrow.sidesRefusal("x", other), "linkedPath");
  // The leaf keeps its own reason, never the ancestor's copy.
  const folded = await importMutated(
    'if (pathRefusal.linkedLeaf) return "linkedLeaf";',
    'if (pathRefusal.linkedLeaf) return "linkedPath";',
  );
  const leaf = pathRefusal("it's a symbolic link", true);
  assert.equal(sidesRefusal("x", leaf), "linkedLeaf");
  assert.equal(folded.sidesRefusal("x", leaf), "linkedPath");
});

test("partition reads a refusal: a mutant ignoring it goes red", async () => {
  const mutated = await importMutated('"refused" in value', "false");
  const reads = [ok({ refused: "binary" })];
  const want = [{ path: "a.png", reason: "binary" }];
  assert.deepEqual(partition(["a.png"], reads).skipped, want);
  // The mutant reads the refusal as a verdict, which has no flags to read.
  assert.throws(() => mutated.partition(["a.png"], reads), TypeError);
});

/** The store's refusal routing, press arms, liveness, hold release, quiet
 *  landing and scoped retire: a refactor could drop any without a type error. */
function pinStore(store) {
  // A rejected read is classified; anything unclassified rethrows and queues.
  assert.match(
    store,
    /conflictSides\(scope, p, exclude\)\.then\([\s\S]{0,400}?\n\s*refusalRead,\n/,
  );
  assert.match(store, /appErrorDetail\(e\.kind, e\.message\)/);
  assert.match(store, /if \(refused === null\) throw e;/);
  // A press keeps an on-screen file of its set and clears anything else.
  assert.match(
    store,
    /const keep =\s*scopePath === scope &&\s*activePath !== null &&\s*paths\.includes\(activePath\);/,
  );
  assert.match(
    store,
    /keep\s*\?\s*\{ prefiltering: scope, queue: \[\] \}\s*:\s*\{\s*prefiltering: scope,\s*activePath: null,\s*queue: \[\],\s*scopePath: null,\s*\}/,
  );
  // A repeat is a no-op only while the run it repeats is live.
  assert.match(store, /prefilterRun\.key === key &&\s*isLive\(prefilterRun\)/);
  assert.match(
    store,
    /const stale = \(\) => prefilterRun !== run \|\| !isLive\(run\);/,
  );
  // A press bumps the ui epoch and claims it; a seeded start does neither (the
  // bump's own pin sits with the claimed-start pins below).
  assert.match(
    store,
    /run\.epoch === walkEpoch &&\s*\(run\.uiEpoch === null \|\|\s*run\.uiEpoch === useUiStore\.getState\(\)\.interactionEpoch\)/,
  );
  // A run that stops being live gives up its hold at once.
  assert.match(
    store,
    /if \(prefilterRun === null \|\| isLive\(prefilterRun\)\) return;\s*prefilterRun = null;\s*useConflictResolve\.setState\(\{ prefiltering: null \}\);/,
  );
  for (const action of ["startOne", "advance", "stop", "retire"]) {
    const body = new RegExp(
      `\\n    ${action}: \\([^)]*\\) => \\{([\\s\\S]*?)\\n    \\},`,
    ).exec(store);
    assert.ok(body, `the store must define ${action}`);
    assert.match(
      body[1],
      /walkEpoch\+\+;\s*releaseDeadRun\(\);/,
      `${action} must release a dead run's hold`,
    );
  }
  assert.match(
    store,
    /if \(s\.interactionEpoch !== prev\.interactionEpoch\) releaseDeadRun\(\);/,
  );
  // The landings (the arm, a self-heal advance) select without bumping; user
  // moves still bump.
  assert.match(store, /selectConflicted\(first, scope, true\);/);
  assert.match(
    store,
    /advance: \(opts\) => \{[\s\S]*?selectConflicted\(next, scopePath, opts\?\.landing === true\);/,
  );
  assert.match(store, /if \(landing\) ui\.advanceSelectedFile\(file\);/);
  // A start claimed at an earlier press drops once a newer interaction moved
  // the epoch, and otherwise lands without a second bump.
  assert.match(
    store,
    /claimed !== undefined &&\s*claimed !== useUiStore\.getState\(\)\.interactionEpoch/,
  );
  assert.match(
    store,
    /startOne: \(path, scope, opts\) => \{\s*const claimed = opts\?\.claimedEpoch;\s*if \(claimMoved\(claimed\)\) return;/,
  );
  assert.match(
    store,
    /selectConflicted\(path, scope, claimed !== undefined\);/,
  );
  assert.match(
    store,
    /const claimed = opts\?\.claimedEpoch;\s*if \(claimMoved\(claimed\)\) return;\s*\/\/ Ahead of the single-file arm/,
  );
  assert.match(
    store,
    /if \(!seeded && claimed === undefined\)\s*useUiStore\.getState\(\)\.noteUserInteraction\(\);\s*const run: PrefilterRun = \{[^}]*uiEpoch: seeded \? null : useUiStore\.getState\(\)\.interactionEpoch,/,
  );
  // Retire acts only for its own tree.
  assert.match(
    store,
    /if \(get\(\)\.scopePath !== scope && prefilterRun\?\.scope !== scope\) return;/,
  );
}

test("the store routes refusals, keeps or clears at the press, releases and retires", () => {
  const store = read("src/lib/stores/conflict-resolve.ts");
  pinStore(store);
  const mutations = [
    [/\n\s*refusalRead,\n/, "\n"],
    ["if (refused === null) throw e;", ""],
    ["appErrorDetail(e.kind, e.message)", "presentError(e).summary"],
    ["paths.includes(activePath)", "true"],
    ["? { prefiltering: scope, queue: [] }", "? { prefiltering: scope }"],
    [/(:\s*\{\s*prefiltering: scope,)\s*activePath: null,/, "$1"],
    [/ &&\s*isLive\(prefilterRun\)/, ""],
    ["prefilterRun !== run || !isLive(run)", "prefilterRun !== run"],
    ["if (!seeded && claimed === undefined)", "if (!seeded)"],
    ["if (!seeded && claimed === undefined)", "if (claimed === undefined)"],
    [
      /(startOne: \(path, scope, opts\) => \{\s*const claimed = opts\?\.claimedEpoch;)\s*if \(claimMoved\(claimed\)\) return;/,
      "$1",
    ],
    [
      /(const seeded = opts\?\.seeded === true;\s*const claimed = opts\?\.claimedEpoch;)\s*if \(claimMoved\(claimed\)\) return;/,
      "$1",
    ],
    [
      "selectConflicted(path, scope, claimed !== undefined);",
      "selectConflicted(path, scope);",
    ],
    [
      /claimed !== undefined &&\s*claimed !== useUiStore/,
      "claimed !== useUiStore",
    ],
    ["uiEpoch: seeded ? null : ", "uiEpoch: "],
    ["run.uiEpoch === null ||", "false ||"],
    [/(stop: \(\) => \{\s*walkEpoch\+\+;)\s*releaseDeadRun\(\);/, "$1"],
    [
      /(retire: \(scope\) => \{[\s\S]*?walkEpoch\+\+;)\s*releaseDeadRun\(\);/,
      "$1",
    ],
    ["if (s.interactionEpoch !== prev.interactionEpoch) releaseDeadRun();", ""],
    [
      "selectConflicted(first, scope, true);",
      "selectConflicted(first, scope);",
    ],
    ["if (landing) ui.advanceSelectedFile(file);", ""],
    [
      "selectConflicted(next, scopePath, opts?.landing === true);",
      "selectConflicted(next, scopePath);",
    ],
    ["&& prefilterRun?.scope !== scope) return;", ") return;"],
  ];
  for (const [from, to] of mutations) {
    const out = mutate(store, from, to);
    assert.throws(() => pinStore(out), undefined, `survived: ${from}`);
  }
});

const HOSTS = {
  view: "src/features/repository/ConflictResolveView.tsx",
  heal: "src/features/repository/use-walk-self-heal.ts",
  diff: "src/features/diff/DiffViewer.tsx",
  local: "src/features/pulls/ResolveConflictsView.tsx",
  remote: "src/features/pulls/ResolveRemotePrView.tsx",
  banner: "src/features/repository/ConflictBanner.tsx",
  pr: "src/features/pulls/RemotePrView.tsx",
};

/** The accept's generation check and read-time hold, the self-heal in every
 *  walk host (held while its tree reads, landing quietly), the takeovers' hold
 *  and retires, the banner's and the PR view's retires, and the seeded start. */
function pinHosts(src) {
  assert.match(src.view, /const walkGen = walkGeneration\(\);/);
  assert.match(
    src.view,
    /const owns =\s*walk\.scopePath === repoPath &&\s*walk\.activePath === path &&\s*walkGeneration\(\) === walkGen;/,
  );
  // An accept on a file a Resolve all kept on screen leaves the walk to the arm.
  assert.match(
    src.view,
    /const advances = owns && walk\.prefiltering !== repoPath;/,
  );
  assert.match(src.view, /advances && walk\.queue\.length > 0/);
  assert.match(src.view, /if \(advances\) walk\.advance\(\);/);
  assert.match(
    src.heal,
    /conflicted !== null &&\s*!conflicted\.includes\(activePath\)/,
  );
  assert.match(
    src.heal,
    /const reading = useConflictResolve\(\(s\) => s\.prefiltering === scope\);/,
  );
  assert.match(src.heal, /if \(!gone \|\| reading\) return;/);
  assert.match(src.heal, /\}, \[gone, reading, scope, activePath\]\);/);
  assert.match(
    src.heal,
    /if \(\s*walk\.scopePath === scope &&\s*walk\.activePath === activePath &&\s*walk\.prefiltering !== scope\s*\) \{\s*walk\.advance\(\{ landing: true \}\);/,
  );
  assert.match(
    src.diff,
    /useWalkSelfHeal\(\s*repoPath,\s*status\.data && !status\.isPlaceholderData/,
  );
  for (const host of ["local", "remote"]) {
    const s = src[host];
    assert.match(
      s,
      /useWalkSelfHeal\(\s*worktreePath,\s*status\.data && !status\.isPlaceholderData \? conflictedPaths : null,/,
      `${host} must self-heal its walk`,
    );
    assert.match(s, /\(s\) => s\.prefiltering === worktreePath/);
    // The remote host's running discard holds this button too, behind the read.
    assert.match(
      s,
      host === "remote"
        ? /reason=\{\(\(\) => \{\s*switch \(true\) \{\s*case prefilterHold:\s*return PREFILTER_READ_REASON;\s*case busy:\s*return ACT_PENDING_REASON;/
        : /reason=\{prefilterHold \? PREFILTER_READ_REASON : undefined\}/,
    );
    // Hidden, so the button keeps its name and nests no live region.
    assert.match(
      s,
      /\{prefilterHold \? \(\s*<Spinner aria-hidden data-icon="inline-start" \/>/,
    );
    assert.equal(
      s.match(/retireWalk\(/g)?.length,
      2,
      `${host} must retire its walk on abort and on finish`,
    );
  }
  assert.match(
    src.banner,
    /async function doAbort\(target: RepoOp(?:, [^)]*)?\) \{(?:(?!await)[^}])*retireWalk\(repoPath\);/,
  );
  assert.match(
    src.remote,
    /startAll\(aiPaths, worktreePath, \{ seeded: true \}\);/,
  );
  // A seeded run ends with its takeover: a confirmed discard, once nothing running
  // refuses it, retires it before the abort's await, and a PR switch retires the
  // tree it left.
  assert.match(
    src.pr,
    /ask\(DISCARD_RESOLVE_CONFIRM\)\)\) return;\s*if \(refuse\(\)\) return;\s*(?:\/\/[^\n]*\n\s*)*useConflictResolve\.getState\(\)\.retire\(target\.worktreePath\);\s*try \{/,
  );
  assert.match(
    src.pr,
    /if \(resolve\) setLeftResolve\(resolve\.worktreePath\);\s*setResolve\(null\);/,
  );
  assert.match(
    src.pr,
    /if \(leftResolve === null\) return;\s*useConflictResolve\.getState\(\)\.retire\(leftResolve\);\s*setLeftResolve\(null\);\s*\}, \[leftResolve\]\);/,
  );
}

test("the walk hosts check the generation, self-heal, hold and retire", () => {
  const src = Object.fromEntries(
    Object.entries(HOSTS).map(([k, file]) => [k, read(file)]),
  );
  pinHosts(src);
  const mutations = [
    ["view", " &&\n        walkGeneration() === walkGen;", ";"],
    ["heal", "conflicted !== null &&", ""],
    ["heal", "walk.activePath === activePath &&", "true &&"],
    ["diff", "status.data && !status.isPlaceholderData", "status.data"],
    ["local", "status.data && !status.isPlaceholderData ? ", "true ? "],
    [
      "remote",
      "s.prefiltering === worktreePath",
      "s.prefiltering === repoPath",
    ],
    ["local", "reason={prefilterHold ? PREFILTER_READ_REASON : undefined}", ""],
    ["remote", "return PREFILTER_READ_REASON;", "return undefined;"],
    ["remote", /\n\s*retireWalk\(worktreePath\);\n/, "\n"],
    ["banner", "    retireWalk(repoPath);\n", ""],
    ["remote", ", { seeded: true }", ""],
    ["view", "owns && walk.prefiltering !== repoPath", "owns"],
    ["view", "if (advances) walk.advance();", "if (owns) walk.advance();"],
    ["heal", "if (!gone || reading) return;", "if (!gone) return;"],
    ["heal", "[gone, reading, scope, activePath]", "[gone, scope, activePath]"],
    ["heal", "walk.advance({ landing: true });", "walk.advance();"],
    ["local", "<Spinner aria-hidden ", "<Spinner "],
    ["remote", "<Spinner aria-hidden ", "<Spinner "],
    [
      "pr",
      /\n\s*useConflictResolve\.getState\(\)\.retire\(target\.worktreePath\);\n/,
      "\n",
    ],
    ["pr", "if (resolve) setLeftResolve(resolve.worktreePath);", ""],
    ["pr", ".retire(leftResolve);", ".stop();"],
  ];
  for (const [key, from, to] of mutations) {
    const out = { ...src, [key]: mutate(src[key], from, to) };
    assert.throws(() => pinHosts(out), undefined, `survived: ${key} ${from}`);
  }
});
