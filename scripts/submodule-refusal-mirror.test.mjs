// Runs src/lib/git/queries/sync.ts's `certainSubmoduleRemoveAnswer`, the
// frontend's prediction of a submodule removal's refusals, over fake reads of
// the repository each case of the Rust test
// `remove_refusals_match_the_frontend_mirror_fixture` (manage.rs) builds, and
// checks it against that test's pinned wire output, remove-refusal-cases.json.
// A fixture lacking a case, a path or a field fails rather than passing.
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
const clean = {
  merging: false,
  rebasing: false,
  cherryPicking: false,
  reverting: false,
};
const merging = { ...clean, merging: true };
const listed = [{ path: "libs/dep" }];
const SHA = "0123456789abcdef0123456789abcdef01234567";
const cleanCheckout = {
  checkout: "ok",
  fromSha: SHA,
  toSha: SHA,
  filesTotal: 0,
};
const noCheckout = { checkout: "unreadable", reason: "not a submodule" };

/** Each case's reads, describing the repository the Rust test builds for it. */
const CASES = {
  // host_with_submodule, then a conflicted merge of host.txt: unmerged AND
  // MERGE_HEAD.
  conflict: {
    entries: [{ path: "host.txt", unstaged: "conflicted" }],
    op: merging,
    subs: listed,
    changes: cleanCheckout,
  },
  // host_with_submodule, then a bare MERGE_HEAD: a merge, nothing unmerged.
  midOp: { entries: [], op: merging, subs: listed, changes: cleanCheckout },
  // A plain seed_repo with an untracked `.gitmodules`: no submodule listed.
  untracked: {
    entries: [{ path: ".gitmodules", unstaged: "untracked" }],
    op: clean,
    subs: [],
    changes: noCheckout,
  },
  // host_with_submodule, then an unstaged `.gitmodules` edit.
  unstaged: {
    entries: [{ path: ".gitmodules", unstaged: "modified" }],
    op: clean,
    subs: listed,
    changes: cleanCheckout,
  },
  // A plain seed_repo: nothing changed, no submodule listed.
  notSubmodule: { entries: [], op: clean, subs: [], changes: noCheckout },
};

/** A settled host whose submodule checkout is readable and clean. */
const CLEAN_HOST = {
  entries: [],
  op: clean,
  subs: listed,
  changes: cleanCheckout,
};

/** The fake api over `reads`, recording each probe's arguments. */
function fakeApi({ entries, op, subs, changes }) {
  const calls = [];
  const probe =
    (name, value) =>
    async (...args) => {
      calls.push([name, ...args]);
      return structuredClone(value);
    };
  return {
    calls,
    api: {
      gitStatus: probe("gitStatus", { entries }),
      gitOpState: probe("gitOpState", op),
      gitSubmodules: probe("gitSubmodules", subs),
      gitSubmoduleChanges: probe("gitSubmoduleChanges", changes),
    },
  };
}

/** The predictor's answer for `path` over `reads`, plus a note when its probes
 *  weren't each called once on this repository (checked after it returns, so
 *  its own read-error handling can't hide a wrong argument). */
async function predict(sync, reads, path) {
  const { calls, api } = fakeApi(reads);
  const answer = await loadAnswer(sync, api)(REPO, path);
  const got = [...calls].sort((a, b) => a[0].localeCompare(b[0]));
  const want = [
    ["gitOpState", REPO],
    ["gitStatus", REPO],
    ["gitSubmoduleChanges", REPO, path, false],
    ["gitSubmodules", REPO],
  ];
  const probes = isDeepStrictEqual(got, want)
    ? null
    : `probes ${JSON.stringify(got)}`;
  return { answer, probes };
}

/** The fixture's refusals as `{ name, path, wire }` rows: exactly the cases in
 *  CASES, notSubmodule under exactly two paths (so a fixed path can't pass)
 *  and every other case under exactly one, each wire a string `kind` and
 *  `message`; anything else throws. */
function expectations(fixture) {
  const extra = Object.keys(fixture).filter((k) => !Object.hasOwn(CASES, k));
  if (extra.length) throw new Error(`fixture case not driven here: ${extra}`);
  const rows = [];
  for (const name of Object.keys(CASES)) {
    const byPath = fixture[name];
    if (typeof byPath !== "object" || byPath === null)
      throw new Error(`fixture lacks case ${name}`);
    const paths = Object.keys(byPath);
    const want = name === "notSubmodule" ? 2 : 1;
    if (paths.length !== want)
      throw new Error(
        `fixture case ${name} has ${paths.length} path(s), not ${want}`,
      );
    for (const path of paths) {
      const wire = byPath[path];
      if (typeof wire?.kind !== "string" || typeof wire?.message !== "string")
        throw new Error(`fixture ${name} ${path} lacks a kind or message`);
      rows.push({ name, path, wire });
    }
  }
  return rows;
}

/** The first row whose TS answer isn't exactly the backend's wire error, or
 *  whose probes were wrong; null when every one matches. */
async function mismatch(sync, fixture) {
  for (const { name, path, wire } of expectations(fixture)) {
    const { answer, probes } = await predict(sync, CASES[name], path);
    if (probes) return `${name} ${path}: ${probes}`;
    if (!isDeepStrictEqual(answer, { error: wire }))
      return `${name} ${path}: backend ${JSON.stringify(wire)}, ts ${JSON.stringify(answer)}`;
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

const withMessage = (name, path, message) => {
  const fixture = structuredClone(FIXTURE);
  fixture[name][path].message = message;
  return fixture;
};

test("certainSubmoduleRemoveAnswer's refusals match the backend's", async () => {
  assert.equal(await mismatch(SYNC, FIXTURE), null);
});

test("every case reaches its own refusal, and a clean host refuses nothing", async () => {
  const rows = expectations(FIXTURE);
  assert.equal(rows.length, 6);
  assert.equal(new Set(rows.map((r) => r.wire.message)).size, rows.length);
  assert.deepEqual(await predict(SYNC, CLEAN_HOST, "libs/dep"), {
    answer: null,
    probes: null,
  });
});

test("a clean checkout read as dirty fails (in-memory mutation)", async () => {
  const sync = replaced("c.filesTotal > 0", "c.filesTotal >= 0");
  const { answer } = await predict(sync, CLEAN_HOST, "libs/dep");
  assert.equal(answer?.outcome?.refusedDirty, true);
});

test("a fixture message changed on its own fails (in-memory mutation)", async () => {
  const fixture = withMessage(
    "unstaged",
    "libs/dep",
    "invalid argument: Unstaged changes to .gitmodules — stage or drop them first.",
  );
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
  const listCheck = block(
    SYNC,
    "  if (!subs) return null;\n",
    "return refused(`not a submodule: ${path}`);\n",
  );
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
      "merging dropped",
      replaced("if (merging || rebasing", "if (rebasing"),
      "midOp libs/dep: backend",
    ],
    [
      "gitlink checked before .gitmodules",
      moveBefore(SYNC, listCheck, "  const gitmodules = "),
      "untracked libs/dep: backend",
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

test("a fixture missing a case, a path or a field fails closed (in-memory mutation)", async () => {
  const noCase = structuredClone(FIXTURE);
  delete noCase.midOp;
  await assert.rejects(mismatch(SYNC, noCase), /fixture lacks case midOp/);
  const onePath = structuredClone(FIXTURE);
  delete onePath.notSubmodule["vendor/sdk"];
  await assert.rejects(
    mismatch(SYNC, onePath),
    /fixture case notSubmodule has 1 path\(s\), not 2/,
  );
  const threePaths = structuredClone(FIXTURE);
  threePaths.notSubmodule["third/one"] = {
    kind: "invalidArgument",
    message: "invalid argument: not a submodule: third/one",
  };
  await assert.rejects(
    mismatch(SYNC, threePaths),
    /fixture case notSubmodule has 3 path\(s\), not 2/,
  );
  const noField = structuredClone(FIXTURE);
  delete noField.conflict["libs/dep"].message;
  await assert.rejects(
    mismatch(SYNC, noField),
    /fixture conflict libs\/dep lacks a kind or message/,
  );
  const extra = { ...structuredClone(FIXTURE), renamed: {} };
  await assert.rejects(mismatch(SYNC, extra), /fixture case not driven here/);
});
