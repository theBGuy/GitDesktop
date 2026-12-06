// Pins src/lib/git/queries/sync.ts's `certainSubmoduleRemoveAnswer`, the
// frontend's prediction of the backend's refusals for a submodule removal, to
// the Rust it copies: the two `refuse_mid_op_for` texts (src-tauri/src/git/ops.rs)
// with the action `git_submodule_remove` passes, the two unsettled-`.gitmodules`
// texts and `not a submodule: {path}` (src-tauri/src/git/submodule/manage.rs),
// each with the kind and display lead of the `AppError` variant that wraps it
// (src-tauri/src/error.rs). The Rust is read as text and must keep the shapes
// modelled below; the TS function is type-stripped and RUN over a fake api for
// each refusal, so a text changed on one side only fails here. Input this
// reader can't parse fails rather than passing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

const read = (path) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(
    /\r\n/g,
    "\n",
  );

const SOURCES = {
  ops: read("src-tauri/src/git/ops.rs"),
  manage: read("src-tauri/src/git/submodule/manage.rs"),
  error: read("src-tauri/src/error.rs"),
  sync: read("src/lib/git/queries/sync.ts"),
};

/** The one match of `re` in `source`, else a throw naming `what`. */
function only(source, re, what) {
  const all = [...source.matchAll(new RegExp(re.source, `${re.flags}g`))];
  if (all.length !== 1)
    throw new Error(`expected one ${what}, found ${all.length}`);
  return all[0];
}

/** A plain Rust string literal's text: no escapes this reader would have to
 *  decode. */
function plain(text, what) {
  if (text.includes("\\")) throw new Error(`${what} has an escape`);
  return text;
}

/** The body of the Rust fn whose signature line is `signature`. */
function rustBody(source, signature) {
  const start = source.indexOf(`\n${signature} {\n`);
  if (start < 0 || source.indexOf(`\n${signature} {\n`, start + 1) >= 0)
    throw new Error(`expected one \`${signature}\``);
  const open = start + signature.length + 3;
  const end = source.indexOf("\n}\n", open);
  if (end < 0) throw new Error(`no end for \`${signature}\``);
  return source.slice(open, end);
}

/** The text of the one column-0 Rust fn whose signature starts with `head`,
 *  through its closing column-0 brace. */
function fnText(source, head) {
  const start = source.indexOf(`\n${head}`);
  if (start < 0 || source.indexOf(`\n${head}`, start + 1) >= 0)
    throw new Error(`expected one \`${head}\``);
  const end = source.indexOf("\n}\n", start);
  if (end < 0) throw new Error(`no end for \`${head}\``);
  return source.slice(start, end);
}

/** What a one-`String` `AppError` variant serializes as: its `kind` (from
 *  `Serialize`'s match arm) and the lead its `#[error("<lead>{0}")]` display
 *  puts before the text. */
function variantShape(error, variant) {
  const kind = only(
    error,
    new RegExp(`AppError::${variant}\\(_\\) => "([^"]*)",`),
    `\`${variant}\` kind arm`,
  )[1];
  const lead = plain(
    only(
      error,
      new RegExp(
        `#\\[error\\("([^"]*)\\{0\\}"\\)\\]\\s*${variant}\\(String\\),`,
      ),
      `\`${variant}\` display`,
    )[1],
    `the ${variant} display`,
  );
  return { kind, lead };
}

/** The backend's refusal for each case, `{path}` left in: each text is read
 *  with the `AppError::<Variant>(` that wraps it, so a text moved to another
 *  variant changes the kind and lead expected; a text whose constructor this
 *  reader can't find fails. */
function rustRefusals({ ops, manage, error }) {
  const refusal = (variant, text, what) => {
    const { kind, lead } = variantShape(error, variant);
    return { kind, message: lead + plain(text, what) };
  };
  const action = plain(
    only(
      fnText(manage, "pub(crate) async fn git_submodule_remove_core("),
      /refuse_mid_op_for\(&repo_path, "([^"]*)"\)/,
      "`refuse_mid_op_for` call in git_submodule_remove_core",
    )[1],
    "the action",
  );
  const midOp = rustBody(
    ops,
    "pub(crate) async fn refuse_mid_op_for(repo: &str, action: &str) -> AppResult<()>",
  );
  const formats = [
    ...midOp.matchAll(/AppError::(\w+)\(format!\(\s*"([^"]*)"\s*\)\)/g),
  ];
  if (
    formats.length !== 2 ||
    midOp.split("format!(").length !== 3 ||
    formats.some((m) => !m[2].includes("{action}"))
  )
    throw new Error("refuse_mid_op_for has a shape this reader can't parse");
  const midOpRefusal = ([, variant, text]) =>
    refusal(
      variant,
      text.replaceAll("{action}", action),
      "a refuse_mid_op_for text",
    );
  const unsettled = only(
    fnText(manage, "async fn refuse_unsettled_gitmodules("),
    /AppError::(\w+)\(\s*if untracked \{\s*"([^"]*)"\s*\} else \{\s*"([^"]*)"\s*\}\s*\.into\(\),?\s*\)/,
    "unsettled `.gitmodules` refusal",
  );
  const removeCore = fnText(
    manage,
    "pub(crate) async fn git_submodule_remove_core(",
  );
  if (removeCore.split('"not a submodule: ').length !== 2)
    throw new Error("expected one `not a submodule` text");
  const notSub = only(
    removeCore,
    /AppError::(\w+)\(format!\(\s*"(not a submodule: [^"]*)"\s*\)\)/,
    "`not a submodule` refusal",
  );
  return {
    conflict: midOpRefusal(formats[0]),
    midOp: midOpRefusal(formats[1]),
    untracked: refusal(unsettled[1], unsettled[2], "the untracked text"),
    unstaged: refusal(unsettled[1], unsettled[3], "the unstaged text"),
    notSubmodule: refusal(notSub[1], notSub[2], "the not-a-submodule text"),
  };
}

/** `certainSubmoduleRemoveAnswer` itself, type-stripped and bound to `api`;
 *  anything else it reaches for throws when it runs. */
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

const PATH = "libs/dep";
const clean = {
  merging: false,
  rebasing: false,
  cherryPicking: false,
  reverting: false,
};

/** The fake reads that drive each refusal; the rest stay clean. */
const CASES = {
  conflict: { entries: [{ path: "a.txt", unstaged: "conflicted" }] },
  midOp: { op: { ...clean, rebasing: true } },
  untracked: { entries: [{ path: ".gitmodules", unstaged: "untracked" }] },
  unstaged: { entries: [{ path: ".gitmodules", unstaged: "modified" }] },
  notSubmodule: { subs: [{ path: "other" }] },
};

function fakeApi({ entries = [], op = clean, subs = [{ path: PATH }] }) {
  return {
    gitStatus: async () => ({ entries }),
    gitOpState: async () => op,
    gitSubmodules: async () => subs,
    gitSubmoduleChanges: async () => ({ checkout: "unreadable" }),
  };
}

/** The first case whose TS refusal differs from the backend's; null when
 *  every one matches. */
async function mismatch(sources) {
  const rust = rustRefusals(sources);
  for (const [name, reads] of Object.entries(CASES)) {
    const answer = await loadAnswer(sources.sync, fakeApi(reads))(
      "/repo",
      PATH,
    );
    const want = {
      kind: rust[name].kind,
      message: rust[name].message.replaceAll("{path}", PATH),
    };
    const got = answer?.error;
    if (got?.kind !== want.kind || got?.message !== want.message)
      return `${name}: backend ${JSON.stringify(want)}, ts ${JSON.stringify(answer)}`;
  }
  return null;
}

test("certainSubmoduleRemoveAnswer's refusals match the backend's", async () => {
  assert.equal(await mismatch(SOURCES), null);
});

test("every case reaches its own refusal, and clean reads refuse nothing", async () => {
  const rust = rustRefusals(SOURCES);
  assert.equal(
    new Set(Object.values(rust).map((r) => r.message)).size,
    Object.keys(CASES).length,
  );
  const answer = await loadAnswer(SOURCES.sync, fakeApi({}))("/repo", PATH);
  assert.equal(answer, null);
});

test("a Rust text changed on its own fails (in-memory mutation)", async () => {
  const ops = SOURCES.ops.replace(
    "resolve the conflicts first.",
    "resolve them first.",
  );
  assert.notEqual(ops, SOURCES.ops);
  assert.match((await mismatch({ ...SOURCES, ops })) ?? "", /^conflict: /);
  const manage = SOURCES.manage.replace(
    '"Unstaged changes to .gitmodules',
    '"Unsaved changes to .gitmodules',
  );
  assert.notEqual(manage, SOURCES.manage);
  assert.match((await mismatch({ ...SOURCES, manage })) ?? "", /^unstaged: /);
  const error = SOURCES.error.replace(
    '#[error("invalid argument: {0}")]',
    '#[error("invalid input: {0}")]',
  );
  assert.notEqual(error, SOURCES.error);
  assert.match((await mismatch({ ...SOURCES, error })) ?? "", /^conflict: /);
});

test("a TS text changed on its own fails (in-memory mutation)", async () => {
  for (const [from, to, name] of [
    ["finish or abort it first.", "abort it first.", "midOp"],
    ["not a submodule: ${path}", "not a submodule: '${path}'", "notSubmodule"],
    [".gitmodules isn't tracked yet", ".gitmodules is untracked", "untracked"],
  ]) {
    const sync = SOURCES.sync.replace(from, () => to);
    assert.notEqual(sync, SOURCES.sync, name);
    assert.match(
      (await mismatch({ ...SOURCES, sync })) ?? "",
      new RegExp(`^${name}: `),
    );
  }
});

test("a Rust shape the reader can't parse fails closed (in-memory mutation)", () => {
  const manage = SOURCES.manage.replace(
    'refuse_mid_op_for(&repo_path, "remove the submodule")',
    "refuse_mid_op_for(&repo_path, ACTION)",
  );
  assert.notEqual(manage, SOURCES.manage);
  assert.throws(
    () => rustRefusals({ ...SOURCES, manage }),
    /expected one `refuse_mid_op_for` call in git_submodule_remove_core, found 0/,
  );
});

test("a refusal moved to another AppError variant fails (in-memory mutation)", async () => {
  const toCommand = (source, next) => {
    const moved = source.replace(
      new RegExp(`AppError::InvalidArgument\\((\\s*${next})`),
      (_, rest) => `AppError::Command(${rest}`,
    );
    assert.notEqual(moved, source, next);
    return moved;
  };
  const ops = toCommand(
    SOURCES.ops,
    "format!\\(\\s*\"Can't \\{action\\} while a conflict",
  );
  assert.match(
    (await mismatch({ ...SOURCES, ops })) ?? "",
    /^conflict: backend \{"kind":"command","message":"Can't remove/,
  );
  const unsettled = toCommand(SOURCES.manage, "if untracked");
  assert.match(
    (await mismatch({ ...SOURCES, manage: unsettled })) ?? "",
    /^untracked: backend \{"kind":"command","message":"\.gitmodules/,
  );
  const notSub = toCommand(SOURCES.manage, 'format!\\(\\s*"not a submodule');
  assert.match(
    (await mismatch({ ...SOURCES, manage: notSub })) ?? "",
    /^notSubmodule: backend \{"kind":"command","message":"not a submodule/,
  );
});

test("a refusal whose constructor the reader can't find fails closed (in-memory mutation)", () => {
  const manage = SOURCES.manage.replace(
    /AppError::InvalidArgument\((\s*if untracked)/,
    (_, rest) => `invalid_argument(${rest}`,
  );
  assert.notEqual(manage, SOURCES.manage);
  assert.throws(
    () => rustRefusals({ ...SOURCES, manage }),
    /expected one unsettled `\.gitmodules` refusal, found 0/,
  );
});
