// Pins that every frontend call which deletes or moves a checkout folder stops
// what runs inside it first. The eight entry points are `removeWorktree`,
// `removeWorktreeForCleanup`, `deleteRepoFolder`, `gitSubmoduleRemove`
// (`api.gitSubmoduleRemove(` included), `moveUserWorktree` and the agent
// engine's `keepSession`, `discardSession` and `resumeSession` (which first
// deletes what is left of a partly-there folder). Rule A (census,
// over every .ts/.tsx under src outside src/test): each call of one of them
// sits inside the body of a ROSTER site in the same file that names that
// callee, and each site holds exactly its expected number of calls; a call
// anywhere else is reported as not in the roster. Rule B (order, per site): a
// DIRECT site's body holds `await releaseFolder(` before its first delete or
// move call. Rule C (hold, per direct site): after that release the body holds
// a `finally` block calling the handle's `done()`, so the start hold lifts
// whatever the write did. The one WRAPPER site, `runBatch`, calls
// `removeWorktreeForCleanup`, whose release lives inside it after its
// fire-time refusals, so the proof is that function's body instead: it calls
// `removeWorktreeFreeingBranch` (a direct site) and holds no direct
// `removeWorktree(` call. A RELEASED site hands its call to the store's
// `withFolderReleased`, inline or as its `write`, and holds no `write()` of its
// own before that hand-over; the helper's own body is held to Rules B and C
// around its `await write()`.
// `removeWorktreeForCleanup`'s Rule A role: it is NOT a site a call may sit in.
// Its declaration is no call (the keyword `function` precedes the name), and a
// delete call written inside its body is reported as not in the roster, beside
// the wrapper problem it causes for `runBatch`.
//
// CONTRACT. It reads masked source text (comments and strings blanked) and runs
// nothing, so it cannot see a delete reached through an import alias, a
// re-export under another name, or `invoke("git_worktree_remove"` written
// directly; a `releaseFolder` that sits earlier in the body on a branch that
// does not lead to the call (it compares offsets, not control flow); whether the
// released folder is the one deleted, or whether a released site's write that
// skips the hand-over deletes nothing (the store tests pin both); or the forget half (forget only after a
// successful delete or move), which the component and store tests pin. A
// check-first site's certain-refusal arm returns, throws or skips the block
// holding both the release and the delete, writing nothing, so the rules pass
// it as they pass any early exit; that it releases nothing and deletes nothing
// is pinned by the store and hook tests, not here. Rule C sees a `done()` in a
// `finally`, not that it is the release's own handle or that every path
// reaches that block.
//
// Runs in CI's installless `guards` job, so node built-ins and the repo's own
// masker only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  lineOf,
  loadCorpus,
  maskNonCode,
  matchBrace,
  ScanError,
  srcEntries,
} from "./lib/ts-mask.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const STORE = "src/features/agent/store/actions.ts";
const REMOVAL = "src/lib/stores/worktree-removal.ts";
const REPO_DIALOGS = "src/features/repository/RepoDialogs.tsx";
const SYNC = "src/lib/git/queries/sync.ts";
const CLEANUP = "src/features/repository/CleanupBranchesDialog.tsx";
const WORKTREES = "src/lib/git/queries/worktrees.ts";

const CENSUS =
  /(?<![\w$])(removeWorktree|removeWorktreeForCleanup|deleteRepoFolder|gitSubmoduleRemove|moveUserWorktree|keepSession|discardSession|resumeSession)\s*\(/g;
const RELEASE = /(?<![\w$])await releaseFolder\(/;
const FREEING = /(?<![\w$])removeWorktreeFreeingBranch\s*\(/g;
const FINALLY = /(?<![\w$])finally\s*\{/g;
const DONE = /\??\.done\(\)/;
const HANDOVER = /(?<![\w$])withFolderReleased\s*\(/g;
const WRITE = /(?<![\w$])write\(\)/;

/** Whether `callee`'s one call in `body` runs only behind the release helper:
 *  inside the arguments of a `withFolderReleased(` call, or in the `write` such a
 *  call is handed, with no `write()` ahead of it. */
function handedOver(body, callee) {
  const at = deleteCalls(body).find((c) => c.callee === callee)?.at ?? -1;
  const written = /\bconst write = /.exec(body);
  const inWrite =
    written !== null &&
    written.index < at &&
    at < statementEnd(body, written.index);
  return [...body.matchAll(HANDOVER)].some((m) => {
    const open = m.index + m[0].length - 1;
    const close = matchBrace(body, open);
    if (at > open && at < close) return true;
    return (
      inWrite &&
      /(?<![\w$])write(?![\w$(])/.test(body.slice(open, close)) &&
      !WRITE.test(body.slice(0, m.index))
    );
  });
}

/** The offset of the `;` that ends the statement starting at `from`. */
function statementEnd(body, from) {
  for (let i = from; i < body.length; i++) {
    if ("({[".includes(body[i])) i = matchBrace(body, i);
    else if (body[i] === ";") return i;
  }
  return -1;
}

/** Whether `body` holds, after offset `from`, a `finally` block whose own
 *  text calls `done()`. */
function doneInFinally(body, from) {
  return [...body.matchAll(FINALLY)].some((m) => {
    if (m.index < from) return false;
    const open = m.index + m[0].length - 1;
    const close = matchBrace(body, open);
    return close !== -1 && DONE.test(body.slice(open, close + 1));
  });
}

/** `params: true` heads end at the parameter list's `(`; the body opens at the
 *  first `{` after its closing paren (no return type here holds a brace). */
const SITES = [
  {
    file: STORE,
    name: "keep",
    head: /\bexport async function keep\(/g,
    params: true,
    callee: "keepSession",
    count: 1,
    proof: "released",
  },
  {
    file: STORE,
    name: "discardNow",
    head: /\basync function discardNow\(/g,
    params: true,
    callee: "discardSession",
    count: 1,
    proof: "released",
  },
  {
    file: STORE,
    name: "resume",
    head: /\bexport const resume = \(/g,
    params: true,
    callee: "resumeSession",
    count: 1,
    proof: "released",
  },
  {
    file: REMOVAL,
    name: "run",
    head: /\basync function run\(/g,
    params: true,
    callee: "removeWorktree",
    count: 1,
    proof: "direct",
  },
  {
    // Both calls sit in its retry's `attempt` arrow; the release precedes it.
    file: REMOVAL,
    name: "removeWorktreeFreeingBranch",
    head: /\basync function removeWorktreeFreeingBranch\(/g,
    params: true,
    callee: "removeWorktree",
    count: 2,
    proof: "direct",
  },
  {
    file: REPO_DIALOGS,
    name: "confirm",
    head: /\basync function confirm\(/g,
    params: true,
    callee: "deleteRepoFolder",
    count: 1,
    proof: "direct",
  },
  {
    file: SYNC,
    name: "useRemoveSubmodule",
    head: /\bexport function useRemoveSubmodule\(/g,
    params: true,
    callee: "gitSubmoduleRemove",
    count: 1,
    proof: "direct",
  },
  {
    file: WORKTREES,
    name: "useMoveUserWorktree",
    head: /\bexport function useMoveUserWorktree\(/g,
    params: true,
    callee: "moveUserWorktree",
    count: 1,
    proof: "direct",
  },
  {
    file: CLEANUP,
    name: "runBatch",
    head: /\basync function runBatch\(/g,
    params: true,
    callee: "removeWorktreeForCleanup",
    count: 1,
    proof: "wrapper",
  },
];

/** Read by Rule B for the wrapper site only; never a Rule A container. */
const WRAPPER = {
  file: REMOVAL,
  name: "removeWorktreeForCleanup",
  head: /\bexport async function removeWorktreeForCleanup\(/g,
  params: true,
};

/** The released sites' helper; never a Rule A container. */
const HELPER = {
  file: STORE,
  name: "withFolderReleased",
  head: /\basync function withFolderReleased\(/g,
  params: true,
};

/** `[open, close]` of a site's body in `masked`, or a problem string. */
function siteBody(masked, site) {
  const heads = [...masked.matchAll(site.head)];
  if (heads.length !== 1)
    return `${site.file} · ${site.name} · expected one head, found ${heads.length}`;
  let open = heads[0].index + heads[0][0].length - 1;
  if (site.params) {
    const paramsClose = matchBrace(masked, open);
    if (paramsClose === -1)
      return `${site.file} · ${site.name} · parameter list not closed`;
    open = masked.indexOf("{", paramsClose);
    if (open === -1) return `${site.file} · ${site.name} · no body`;
  }
  const close = matchBrace(masked, open);
  return close === -1
    ? `${site.file} · ${site.name} · body not closed`
    : [open, close];
}

/** Every delete CALL in `masked`: a census match that `function` does not
 *  immediately precede (that is its declaration). */
function deleteCalls(masked) {
  return [...masked.matchAll(CENSUS)]
    .filter((m) => !/\bfunction\s*$/.test(masked.slice(0, m.index)))
    .map((m) => ({ callee: m[1], at: m.index }));
}

/** `files` is a Map of repo-relative path → LF text. Returns the problem list;
 *  input it cannot read is a problem too, never a skip. */
function problems(files) {
  if (files.size === 0) return ["empty corpus"];
  const masked = new Map();
  const out = [];
  for (const [rel, text] of files) {
    try {
      masked.set(rel, maskNonCode(text, rel.endsWith(".tsx")));
    } catch (e) {
      if (e instanceof ScanError) out.push(`${rel} · unreadable: ${e.message}`);
      else throw e;
    }
  }
  if (out.length > 0) return out;

  const bodies = new Map();
  for (const site of [...SITES, WRAPPER, HELPER]) {
    const m = masked.get(site.file);
    const body = m === undefined ? `${site.file} · missing` : siteBody(m, site);
    if (typeof body === "string") out.push(body);
    else bodies.set(site, body);
  }
  if (out.length > 0) return out;

  // Rule A: census.
  let total = 0;
  const counts = new Map(SITES.map((s) => [s, 0]));
  for (const [rel, m] of masked) {
    for (const call of deleteCalls(m)) {
      total++;
      const site = SITES.find((s) => {
        const [open, close] = bodies.get(s);
        return (
          s.file === rel &&
          s.callee === call.callee &&
          call.at > open &&
          call.at < close
        );
      });
      if (site) counts.set(site, counts.get(site) + 1);
      else
        out.push(
          `${rel}:${lineOf(m, call.at)} · ${call.callee} · not in the roster`,
        );
    }
  }
  if (total === 0) return ["no delete call found in the corpus"];
  for (const [site, n] of counts)
    if (n !== site.count)
      out.push(
        `${site.file} · ${site.name} · ${site.callee} × ${n}, expected ${site.count}`,
      );

  // Rule B: order.
  const [hOpen, hClose] = bodies.get(HELPER);
  const helper = masked.get(HELPER.file).slice(hOpen, hClose + 1);
  const released = RELEASE.exec(helper);
  const written = WRITE.exec(helper);
  if (!released || !written || written.index < released.index)
    out.push(`${HELPER.file} · ${HELPER.name} · write()`);
  else if (!doneInFinally(helper, released.index))
    out.push(`${HELPER.file} · ${HELPER.name} · done() not in a finally`);
  for (const site of SITES) {
    const m = masked.get(site.file);
    const [open, close] = bodies.get(site);
    const body = m.slice(open, close + 1);
    let ok;
    if (site.proof === "direct") {
      const first = deleteCalls(body).find((c) => c.callee === site.callee);
      const release = RELEASE.exec(body);
      ok = first !== undefined && release !== null && release.index < first.at;
      if (ok && !doneInFinally(body, release.index)) {
        out.push(`${site.file} · ${site.name} · done() not in a finally`);
        continue;
      }
    } else if (site.proof === "released") {
      ok = handedOver(body, site.callee);
    } else {
      const wm = masked.get(WRAPPER.file);
      const [wOpen, wClose] = bodies.get(WRAPPER);
      const wBody = wm.slice(wOpen, wClose + 1);
      ok =
        [...wBody.matchAll(FREEING)].length > 0 &&
        !deleteCalls(wBody).some((c) => c.callee === "removeWorktree");
    }
    if (!ok) out.push(`${site.file} · ${site.name} · ${site.callee}`);
  }
  return out;
}

const corpus = () =>
  loadCorpus(srcEntries(ROOT, (rel) => !rel.startsWith("src/test/")));

/** A copy of `files` with `file`'s text replaced by `edit(text)`. */
function withEdit(files, file, edit) {
  const text = files.get(file);
  const next = edit(text);
  assert.notEqual(next, text, `the mutant of ${file} didn't apply`);
  return new Map(files).set(file, next);
}

/** `edit` applied to the body text of `site` only. */
function inBody(site, edit) {
  return (text) => {
    const body = siteBody(maskNonCode(text, site.file.endsWith(".tsx")), site);
    assert.ok(Array.isArray(body), `${site.name}'s body was not found`);
    const [open, close] = body;
    return (
      text.slice(0, open) +
      edit(text.slice(open, close + 1)) +
      text.slice(close + 1)
    );
  };
}

const site = (name) => SITES.find((s) => s.name === name);

/** `from` replaced exactly once in `text`, or an assertion failure. */
function once(text, from, to) {
  assert.equal(
    text.split(from).length,
    2,
    `expected one ${JSON.stringify(from)}`,
  );
  return text.replace(from, () => to);
}

const HELPER_RELEASE = "  const release = await releaseFolder(folder);\n";
const HELPER_WRITE = "    await write();\n";
const SUBMODULE_RELEASE =
  "      const release = await releaseFolder(folder);\n";
const SUBMODULE_CALL_END = "          args.deleteEmbeddedRepo,\n        );\n";

/** In-memory edits that must each produce exactly the listed problems. */
const MUTANTS = {
  "m1: the release removed from run": {
    file: REMOVAL,
    edit: inBody(site("run"), (body) =>
      once(body, "await releaseFolder(path);", ""),
    ),
    expected: ["src/lib/stores/worktree-removal.ts · run · removeWorktree"],
  },
  "m2: a new deleteRepoFolder call outside the roster": {
    file: REPO_DIALOGS,
    edit: (text) =>
      `${text}\nexport async function trashElsewhere() {\n  await deleteRepoFolder("x");\n}\n`,
    expected: (files) => {
      const line = files.get(REPO_DIALOGS).split("\n").length + 2;
      return [`${REPO_DIALOGS}:${line} · deleteRepoFolder · not in the roster`];
    },
  },
  "m3: the helper's release moved below its write": {
    file: STORE,
    edit: inBody(HELPER, (body) =>
      once(
        once(body, HELPER_RELEASE, ""),
        HELPER_WRITE,
        HELPER_WRITE + HELPER_RELEASE,
      ),
    ),
    expected: [`${STORE} · withFolderReleased · write()`],
  },
  "m4: the wrapper calls removeWorktree directly": {
    file: REMOVAL,
    edit: inBody(WRAPPER, (body) =>
      once(body, "removeWorktreeFreeingBranch(", "removeWorktree("),
    ),
    // The respelled call's own line, then the wrapper problem.
    expected: (files) => {
      const text = files.get(REMOVAL);
      const at = text.indexOf(
        "removeWorktreeFreeingBranch(",
        text.indexOf("export async function removeWorktreeForCleanup("),
      );
      return [
        `${REMOVAL}:${lineOf(text, at)} · removeWorktree · not in the roster`,
        `${CLEANUP} · runBatch · removeWorktreeForCleanup`,
      ];
    },
  },
  "m5: removeWorktreeFreeingBranch's release made a start hold only": {
    file: REMOVAL,
    edit: inBody(site("removeWorktreeFreeingBranch"), (body) =>
      once(body, "await releaseFolder(path);", "holdFolderStarts(path);"),
    ),
    expected: [
      "src/lib/stores/worktree-removal.ts · removeWorktreeFreeingBranch · removeWorktree",
    ],
  },
  "m6: useRemoveSubmodule's release moved below the remove": {
    file: SYNC,
    edit: inBody(site("useRemoveSubmodule"), (body) =>
      once(
        once(body, SUBMODULE_RELEASE, ""),
        SUBMODULE_CALL_END,
        SUBMODULE_CALL_END + SUBMODULE_RELEASE,
      ),
    ),
    expected: [
      "src/lib/git/queries/sync.ts · useRemoveSubmodule · gitSubmoduleRemove",
    ],
  },
  "m7: the release removed from useMoveUserWorktree": {
    file: WORKTREES,
    edit: inBody(site("useMoveUserWorktree"), (body) =>
      once(body, "await releaseFolder(args.from);", "null;"),
    ),
    expected: [
      "src/lib/git/queries/worktrees.ts · useMoveUserWorktree · moveUserWorktree",
    ],
  },
  "m8: a new moveUserWorktree call outside the roster": {
    file: WORKTREES,
    edit: (text) =>
      `${text}\nexport async function moveElsewhere() {\n  await moveUserWorktree("r", "a", "b");\n}\n`,
    expected: (files) => {
      const line = files.get(WORKTREES).split("\n").length + 2;
      return [`${WORKTREES}:${line} · moveUserWorktree · not in the roster`];
    },
  },
  "m9: run's done() dropped from its finally": {
    file: REMOVAL,
    edit: inBody(site("run"), (body) => once(body, "release.done();", "")),
    expected: [
      "src/lib/stores/worktree-removal.ts · run · done() not in a finally",
    ],
  },
  "m10: the move's done() moved out of its finally": {
    file: WORKTREES,
    edit: inBody(site("useMoveUserWorktree"), (body) =>
      once(
        once(body, "        release.done();\n", ""),
        "      const release = await releaseFolder(args.from);\n",
        "      const release = await releaseFolder(args.from);\n      release.done();\n",
      ),
    ),
    expected: [
      "src/lib/git/queries/worktrees.ts · useMoveUserWorktree · done() not in a finally",
    ],
  },
  "m11: keep writes beside the helper": {
    file: STORE,
    edit: inBody(site("keep"), (body) =>
      once(
        once(
          body,
          "() => api.keepSession(id, squash, agreed.named),",
          "async () => {},",
        ),
        "    if (written) ",
        "    await api.keepSession(id, squash);\n    if (written) ",
      ),
    ),
    expected: [`${STORE} · keep · keepSession`],
  },
  "m12: discard writes ahead of the hand-over": {
    file: STORE,
    edit: inBody(site("discardNow"), (body) =>
      once(
        body,
        '    if (mode === "worktree")\n',
        '    await write();\n    if (mode === "worktree")\n',
      ),
    ),
    expected: [`${STORE} · discardNow · discardSession`],
  },
  "m13: resume's hand-over dropped": {
    file: STORE,
    edit: inBody(site("resume"), (body) =>
      once(body, "return withFolderReleased(", "return later("),
    ),
    expected: [`${STORE} · resume · resumeSession`],
  },
  "m14: the helper's done() dropped from its finally": {
    file: STORE,
    edit: inBody(HELPER, (body) => once(body, "release.done();", "")),
    expected: [`${STORE} · withFolderReleased · done() not in a finally`],
  },
  "m15: a new discardSession call outside the roster": {
    file: STORE,
    edit: (text) =>
      `${text}\nexport async function dropElsewhere() {\n  await api.discardSession("x");\n}\n`,
    expected: (files) => {
      const line = files.get(STORE).split("\n").length + 2;
      return [`${STORE}:${line} · discardSession · not in the roster`];
    },
  },
};

test("every folder delete is in the roster with its release before it", () => {
  assert.deepStrictEqual(problems(corpus()), []);
});

for (const [label, mutant] of Object.entries(MUTANTS)) {
  test(`mutant ${label} reports exactly its own problems`, () => {
    const files = corpus();
    const mutated = withEdit(files, mutant.file, mutant.edit);
    const expected =
      typeof mutant.expected === "function"
        ? mutant.expected(files)
        : mutant.expected;
    assert.deepStrictEqual(problems(mutated), expected);
  });
}

test("input it cannot read fails closed", () => {
  assert.deepStrictEqual(problems(new Map()), ["empty corpus"]);
  const files = corpus();
  const noHead = withEdit(files, CLEANUP, (text) =>
    text.replace(/\basync function runBatch\(/, () => "async function go("),
  );
  assert.deepStrictEqual(problems(noHead), [
    `${CLEANUP} · runBatch · expected one head, found 0`,
  ]);
});
