// Feeds sync.ts's `certainSubmoduleRemoveAnswer` the backend's own recorded
// answers to its four reads (commit ids and temp paths normalized), and expects
// the real remove's refusal or null, for exactly the repositories manage.rs's
// `remove_reads_and_refusals_match_the_mirror_fixture` records: a conflict; a
// merge, rebase, cherry-pick or revert; a merge plus an unstaged .gitmodules; an
// untracked or unstaged .gitmodules; two non-submodule paths; a clean submodule.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(
    /\r\n/g,
    "\n",
  );

const SYNC = read("src/lib/git/queries/sync.ts");
const FIXTURE = JSON.parse(
  read("src-tauri/src/git/submodule/remove-refusal-cases.json"),
);

/** `certainSubmoduleRemoveAnswer` itself, type-stripped and bound to `api`;
 *  any other sync.ts module-local name it reaches for is unbound and throws. */
function loadAnswer(sync, api) {
  const signature = "\nasync function certainSubmoduleRemoveAnswer(";
  const at = sync.indexOf(signature);
  if (at < 0 || sync.indexOf(signature, at + 1) >= 0)
    throw new Error(
      "expected one `async function certainSubmoduleRemoveAnswer(`",
    );
  const end = sync.indexOf("\n}\n", at);
  if (end < 0) throw new Error("no end for `certainSubmoduleRemoveAnswer`");
  const js = stripTypeScriptTypes(sync.slice(at + 1, end + 2));
  return new Function("api", `${js}\nreturn certainSubmoduleRemoveAnswer;`)(
    api,
  );
}

const REPO = "/repo";
/** The fixture's cases and each one's paths, in the order rows are checked. */
const ROWS = {
  conflict: ["libs/dep"],
  midOp: ["libs/dep"],
  midOpRebase: ["libs/dep"],
  midOpCherryPick: ["libs/dep"],
  midOpRevert: ["libs/dep"],
  mergeAndGitmodules: ["libs/dep"],
  untracked: ["libs/dep"],
  unstaged: ["libs/dep"],
  notSubmodule: ["libs/dep", "vendor/sdk"],
  clean: ["libs/dep"],
};
const PROBES = [
  "gitOpState",
  "gitStatus",
  "gitSubmoduleChanges",
  "gitSubmodules",
];

const sameKeys = (object, keys) =>
  isDeepStrictEqual(Object.keys(object).sort(), [...keys].sort());

/** The fixture as `{ name, path, reads, refusal }` rows. Exact keys for the
 *  cases and paths in ROWS, `reads` and `refusal`, the four probes and one of
 *  `ok` / `err` per read; a refusal is null or has a string `kind` and
 *  `message` (its other keys meet the answer comparison); anything else throws. */
function expectations(fixture) {
  if (!sameKeys(fixture, Object.keys(ROWS)))
    throw new Error(`fixture cases ${Object.keys(fixture)}`);
  const rows = [];
  for (const [name, paths] of Object.entries(ROWS)) {
    const byPath = fixture[name];
    if (
      typeof byPath !== "object" ||
      byPath === null ||
      !sameKeys(byPath, paths)
    )
      throw new Error(
        `fixture case ${name} paths ${Object.keys(byPath ?? {})}`,
      );
    for (const path of paths) {
      const row = byPath[path];
      const what = `fixture ${name} ${path}`;
      if (!sameKeys(row ?? {}, ["reads", "refusal"]))
        throw new Error(`${what} lacks reads or refusal`);
      if (!sameKeys(row.reads ?? {}, PROBES))
        throw new Error(`${what} reads ${Object.keys(row.reads ?? {})}`);
      for (const probe of PROBES) {
        const answer = row.reads[probe];
        if (
          typeof answer !== "object" ||
          answer === null ||
          !(sameKeys(answer, ["ok"]) || sameKeys(answer, ["err"]))
        )
          throw new Error(`${what} ${probe} is not one ok or err`);
      }
      const { refusal } = row;
      if (
        refusal !== null &&
        (typeof refusal?.kind !== "string" ||
          typeof refusal?.message !== "string")
      )
        throw new Error(`${what} refusal lacks a kind or message`);
      rows.push({ name, path, reads: row.reads, refusal });
    }
  }
  return rows;
}

/** The fake api answering each probe from its recorded read, recording each
 *  call's arguments. */
function fakeApi(reads) {
  const calls = [];
  const api = {};
  for (const probe of PROBES)
    api[probe] = async (...args) => {
      calls.push([probe, ...args]);
      if ("err" in reads[probe]) throw structuredClone(reads[probe].err);
      return structuredClone(reads[probe].ok);
    };
  return { calls, api };
}

/** The first row whose TS answer isn't the backend's, or whose probes weren't
 *  each called once on this repository (checked after the predictor returns,
 *  so its own read-error handling can't hide a wrong argument); null when every
 *  one matches. */
async function mismatch(sync, fixture) {
  for (const { name, path, reads, refusal } of expectations(fixture)) {
    const { calls, api } = fakeApi(reads);
    const answer = await loadAnswer(sync, api)(REPO, path);
    const got = [...calls].sort((a, b) => a[0].localeCompare(b[0]));
    const want = [
      ["gitOpState", REPO],
      ["gitStatus", REPO],
      ["gitSubmoduleChanges", REPO, path, false],
      ["gitSubmodules", REPO],
    ];
    if (!isDeepStrictEqual(got, want))
      return `${name} ${path}: probes ${JSON.stringify(got)}`;
    const expected = refusal === null ? null : { error: refusal };
    if (!isDeepStrictEqual(answer, expected))
      return `${name} ${path}: backend ${JSON.stringify(expected)}, ts ${JSON.stringify(answer)}`;
  }
  return null;
}

/** The text of `sync` from the unique `start` through the end of `endWith`. */
function block(sync, start, endWith) {
  const at = sync.indexOf(start);
  if (at < 0 || sync.indexOf(start, at + 1) >= 0)
    throw new Error(`expected one ${start}`);
  const end = sync.indexOf(endWith, at);
  if (end < 0) throw new Error(`no ${endWith} after ${start}`);
  return sync.slice(at, end + endWith.length);
}

/** `sync` with `moved` cut out and re-inserted before the unique `before`. */
function moveBefore(sync, moved, before) {
  const cut = sync.replace(moved, () => "");
  assert.notEqual(cut, sync, "the block to move");
  const at = cut.indexOf(before);
  assert.ok(at >= 0 && cut.indexOf(before, at + 1) < 0, before);
  return cut.slice(0, at) + moved + cut.slice(at);
}

const replaced = (from, to) => {
  const sync = SYNC.replace(from, () => to);
  assert.notEqual(sync, SYNC, from);
  return sync;
};

test("certainSubmoduleRemoveAnswer's answers match the backend's", async () => {
  assert.equal(await mismatch(SYNC, FIXTURE), null);
});

test("the 11 rows hold one removal and six distinct refusals", () => {
  const rows = expectations(FIXTURE);
  assert.equal(rows.length, 11);
  assert.deepEqual(
    rows.filter((r) => r.refusal === null).map((r) => r.name),
    ["clean"],
  );
  // The four operation rows share the mid-op refusal; mergeAndGitmodules too.
  assert.equal(
    new Set(rows.map((r) => r.refusal?.message ?? null)).size,
    rows.length - 5 + 1,
  );
});

test("a fixture message changed on its own fails (in-memory mutation)", async () => {
  const fixture = structuredClone(FIXTURE);
  fixture.unstaged["libs/dep"].refusal.message =
    "invalid argument: Unstaged changes to .gitmodules — stage or drop them first.";
  assert.match((await mismatch(SYNC, fixture)) ?? "", /^unstaged libs\/dep: /);
});

test("a TS change on its own fails (in-memory mutation)", async () => {
  const conflictCheck = block(
    SYNC,
    '  if (status.value.entries.some((e) => e.unstaged === "conflicted"))\n',
    'resolve the conflicts first.",\n    );\n',
  );
  const opCheck = block(
    SYNC,
    "  if (!op) return null;\n",
    'finish or abort it first.",\n    );\n',
  );
  const gitmodulesCheck = block(
    SYNC,
    "  const gitmodules = status.value.entries.find(\n",
    'stage or discard them first.",\n    );\n',
  );
  const listCheck = block(
    SYNC,
    "  if (!subs) return null;\n",
    "return refused(`not a submodule: ${path}`);\n",
  );
  const flags = "if (merging || rebasing || cherryPicking || reverting)";
  for (const [what, sync, want] of [
    [
      "midOp text",
      replaced("finish or abort it first.", "abort it first."),
      "midOp libs/dep: backend",
    ],
    [
      "quoted path",
      replaced("not a submodule: ${path}", "not a submodule: '${path}'"),
      "notSubmodule libs/dep: backend",
    ],
    [
      "fixed path",
      replaced("not a submodule: ${path}", "not a submodule: libs/dep"),
      "notSubmodule vendor/sdk: backend",
    ],
    [
      "untracked text",
      replaced(".gitmodules isn't tracked yet", ".gitmodules is untracked"),
      "untracked libs/dep: backend",
    ],
    [
      "operation checked before conflicts",
      moveBefore(SYNC, opCheck, conflictCheck),
      "conflict libs/dep: backend",
    ],
    [
      ".gitmodules checked before the operation",
      moveBefore(SYNC, gitmodulesCheck, opCheck),
      "mergeAndGitmodules libs/dep: backend",
    ],
    [
      "gitlink checked before .gitmodules",
      moveBefore(SYNC, listCheck, gitmodulesCheck),
      "untracked libs/dep: backend",
    ],
    [
      "merging dropped",
      replaced(flags, "if (rebasing || cherryPicking || reverting)"),
      "midOp libs/dep: backend",
    ],
    [
      "rebasing dropped",
      replaced(flags, "if (merging || cherryPicking || reverting)"),
      "midOpRebase libs/dep: backend",
    ],
    [
      "cherryPicking dropped",
      replaced(flags, "if (merging || rebasing || reverting)"),
      "midOpCherryPick libs/dep: backend",
    ],
    [
      "reverting dropped",
      replaced(flags, "if (merging || rebasing || cherryPicking)"),
      "midOpRevert libs/dep: backend",
    ],
    [
      "a missing checkout answered early",
      replaced(
        "  if (!status) return null;\n",
        '  if (!status) return null;\n  if (changes?.value.checkout === "missing") return null;\n',
      ),
      "untracked libs/dep: backend",
    ],
    [
      "a staged side required of .gitmodules",
      replaced(
        '(e) => e.path === ".gitmodules" && e.unstaged !== null',
        '(e) => e.path === ".gitmodules" && e.unstaged !== null && e.staged !== null',
      ),
      "untracked libs/dep: backend",
    ],
    [
      "a clean checkout read as dirty",
      replaced("c.filesTotal > 0", "c.filesTotal >= 0"),
      "clean libs/dep: backend",
    ],
    [
      "submodules read from the path",
      replaced(
        "read(() => api.gitSubmodules(repo))",
        "read(() => api.gitSubmodules(path))",
      ),
      "conflict libs/dep: probes",
    ],
  ]) {
    const got = (await mismatch(sync, FIXTURE)) ?? "";
    assert.ok(got.startsWith(want), `${what}: ${got}`);
  }
});

/** The one text `pattern` captures in `source`, its `placeholder` as `<at>`. */
function sentence(source, pattern, placeholder) {
  const found = [...source.matchAll(pattern)];
  if (found.length !== 1) throw new Error(`${found.length} of ${pattern}`);
  return found[0][1].replace(placeholder, () => "<at>");
}
/** Rust joins a string's line that ends in a backslash to the next one's text. */
const rustSentence = (manage) =>
  sentence(
    manage,
    /async fn refuse_worktrees_inside\([^}]*?InvalidArgument\(format!\(\s*"([^"]*)"/g,
    "{at}",
  ).replace(/\\\n\s*/g, "");
const tsSentence = (sync) =>
  sentence(
    sync,
    /const worktreeInsideMessage = \(at: string\) =>\s*`([^`]*)`;/g,
    "${at}",
  );

test("a worktree inside the folder is refused in the backend's sentence", () => {
  const manage = read("src-tauri/src/git/submodule/manage.rs");
  const rust = rustSentence(manage);
  assert.match(rust, /^Can't remove the submodule while .* at <at> first\.$/);
  assert.equal(tsSentence(SYNC), rust);
  // Either side changed on its own fails (in-memory mutation).
  const words = "is inside its folder";
  assert.notEqual(tsSentence(replaced(words, "is in its folder")), rust);
  const at = manage.indexOf("async fn refuse_worktrees_inside(");
  const changed =
    manage.slice(0, at) + manage.slice(at).replace(words, "is in its folder");
  assert.notEqual(rustSentence(changed), rust);
});

test("a fixture off its shape fails closed (in-memory mutation)", async () => {
  for (const [what, edit, error] of [
    ["a missing case", (f) => delete f.midOpRevert, /fixture cases /],
    ["an extra case", (f) => (f.renamed = {}), /fixture cases /],
    [
      "a missing path",
      (f) => delete f.notSubmodule["vendor/sdk"],
      /fixture case notSubmodule paths libs\/dep$/,
    ],
    [
      "an extra path",
      (f) => (f.notSubmodule["third/one"] = f.notSubmodule["libs/dep"]),
      /fixture case notSubmodule paths /,
    ],
    [
      "a missing refusal",
      (f) => delete f.conflict["libs/dep"].refusal,
      /fixture conflict libs\/dep lacks reads or refusal/,
    ],
    [
      "a missing read",
      (f) => delete f.clean["libs/dep"].reads.gitOpState,
      /fixture clean libs\/dep reads /,
    ],
    [
      "a read neither ok nor err",
      (f) => (f.clean["libs/dep"].reads.gitStatus = { value: {} }),
      /fixture clean libs\/dep gitStatus is not one ok or err/,
    ],
    [
      "a refusal without its message",
      (f) => delete f.conflict["libs/dep"].refusal.message,
      /fixture conflict libs\/dep refusal lacks a kind or message/,
    ],
  ]) {
    const fixture = structuredClone(FIXTURE);
    edit(fixture);
    await assert.rejects(mismatch(SYNC, fixture), error, what);
  }
});
