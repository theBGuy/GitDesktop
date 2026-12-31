// The sentences that refuse Discard all are spelled twice: by the backend
// (`discard_all_refusal` in ops.rs) and by the menus and the shortcut
// (`discardAllHold` in discard-all-hold.ts, which names its operation through
// OP_BY_FLAG in conflict-banner-state.ts). This pins the two sentences and the
// four operation names, in their order, byte for byte. Which state gets which
// sentence is each side's own test. Fails closed on a shape it can't read.
// Runs in CI's installless guards job: Node built-ins only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");
const real = {
  rust: read("src-tauri/src/git/ops.rs"),
  hold: read("src/features/repository/discard-all-hold.ts"),
  ops: read("src/features/repository/conflict-banner-state.ts"),
};

const PLACEHOLDER = "{operation}";

/** Capture 1 of `re`'s one match, or a throw naming `what`. */
function only(src, re, what) {
  const found = [...src.matchAll(re)];
  if (found.length !== 1)
    throw new Error(`expected one ${what}, found ${found.length}`);
  return found[0][1];
}

/** `sentence` with its one `operation` turned into the placeholder. */
function template(sentence, operation, side) {
  const parts = sentence.split(operation);
  if (parts.length !== 2)
    throw new Error(`the ${side} template doesn't hold one ${operation}`);
  return parts.join(PLACEHOLDER);
}

const noLineComments = (src) => src.replace(/^\s*\/\/.*$/gm, "");

/** Reads the function's body alone: ops.rs's tests repeat the sentences. */
function rustSide(rust) {
  const body = noLineComments(
    only(
      rust,
      /^(?:pub(?:\([^)]*\))? )?fn discard_all_refusal\([^{]*\{\n([\s\S]*?)^\}$/gm,
      "Rust discard_all_refusal",
    ),
  );
  if (body.includes("\\"))
    throw new Error("the Rust body holds a backslash: escapes aren't parsed");
  const names = [...body.matchAll(/\{\s*"([^"]*)"\s*\}/g)].map((m) => m[1]);
  const side = {
    sentence: template(
      only(body, /format!\(\s*"([^"]*)",?\s*\)/g, "Rust template sentence"),
      PLACEHOLDER,
      "Rust",
    ),
    am: only(body, /return Some\(\s*"([^"]*)"/g, "Rust git am sentence"),
    names,
  };
  if ([...body.matchAll(/"[^"]*"/g)].length !== names.length + 2)
    throw new Error("the Rust body holds a string this check doesn't read");
  return side;
}

function tsSide(hold, ops) {
  if (hold.includes("\\"))
    throw new Error("the TS file holds a backslash: escapes aren't parsed");
  const code = noLineComments(hold);
  const table = noLineComments(
    only(ops, /^const OP_BY_FLAG\b[^=]*= \[\n([\s\S]*?)^\];$/gm, "OP_BY_FLAG"),
  );
  // The comma right behind each literal: nothing is appended to it.
  const side = {
    sentence: template(
      only(code, /reason:\s*`([^`]*)`,/g, "TS template sentence"),
      "a $" + "{op}",
      "TS",
    ),
    am: only(code, /reason:\s*"([^"]*)",/g, "TS git am sentence"),
    names: [...table.matchAll(/\["\w+", "([^"]*)"\]/g)].map((m) => `a ${m[1]}`),
  };
  only(code, /return (GIT_AM_HOLD);/g, "TS return of GIT_AM_HOLD");
  // The interface member and the two sentences above.
  const reasons = [...code.matchAll(/\breason:/g)].length;
  if (reasons !== 3)
    throw new Error(`expected three TS reason: members, found ${reasons}`);
  return side;
}

/** What differs or can't be read, one clause each; empty = in step. */
function checkTwins({ rust, hold, ops }) {
  let backend;
  let frontend;
  try {
    backend = rustSide(rust);
    frontend = tsSide(hold, ops);
  } catch (err) {
    return [err.message];
  }
  const problems = [];
  for (const [side, names] of [
    ["Rust", backend.names],
    ["TS", frontend.names],
  ])
    if (names.length !== 4 || new Set(names).size !== 4)
      problems.push(
        `${side} doesn't name four operations: ${names.join(", ")}`,
      );
  for (const [key, what] of [
    ["sentence", "template sentence"],
    ["am", "git am sentence"],
    ["names", "operation names"],
  ]) {
    const [ts, rs] = [frontend, backend].map((s) => JSON.stringify(s[key]));
    if (ts !== rs) problems.push(`${what}: TS ${ts} != Rust ${rs}`);
  }
  return problems;
}

/** The sources with `snippet` replaced in one of them, at its only place (in
 *  ops.rs: its only place in the function). */
function mutated(key, snippet, replacement) {
  const src = real[key];
  const from = key === "rust" ? src.indexOf("fn discard_all_refusal(") : 0;
  assert.ok(from >= 0, "control premise: the function is there");
  const to = key === "rust" ? src.indexOf("\n}\n", from) : src.length;
  const parts = src.slice(from, to).split(snippet);
  assert.equal(parts.length, 2, `control premise: one ${snippet} in ${key}`);
  return {
    ...real,
    [key]: src.slice(0, from) + parts.join(replacement) + src.slice(to),
  };
}

test("the backend and the menus refuse Discard all in the same words", () => {
  assert.deepEqual(checkTwins(real), []);
});

const CONTROLS = [
  // One word changed on each side.
  ["rust", "Finish or abort it", "Finish or stop it", /^template sentence: /],
  ["hold", "Finish or abort it", "Finish or stop it", /^template sentence: /],
  ["rust", "applying patches", "applying mail", /^git am sentence: /],
  ["hold", "applying patches", "applying mail", /^git am sentence: /],
  ["rust", '"a cherry-pick"', '"a pick"', /^operation names: /],
  ["ops", '"cherry-pick"]', '"pick"]', /^operation names: /],
  // A piece missing, or there twice.
  [
    "rust",
    "fn discard_all_refusal(",
    "fn gone(",
    /^expected one Rust discard_all_refusal, found 0$/,
  ],
  [
    "hold",
    "    reason: `",
    "    why: `",
    /^expected one TS template sentence, found 0$/,
  ],
  [
    "hold",
    '  reason:\n    "',
    '  why:\n    "',
    /^expected one TS git am sentence, found 0$/,
  ],
  [
    "ops",
    "const OP_BY_FLAG:",
    "const OPS:",
    /^expected one OP_BY_FLAG, found 0$/,
  ],
  [
    "rust",
    "return None;",
    'return Some("again".into());',
    /^expected one Rust git am sentence, found 2$/,
  ],
  [
    "rust",
    '"a revert"',
    '"a merge"',
    /^Rust doesn't name four operations: a merge, a rebase, a cherry-pick, a merge$/,
  ],
  [
    "rust",
    "return None;",
    'return other("a bisect");',
    /^the Rust body holds a string this check doesn't read$/,
  ],
  [
    "hold",
    "if (op === null) return null;",
    'if (op === "revert") return { reason: REVERT_REASON, hint: "" };',
    /^expected three TS reason: members, found 4$/,
  ],
  [
    "hold",
    'if (op === "rebase" && opState?.rebaseStop === "am") return GIT_AM_HOLD;',
    "",
    /^expected one TS return of GIT_AM_HOLD, found 0$/,
  ],
  // Something appended behind a literal.
  [
    "hold",
    "Finish or abort it first.`,",
    "Finish or abort it first.`.toUpperCase(),",
    /^expected one TS template sentence, found 0$/,
  ],
  [
    "hold",
    'in a terminal first.",',
    'in a terminal first." + " Extra",',
    /^expected one TS git am sentence, found 0$/,
  ],
];

for (const [key, snippet, replacement, clause] of CONTROLS)
  test(`control: ${key}: ${JSON.stringify(snippet)} -> ${JSON.stringify(replacement)}`, () => {
    const problems = checkTwins(mutated(key, snippet, replacement));
    assert.match(problems[0] ?? "no problem reported", clause);
  });
