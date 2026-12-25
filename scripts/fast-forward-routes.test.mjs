// Pins which fetch and pull wrappers under src/lib/git/api/ are followed by
// `gitFastForwardBehind`: every top-level statement naming a `git_fetch…` or
// `git_pull…` command awaits it afterwards for the same repository, or its
// command is listed in RAW with a reason. A new fetch or pull command that does
// neither fails here.
//
// Out of its sight: a command name built at run time, an invoke outside
// src/lib/git/api/, a command that fetches under another name
// (`git_submodule_fetch`, the pull request checkouts), a new wrapper of a
// command already listed as raw, and a wrapper that fetches one repository and
// moves another's. When the move is skipped (the setting off, a failed pull) is
// behaviour, tested in src/test/fast-forward-after-sync.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  literalStrings,
  loadCorpus,
  maskNonCode,
  srcEntries,
} from "./lib/ts-mask.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const API_DIR = "src/lib/git/api/";
const SYNC = `${API_DIR}sync.ts`;

/** Commands no move follows inside their wrapper. */
const RAW = {
  git_fetch_remote:
    "some callers are reads that invalidate nothing afterwards; Update from upstream calls the move itself",
  git_fetch_objects:
    "fetches commits by id and updates no remote-tracking branch",
};

const COMMAND_RE = /^git_(?:fetch|pull)(?:_\w+)?$/;
const MOVE_RE = /\bawait gitFastForwardBehind\(repoPath\)/;

/** [start, end) of the text ahead of the first declaration, then of each declaration
 *  opening at column 0 with whatever follows it. */
function statements(masked) {
  const declared = [
    ...masked.matchAll(/^(?:export|const|let|async|function|class)\b/gm),
  ].map((m) => m.index);
  const starts = [...new Set([0, ...declared])];
  return starts.map((start, i) => [start, starts[i + 1] ?? masked.length]);
}

/** Where the string literal `value` closes in [start, end), found by its masked
 *  quotes, so a comment naming it never counts. */
function literalEnd(text, masked, value, start, end) {
  for (let at = start; ; at++) {
    at = text.indexOf(value, at);
    const close = at + value.length;
    if (at < 0 || close >= end)
      throw new Error(`no string literal ${value} to place`);
    if (/["'`]/.test(masked[at - 1]) && masked[close] === masked[at - 1])
      return close;
  }
}

/** Each fetch or pull command the corpus names, with whether the move follows it. */
function routes(corpus) {
  const found = [];
  for (const [file, text] of corpus) {
    const masked = maskNonCode(text, file.endsWith(".tsx"));
    for (const [start, end] of statements(masked)) {
      for (const command of literalStrings(text, masked, start, end)) {
        if (!COMMAND_RE.test(command)) continue;
        const at = literalEnd(text, masked, command, start, end);
        found.push({
          file,
          command,
          moves: MOVE_RE.test(masked.slice(at, end)),
        });
      }
    }
  }
  return found;
}

/** Every way the corpus breaks the rule, one line each. */
function violations(corpus) {
  if (corpus.size === 0) return [`no file read under ${API_DIR}`];
  const out = [];
  const found = routes(corpus);
  for (const { file, command, moves } of found) {
    const raw = Object.hasOwn(RAW, command);
    if (!raw && !moves)
      out.push(`${command} (${file}) is not followed by the move`);
    if (raw && moves)
      out.push(`${command} (${file}) is listed as raw but makes the move`);
  }
  for (const command of Object.keys(RAW))
    if (!found.some((r) => r.command === command))
      out.push(`${command} is listed as raw but nothing invokes it`);
  return out;
}

const corpus = loadCorpus(srcEntries(ROOT, (rel) => rel.startsWith(API_DIR)));

/** The corpus with `from` replaced in sync.ts, `from` occurring exactly once. */
function mutated(from, to) {
  const text = corpus.get(SYNC);
  assert.equal(text.split(from).length - 1, 1, `needle ${from}`);
  return new Map(corpus).set(
    SYNC,
    text.replace(from, () => to),
  );
}

test("every fetch and pull command is followed by the move or listed as raw", () => {
  assert.deepEqual(violations(corpus), []);
  assert.deepEqual(
    routes(corpus)
      .filter((r) => r.moves)
      .map((r) => r.command)
      .sort(),
    [
      "git_fetch",
      "git_pull",
      "git_pull_autostash",
      "git_pull_rebase_decided",
      "git_pull_rebase_decided_autostash",
    ],
  );
});

test("a wrapper that loses its move is named", () => {
  const FETCH = `await invoke<void>("git_fetch", { repoPath });\n`;
  const PULL = `await invoke<void>("git_pull", { repoPath, mode });\n`;
  for (const [call, command] of [
    [FETCH, "git_fetch"],
    [PULL, "git_pull"],
  ])
    assert.deepEqual(
      violations(
        mutated(`${call}  await gitFastForwardBehind(repoPath);\n`, call),
      ),
      [`${command} (${SYNC}) is not followed by the move`],
    );
  // A move for another folder, one ahead of the command, that one behind comments
  // naming the command, and a commented one.
  for (const body of [
    `${FETCH}  await gitFastForwardBehind(other);\n`,
    `await gitFastForwardBehind(repoPath);\n  ${FETCH}`,
    `// Runs git_fetch, "git_fetch".\n  await gitFastForwardBehind(repoPath);\n  ${FETCH}`,
    `${FETCH}  // await gitFastForwardBehind(repoPath);\n`,
  ])
    assert.deepEqual(
      violations(
        mutated(`${FETCH}  await gitFastForwardBehind(repoPath);\n`, body),
      ),
      [`git_fetch (${SYNC}) is not followed by the move`],
    );
});

test("an unlisted command, a stale raw row and an empty scan each fail", () => {
  const added = new Map(corpus).set(
    `${API_DIR}extra.ts`,
    'export const gitFetchAll = (repoPath: string) =>\n  invoke<void>("git_fetch_all", { repoPath });\n',
  );
  // The same call as a bare expression, with no declaration ahead of it.
  const bare = new Map(corpus).set(
    `${API_DIR}extra.ts`,
    'void invoke<void>("git_fetch_all", { repoPath: "." });\nexport const x = 1;\n',
  );
  for (const mutant of [added, bare])
    assert.deepEqual(violations(mutant), [
      `git_fetch_all (${API_DIR}extra.ts) is not followed by the move`,
    ]);
  assert.deepEqual(
    violations(mutated('"git_fetch_remote"', '"git_sync_remote"')),
    ["git_fetch_remote is listed as raw but nothing invokes it"],
  );
  assert.deepEqual(violations(new Map()), [`no file read under ${API_DIR}`]);
});
